import { beforeEach, expect, it, vi } from 'vitest';
import { GET, POST } from './route';

const { readReceiptFile, readReceiptContent, recordReceipt } = vi.hoisted(() => ({
  readReceiptFile: vi.fn(), readReceiptContent: vi.fn(), recordReceipt: vi.fn(),
}));
vi.mock('@/lib/auth', () => ({ getCurrentActiveUser: async () => ({ id: 'buyer' }) }));
vi.mock('@/features/procurement/server/receipts', () => ({
  readReceiptFile, readReceiptContent, recordReceipt,
  receiptImageType: (name: string) => name.endsWith('.png') ? 'image/png' : undefined,
}));

const id = 'e6423111-f410-4f61-8b3a-91d5be60e79f';
const url = `http://localhost/api/procurement/receipts?id=${id}`;
const sha256 = 'a'.repeat(64);
const etag = `"${sha256}"`;

beforeEach(() => {
  vi.resetAllMocks();
  readReceiptFile.mockResolvedValue({ file_name: '单据.png', storage_path: id, sha256 });
  readReceiptContent.mockResolvedValue(Buffer.from('image'));
  recordReceipt.mockResolvedValue({ saved: true });
});

it('authorizes the receipt before returning a private 304 without disk access', async () => {
  const response = await GET(new Request(url, { headers: { 'If-None-Match': `W/${etag}` } }));
  expect(readReceiptFile).toHaveBeenCalledWith('buyer', id);
  expect(response.status).toBe(304);
  expect(response.headers.get('etag')).toBe(etag);
  expect(response.headers.get('cache-control')).toBe('private, max-age=300, must-revalidate');
  expect(readReceiptContent).not.toHaveBeenCalled();
});

it('returns 403 for an out-of-scope receipt even with the right ETag', async () => {
  readReceiptFile.mockRejectedValue(Object.assign(new Error('forbidden'), { code: '42501' }));
  expect((await GET(new Request(url, { headers: { 'If-None-Match': etag } }))).status).toBe(403);
  expect(readReceiptContent).not.toHaveBeenCalled();
});

it('returns an image download when the cache validator misses', async () => {
  const response = await GET(new Request(url + '&download'));
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('image/png');
  expect(response.headers.get('content-disposition')).toMatch(/^attachment/);
  expect(await response.text()).toBe('image');
});

it.each(['application/pdf', 'image/png'])('rejects a PDF named as a non-image (%s)', async (type) => {
  const form = new FormData();
  form.set('orderId', id);
  form.set('qty', '2');
  form.set('note', '');
  form.set('file', new File(['%PDF'], '单据.pdf', { type }));
  expect((await POST(new Request(url, { method: 'POST', body: form }))).status).toBe(400);
  expect(recordReceipt).not.toHaveBeenCalled();
});
