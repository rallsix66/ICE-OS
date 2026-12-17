'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { callAppRpc } from '@/lib/database/app-db';
import { isUuid } from '../model';
import { requireInventoryMappingEditor, requireInventoryReader } from './reads';
import {
  getMyInventorySuggestionTargets,
  getPendingInventorySuggestions,
  searchInventorySuggestionItems,
} from './suggestions';
import type {
  InventoryPendingSuggestionDto,
  InventorySuggestionProductDto,
  InventorySuggestionTargetsDto,
} from '../types';

/**
 * 成员 SKU 对应建议（050）。
 * - 成员提交只写 inventory_mapping_suggestion，不直接改正式对应；
 * - 管理员确认后才调用既有 confirm_inventory_mapping（版本/请求簿记/审计沿用）；
 * - 成员能不能提交由数据库 require_inventory_suggest() 再校验一次，页面隐藏按钮不等于权限。
 */

export interface SuggestionListResult {
  ok: boolean;
  data: InventorySuggestionTargetsDto | null;
  message: string | null;
}

export async function getInventorySuggestionTargetsAction(): Promise<SuggestionListResult> {
  try {
    const reader = await requireInventoryReader();
    return { ok: true, data: await getMyInventorySuggestionTargets(reader.identity), message: null };
  } catch (error) {
    return { ok: false, data: null, message: error instanceof Error ? error.message : '未对应 SKU 读取失败' };
  }
}

export async function searchInventorySuggestionItemsAction(input: { search?: unknown }): Promise<{
  ok: boolean;
  items: InventorySuggestionProductDto[];
  message: string | null;
}> {
  try {
    const reader = await requireInventoryReader();
    const search = typeof input?.search === 'string' ? input.search.trim().slice(0, 120) : '';
    if (!search) return { ok: false, items: [], message: '请输入货号或名称后再搜索。' };
    const items = await searchInventorySuggestionItems(reader.identity, search);
    return {
      ok: true,
      items,
      message: items.length > 0 ? `找到 ${items.length} 款商品，请选择。` : '没有找到匹配商品；可换货号/名称再试，不要凭猜测提交。',
    };
  } catch (error) {
    return { ok: false, items: [], message: error instanceof Error ? error.message : '商品搜索失败' };
  }
}

export async function submitInventorySuggestionAction(input: {
  warehouseId?: unknown;
  externalSku?: unknown;
  itemId?: unknown;
  unit?: unknown;
  reason?: unknown;
}): Promise<{ ok: boolean; message: string }> {
  try {
    await requireInventoryReader();
    const warehouseId = typeof input?.warehouseId === 'string' ? input.warehouseId.trim() : '';
    const externalSku = typeof input?.externalSku === 'string' ? input.externalSku.trim().slice(0, 200) : '';
    const itemId = typeof input?.itemId === 'string' ? input.itemId.trim() : '';
    const unit = typeof input?.unit === 'string' ? input.unit.trim().slice(0, 20) : '';
    const reason = typeof input?.reason === 'string' ? input.reason.trim().slice(0, 300) : '';
    if (!isUuid(warehouseId) || !externalSku || !isUuid(itemId)) return { ok: false, message: '建议信息不完整，请重新选择商品。' };
    if (!unit) return { ok: false, message: '请填写来源单位。' };
    if (!reason) return { ok: false, message: '请填写理由，方便管理员确认。' };
    const identity = (await requireInventoryReader()).identity;
    await callAppRpc(identity, 'catalog.submit_inventory_mapping_suggestion',
      [warehouseId, externalSku, itemId, unit, reason]);
    revalidatePath('/dashboard/inventory');
    revalidatePath('/dashboard/operations');
    return { ok: true, message: '建议已提交；管理员确认后正式对应才会生效。' };
  } catch (error) {
    const message = error instanceof Error ? error.message : '建议提交失败';
    if (message.includes('INVENTORY_SUGGESTION_EXISTS')) {
      return { ok: false, message: '这个 SKU 已有其他成员提交了待确认建议；请等管理员处理后再试。' };
    }
    return { ok: false, message };
  }
}

export async function getPendingInventorySuggestionsAction(): Promise<{
  ok: boolean;
  suggestions: InventoryPendingSuggestionDto[];
  message: string | null;
}> {
  try {
    const identity = await requireInventoryMappingEditor();
    return { ok: true, suggestions: await getPendingInventorySuggestions(identity), message: null };
  } catch (error) {
    return { ok: false, suggestions: [], message: error instanceof Error ? error.message : '建议读取失败' };
  }
}

export async function decideInventorySuggestionAction(input: {
  suggestionId?: unknown;
  decision?: unknown;
  note?: unknown;
}): Promise<{ ok: boolean; message: string }> {
  try {
    const identity = await requireInventoryMappingEditor();
    const suggestionId = typeof input?.suggestionId === 'string' ? input.suggestionId.trim() : '';
    const decision = input?.decision === 'approve' ? 'approve' : input?.decision === 'reject' ? 'reject' : '';
    const note = typeof input?.note === 'string' ? input.note.trim().slice(0, 200) : '';
    if (!isUuid(suggestionId) || !decision) return { ok: false, message: '建议标识或决定无效。' };
    const requestId = randomUUID();
    const intent = `inventory-suggestion-${decision}-${suggestionId}-${requestId.slice(0, 8)}`;
    const result = await callAppRpc<{ ok: boolean; status: string; message?: string }>(
      identity,
      'catalog.decide_inventory_mapping_suggestion',
      [requestId, intent, suggestionId, decision, note || null],
    );
    revalidatePath('/dashboard/inventory');
    revalidatePath('/dashboard/operations');
    if (!result?.ok) {
      return { ok: false, message: result?.message ?? '正式对应未生效；建议仍保留待确认。' };
    }
    return {
      ok: true,
      message: decision === 'approve' ? '已确认建议；正式对应已保存，库存会在下次完整同步后采用。' : '已驳回建议。',
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '建议处理失败' };
  }
}
