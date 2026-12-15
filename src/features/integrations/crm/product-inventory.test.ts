import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MyInventoryAccessDto } from '@/features/access/types';
import { getCrmProductInventory } from './product-inventory';

const mocks = vi.hoisted(() => ({ query: vi.fn(), domestic: vi.fn() }));
vi.mock('@/lib/database/app-db', () => ({
  withReadOnlyAppDb: (identity: { profileUserId: string }, read: (db: { query: typeof mocks.query }) => unknown) => {
    expect(identity.profileUserId).toBe('crm-member');
    return read({ query: mocks.query });
  },
}));
vi.mock('@/features/inventory/server/domestic-reads', () => ({
  getInventoryDomesticSnapshotForIdentity: mocks.domestic,
}));

const identity = { profileUserId: 'crm-member' };
const access: MyInventoryAccessDto = {
  signedIn: true, isAdmin: false, roleName: 'CRM', warehouseCount: 1, scopeEmpty: false, warehouses: [],
  canViewInventory: true, canViewAmount: true, canViewDomesticInventory: true, canViewDomesticInventoryValue: true,
  canSuggestInventoryMapping: false, canViewShipment: true, canViewShipmentValue: true, shipmentMarkets: ['越南'],
  canViewCatalog: true, canViewOperations: false, canViewSync: false, canViewProcurement: false, canViewDomesticDispatch: false,
};
const products = [
  { itemId: 'p1', iceCode: 'P01', nameCn: '商品一' },
  { itemId: 'p2', iceCode: 'P02', nameCn: '商品二' },
  { itemId: 'p3', iceCode: null, nameCn: '无库存商品' },
];
const observedAt = '2026-11-28T01:02:00Z';

// 只替换数据库和国内冻结文件，使用实际的读取 DTO、商品汇总与物流发货时选价逻辑。
function mockReads(overrides: Record<string, unknown> = {}) {
  const price = (raw: string) => ({ cost: { state: 'observed', meaning: 'value', raw, evidenceRef: 'fixture' } });
  const line = { productId: 'p1', shipmentId: 's1', remainingState: 'known', remainingQuantity: 2, dispatchedText: '2026-11-03' };
  const data: Record<string, unknown> = {
    read_member_catalog_items: { total: products.length, page: 1, rows: products },
    read_inventory_product_summary: { total: 2, rows: [
      { itemId: 'p1', overseasOnHand: 7, lastObservedAt: observedAt, unitGroups: [{ unit: '件', knownSubtotal: 7 }],
        coverage: { coveredWarehouses: 1, scopeWarehouses: 1 } },
      { itemId: 'p2', overseasOnHand: null, unitConflict: true, unitGroups: [{ unit: '箱' }, { unit: '件' }] },
    ] },
    read_member_item_amounts: { p1: price('2.3456') },
    read_member_domestic_item_amounts: { p1: price('3') },
    read_shipment_market_summary_v2: { latestReadAt: observedAt, items: [
      { ...line, itemId: 'one' },
      { ...line, itemId: 'two', dispatchedText: '2026-11-14', remainingQuantity: 3 },
      { ...line, itemId: 'three', manualConflict: true },
      { ...line, itemId: 'four', productId: 'p2', manualConflict: true },
    ] },
    read_item_price_context: { prices: [
      { itemId: 'p1', unitPrice: '1.11', effectiveAt: '2026-10-01T01:00:00Z', effectiveSource: 'explicit' },
      { itemId: 'p1', unitPrice: '2', effectiveAt: '2026-11-09T01:00:00Z', effectiveSource: 'explicit' },
    ] },
    ...overrides,
  };
  mocks.query.mockImplementation(async (sql: string, args: unknown[]) => {
    const name = /catalog\.(\w+)\(/.exec(sql)?.[1] ?? '';
    if (!(name in data)) throw new Error('Unexpected database read: ' + name);
    const value = data[name];
    return { rows: [{ result: typeof value === 'function' ? value(args) : value }] };
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.domestic.mockResolvedValue({ available: true, rows: [
    { itemId: 'p1', reviewState: 'manual_selected', actualQty: 4, quantityState: 'ok', fileDate: '2026-11-19' },
    { itemId: 'p1', reviewState: 'ignored', actualQty: 10, quantityState: 'ok', fileDate: '2026-11-17' },
    { itemId: 'p2', reviewState: 'manual_selected', actualQty: 0, quantityState: 'ok', fileDate: '2026-11-19' },
  ] });
  mockReads();
});

describe('CRM 各商品三个来源只读库存与货值', () => {
  it('分别计价，保留有效零、待核、无记录、单位冲突和来源时间', async () => {
    const result = await getCrmProductInventory(identity, access, { page: 1 });
    expect(result).toMatchObject({ page: 1, pageSize: 50, total: 3, products: [
      {
        itemId: 'p1', overseas: { quantity: 7, unit: '件', valueCny: '16.4192', status: 'known', observedAt },
        domestic: { quantity: 4, valueCny: '12', fileDates: ['2026-11-19'] },
        inTransit: { quantity: 5, valueCny: '8.22', status: 'partial', valueStatus: 'partial', observedAt },
      }, {
        itemId: 'p2', overseas: { quantity: null, status: 'unknown', unitConflict: true, valueCny: null },
        domestic: { quantity: 0, status: 'known', valueCny: null, valueStatus: 'unknown' },
        inTransit: { quantity: null, status: 'unknown', valueCny: null },
      }, {
        itemId: 'p3', overseas: { quantity: null, status: 'unknown' }, domestic: { quantity: null, status: 'unknown' },
        inTransit: { quantity: 0, valueCny: '0', status: 'known', valueStatus: 'known' },
      },
    ] });
  });

  it('两个仓都有批次但其中一个实物数空白，数量和货值只显示已知小计', async () => {
    mockReads({ read_inventory_product_summary: { total: 1, rows: [{
      itemId: 'p1', overseasOnHand: 5, knownSubtotalComplete: true,
      coverage: { coveredWarehouses: 2, scopeWarehouses: 2 },
      unitGroups: [{ unit: '件', subtotal: 5, rowCount: 2 }],
      marketCells: [{ market: 'VN', onHand: null, warehouseCount: 2 }],
    }] } });
    const result = await getCrmProductInventory(identity, access, { page: 1 });
    expect(result.products[0].overseas).toMatchObject({
      quantity: 5, status: 'partial', valueCny: '11.728', valueStatus: 'partial',
    });
  });

  it('只读取授权来源与价格，逐来源省略被隐藏的金额字段', async () => {
    const result = await getCrmProductInventory(identity, {
      ...access, canViewDomesticInventory: false, canViewAmount: false, canViewShipmentValue: false,
    }, { page: 1 });
    expect(mocks.domestic).not.toHaveBeenCalled();
    expect(result.products[0]).not.toHaveProperty('domestic');
    expect(result.products[0].overseas).not.toHaveProperty('valueCny');
    expect(result.products[0].inTransit).not.toHaveProperty('valueStatus');
    expect(mocks.query.mock.calls.map(([sql]) => sql).join(' ')).not.toMatch(/item_amounts|price_context/);
  });

  it('物流未有成功读取时返回未知，后端读取错误不会变成零', async () => {
    mockReads({ read_shipment_market_summary_v2: { latestReadAt: null, items: [] } });
    const result = await getCrmProductInventory(identity, access, { page: 1 });
    expect(result.products[0].inTransit).toMatchObject({ quantity: null, valueCny: null, status: 'unknown' });
    mocks.domestic.mockRejectedValue(new Error('snapshot unavailable'));
    await expect(getCrmProductInventory(identity, access, { page: 1 })).rejects.toThrow('snapshot unavailable');
  });

  it('精确货号可落在模糊查询的后续页，页码越界不重复最后一页', async () => {
    mockReads({ read_member_catalog_items: ([, page]: [string, number]) => ({
      page, total: 51, rows: page === 1 ? [{ ...products[0], iceCode: 'P0101' }] : [products[0]],
    }) });
    expect((await getCrmProductInventory(identity, access, { page: 1, iceCode: 'P01' })).products.map((row) => row.iceCode))
      .toEqual(['P01']);
    expect(await getCrmProductInventory(identity, access, { page: 2, iceCode: 'P01' }))
      .toEqual({ page: 2, pageSize: 50, total: 1, products: [] });
    mockReads();
    expect(await getCrmProductInventory(identity, access, { page: 2 }))
      .toEqual({ page: 2, pageSize: 50, total: 3, products: [] });
  });
});
