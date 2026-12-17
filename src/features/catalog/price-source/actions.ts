'use server';

import crypto from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { callAppRpc } from '@/lib/database/app-db';
import { requireCatalogPermission } from '../authorization';
import { requireAccessAdmin } from '@/features/access/server/reads';
import { downloadPriceImage, PriceSheetError, readPriceSheet } from './feishu-price-reader';
import { importPriceSheet, type ImportPriceResult } from './import';
import {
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

export type { ImportPriceResult } from './import';

export async function importFeishuPricesAction(): Promise<ImportPriceResult> {
  let actor;
  try {
    actor = await requireAccessAdmin();
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : '当前账号没有读取飞书成本表的权限。',
      counts: null,
      issues: [],
      unmatchedCodes: [],
      ambiguousCodes: [],
      duplicateCodes: [],
      lastReadAt: null,
    };
  }
  const result = await importPriceSheet(actor, readPriceSheet);
  if (result.ok) {
    revalidatePath('/dashboard/sync');
    revalidatePath('/dashboard/catalog');
    revalidatePath('/dashboard/in-transit');
  }
  return result;
}

export async function getItemPriceHistoryAction(input: { itemId?: unknown }): Promise<{
  ok: boolean;
  data: ItemPriceHistory | null;
  message: string | null;
}> {
  try {
    const actor = await requireCatalogPermission('catalog.view_cost');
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
