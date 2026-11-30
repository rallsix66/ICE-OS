import { describe, expect, it } from 'vitest';
import { buildInventorySnapshotCompare } from './compare';

function side(batchId: string, observationAt: string, rows: Array<{ sku?: string; unit?: string | null; onHand?: number | null; available?: number | null }>) {
  const normalized = rows.map((row, index) => ({
    externalSku: row.sku ?? '6974674957332',
    unit: row.unit === undefined ? '个' : row.unit,
    onHand: row.onHand === undefined ? 100 : row.onHand,
    warehouseAvailable: row.available === undefined ? 90 : row.available,
    orderLocked: 1,
    itemRevision: 2,
    excelRow: index + 1,
    status: 'adopted',
  }));
  const units = [...new Map(normalized.map((row) => [row.unit, row])).keys()].map((unit) => {
    const group = normalized.filter((row) => row.unit === unit);
    return {
      unit,
      rowCount: group.length,
      onHand: group.some((row) => row.onHand === null) ? null : group.reduce((sum, row) => sum + (row.onHand ?? 0), 0),
      available: group.some((row) => row.warehouseAvailable === null) ? null : group.reduce((sum, row) => sum + (row.warehouseAvailable ?? 0), 0),
      onHandMissing: group.filter((row) => row.onHand === null).length,
      availableMissing: group.filter((row) => row.warehouseAvailable === null).length,
    };
  });
  return {
    batchId,
    observationAt,
    publishedAt: observationAt,
    seen: normalized.length > 0,
    rows: normalized,
    units,
    skuCount: new Set(normalized.map((row) => row.externalSku)).size,
  };
}

function raw(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    status: 'ok',
    code: 'WM0094',
    item: { itemId: 'item-1', iceCode: 'WM0094', nameCn: 'ICE 特供版' },
    warehouse: { warehouseId: 'wh-1', warehouseName: '龙仔厝', market: null },
    a: side('batch-a', '2026-11-12T15:22:22+08:00', [{ onHand: 140177, available: 139296 }]),
    b: side('batch-b', '2026-11-12T16:22:18+08:00', [{ onHand: 139887, available: 139164 }]),
    crossAttribution: [],
    ...overrides,
  };
}

describe('buildInventorySnapshotCompare', () => {
  it('同单位、同归属时给出 B−A 的实物与可售差额', () => {
    const result = buildInventorySnapshotCompare(raw());
    expect(result.state).toBe('ok');
    expect(result.diff).toEqual({ onHand: -290, available: -132 });
    expect(result.unit).toBe('个');
    expect(result.reasons).toEqual([]);
  });

  it('一侧未见时保留另一侧原数，不补 0 也不相减', () => {
    const result = buildInventorySnapshotCompare(raw({
      b: side('batch-b', '2026-11-12T16:22:18+08:00', []),
    }));
    expect(result.state).toBe('missing');
    expect(result.diff).toBeNull();
    expect(result.reasons).toContain('B 批未见该 ICE 货号的归属行');
    expect(result.a?.units[0]?.onHand).toBe(140177);
  });

  it('来源 SKU 在另一批归到别的商品时标归属改变', () => {
    const result = buildInventorySnapshotCompare(raw({
      crossAttribution: [{ side: 'b', externalSku: '6974674957332', itemId: 'item-2', iceCode: 'LS101274', nameCn: '普通版' }],
    }));
    expect(result.state).toBe('attribution_changed');
    expect(result.diff).toBeNull();
    expect(result.reasons.some((reason) => reason.includes('归到了 LS101274'))).toBe(true);
  });

  it('单位不一致时保留两侧原数并说明', () => {
    const result = buildInventorySnapshotCompare(raw({
      b: side('batch-b', '2026-11-12T16:22:18+08:00', [{ unit: '箱', onHand: 139887, available: 139164 }]),
    }));
    expect(result.state).toBe('unit_mismatch');
    expect(result.diff).toBeNull();
    expect(result.reasons[0]).toContain('单位不一致');
  });

  it('同仓同款多个 SKU 沿用待核口径，不合并差额', () => {
    const result = buildInventorySnapshotCompare(raw({
      a: side('batch-a', '2026-11-12T15:22:22+08:00', [
        { sku: 'SKU-1', onHand: 100, available: 90 },
        { sku: 'SKU-2', onHand: 20, available: 18 },
      ]),
    }));
    expect(result.state).toBe('multiple_sku');
    expect(result.diff).toBeNull();
    expect(result.reasons[0]).toContain('多个来源 SKU');
  });

  it('数量缺失时不把 null 当 0 相减', () => {
    const result = buildInventorySnapshotCompare(raw({
      b: side('batch-b', '2026-11-12T16:22:18+08:00', [{ onHand: null, available: 139164 }]),
    }));
    expect(result.state).toBe('quantity_missing');
    expect(result.diff).toBeNull();
  });

  it('批次不存在时返回可读原因', () => {
    const result = buildInventorySnapshotCompare({
      ok: false, status: 'batch_not_found', which: 'b', code: 'WM0094',
      warehouse: { warehouseId: 'wh-1', warehouseName: '龙仔厝', market: null },
    });
    expect(result.ok).toBe(false);
    expect(result.state).toBe('unavailable');
    expect(result.reasons[0]).toContain('B 批次');
  });
});
