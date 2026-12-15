import { expect, it, vi } from 'vitest';
import { getMemberOverviewSections } from './reads';

const reads = vi.hoisted(() => ({ products: vi.fn(), costs: vi.fn() }));
vi.mock('@/features/inventory/server/reads', () => ({
  getInventoryProductSummary: reads.products,
  getInventoryWarehouseRows: async () => ({ warehouses: [], rows: [] }),
  getMemberItemAmounts: reads.costs,
}));
vi.mock('@/features/inventory/server/forecast', () => ({ getInventoryForecastRows: async () => [] }));
vi.mock('@/features/shipment/server/reads', () => ({}));

it('pages only the authorized warehouse without loading amounts', async () => {
  const identity = { profileUserId: 'member' };
  const warehouses = [{ id: 'wh', externalId: '1', name: 'Warehouse', market: 'VN' }];
  reads.products.mockImplementation(async (_, { offset }) => ({
    total: 401, rows: Array.from({ length: Math.min(200, 401 - offset) }, (_, i) => ({ itemId: String(offset + i) })),
  }));
  const sections = getMemberOverviewSections(identity, {
    signedIn: true, isAdmin: false, roleName: 'member', warehouseCount: 1, scopeEmpty: false, warehouses,
    shipmentMarkets: [], canViewInventory: true, canViewAmount: false, canViewDomesticInventory: false,
    canViewDomesticInventoryValue: false, canSuggestInventoryMapping: false, canViewShipment: false,
    canViewShipmentValue: false, canViewCatalog: true, canViewOperations: false, canViewSync: false,
    canViewProcurement: false, canViewDomesticDispatch: false,
  });
  const result = await sections.inventory;
  expect(result?.data?.canViewAmount).toBe(false);
  expect(result?.data?.warehouses.map((row) => row.warehouseId)).toEqual(['wh']);
  expect(reads.products.mock.calls).toEqual([0, 200, 400].map((offset) => [
    identity, { warehouse: 'wh', market: 'all', q: '', limit: 200, offset },
  ]));
  expect(reads.costs).not.toHaveBeenCalled();
});
