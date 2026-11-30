import type {
  InventorySnapshotCompareAttributionDto,
  InventorySnapshotCompareDto,
  InventorySnapshotCompareRowDto,
  InventorySnapshotCompareSideDto,
  InventorySnapshotCompareState,
  InventorySnapshotCompareStatus,
  InventorySnapshotCompareUnitDto,
} from './types';

/**
 * 历史快照 › 两次批次对比的纯投影（048 RPC 返回 → 页面 DTO）。
 *
 * 服务端只给事实：两侧批次、历史归属行、按单位原数、跨批归属变化；
 * 这里只做解释，不做“缺了就当 0”或“单位不同也相减”：
 * - 一侧未见 / 跨批归属改变 / 单位不一致 / 同仓同款多 SKU / 数量缺失 → 保留原数并逐条说明；
 * - 只有两侧都可见、同一单位、数量完整且没有待核原因时才给差额。
 */

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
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

function normalizeRow(raw: unknown): InventorySnapshotCompareRowDto | null {
  const row = record(raw);
  const externalSku = text(row.externalSku);
  if (!externalSku) return null;
  return {
    externalSku,
    unit: textOrNull(row.unit),
    onHand: integerOrNull(row.onHand),
    warehouseAvailable: integerOrNull(row.warehouseAvailable),
    orderLocked: integerOrNull(row.orderLocked),
    itemRevision: integerOrNull(row.itemRevision),
    excelRow: integerOrNull(row.excelRow),
    status: text(row.status),
  };
}

function normalizeUnit(raw: unknown): InventorySnapshotCompareUnitDto | null {
  const row = record(raw);
  if (!('unit' in row) && !('rowCount' in row)) return null;
  return {
    unit: textOrNull(row.unit),
    rowCount: integerOrNull(row.rowCount) ?? 0,
    onHand: integerOrNull(row.onHand),
    available: integerOrNull(row.available),
    onHandMissing: integerOrNull(row.onHandMissing) ?? 0,
    availableMissing: integerOrNull(row.availableMissing) ?? 0,
  };
}

function normalizeSide(raw: unknown): InventorySnapshotCompareSideDto | null {
  const row = record(raw);
  const batchId = text(row.batchId);
  if (!batchId) return null;
  const rows = array(row.rows).map(normalizeRow).filter((entry): entry is InventorySnapshotCompareRowDto => entry !== null);
  const units = array(row.units).map(normalizeUnit).filter((entry): entry is InventorySnapshotCompareUnitDto => entry !== null);
  return {
    batchId,
    observationAt: text(row.observationAt),
    publishedAt: text(row.publishedAt),
    seen: row.seen === true,
    rows,
    units,
    skuCount: integerOrNull(row.skuCount) ?? rows.length,
  };
}

function normalizeAttribution(raw: unknown): InventorySnapshotCompareAttributionDto | null {
  const row = record(raw);
  const externalSku = text(row.externalSku);
  const side = row.side === 'a' || row.side === 'b' ? row.side : null;
  if (!externalSku || side === null) return null;
  return {
    side,
    externalSku,
    itemId: textOrNull(row.itemId),
    iceCode: textOrNull(row.iceCode),
    nameCn: textOrNull(row.nameCn),
  };
}

function unitsOf(side: InventorySnapshotCompareSideDto): Array<string | null> {
  return [...new Set(side.rows.map((row) => row.unit))];
}

function unitText(value: string | null): string {
  return value ?? '单位未提供';
}

function uniqueUnit(side: InventorySnapshotCompareSideDto): string | null | undefined {
  const units = unitsOf(side);
  return units.length === 1 ? units[0] : undefined;
}

function sameUnit(a: InventorySnapshotCompareSideDto, b: InventorySnapshotCompareSideDto): string | null {
  const aUnit = uniqueUnit(a);
  const bUnit = uniqueUnit(b);
  if (aUnit === undefined || bUnit === undefined || aUnit === null || bUnit === null) return null;
  return aUnit === bUnit ? aUnit : null;
}

function explainAttribution(entry: InventorySnapshotCompareAttributionDto): string {
  const target = [entry.iceCode, entry.nameCn].filter(Boolean).join(' · ') || '另一个商品';
  return `来源 SKU ${entry.externalSku} 在 ${entry.side.toUpperCase()} 批归到了 ${target}`;
}

export function buildInventorySnapshotCompare(raw: unknown): InventorySnapshotCompareDto {
  const root = record(raw);
  const status = (['ok', 'no_account', 'code_not_found', 'batch_not_found'] as const)
    .includes(root.status as InventorySnapshotCompareStatus)
    ? root.status as InventorySnapshotCompareStatus
    : 'batch_not_found';
  const code = text(root.code);
  const a = normalizeSide(root.a);
  const b = normalizeSide(root.b);
  const warehouseRaw = record(root.warehouse);
  const itemRaw = record(root.item);
  const itemId = text(itemRaw.itemId);
  const warehouseId = text(warehouseRaw.warehouseId);
  const warehouse = warehouseId
    ? {
      warehouseId,
      warehouseName: text(warehouseRaw.warehouseName),
      market: textOrNull(warehouseRaw.market),
    }
    : null;
  const crossAttribution = array(root.crossAttribution)
    .map(normalizeAttribution)
    .filter((entry): entry is InventorySnapshotCompareAttributionDto => entry !== null);

  const base: InventorySnapshotCompareDto = {
    ok: root.ok === true,
    status,
    which: root.which === 'a' || root.which === 'b' ? root.which : null,
    code,
    item: itemId ? { itemId, iceCode: text(itemRaw.iceCode) || code, nameCn: textOrNull(itemRaw.nameCn) } : null,
    warehouse,
    a,
    b,
    crossAttribution,
    state: 'unavailable',
    reasons: [],
    unit: null,
    diff: null,
  };
  if (!base.ok || !a || !b) {
    if (status === 'code_not_found') base.reasons.push(`商品库里没有 ICE 货号「${code || '未填写'}」`);
    else if (status === 'batch_not_found') base.reasons.push(`所选${base.which === 'b' ? ' B ' : ' A '}批次不属于这个仓库或已不存在`);
    else if (status === 'no_account') base.reasons.push('还没有绑定来源账号，读不到已发布批次');
    return base;
  }

  const reasons: string[] = [];
  if (!a.seen) reasons.push('A 批未见该 ICE 货号的归属行');
  if (!b.seen) reasons.push('B 批未见该 ICE 货号的归属行');
  for (const entry of crossAttribution) reasons.push(explainAttribution(entry));

  const aUnits = unitsOf(a);
  const bUnits = unitsOf(b);
  const unitConflict = aUnits.length > 1 || bUnits.length > 1
    || aUnits.includes(null) || bUnits.includes(null)
    || (aUnits.length === 1 && bUnits.length === 1 && aUnits[0] !== bUnits[0]);
  if (unitConflict) {
    reasons.push(`单位不一致或未提供（A：${aUnits.map(unitText).join(' / ') || '无'}；B：${bUnits.map(unitText).join(' / ') || '无'}）`);
  }

  const multipleSku = a.skuCount > 1 || b.skuCount > 1;
  if (multipleSku) {
    reasons.push(`同仓同款多个来源 SKU（A ${a.skuCount} 个 / B ${b.skuCount} 个），沿用待核口径，不合并差额`);
  }

  const quantityMissing = [...a.units, ...b.units]
    .some((unit) => unit.onHand === null || unit.available === null || unit.onHandMissing > 0 || unit.availableMissing > 0);
  if (quantityMissing) reasons.push('至少一侧的数量缺失，不能直接相减');

  let state: InventorySnapshotCompareState;
  if (!a.seen || !b.seen) state = 'missing';
  else if (crossAttribution.length > 0) state = 'attribution_changed';
  else if (unitConflict) state = 'unit_mismatch';
  else if (multipleSku) state = 'multiple_sku';
  else if (quantityMissing) state = 'quantity_missing';
  else state = 'ok';

  const unit = sameUnit(a, b);
  let diff: InventorySnapshotCompareDto['diff'] = null;
  if (state === 'ok' && unit !== null && a.units.length === 1 && b.units.length === 1) {
    const aUnit = a.units[0];
    const bUnit = b.units[0];
    if (aUnit.onHand !== null && bUnit.onHand !== null && aUnit.available !== null && bUnit.available !== null) {
      diff = { onHand: bUnit.onHand - aUnit.onHand, available: bUnit.available - aUnit.available };
    }
  }
  return { ...base, state, reasons, unit, diff };
}
