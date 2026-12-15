import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from './route';
import { getCrmInventoryAccess } from '@/features/integrations/crm/auth';
import { getCrmProductInventory } from '@/features/integrations/crm/product-inventory';
import { recordIntegrationCall } from '@/features/integrations/server/call-records';
import type { MyInventoryAccessDto } from '@/features/access/types';

vi.mock('@/features/integrations/crm/auth', () => ({ getCrmInventoryAccess: vi.fn() }));
vi.mock('@/features/integrations/crm/product-inventory', () => ({ getCrmProductInventory: vi.fn() }));
vi.mock('@/features/integrations/server/call-records', () => ({ recordIntegrationCall: vi.fn() }));

const identity = { profileUserId: 'integration-member' };
const access: MyInventoryAccessDto = {
  signedIn: true, isAdmin: false, roleName: 'CRM', canViewCatalog: true,
  canViewInventory: true, canViewAmount: false,
  canViewDomesticInventory: false, canViewDomesticInventoryValue: false,
  canViewShipment: false, canViewShipmentValue: false, canSuggestInventoryMapping: false,
  canViewOperations: false, canViewSync: false, canViewProcurement: false, canViewDomesticDispatch: false,
  warehouses: [], warehouseCount: 0, scopeEmpty: true, shipmentMarkets: [],
};

const protocolVersion = '2026-07-28';
const toolName = 'get_product_inventory';
const result = { page: 1, pageSize: 50, total: 0, products: [] };

function callInventory(args: Record<string, unknown> = {}, extraHeaders: Record<string, string> = {}) {
  return POST(new Request('http://127.0.0.1:3011/api/integrations/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': protocolVersion,
      'Mcp-Method': 'tools/call',
      'Mcp-Name': toolName,
      ...extraHeaders,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: toolName,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': protocolVersion,
          'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('P0_02_BETTER_AUTH_URL', 'https://iceos.example');
  vi.mocked(getCrmInventoryAccess).mockResolvedValue({ ok: true, identity, access });
  vi.mocked(getCrmProductInventory).mockResolvedValue(result);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('ICEOS inventory MCP boundary', () => {
  it('uses the shared member and returns the inventory result as structured data', async () => {
    const response = await callInventory({ iceCode: ' Wm001 ' }, { Origin: 'https://iceos.example' });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.json()).toMatchObject({ result: { structuredContent: result } });
    expect(getCrmProductInventory).toHaveBeenCalledWith(identity, access, { page: 1, iceCode: 'Wm001' });
    expect(recordIntegrationCall).toHaveBeenCalledExactlyOnceWith(identity, {
      protocol: 'mcp', source: 'external', page: 1, iceCode: 'Wm001', status: 200,
      errorCode: null, matched: 0, returned: 0, durationMs: expect.any(Number),
    });
  });

  it('rejects an untrusted origin without using the request URL or proxy headers as authority', async () => {
    const response = await callInventory({}, {
      Origin: 'http://127.0.0.1:3011',
      'X-Forwarded-Host': '127.0.0.1:3011',
    });
    expect(response.status).toBe(403);
    expect(getCrmInventoryAccess).not.toHaveBeenCalled();
  });

  it.each([401, 403, 503] as const)('honors the current shared access decision (%i)', async (status) => {
    vi.mocked(getCrmInventoryAccess).mockResolvedValue({ ok: false, status });
    const response = await callInventory();
    expect(response.status).toBe(status);
    expect(response.headers.has('www-authenticate')).toBe(status === 401);
    expect(getCrmProductInventory).not.toHaveBeenCalled();
  });

  it('rejects tool arguments that try to select a profile or warehouse', async () => {
    const response = await callInventory({ iceCode: 'WM0043', profileId: 'other', warehouseId: 'other' });
    expect(await response.json()).toMatchObject({ result: { isError: true } });
    expect(getCrmProductInventory).not.toHaveBeenCalled();
  });

  it('keeps underlying read errors out of tool replies', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(getCrmProductInventory).mockRejectedValue(new Error('private database details'));
    const response = await callInventory();
    expect(await response.json()).toMatchObject({
      result: { isError: true, content: [{ type: 'text', text: 'service_unavailable' }] },
    });
    expect(recordIntegrationCall).toHaveBeenCalledExactlyOnceWith(identity, expect.objectContaining({
      protocol: 'mcp', status: 200, errorCode: 'service_unavailable',
    }));
  });
});
