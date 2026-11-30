'use server';

import crypto from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { callAppRpc, withAppDb, withReadOnlyAppDb } from '@/lib/database/app-db';
import { requireAccessAdmin } from '@/features/access/server/reads';
import { downloadPriceImage, PriceSheetError, readPriceSheet } from './feishu-price-reader';
import { listThumbnailJobs, prepareCatalogThumbnails } from './thumbnail-preparation.mjs';
import {
  getItemCodeIndex,
  getItemImage,
  getItemImageRef,
  getItemPriceHistory,
  getItemPriceSourceState,
  type ItemImageBytes,
  type ItemImageRef,
  type ItemPriceHistory,
  type ItemPriceSourceState,
} from './reads';

/**
 * 飞书成本价格 + 商品实图的管理员动作（049）。
 * - 读取只在本机服务端调用 lark-cli，不把飞书内容或凭据下发浏览器；
 * - 价格写入/生效时间修正/图片缓存都走 SECURITY DEFINER + require_admin，并写 inventory_audit。
 */

export interface ImportPriceResult {
  ok: boolean;
  message: string;
  counts: Record<string, unknown> | null;
  unmatchedCodes: string[];
  ambiguousCodes: string[];
  duplicateCodes: string[];
  lastReadAt: string | null;
}

export async function importFeishuPricesAction(): Promise<ImportPriceResult> {
  let actor;
  try {
    actor = await requireAccessAdmin();
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : '当前账号没有读取飞书成本表的权限。',
      counts: null,
      unmatchedCodes: [],
      ambiguousCodes: [],
      duplicateCodes: [],
      lastReadAt: null,
    };
  }
  try {
    const sheet = readPriceSheet();
    const codes = await getItemCodeIndex(actor);
    const byCode = new Map(codes.map((row) => [row.iceCode.toUpperCase(), row]));
    const unmatched = new Set<string>();
    const rows = [];
    for (const row of sheet.rows) {
      const item = byCode.get(row.code);
      if (!item) {
        unmatched.add(row.code);
        continue;
      }
      rows.push({
        itemId: item.itemId,
        code: row.code,
        price: row.price,
        effectiveAt: row.effectiveAt,
        effectiveSource: row.effectiveSource,
        sourceRow: row.sourceRow,
        imageToken: row.imageToken,
        imageStatus: row.imageStatus,
        imageWidth: row.imageWidth,
        imageHeight: row.imageHeight,
      });
    }
    const payload = {
      readAt: sheet.readAt,
      revision: sheet.revision,
      docTitle: sheet.docTitle,
      rawSha256: sheet.rawSha256,
      rows,
      unmatchedCodes: [...unmatched].sort(),
      ambiguousCodes: sheet.ambiguousCodes,
      duplicateCodes: sheet.duplicateCodes,
    };
    const applied = await callAppRpc<{ ok: boolean; cutoffAt: string; counts: Record<string, unknown> }>(
      actor,
      'catalog.apply_item_price_import',
      [payload],
    );
    let thumbnailMessage = '';
    if (applied?.ok) {
      try {
        const imageIds = rows.filter((row) => row.imageStatus === 'available').map((row) => row.itemId);
        if (imageIds.length) {
          const jobs = await withReadOnlyAppDb(actor, (client) => listThumbnailJobs(client, imageIds, false));
          const counts = await prepareCatalogThumbnails(jobs, {
            readClient: (read) => withReadOnlyAppDb(actor, read),
            writeClient: (write) => withAppDb(actor, write),
            cachedOnly: false,
            download: downloadPriceImage,
          });
          if (counts.pending) {
            const unfinished = counts.failed + counts.skipped;
            thumbnailMessage = ` 已生成 ${counts.generated} 张缩略图。`
              + (unfinished ? ` ${unfinished} 张待下次读取时重试。` : '');
          }
        }
      } catch {
        thumbnailMessage = ' 本次缩略图准备失败，可再次读取重试。';
      }
    }
    revalidatePath('/dashboard/sync');
    revalidatePath('/dashboard/catalog');
    revalidatePath('/dashboard/in-transit');
    const inserted = Number(applied?.counts?.inserted ?? 0);
    const effectiveUpdated = Number(applied?.counts?.effectiveUpdated ?? 0);
    const unchanged = Number(applied?.counts?.unchanged ?? 0);
    const legacy = Number(applied?.counts?.legacySeeded ?? 0);
    const images = Number(applied?.counts?.images ?? 0);
    return {
      ok: applied?.ok === true,
      message: `已读取 ${sheet.rows.length} 个货号；新价格 ${inserted} 条、未变化 ${unchanged} 条`
        + (effectiveUpdated > 0 ? `，补填或更新调价时间 ${effectiveUpdated} 条` : '')
        + (legacy > 0 ? `，新增旧票历史价 ${legacy} 条` : '')
        + (images > 0 ? `，图片引用更新 ${images} 个` : '')
        + '。'
        + (unmatched.size > 0 ? ` 未匹配 ICE 商品 ${unmatched.size} 个货号（未写入）。` : '')
        + (sheet.ambiguousCodes.length > 0 ? ` 同号多价 ${sheet.ambiguousCodes.length} 个（未猜选）。` : '')
        + thumbnailMessage,
      counts: applied?.counts ?? null,
      unmatchedCodes: [...unmatched].sort(),
      ambiguousCodes: sheet.ambiguousCodes,
      duplicateCodes: sheet.duplicateCodes,
      lastReadAt: sheet.readAt,
    };
  } catch (error) {
    const code = error instanceof PriceSheetError ? error.code : null;
    return {
      ok: false,
      message: code ? `${code}：${error instanceof Error ? error.message : '飞书成本表读取失败'}` : (error instanceof Error ? error.message : '飞书成本表读取失败'),
      counts: null,
      unmatchedCodes: [],
      ambiguousCodes: [],
      duplicateCodes: [],
      lastReadAt: null,
    };
  }
}

export async function getItemPriceHistoryAction(input: { itemId?: unknown }): Promise<{
  ok: boolean;
  data: ItemPriceHistory | null;
  message: string | null;
}> {
  try {
    const actor = await requireAccessAdmin();
    const itemId = typeof input?.itemId === 'string' ? input.itemId.trim() : '';
    if (!/^[0-9a-f-]{36}$/i.test(itemId)) return { ok: false, data: null, message: '商品标识无效。' };
    return { ok: true, data: await getItemPriceHistory(actor, itemId), message: null };
  } catch (error) {
    return { ok: false, data: null, message: error instanceof Error ? error.message : '价格历史读取失败' };
  }
}

export async function getItemPriceSourceStateAction(): Promise<{ ok: boolean; data: ItemPriceSourceState | null; message: string | null }> {
  try {
    const actor = await requireAccessAdmin();
    return { ok: true, data: await getItemPriceSourceState(actor), message: null };
  } catch (error) {
    return { ok: false, data: null, message: error instanceof Error ? error.message : '价格读取状态不可用' };
  }
}

export async function updateItemPriceEffectiveAction(input: {
  priceId?: unknown;
  effectiveAt?: unknown;
  note?: unknown;
}): Promise<{ ok: boolean; message: string }> {
  try {
    const actor = await requireAccessAdmin();
    const priceId = typeof input?.priceId === 'string' ? input.priceId.trim() : '';
    const effectiveAt = typeof input?.effectiveAt === 'string' ? input.effectiveAt.trim() : '';
    const note = typeof input?.note === 'string' ? input.note.trim() : '';
    if (!/^[0-9a-f-]{36}$/i.test(priceId)) return { ok: false, message: '价格记录标识无效。' };
    const parsed = new Date(effectiveAt);
    if (Number.isNaN(parsed.getTime())) return { ok: false, message: '请输入有效的生效时间。' };
    await callAppRpc(actor, 'catalog.update_item_price_effective', [priceId, parsed.toISOString(), note || null]);
    revalidatePath('/dashboard/catalog');
    return { ok: true, message: '生效时间已保存；按发货时间重新选价会在下次打开页面时生效。' };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '生效时间保存失败' };
  }
}

export interface ItemImageResult {
  ref: ItemImageRef | null;
  image: ItemImageBytes | null;
  message: string | null;
}

/**
 * 商品详情图片：先读缓存；有飞书 fileToken 且未缓存时下载并保存。
 * 下载失败不写假图，返回 message 让页面显示「暂无图片」。
 */
export async function getItemImageAction(input: { itemId?: unknown }): Promise<ItemImageResult> {
  try {
    const actor = await requireAccessAdmin();
    const itemId = typeof input?.itemId === 'string' ? input.itemId.trim() : '';
    if (!/^[0-9a-f-]{36}$/i.test(itemId)) return { ref: null, image: null, message: '商品标识无效。' };
    const ref = await getItemImageRef(actor, itemId);
    const cached = ref.cached ? await getItemImage(actor, itemId) : null;
    if (cached) return { ref, image: cached, message: null };
    if (ref.status !== 'available' || !ref.fileToken) {
      return { ref, image: null, message: ref.status === 'ambiguous' ? '同号多行图片尚未确认，暂不显示。' : null };
    }
    const downloaded = await downloadPriceImage(ref.fileToken);
    const sha256 = crypto.createHash('sha256').update(downloaded.bytes).digest('hex');
    await callAppRpc(actor, 'catalog.save_item_image', [
      itemId, ref.fileToken, downloaded.contentType, downloaded.bytes, sha256,
    ]);
    revalidatePath('/dashboard/catalog');
    return {
      ref: { ...ref, cached: true },
      image: { contentType: downloaded.contentType, bytes: downloaded.bytes, sha256 },
      message: null,
    };
  } catch (error) {
    return {
      ref: null,
      image: null,
      message: error instanceof PriceSheetError ? error.message : (error instanceof Error ? error.message : '图片读取失败'),
    };
  }
}

export type { ItemImageBytes, ItemImageRef } from './reads';
