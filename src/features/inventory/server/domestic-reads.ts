import 'server-only';

import { requireActiveAuth } from '@/lib/auth';
import { withReadOnlyAppDb, type DbIdentity } from '@/lib/database/app-db';
import type { InventoryDomesticSnapshotDto } from '../types';
import {
  buildDomesticSnapshot,
  isDomesticSourceCached,
  loadDomesticSource,
  normalizeDomesticLinks,
  unavailableDomesticSnapshot,
} from '../domestic/snapshot';

async function callReadRpc<T>(identity: DbIdentity, functionSpec: string, params: unknown[]): Promise<T> {
  const placeholders = params.map((_, index) => `$${index + 1}`).join(', ');
  const sql = params.length > 0
    ? `SELECT ${functionSpec}(${placeholders}) AS result`
    : `SELECT ${functionSpec}() AS result`;
  return withReadOnlyAppDb(identity, async (client) => {
    const result = await client.query<{ result: T }>(sql, params);
    const rows = result.rows as Array<{ result: T }>;
    return rows[0]?.result as T;
  });
}

/** 把已知失败类别转成可直接显示的中文原因；不把 SQL/路径带回页面。 */
function domesticFailureReason(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return '国内冻结快照文件缺失，未读取数量';
    if (error.message.startsWith('DOMESTIC_SOURCE_SHA256_MISMATCH')) return '国内冻结快照文件哈希校验失败，未读取数量';
    if (error.message.startsWith('DOMESTIC_SOURCE_PATH_DENIED')) return '国内冻结快照路径不可用，未读取数量';
    if (error.message.startsWith('DOMESTIC_')) {
      return '国内冻结快照文件或关联记录格式与预期不符，未读取数量';
    }
    if (error.message === '未登录或账户已停用') return '未登录或账户已停用，未读取国内表格快照';
    if (error.message.startsWith('无权限')) return '当前账号无权限读取国内表格快照';
  }
  const pgCode = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : null;
  if (pgCode === '42501') return '当前账号无权限读取国内表格快照';
  return '国内表格快照读取失败（文件或数据库关联读取异常）';
}

export async function getInventoryDomesticSnapshot(identity: DbIdentity, itemId?: string): Promise<InventoryDomesticSnapshotDto> {
  try {
    const actor = await requireActiveAuth();
    if (actor.id !== identity.profileUserId) return unavailableDomesticSnapshot('当前登录身份与读取身份不一致，未读取国内表格快照');
    return await getInventoryDomesticSnapshotForIdentity(identity, itemId);
  } catch (error) {
    return unavailableDomesticSnapshot(domesticFailureReason(error));
  }
}

export async function getInventoryDomesticSnapshotForItem(identity: DbIdentity, itemId: string): Promise<InventoryDomesticSnapshotDto> {
  return getInventoryDomesticSnapshot(identity, itemId);
}

/** 优先读取最新导入批次。数据库尚无批次时，回退到已校验的冻结表格及其商品关联。 */
export async function getInventoryDomesticSnapshotForIdentity(identity: DbIdentity, itemId?: string): Promise<InventoryDomesticSnapshotDto> {
  const imported = await callReadRpc<DomesticImportBatch | null>(
    identity, itemId ? 'catalog.read_scm_domestic_snapshot_item' : 'catalog.read_scm_domestic_snapshot', [itemId ?? null],
  );
  if (imported) {
    const fileDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date(imported.createdAt));
    const rows: InventoryDomesticSnapshotDto['rows'] = imported.rows.map((row) => ({
      source: 'domestic',
      legacyCandidateId: row.itemId,
      itemId: row.itemId,
      iceCode: row.iceCode,
      itemNameCn: row.nameCn,
      externalSku: row.sku,
      sourceName: null,
      actualQty: row.actual,
      availableQty: row.available,
      cloudAvailableText: null,
      rawActualText: row.actual === null ? null : String(row.actual),
      rawAvailableText: row.available === null ? null : String(row.available),
      unit: null,
      warehouseLabel: '国内库存（聚水潭）',
      sheet: null,
      excelRow: row.line,
      fileDate,
      fileName: imported.fileName,
      importedAt: imported.createdAt,
      frozenFileSha256: imported.fileSha256,
      reviewState: 'manual_selected',
      quantityState: row.actual === null ? 'missing' : 'ok',
      note: null,
    }));
    return {
      available: true,
      reason: null,
      releaseKey: imported.id,
      sourceRecordsSha256: imported.fileSha256,
      recordCount: rows.length,
      selectedCount: rows.length,
      linkedSelectedCount: rows.length,
      linkedItemCount: rows.length,
      unlinkedSelectedCount: 0,
      fileDates: [{ fileDate, fileName: imported.fileName, frozenFileSha256: imported.fileSha256, recordCount: rows.length }],
      rows,
      cached: false,
    };
  }
  const rawLinks = await callReadRpc<unknown>(identity, 'catalog.read_inventory_domestic_links', []);
  const cached = isDomesticSourceCached();
  const source = await loadDomesticSource();
  const links = normalizeDomesticLinks(rawLinks);
  const itemLinks = itemId ? links.filter((link) => link.itemId === itemId) : links;
  const candidates = itemId ? new Set(itemLinks.map((link) => link.legacyCandidateId)) : null;
  return buildDomesticSnapshot({
    records: candidates ? source.records.filter((record) => candidates.has(record.legacyCandidateId)) : source.records,
    links: itemLinks,
    sourceRecordsSha256: source.sourceRecordsSha256,
    cached,
  });
}

export interface DomesticBatchSummary {
  id: string;
  fileName: string;
  createdAt: string;
}

export interface DomesticImportBatch extends DomesticBatchSummary {
  fileSha256: string;
  rows: {
    itemId: string;
    sku: string;
    iceCode: string;
    nameCn: string | null;
    line: number;
    actual: number | null;
    available: number | null;
  }[];
}

export async function readDomesticHistory(identity: DbIdentity, batchId: string | null, compareId: string | null) {
  const batches = await callReadRpc<DomesticBatchSummary[]>(identity, 'catalog.read_scm_domestic_batches', []);
  const selected = batchId ?? batches[0]?.id;
  const [batch, compare] = await Promise.all([
    selected ? callReadRpc<DomesticImportBatch | null>(identity, 'catalog.read_scm_domestic_snapshot', [selected]) : null,
    compareId ? callReadRpc<DomesticImportBatch | null>(identity, 'catalog.read_scm_domestic_snapshot', [compareId]) : null,
  ]);
  return { batches, batch, compare, selectionMissing: Boolean((selected && !batch) || (compareId && !compare)) };
}

export interface DomesticInventoryAlert {
  id: string;
  iceCode: string;
  nameCn: string | null;
  createdAt: string;
  previous: number;
  current: number;
  delta: number;
  isRead: boolean;
  reconciled: boolean;
  orders: { id: string; orderNo: string; remaining: number }[] | null;
}

export async function readDomesticAlerts(identity: DbIdentity) {
  return callReadRpc<DomesticInventoryAlert[]>(identity, 'catalog.read_scm_domestic_alerts', []);
}
