import { beforeEach, expect, it, vi } from 'vitest';
import { readInventoryProductDetailAction } from './product-detail-action';

const mocks = vi.hoisted(() => ({
  reader: vi.fn(), authorize: vi.fn(), amounts: vi.fn(), memberAmounts: vi.fn(), baselineAmountsMap: vi.fn(),
}));
vi.mock('@/features/catalog/authorization', () => ({ requireCatalogAdmin: mocks.authorize }));
vi.mock('@/features/catalog/repository', () => ({ catalogRepository: mocks }));
vi.mock('./reads', () => ({
  requireInventoryReader: mocks.reader,
  getInventoryItem: async () => ({ warehouses: [{ status: 'current' }] }),
  getMemberItemAmounts: mocks.memberAmounts,
}));
vi.mock('./forecast', () => ({ getInventoryForecastRows: async () => [] }));
vi.mock('@/features/shipment/server/reads', () => ({ getInventoryProductTransit: async () => null }));
vi.mock('./domestic-reads', () => ({}));

const identity = { profileUserId: 'actor' };
const item = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const search = 'source=overseas&item=' + item;
const financial = { cost: { state: 'observed', meaning: 'value', raw: '8.90' } };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.reader.mockResolvedValue({ identity, isAdmin: true, access: {} });
  mocks.authorize.mockResolvedValue(identity);
});

it('reads only the requested adopted cost for an authorized admin', async () => {
  mocks.amounts.mockResolvedValue(financial);
  const result = await readInventoryProductDetailAction(search);
  expect(result).toMatchObject({ ok: true, payload: { productUnitCost: '8.90' } });
  expect(mocks.amounts).toHaveBeenCalledExactlyOnceWith(identity, item);
  expect(mocks.baselineAmountsMap).not.toHaveBeenCalled();
});

it.each([true, false])('returns no cost without permission (admin=%s)', async (isAdmin) => {
  mocks.reader.mockResolvedValue({ identity, isAdmin, canViewAmount: false, access: { canViewInventory: true } });
  mocks.authorize.mockRejectedValue(new Error('denied'));
  const result = await readInventoryProductDetailAction(search);
  expect(result).toMatchObject({ ok: true, payload: { productUnitCost: null } });
  expect(mocks.amounts).not.toHaveBeenCalled();
  expect(mocks.baselineAmountsMap).not.toHaveBeenCalled();
  expect(mocks.memberAmounts).not.toHaveBeenCalled();
});
