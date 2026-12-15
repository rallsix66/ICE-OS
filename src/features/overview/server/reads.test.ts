import { beforeEach, expect, it, vi } from 'vitest';
import type { InventoryForecastRow } from '@/features/inventory/server/forecast';
import type { InventoryOverviewDto, InventoryProductSummaryDto } from '@/features/inventory/types';
import { getBusinessOverviewData } from './reads';

const reads = vi.hoisted(() => ({
  products: vi.fn(),
  sync: vi.fn(),
  reviews: vi.fn(),
  catalogIssues: vi.fn(),
  forecast: vi.fn(),
  costs: vi.fn(),
}));

vi.mock('@/features/inventory/server/reads', () => ({
  requireInventoryAdmin: async () => ({ profileUserId: 'admin' }),
  getInventoryProductSummary: reads.products,
  getInventorySyncOverview: reads.sync,
  getInventoryWarehouseStates: async () => [{ observationAt: '2026-12-05T01:00:00Z' }],
}));
vi.mock('@/features/catalog/authorization', () => ({ requireCatalogAdmin: async () => ({ profileUserId: 'admin' }) }));
vi.mock('@/features/catalog/repository', () => ({ catalogRepository: { baselineAmountsMap: reads.costs } }));
vi.mock('@/features/catalog/issues/service', () => ({ getCatalogIssueToolbarModel: reads.catalogIssues }));
vi.mock('@/features/inventory/server/domestic-reads', () => ({ getInventoryDomesticSnapshot: async () => null }));
vi.mock('@/features/inventory/server/forecast', () => ({ getInventoryForecastRows: reads.forecast }));
vi.mock('@/features/shipment/server/reads', () => ({
  getShipmentHomeSummary: async () => null,
  getShipmentSourceStatus: async () => null,
  getShipmentGroupingReviews: reads.reviews,
}));

const products = { rows: [], total: 0, unmappedOverseasRows: 4 };
const sync = { mappingQueueTotal: 7, worker: null };

beforeEach(() => {
  vi.resetAllMocks();
  reads.products.mockResolvedValue(products);
  reads.sync.mockResolvedValue(sync);
  reads.reviews.mockResolvedValue({ pending: [] });
  reads.catalogIssues.mockResolvedValue({ state: 'ok', issueCount: 2 });
  reads.forecast.mockResolvedValue([]);
  reads.costs.mockResolvedValue(new Map());
});

it('starts the overview reads in parallel and returns the core data while pending items and risks are still loading', async () => {
  const productRead = Promise.withResolvers<Pick<InventoryProductSummaryDto, 'rows' | 'total' | 'unmappedOverseasRows'>>();
  const syncRead = Promise.withResolvers<Pick<InventoryOverviewDto, 'mappingQueueTotal' | 'worker'>>();
  const forecastRead = Promise.withResolvers<InventoryForecastRow[]>();
  reads.products.mockReturnValue(productRead.promise);
  reads.sync.mockReturnValue(syncRead.promise);
  reads.forecast.mockReturnValue(forecastRead.promise);

  const dataRead = getBusinessOverviewData({ includeDetails: true });
  await vi.waitFor(() => {
    expect(reads.products).toHaveBeenCalledOnce();
    expect(reads.costs).toHaveBeenCalledOnce();
    expect(reads.forecast).toHaveBeenCalledOnce();
    expect(reads.catalogIssues).toHaveBeenCalledOnce();
  });
  productRead.resolve(products);

  const data = await dataRead;
  expect(data.aggregate.times.overseas).toBe('2026-12-05T01:00:00Z');
  expect(data.domesticMonitor?.available).toBe(false);
  syncRead.resolve(sync);
  forecastRead.resolve([]);
  expect(await data.details?.risks).toMatchObject({ shortage: [], excess: [] });
  expect((await data.details?.pending)?.items.map((item) => item.title)).toEqual(expect.arrayContaining([
    '2 项商品资料需要核对',
    '4 条来源 SKU 尚未绑定商品',
  ]));
});

it('loads only the reads needed by valuation and retains the excluded warehouse count', async () => {
  const data = await getBusinessOverviewData();
  expect(data.excludedWarehouseUnmappedRows).toBe(3);
  expect(data.details).toBeNull();
  expect(data.domesticMonitor).toBeNull();
  expect(reads.catalogIssues).not.toHaveBeenCalled();
  expect(reads.reviews).not.toHaveBeenCalled();
  expect(reads.forecast).not.toHaveBeenCalled();
});

it('requests at most 25 pages and merges them in offset order', async () => {
  const second = Promise.withResolvers<unknown>();
  const page = (offset: number) => ({
    ...products, total: 5100,
    rows: Array.from({ length: 200 }, (_, i) => ({ itemId: String(offset + i), overseasOnHand: 1, marketCells: [] })),
  });
  reads.products.mockImplementation(async (_, { offset }) => offset === 200 ? second.promise : page(offset));
  const result = getBusinessOverviewData();
  await vi.waitFor(() => expect(reads.products).toHaveBeenCalledTimes(25));
  second.resolve(page(200));
  const data = await result;
  expect(data.aggregate.products.map((row) => row.itemId)).toEqual(Array.from({ length: 5000 }, (_, i) => String(i)));
});
