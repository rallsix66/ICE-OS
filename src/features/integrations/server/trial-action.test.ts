import { beforeEach, describe, expect, it, vi } from 'vitest';
import { requireActiveAdmin } from '@/lib/auth';
import { getConfiguredCrmInventoryAccess } from '../crm/auth';
import { getCrmProductInventory } from '../crm/product-inventory';
import { recordIntegrationCall } from './call-records';
import { runIntegrationTrial } from './trial-action';

vi.mock('@/lib/auth', () => ({ requireActiveAdmin: vi.fn() }));
vi.mock('../crm/auth', () => ({ getConfiguredCrmInventoryAccess: vi.fn() }));
vi.mock('../crm/product-inventory', () => ({ getCrmProductInventory: vi.fn() }));
vi.mock('./call-records', () => ({ recordIntegrationCall: vi.fn() }));

const admin = { id: 'admin-profile', roleName: 'admin', displayName: 'Administrator', email: undefined, isActive: true, domesticWarehouseCode: null } as const;
const member = {
  ok: true,
  identity: { profileUserId: 'member-profile' },
  access: {
    signedIn: true, isAdmin: false, roleName: '库存对接', canViewCatalog: true,
    canViewInventory: true, canViewAmount: false, canViewDomesticInventory: false,
    canViewDomesticInventoryValue: false, canViewShipment: false, canViewShipmentValue: false,
    canSuggestInventoryMapping: false, canViewOperations: false, canViewSync: false, canViewProcurement: false, canViewDomesticDispatch: false,
    warehouses: [], warehouseCount: 0, scopeEmpty: true, shipmentMarkets: [],
  },
} as const satisfies Awaited<ReturnType<typeof getConfiguredCrmInventoryAccess>>;
const result = { products: [], page: 1, total: 0, pageSize: 50 };

function trial(protocol: 'rest' | 'mcp', page = '1') {
  const form = new FormData();
  form.set('protocol', protocol);
  form.set('page', page);
  form.set('iceCode', ' WM0043 ');
  return runIntegrationTrial({}, form);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(requireActiveAdmin).mockResolvedValue(admin);
  vi.mocked(getConfiguredCrmInventoryAccess).mockResolvedValue(member);
  vi.mocked(getCrmProductInventory).mockResolvedValue(result);
  vi.mocked(recordIntegrationCall).mockResolvedValue('request-record');
});

describe('管理页试查', () => {
  it.each(['rest', 'mcp'] as const)('按接入成员查询并返回管理员试查记录 (%s)', async (protocol) => {
    expect(await trial(protocol)).toEqual({ result, recordId: 'request-record', status: 200 });
    expect(getCrmProductInventory).toHaveBeenCalledExactlyOnceWith(member.identity, member.access, { page: 1, iceCode: 'WM0043' });
    expect(recordIntegrationCall).toHaveBeenCalledExactlyOnceWith({ profileUserId: admin.id }, expect.objectContaining({
      protocol, source: 'management', iceCode: 'WM0043', page: 1, status: 200, matched: 0, returned: 0,
    }));
  });

  it('拒绝普通成员直调，不读取或写入数据', async () => {
    vi.mocked(requireActiveAdmin).mockRejectedValue(new Error('forbidden'));
    expect(await trial('rest')).toMatchObject({ status: 403 });
    expect(getConfiguredCrmInventoryAccess).not.toHaveBeenCalled();
    expect(recordIntegrationCall).not.toHaveBeenCalled();
  });

  it('无效参数只记录错误分类', async () => {
    expect(await trial('rest', '0')).toMatchObject({ status: 400, recordId: 'request-record' });
    expect(getConfiguredCrmInventoryAccess).not.toHaveBeenCalled();
    expect(recordIntegrationCall).toHaveBeenCalledWith({ profileUserId: admin.id }, expect.objectContaining({
      iceCode: null, page: null, errorCode: 'invalid_query',
    }));
  });
});
