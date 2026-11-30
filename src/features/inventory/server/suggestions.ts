import 'server-only';

import { withReadOnlyAppDb, type DbIdentity } from '@/lib/database/app-db';
import type {
  InventoryPendingSuggestionDto,
  InventorySuggestionProductDto,
  InventorySuggestionTargetsDto,
} from '../types';

async function callReadRpc<T>(identity: DbIdentity, functionSpec: string, params: unknown[]): Promise<T> {
  const placeholders = params.map((_, index) => `$${index + 1}`).join(', ');
  const sql = params.length > 0
    ? `SELECT ${functionSpec}(${placeholders}) AS result`
    : `SELECT ${functionSpec}() AS result`;
  return withReadOnlyAppDb(identity, async (client) => {
    const result = await client.query<{ result: T }>(sql, params);
    return (result.rows[0]?.result ?? null) as T;
  });
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function integerOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null;
}

export async function getMyInventorySuggestionTargets(identity: DbIdentity): Promise<InventorySuggestionTargetsDto> {
  const raw = await callReadRpc<Record<string, unknown>>(identity, 'catalog.read_my_inventory_suggestion_targets', []);
  return {
    warehouses: array(raw?.warehouses).map((entry) => {
      const row = record(entry);
      return { id: text(row.id), name: text(row.name), market: textOrNull(row.market) };
    }).filter((row) => row.id),
    rows: array(raw?.rows).map((entry) => {
      const row = record(entry);
      const suggestion = record(row.suggestion);
      return {
        warehouseId: text(row.warehouseId),
        warehouseName: text(row.warehouseName),
        market: textOrNull(row.market),
        externalSku: text(row.externalSku),
        gtin: textOrNull(row.gtin),
        unit: textOrNull(row.unit),
        onHand: integerOrNull(row.onHand),
        warehouseAvailable: integerOrNull(row.warehouseAvailable),
        observationAt: text(row.observationAt),
        suggestion: text(suggestion.suggestionId)
          ? {
            suggestionId: text(suggestion.suggestionId),
            itemId: text(suggestion.itemId),
            unit: text(suggestion.unit),
            reason: text(suggestion.reason),
            memberName: textOrNull(suggestion.memberName),
            submittedAt: text(suggestion.submittedAt),
            own: suggestion.own === true,
          }
          : null,
      };
    }).filter((row) => row.warehouseId && row.externalSku),
  };
}

export async function searchInventorySuggestionItems(identity: DbIdentity, search: string): Promise<InventorySuggestionProductDto[]> {
  const raw = await callReadRpc<Record<string, unknown>>(identity, 'catalog.search_inventory_suggestion_items', [search, 10]);
  return array(raw?.items).map((entry) => {
    const row = record(entry);
    return {
      itemId: text(row.itemId),
      iceCode: text(row.iceCode),
      nameCn: textOrNull(row.nameCn),
      specification: textOrNull(row.specification),
    };
  }).filter((row) => row.itemId && row.iceCode);
}

export async function getPendingInventorySuggestions(identity: DbIdentity): Promise<InventoryPendingSuggestionDto[]> {
  const raw = await callReadRpc<Record<string, unknown>>(identity, 'catalog.read_inventory_pending_suggestions', []);
  return array(raw?.suggestions).map((entry) => {
    const row = record(entry);
    return {
      suggestionId: text(row.suggestionId),
      profileId: text(row.profileId),
      memberName: text(row.memberName),
      warehouseId: text(row.warehouseId),
      warehouseName: text(row.warehouseName),
      market: textOrNull(row.market),
      externalSku: text(row.externalSku),
      itemId: text(row.itemId),
      iceCode: textOrNull(row.iceCode),
      nameCn: textOrNull(row.nameCn),
      unit: text(row.unit),
      reason: text(row.reason),
      submittedAt: text(row.submittedAt),
    };
  }).filter((row) => row.suggestionId);
}
