import path from 'node:path';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { readAttachmentContent, readAttachmentMetadata, removeAttachment, storeAttachment } from '@/features/domestic-dispatch/server/attachments';
import { attachmentKind, outboundImageExtensions } from '@/features/domestic-dispatch/server/orders';
import { getDispatchActor } from '@/features/domestic-dispatch/server/reads';

const outboundMime = /^image\/(jpeg|png|webp|gif)$/;
const fileSchema = z.object({
  order: z.uuid(), kind: attachmentKind,
  file: z.file().min(1).max(20 * 1024 * 1024),
}).refine(({ kind, file }) => kind === 'outbound_doc'
  ? outboundImageExtensions.test(file.name) && outboundMime.test(file.type)
  : outboundImageExtensions.test(file.name) || (kind !== 'delivery_slip' && /\.pdf$/i.test(file.name)));
const printMime: Record<string, string> = {
  '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
};

function errorResponse(error: unknown) {
  if (error instanceof Error && 'code' in error && error.code === '42501') {
    return Response.json({ error: '无权访问此订单附件。' }, { status: 403 });
  }
  throw error;
}

export async function GET(request: Request) {
  const actor = await getDispatchActor();
  if (!actor) return Response.json({ error: '无权访问国内发货。' }, { status: 403 });
  const url = new URL(request.url);
  const id = z.uuid().safeParse(url.searchParams.get('id'));
  if (!id.success) return Response.json({ error: '附件编号无效。' }, { status: 400 });
  try {
    const file = await readAttachmentMetadata(actor, id.data);
    const etag = `"${file.sha256}"`;
    const cacheHeaders = {
      ETag: etag,
      'Cache-Control': 'private, max-age=300, must-revalidate',
    };
    const validators = request.headers.get('If-None-Match')?.split(',');
    if (validators?.some((tag) => tag.trim() === '*' || tag.trim().replace(/^W\//, '') === etag)) {
      return new Response(null, { status: 304, headers: cacheHeaders });
    }
    const content = await readAttachmentContent(file);
    const disposition = url.searchParams.has('download') ? 'attachment' : 'inline';
    return new Response(new Uint8Array(content), { headers: {
      'Content-Type': printMime[path.extname(file.file_name).toLowerCase()] || 'application/octet-stream',
      'Content-Disposition': disposition + "; filename*=UTF-8''" + encodeURIComponent(file.file_name),
      ...cacheHeaders,
      'X-Content-Type-Options': 'nosniff',
    } });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  const actor = await getDispatchActor();
  if (!actor) return Response.json({ error: '无权访问国内发货。' }, { status: 403 });
  const data = fileSchema.safeParse(Object.fromEntries(await request.formData()));
  if (!data.success) return Response.json({ error: '请选择不超过 20 MB 的 PDF 或图片。送货单和出库图片仅支持 JPG、PNG、WebP 或 GIF。' }, { status: 400 });
  const { order, kind, file } = data.data;
  try {
    await storeAttachment(actor, order, kind, file);
    revalidatePath('/dashboard/domestic-dispatch');
    return Response.json({ saved: true });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request: Request) {
  const actor = await getDispatchActor();
  if (!actor) return Response.json({ error: '无权访问国内发货。' }, { status: 403 });
  const id = z.uuid().safeParse(new URL(request.url).searchParams.get('id'));
  if (!id.success) return Response.json({ error: '附件编号无效。' }, { status: 400 });
  try {
    await removeAttachment(actor, id.data);
    revalidatePath('/dashboard/domestic-dispatch');
    return Response.json({ removed: true });
  } catch (error) {
    return errorResponse(error);
  }
}
