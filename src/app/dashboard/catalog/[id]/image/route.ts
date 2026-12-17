import crypto from 'node:crypto';
import { getCurrentActiveUser } from '@/lib/auth';
import { callAppRpc } from '@/lib/database/app-db';
import { downloadPriceImage } from '@/features/catalog/price-source/feishu-price-reader';
import { getItemImage, getItemImageRef, getItemImageThumbnail, type ItemImageBytes } from '@/features/catalog/price-source/reads';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function imageResponse(image: ItemImageBytes, request: Request): Response {
  const etag = `"${image.sha256}"`;
  const headers = {
    'Cache-Control': 'private, no-cache',
    ETag: etag,
  };
  if (request.headers.get('If-None-Match') === etag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(new Uint8Array(image.bytes), {
    headers: {
      'Content-Type': image.contentType,
      ...headers,
      'X-Image-Sha256': image.sha256,
    },
  });
}

/**
 * 列表只读取已经生成的缩略图。详情仍可在原图缓存缺失时按已确认的引用从飞书下载。
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  if (!UUID.test(id)) return new Response('not found', { status: 404 });
  const query = new URL(request.url).searchParams;
  const active = await getCurrentActiveUser();
  if (!active) return new Response('forbidden', { status: 403 });
  const actor = { profileUserId: active.id };
  try {
    if (query.get('variant') === 'thumbnail') {
      const version = query.get('v');
      const thumbnail = await getItemImageThumbnail(actor, id, version);
      return thumbnail ? imageResponse(thumbnail, request) : new Response('no image', { status: 404 });
    }
    const cached = await getItemImage(actor, id);
    if (cached) return imageResponse(cached, request);

    const ref = await getItemImageRef(actor, id);
    if (ref.status !== 'available' || !ref.fileToken) {
      return new Response('no image', { status: 404 });
    }
    const downloaded = await downloadPriceImage(ref.fileToken);
    const sha256 = crypto.createHash('sha256').update(downloaded.bytes).digest('hex');
    if (active.roleName === 'admin') await callAppRpc(actor, 'catalog.save_item_image', [
      id, ref.fileToken, downloaded.contentType, downloaded.bytes, sha256,
    ]);
    return imageResponse({ ...downloaded, sha256 }, request);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === '42501') return new Response('forbidden', { status: 403 });
    return new Response('image unavailable', { status: 404 });
  }
}
