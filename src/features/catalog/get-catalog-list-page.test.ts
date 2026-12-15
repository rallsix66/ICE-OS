import { beforeEach, describe, expect, it, vi } from 'vitest';

const listMock = vi.fn();
const choiceCountsMock = vi.fn();
const bsNotCreatedMock = vi.fn();
const sourceSearchTokensMock = vi.fn();
const baselineAmountsMapMock = vi.fn();
const inventoryCatalogSourcesMock = vi.fn();
const requireAdminMock = vi.fn();
const imageVersionsMock = vi.fn();

vi.mock('./authorization', () => ({
  requireCatalogAdmin: (...args: unknown[]) => requireAdminMock(...args),
}));
vi.mock('./price-source/reads', () => ({
  getCatalogListImageVersions: (...args: unknown[]) => imageVersionsMock(...args),
}));

vi.mock('./repository', () => ({
  catalogRepository: {
    listItemFacts: (...args: unknown[]) => listMock(...args),
    listChoiceCounts: (...args: unknown[]) => choiceCountsMock(...args),
    bsNotCreatedItemIds: (...args: unknown[]) => bsNotCreatedMock(...args),
    sourceSearchTokensByItem: (...args: unknown[]) => sourceSearchTokensMock(...args),
    baselineAmountsMap: (...args: unknown[]) => baselineAmountsMapMock(...args),
    inventoryCatalogSources: (...args: unknown[]) => inventoryCatalogSourcesMock(...args),
  },
  intentHash: () => 'intent',
}));

const item = {
  itemId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  iceCode: 'WM0026',
  nameCn: 'ICE LERSKIN双色泥膜',
  fields: {},
  barcodeRefs: [],
  humanChoices: { bigseller: 0, jushuitan: 0 },
  newProductConfirmed: false,
  specification: { state: 'not_read', raw: null, reason: '', evidenceRef: '' },
};

function rawSource() {
  return {
    scope: { id: 'scope', version: 1, warehouseCount: 1, empty: false, lastAllSuccessAt: '2026-10-26T13:11:31.916Z' },
    warehouses: [{ warehouseId: 'wh', externalId: '56519', name: '菲律宾-新创启辰自建仓', market: 'PH', status: 'confirmed' }],
    readStates: [{ warehouseId: 'wh', lastSuccessAt: '2026-10-26T13:11:31.916Z', lastPublishAt: null, lastObservationAt: '2026-10-26T13:11:31.916Z', latestRunStatus: 'success', failed: false, stale: false, lastErrorCode: null }],
    effectiveRows: [
      { itemId: item.itemId, warehouseId: 'wh', warehouseExternalId: '56519', warehouseName: '菲律宾-新创启辰自建仓', market: 'PH', externalSku: 'ICEWM0026', unit: '个', onHand: 4, orderLocked: 0, warehouseAvailable: 4, activityReserved: 0, inTransit: 0, gtin: null, observedAt: '2026-10-26T13:11:31.916Z', batchId: 'b', excelRow: 446, itemRevision: 1, mappingId: 'm', verification: false, unitConfirmed: true },
    ],
    mappings: [{ itemId: item.itemId, warehouseId: 'wh', externalSku: 'ICEWM0026', unit: '个', version: 1, verification: false, unitConfirmed: true }],
    candidates: [],
    latestRun: { runId: 'run', exportFinishedAt: '2026-10-26T13:11:31.916Z' },
    sourceRows: [{ warehouseExternalId: '56519', externalSku: 'ICEWM0026', excelRow: 446, productName: 'x', onHand: 4 }],
  };
}

describe('getCatalogListPage (unified inventory source)', () => {
  beforeEach(() => {
    vi.resetModules();
    listMock.mockReset().mockResolvedValue([item]);
    choiceCountsMock.mockReset().mockResolvedValue(new Map());
    bsNotCreatedMock.mockReset().mockResolvedValue(new Set());
    sourceSearchTokensMock.mockReset().mockResolvedValue(new Map());
    baselineAmountsMapMock.mockReset().mockResolvedValue(new Map());
    inventoryCatalogSourcesMock.mockReset();
    imageVersionsMock.mockReset().mockResolvedValue(new Map());
    requireAdminMock.mockReset().mockImplementation(async (scope?: string) => (scope === 'amount:read' ? {} : { userId: 'admin' }));
  });

  it('keeps the main failure when parallel auxiliary reads also reject', async () => {
    listMock.mockRejectedValue({ code: '42501' });
    for (const read of [sourceSearchTokensMock, bsNotCreatedMock, baselineAmountsMapMock, inventoryCatalogSourcesMock]) {
      read.mockRejectedValue(new Error('unavailable'));
    }
    const { getCatalogListPage } = await import('./service');
    const page = await getCatalogListPage({ q: 'sku', warehouse: 'all', page: 1, sort: null });
    expect(page).toMatchObject({ itemsLoadFailed: true, payload: null, itemsLoadError: expect.stringContaining('权限') });
    expect(sourceSearchTokensMock).toHaveBeenCalledOnce();
    expect(inventoryCatalogSourcesMock).toHaveBeenCalledOnce();
  });

  it('reads the inventory module and keeps the main item list', async () => {
    inventoryCatalogSourcesMock.mockResolvedValue(rawSource());
    imageVersionsMock.mockResolvedValue(new Map([[item.itemId, '1795734276.123456']]));
    const { getCatalogListPage } = await import('./service');
    const page = await getCatalogListPage();
    expect(page.itemsLoadFailed).toBe(false);
    expect(page.itemCount).toBe(1);
    expect(page.displayStatus).toBe('loaded');
    expect(page.payload?.warehouseOptions).toEqual(['菲律宾-新创启辰自建仓']);
    expect(listMock).toHaveBeenCalledWith({ userId: 'admin' }, { baselinePublishedOnly: true });
    expect(page.payload?.rows[0].inventory.knownSubtotal).toBe('4');
    expect(page.payload?.imageVersions).toEqual({ [item.itemId]: '1795734276.123456' });
    expect(imageVersionsMock).toHaveBeenCalledExactlyOnceWith({ userId: 'admin' }, [item.itemId]);
  });

  it('shows not_imported without falling back to the old BS sample when the inventory read model is missing', async () => {
    inventoryCatalogSourcesMock.mockRejectedValue(Object.assign(new Error('missing'), { code: '42883' }));
    const { getCatalogListPage } = await import('./service');
    const page = await getCatalogListPage();
    expect(page.displayStatus).toBe('not_imported');
    expect(page.payload?.rows).toHaveLength(1);
    expect(page.payload?.rows[0].inventory.hasCurrentData).toBe(false);
  });

  it('classifies forbidden without inventing 0 inventory', async () => {
    inventoryCatalogSourcesMock.mockRejectedValue(Object.assign(new Error('denied'), { code: '42501' }));
    const { getCatalogListPage } = await import('./service');
    const page = await getCatalogListPage();
    expect(page.displayStatus).toBe('forbidden');
    expect(page.payload?.rows[0].inventory.hasCurrentData).toBe(false);
  });

  it('classifies an unexpected read failure as read_failed', async () => {
    inventoryCatalogSourcesMock.mockRejectedValue(Object.assign(new Error('boom'), { code: 'XX000' }));
    const { getCatalogListPage } = await import('./service');
    const page = await getCatalogListPage();
    expect(page.displayStatus).toBe('read_failed');
    expect(page.payload?.rows[0].inventory.hasCurrentData).toBe(false);
  });

  it('keeps main items when auxiliary source-token read fails', async () => {
    sourceSearchTokensMock.mockRejectedValue(new Error('aux fail'));
    inventoryCatalogSourcesMock.mockResolvedValue(rawSource());
    const { getCatalogListPage } = await import('./service');
    const page = await getCatalogListPage({ q: '双色泥膜', warehouse: 'all', page: 1, sort: null });
    expect(page.itemsLoadFailed).toBe(false);
    expect(page.payload?.rows).toHaveLength(1);
    expect(page.auxiliaryErrors?.length).toBeGreaterThan(0);
  });

  it('keeps main items with no images when the image index read fails', async () => {
    inventoryCatalogSourcesMock.mockResolvedValue(rawSource());
    imageVersionsMock.mockRejectedValue(new Error('image index unavailable'));
    const { getCatalogListPage } = await import('./service');
    const page = await getCatalogListPage();
    expect(page.itemsLoadFailed).toBe(false);
    expect(page.payload?.rows).toHaveLength(1);
    expect(page.payload?.imageVersions).toEqual({});
    expect(page.auxiliaryErrors).toContain('商品图片读取失败；主资料仍可用。');
  });

  it('sorts the full result before paging, then reads images for only the returned rows', async () => {
    const items = Array.from({ length: 1_002 }, (_, index) => ({
      ...item,
      itemId: `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, '0')}`,
      nameCn: `商品${String(index).padStart(4, '0')}`,
    }));
    listMock.mockResolvedValue(items);
    inventoryCatalogSourcesMock.mockResolvedValue(rawSource());
    const { getCatalogListPage } = await import('./service');
    const query = { q: '', warehouse: 'all', sort: { key: 'identity', dir: 'desc' as const } };
    const first = await getCatalogListPage({ ...query, page: 1 });
    expect(first).toMatchObject({ itemCount: 1_002, filteredCount: 1_002, page: 1, pageCount: 51 });
    expect(first.payload?.rows.map(({ itemId }) => itemId)).toEqual(items.slice(-20).reverse().map(({ itemId }) => itemId));
    expect(first.payload).not.toHaveProperty('coverage');
    expect(JSON.stringify(first.payload)).not.toContain(items[0].itemId);
    expect(imageVersionsMock).toHaveBeenNthCalledWith(1, { userId: 'admin' }, items.slice(-20).reverse().map(({ itemId }) => itemId));

    const page = await getCatalogListPage({ ...query, page: 80 });
    expect(page).toMatchObject({ itemCount: 1_002, filteredCount: 1_002, page: 51, pageCount: 51 });
    expect(page.payload?.rows.map(({ itemId }) => itemId)).toEqual([items[1].itemId, items[0].itemId]);
    expect(imageVersionsMock).toHaveBeenNthCalledWith(2, { userId: 'admin' }, [items[1].itemId, items[0].itemId]);
    expect(sourceSearchTokensMock).not.toHaveBeenCalled();
  });

  it('searches source SKUs outside the first page without serializing the index', async () => {
    const items = Array.from({ length: 22 }, (_, index) => ({
      ...item,
      itemId: `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, '0')}`,
    }));
    listMock.mockResolvedValue(items);
    sourceSearchTokensMock.mockResolvedValue(new Map([[items[21].itemId, ['LEGACY-SKU-21']]]));
    choiceCountsMock.mockResolvedValue(new Map([[items[21].itemId, { bigseller: 3, jushuitan: 1 }]]));
    inventoryCatalogSourcesMock.mockResolvedValue(rawSource());
    const { getCatalogListPage } = await import('./service');
    const page = await getCatalogListPage({ q: 'legacy-sku-21', warehouse: 'all', page: 2, sort: null });
    expect(page).toMatchObject({ itemCount: 22, filteredCount: 1, page: 1, pageCount: 1 });
    expect(page.payload?.rows.map(({ itemId }) => itemId)).toEqual([items[21].itemId]);
    expect(page.payload?.rows[0].humanChoices).toEqual({ bigseller: 3, jushuitan: 1 });
    expect(choiceCountsMock).toHaveBeenCalledExactlyOnceWith({ userId: 'admin' }, [items[21].itemId]);
    expect(JSON.stringify(page.payload)).not.toContain('LEGACY-SKU-21');
  });

  it('reports a failed choice-count read as a main-data failure', async () => {
    choiceCountsMock.mockRejectedValue(Object.assign(new Error('forbidden'), { code: '42501' }));
    inventoryCatalogSourcesMock.mockResolvedValue(rawSource());
    const { getCatalogListPage } = await import('./service');
    const page = await getCatalogListPage();
    expect(page).toMatchObject({ itemsLoadFailed: true, payload: null, itemsLoadError: expect.stringContaining('权限') });
  });

  it('keeps the catalog-wide observation time even when no search result has inventory', async () => {
    const target = { ...item, itemId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', iceCode: 'NO-STOCK' };
    listMock.mockResolvedValue([item, target]);
    const raw = rawSource();
    inventoryCatalogSourcesMock.mockResolvedValue(raw);
    const display = await import('./local-display/service');
    const buildRow = vi.spyOn(display, 'buildCatalogDisplayRow');
    try {
      const { getCatalogListPage } = await import('./service');
      const page = await getCatalogListPage({ q: 'no-stock', warehouse: 'all', page: 1, sort: null });
      expect(buildRow.mock.calls.map(([product]) => product.itemId)).toEqual([target.itemId]);
      expect(page.payload?.rows[0].inventory.hasCurrentData).toBe(false);
      expect(page.payload?.observationAt).toBe(raw.effectiveRows[0].observedAt);
    } finally {
      buildRow.mockRestore();
    }
  });

  it('sorts warehouse coverage and authorized prices across pages and never reads denied prices', async () => {
    const items = Array.from({ length: 22 }, (_, index) => ({
      ...item, itemId: `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, '0')}`,
    }));
    listMock.mockResolvedValue(items);
    const raw = rawSource();
    raw.effectiveRows[0].itemId = items[21].itemId;
    raw.mappings[0].itemId = items[21].itemId;
    inventoryCatalogSourcesMock.mockResolvedValue(raw);
    baselineAmountsMapMock.mockResolvedValue(new Map([[items[20].itemId, {
      cost: { state: 'observed', meaning: 'value', raw: '8.90' }, sourceRow: 21,
    }]]));
    const { getCatalogListPage } = await import('./service');
    const query = { q: '', page: 1, warehouse: raw.warehouses[0].name };
    const stock = await getCatalogListPage({ ...query, sort: { key: 'stock', dir: 'desc' } });
    expect(stock.payload?.rows[0].itemId).toBe(items[21].itemId);
    const price = await getCatalogListPage({ ...query, sort: { key: 'price', dir: 'desc' } });
    expect(price.payload?.rows[0].itemId).toBe(items[20].itemId);
    baselineAmountsMapMock.mockClear();
    requireAdminMock.mockImplementation(async (scope?: string) => {
      if (scope === 'amount:read') throw new Error('denied');
      return { userId: 'admin' };
    });
    const denied = await getCatalogListPage({ ...query, sort: { key: 'price', dir: 'desc' } });
    expect(baselineAmountsMapMock).not.toHaveBeenCalled();
    expect(denied.payload?.rows.map((row) => row.itemId)).toEqual(items.slice(0, 20).map((row) => row.itemId));
    expect(denied.payload?.rows.every((row) => row.adoptedUnitCost === null)).toBe(true);
  });

  it('keeps products without inventory in a selected warehouse and returns that warehouse projection', async () => {
    const raw = rawSource();
    raw.scope.warehouseCount = 2;
    raw.warehouses.push({ warehouseId: 'wh2', externalId: '56520', name: '另一仓', market: 'PH', status: 'confirmed' });
    inventoryCatalogSourcesMock.mockResolvedValue(raw);
    const { getCatalogListPage } = await import('./service');
    const page = await getCatalogListPage({ q: '', warehouse: '另一仓', page: 1, sort: { key: 'stock', dir: 'desc' } });
    expect(page.filteredCount).toBe(1);
    expect(page.payload?.rows[0].inventory).toMatchObject({
      knownSubtotal: null, coveredWarehouseCount: 0, scopeWarehouseCount: 1, hasCurrentData: false,
    });
  });
});
