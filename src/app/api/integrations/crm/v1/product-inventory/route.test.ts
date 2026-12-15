import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from './route';
import { getCrmInventoryAccess } from '@/features/integrations/crm/auth';
import { getCrmProductInventory } from '@/features/integrations/crm/product-inventory';
import { recordIntegrationCall } from '@/features/integrations/server/call-records';
import type { MyInventoryAccessDto } from '@/features/access/types';

vi.mock('@/features/integrations/crm/auth', () => ({ getCrmInventoryAccess: vi.fn() }));
vi.mock('@/features/integrations/crm/product-inventory', () => ({ getCrmProductInventory: vi.fn() }));
vi.mock('@/features/integrations/server/call-records', () => ({ recordIntegrationCall: vi.fn() }));

const identity = { profileUserId: 'crm-member' };
const access: MyInventoryAccessDto = {
  signedIn: true, isAdmin: false, roleName: 'CRM', canViewCatalog: true,
  canViewInventory: true, canViewAmount: false,
  canViewDomesticInventory: true, canViewDomesticInventoryValue: false,
  canViewShipment: true, canViewShipmentValue: false, canSuggestInventoryMapping: false,
  canViewOperations: false, canViewSync: false, canViewProcurement: false, canViewDomesticDispatch: false,
  warehouses: [], warehouseCount: 0, scopeEmpty: true, shipmentMarkets: [],
};
const page = { page: 1, pageSize: 50, total: 0, products: [] };

function read(query = '') {
  return GET(new Request('https://iceos.example/api/integrations/crm/v1/product-inventory' + query));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getCrmInventoryAccess).mockResolvedValue({ ok: true, identity, access });
  vi.mocked(getCrmProductInventory).mockResolvedValue(page);
});

describe('CRM product inventory HTTP contract', () => {
  it('reads the first page under the configured member and prevents shared caching', async () => {
    const response = await read();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.json()).toEqual(page);
    expect(getCrmProductInventory).toHaveBeenCalledWith(identity, access, { page: 1, iceCode: undefined });
    expect(recordIntegrationCall).toHaveBeenCalledExactlyOnceWith(identity, {
      protocol: 'rest', source: 'external', page: 1, iceCode: null, status: 200,
      errorCode: null, matched: 0, returned: 0, durationMs: expect.any(Number),
    });
  });

  it('preserves the exact product code and accepts a numeric page', async () => {
    const response = await read('?iceCode=Wm%25001&page=2');
    expect(response.status).toBe(200);
    expect(getCrmProductInventory).toHaveBeenCalledWith(identity, access, { page: 2, iceCode: 'Wm%001' });
  });

  it.each(['?page=0', '?page=1.5', '?page=2147483648', '?page=2&page=3', '?iceCode=%20', '?profileId=other'])(
    'rejects malformed queries before reading product data (%s)', async (query) => {
      const response = await read(query);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_query' });
      expect(getCrmProductInventory).not.toHaveBeenCalled();
    },
  );

  it.each([401, 403, 503] as const)('returns the access failure (%i) before validating a query', async (status) => {
    vi.mocked(getCrmInventoryAccess).mockResolvedValue({ ok: false, status });
    const response = await read('?page=0');
    expect(response.status).toBe(status);
    expect(response.headers.has('www-authenticate')).toBe(status === 401);
    expect(getCrmProductInventory).not.toHaveBeenCalled();
    expect(recordIntegrationCall).not.toHaveBeenCalled();
  });

  it('reports a failed read separately from an empty product list', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      vi.mocked(getCrmProductInventory).mockRejectedValue(new Error('database details'));
      const response = await read();
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'service_unavailable' });
    } finally {
      log.mockRestore();
    }
  });
});
