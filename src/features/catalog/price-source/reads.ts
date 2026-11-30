import 'server-only';

import { withReadOnlyAppDb, type DbIdentity } from '@/lib/database/app-db';

/** 飞书成本价/图片的服务端读取（049 只读函数）。 */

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

export interface ItemCodeIndexRow {
  itemId: string;
  iceCode: string;
  nameCn: string | null;
}

export async function getItemCodeIndex(identity: DbIdentity): Promise<ItemCodeIndexRow[]> {
  const raw = await callReadRpc<{ items?: unknown[] }>(identity, 'catalog.read_item_code_index', []);
  return (raw?.items ?? [])
    .map((entry) => {
      const row = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
      const itemId = typeof row.itemId === 'string' ? row.itemId : '';
      const iceCode = typeof row.iceCode === 'string' ? row.iceCode : '';
      return {
        itemId,
        iceCode,
        nameCn: typeof row.nameCn === 'string' ? row.nameCn : null,
      };
    })
    .filter((row) => row.itemId && row.iceCode);
}

export interface ItemPriceRow {
  priceId: string;
  unitPrice: string;
  effectiveAt: string;
  effectiveSource: string;
  observedAt: string;
  sourceRow: number | null;
  note: string | null;
  sourceCode: string | null;
}

export interface ItemPriceContext {
  cutoffAt: string | null;
  lastReadAt: string | null;
  prices: Array<{
    itemId: string;
    unitPrice: string;
    effectiveAt: string;
    effectiveSource: string;
  }>;
}

export async function getItemPriceContext(identity: DbIdentity, itemIds: string[]): Promise<ItemPriceContext> {
  const raw = await callReadRpc<Record<string, unknown>>(identity, 'catalog.read_item_price_context', [itemIds]);
  const prices = Array.isArray(raw?.prices) ? raw.prices : [];
  return {
    cutoffAt: typeof raw?.cutoffAt === 'string' ? raw.cutoffAt : null,
    lastReadAt: typeof raw?.lastReadAt === 'string' ? raw.lastReadAt : null,
    prices: prices.map((entry) => {
      const row = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
      return {
        itemId: typeof row.itemId === 'string' ? row.itemId : '',
        unitPrice: typeof row.unitPrice === 'number' || typeof row.unitPrice === 'string' ? String(row.unitPrice) : '',
        effectiveAt: typeof row.effectiveAt === 'string' ? row.effectiveAt : '',
        effectiveSource: typeof row.effectiveSource === 'string' ? row.effectiveSource : '',
      };
    }).filter((row) => row.itemId && row.unitPrice && row.effectiveAt),
  };
}

export interface ItemPriceHistory {
  itemId: string;
  cutoffAt: string | null;
  lastReadAt: string | null;
  prices: ItemPriceRow[];
}

export async function getItemPriceHistory(identity: DbIdentity, itemId: string): Promise<ItemPriceHistory> {
  const raw = await callReadRpc<Record<string, unknown>>(identity, 'catalog.read_item_price_history', [itemId]);
  const prices = Array.isArray(raw?.prices) ? raw.prices : [];
  return {
    itemId,
    cutoffAt: typeof raw?.cutoffAt === 'string' ? raw.cutoffAt : null,
    lastReadAt: typeof raw?.lastReadAt === 'string' ? raw.lastReadAt : null,
    prices: prices.map((entry) => {
      const row = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
      return {
        priceId: typeof row.priceId === 'string' ? row.priceId : '',
        unitPrice: typeof row.unitPrice === 'number' || typeof row.unitPrice === 'string' ? String(row.unitPrice) : '',
        effectiveAt: typeof row.effectiveAt === 'string' ? row.effectiveAt : '',
        effectiveSource: typeof row.effectiveSource === 'string' ? row.effectiveSource : '',
        observedAt: typeof row.observedAt === 'string' ? row.observedAt : '',
        sourceRow: typeof row.sourceRow === 'number' ? row.sourceRow : null,
        note: typeof row.note === 'string' ? row.note : null,
        sourceCode: typeof row.sourceCode === 'string' ? row.sourceCode : null,
      };
    }).filter((row) => row.priceId && row.unitPrice),
  };
}

export interface ItemImageRef {
  itemId: string;
  status: 'available' | 'ambiguous' | 'missing' | 'failed';
  fileToken: string | null;
  width: number | null;
  height: number | null;
  cached: boolean;
}

export async function getCatalogListImageVersions(identity: DbIdentity, itemIds: string[]): Promise<Map<string, string>> {
  if (!itemIds.length) return new Map();
  return withReadOnlyAppDb(identity, async (client) => {
    const result = await client.query<{ item_id: string; image_version: string }>(
      'SELECT item_id,image_version FROM catalog.read_catalog_list_thumbnails($1)',
      [itemIds],
    );
    return new Map(result.rows.map((row) => [row.item_id, row.image_version]));
  });
}

export async function getItemImageRef(identity: DbIdentity, itemId: string): Promise<ItemImageRef> {
  const raw = await callReadRpc<Record<string, unknown>>(identity, 'catalog.read_item_image_ref', [itemId]);
  const status = raw?.status === 'available' || raw?.status === 'ambiguous' || raw?.status === 'failed'
    ? raw.status
    : 'missing';
  return {
    itemId,
    status,
    fileToken: typeof raw?.fileToken === 'string' ? raw.fileToken : null,
    width: typeof raw?.width === 'number' ? raw.width : null,
    height: typeof raw?.height === 'number' ? raw.height : null,
    cached: raw?.cached === true,
  };
}

export interface ItemImageBytes {
  contentType: string;
  bytes: Buffer;
  sha256: string;
}

export async function getItemImage(identity: DbIdentity, itemId: string): Promise<ItemImageBytes | null> {
  return withReadOnlyAppDb(identity, async (client) => {
    const result = await client.query<{ content_type: string; image_bytes: Buffer; sha256: string }>(
      'SELECT content_type,image_bytes,sha256 FROM catalog.read_item_image($1)',
      [itemId],
    );
    const row = result.rows[0];
    return row ? { contentType: row.content_type, bytes: row.image_bytes, sha256: row.sha256 } : null;
  });
}

export async function getItemImageThumbnail(identity: DbIdentity, itemId: string, version: string | null): Promise<ItemImageBytes | null> {
  return withReadOnlyAppDb(identity, async (client) => {
    const result = await client.query<{ image_bytes: Buffer; sha256: string }>(
      'SELECT image_bytes,sha256 FROM catalog.read_item_image_thumbnail($1,$2)',
      [itemId, version],
    );
    const row = result.rows[0];
    return row ? { contentType: 'image/webp', bytes: row.image_bytes, sha256: row.sha256 } : null;
  });
}

export interface ItemPriceSourceState {
  cutoffAt: string | null;
  lastReadAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  lastRevision: number | null;
  lastCounts: Record<string, unknown> | null;
}

export async function getItemPriceSourceState(identity: DbIdentity): Promise<ItemPriceSourceState> {
  const raw = await callReadRpc<Record<string, unknown>>(identity, 'catalog.read_item_price_source_state', []);
  return {
    cutoffAt: typeof raw?.cutoffAt === 'string' ? raw.cutoffAt : null,
    lastReadAt: typeof raw?.lastReadAt === 'string' ? raw.lastReadAt : null,
    lastStatus: typeof raw?.lastStatus === 'string' ? raw.lastStatus : null,
    lastError: typeof raw?.lastError === 'string' ? raw.lastError : null,
    lastRevision: typeof raw?.lastRevision === 'number' ? raw.lastRevision : null,
    lastCounts: raw?.lastCounts && typeof raw.lastCounts === 'object' ? raw.lastCounts as Record<string, unknown> : null,
  };
}
