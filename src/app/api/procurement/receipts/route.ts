import { z } from 'zod';
import { getCurrentActiveUser } from '@/lib/auth';
import { readReceiptContent, readReceiptFile, receiptImageType, recordReceipt } from '@/features/procurement/server/receipts';

const receipt = z.object({
  orderId: z.uuid(),
  qty: z.coerce.number().int().min(1).max(2147483647),
  note: z.string().trim().max(1000),
  file: z.file().min(1).max(20 * 1024 * 1024).refine((file) => receiptImageType(file.name) === file.type).optional(),
});

function receiptError(error: unknown) {
  if (error instanceof Error && 'code' in error) {
    if (error.code === '42501') return Response.json({ error: '无权访问此采购单。' }, { status: 403 });
    if (error.code === '22023') return Response.json({ error: error.message }, { status: 400 });
  }
  throw error;
}

export async function GET(request: Request) {
  const actor = await getCurrentActiveUser();
  if (!actor) return Response.json({ error: '请重新登录。' }, { status: 403 });
  const url = new URL(request.url);
  const id = z.uuid().safeParse(url.searchParams.get('id'));
  if (!id.success) return Response.json({ error: '单据编号无效。' }, { status: 400 });
  try {
    const file = await readReceiptFile(actor.id, id.data);
    const type = receiptImageType(file.file_name);
    if (!type) return new Response(null, { status: 415 });
    const etag = '"' + file.sha256 + '"';
    const headers = { ETag: etag, 'Cache-Control': 'private, max-age=300, must-revalidate' };
    if (request.headers.get('If-None-Match')?.split(',').some((tag) => {
      const value = tag.trim().replace(/^W\//, '');
      return value === '*' || value === etag;
    })) return new Response(null, { status: 304, headers });

    const content = await readReceiptContent(file.storage_path);
    const disposition = url.searchParams.has('download') ? 'attachment' : 'inline';
    const name = encodeURIComponent(file.file_name).replace(/['()*]/g, (char) => '%' + char.charCodeAt(0).toString(16));
    return new Response(new Uint8Array(content), { headers: {
      ...headers, 'Content-Type': type, 'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': disposition + "; filename*=UTF-8''" + name,
    } });
  } catch (error) {
    return receiptError(error);
  }
}

export async function POST(request: Request) {
  const actor = await getCurrentActiveUser();
  if (!actor) return Response.json({ error: '请重新登录。' }, { status: 403 });
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return Response.json({ error: '入库表单格式无效。' }, { status: 400 });
  }
  const input = receipt.safeParse(Object.fromEntries(form));
  if (!input.success) return Response.json({ error: '请检查到货数量及单据图片（JPG、PNG、WebP 或 GIF，最多 20 MB）。' }, { status: 400 });
  const { orderId, qty, note, file } = input.data;
  try {
    const result = await recordReceipt(actor.id, orderId, qty, note, file);
    return Response.json(result, { status: 'error' in result ? 400 : 200 });
  } catch (error) {
    return receiptError(error);
  }
}
