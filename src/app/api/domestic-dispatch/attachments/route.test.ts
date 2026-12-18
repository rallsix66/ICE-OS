import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from './route';

const { query, readFile } = vi.hoisted(() => ({ query: vi.fn(), readFile: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  readFile,
}));
vi.mock('@/features/domestic-dispatch/server/reads', () => ({
  getDispatchActor: async () => ({ id: 'warehouse-user' }),
}));
vi.mock('@/lib/database/app-db', () => ({
  withReadOnlyAppDb: (_identity: unknown, run: (client: { query: typeof query }) => unknown) => run({ query }),
}));

const id = 'e6423111-f410-4f61-8b3a-91d5be60e79f';
const sha256 = 'a'.repeat(64);
const etag = `"${sha256}"`;
const cacheControl = 'private, max-age=300, must-revalidate';

function request(ifNoneMatch: string) {
  return GET(new Request(`http://localhost/api/domestic-dispatch/attachments?id=${id}`, {
    headers: { 'If-None-Match': ifNoneMatch },
  }));
}

describe('国内发货附件 GET', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    query.mockResolvedValue({ rows: [{ file: { file_name: '箱唛.pdf', storage_path: id, sha256 } }] });
    readFile.mockResolvedValue(Buffer.from('%PDF'));
  });

  it.each([etag, `W/${etag}`, `"other", W/${etag}`])('命中 %s 返回 304 并跳过磁盘读取', async (validator) => {
    const response = await request(validator);
    expect(response.status).toBe(304);
    expect(response.headers.get('etag')).toBe(etag);
    expect(response.headers.get('cache-control')).toBe(cacheControl);
    expect(response.body).toBeNull();
    expect(query).toHaveBeenCalledWith(expect.stringContaining("domestic_dispatch_attachment('read'"), [id]);
    expect(readFile).not.toHaveBeenCalled();
  });

  it('未命中时返回附件内容和私有缓存头', async () => {
    const response = await request('"other"');
    expect(response.status).toBe(200);
    expect(response.headers.get('etag')).toBe(etag);
    expect(response.headers.get('cache-control')).toBe(cacheControl);
    expect(response.headers.get('content-type')).toBe('application/pdf');
    expect(await response.text()).toBe('%PDF');
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it('数据库拒绝读取时，即使验证器匹配也返回 403', async () => {
    query.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { code: '42501' }));
    const response = await request(etag);
    expect(response.status).toBe(403);
    expect(response.headers.has('etag')).toBe(false);
    expect(readFile).not.toHaveBeenCalled();
  });
});
