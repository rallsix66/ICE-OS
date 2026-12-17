import { describe, expect, it } from 'vitest';
import { mergeProductSummary, mergeWarehouseRowsPage } from './dual-view';
import { confirmedWarehouseMarkets, parseInventorySearchParams } from './model';
import type { InventoryDomesticSnapshotDto, InventoryWarehouseRowDto, InventoryWarehouseRowsDto } from './types';

const overseasRows = ['O1', 'O2', 'O3'].map((externalSku): InventoryWarehouseRowDto => ({
  source: 'bigseller', rowKey: externalSku, externalSku, warehouseId: 'overseas',
  warehouseExternalId: 'overseas', warehouseName: 'Overseas', market: 'TH',
  status: 'adopted', itemId: externalSku, iceCode: externalSku, itemName: externalSku,
  sourceName: null, gtin: null, unit: null, onHand: 1, orderLocked: null,
  warehouseAvailable: null, activityReserved: null, inTransit: null, observationAt: null,
  batchId: null, excelRow: null, mappingStatus: null, itemRevision: null, rawOnHand: null, note: null,
}));

const domestic: InventoryDomesticSnapshotDto = {
  available: true, reason: null, releaseKey: 'fixture', sourceRecordsSha256: 'fixture',
  recordCount: 3, selectedCount: 3, linkedSelectedCount: 2, linkedItemCount: 2,
  unlinkedSelectedCount: 1, fileDates: [], cached: false,
  rows: ['D3', 'D2', 'D1'].map((externalSku) => ({
    source: 'domestic', legacyCandidateId: externalSku, externalSku, sourceName: externalSku,
    itemId: externalSku === 'D3' ? null : externalSku, iceCode: null, itemNameCn: externalSku,
    actualQty: 1, availableQty: null, cloudAvailableText: null, rawActualText: '1', rawAvailableText: null,
    unit: null, warehouseLabel: 'Domestic', sheet: null, excelRow: null,
    fileDate: '2026-12-15', fileName: 'fixture', frozenFileSha256: 'fixture',
    reviewState: 'manual_selected', quantityState: 'ok',
  })),
};

describe('mixed-source inventory pages', () => {
  it.each([
    { requested: 1, offset: 0, current: 1, paged: true, expected: ['O1', 'O2'] },
    { requested: 2, offset: 2, current: 2, paged: true, expected: ['O3', 'D1'] },
    { requested: 3, offset: 2, current: 3, paged: true, expected: ['D2', 'D3'] },
    { requested: 99, offset: 2, current: 3, paged: true, expected: ['D2', 'D3'] },
    { requested: 2, offset: 0, current: 2, paged: false, expected: ['O3', 'D1'] },
  ])('returns $expected for requested page $requested with database pagination $paged', ({ requested, offset, current, paged, expected }) => {
    const overseas: InventoryWarehouseRowsDto = {
      paged, offset, total: 3, limit: 2,
      rows: paged ? overseasRows.slice(offset, offset + 2) : overseasRows,
      scope: { warehouseCount: 1, lastAllSuccessAt: null },
      warehouses: [], marketOptions: [], counts: { adopted: 3, unmapped: 0, pendingAdoption: 0, inactive: 0 },
    };
    const page = mergeWarehouseRowsPage({
      query: { ...parseInventorySearchParams(new URLSearchParams()), page: requested, limit: 2 },
      overseas,
      domestic,
    });

    expect(page.page).toBe(current);
    expect(page.total).toBe(6);
    expect(page.counts).toMatchObject({ adopted: 3, domesticAdopted: 2, domesticUnmapped: 1 });
    expect(page.rows.map((row) => row.externalSku)).toEqual(expected);
  });
});

it('keeps visible market columns when overseas quantities have no observations', () => {
  const query = parseInventorySearchParams(new URLSearchParams('view=product'));
  const result = mergeProductSummary({ query, summary: null, domestic, visibleMarkets: ['TH', 'VN'] });
  expect(result.marketColumns.map(column => column.market)).toEqual(['TH', 'VN']);
  expect(result.rows.every(row => row.marketCells.length === 0)).toBe(true);
  const domesticOnly = mergeProductSummary({
    query: { ...query, source: 'domestic' }, summary: null, domestic, visibleMarkets: ['TH', 'VN'],
  });
  expect(domesticOnly.marketColumns).toEqual([]);
});

it('does not add empty market columns for excluded warehouses', () => {
  const query = parseInventorySearchParams(new URLSearchParams('view=product'));
  const visibleMarkets = confirmedWarehouseMarkets([
    { status: 'confirmed', market: 'TH' },
    { status: 'excluded', market: 'VN' },
  ]);
  expect(mergeProductSummary({ query, summary: null, domestic, visibleMarkets })
    .marketColumns.map(column => column.market)).toEqual(['TH']);
});
