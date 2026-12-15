import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getInventoryAccessForIdentity } from '@/features/access/server/reads';
import type { MyInventoryAccessDto } from '@/features/access/types';
import { getConfiguredCrmInventoryAccess, getCrmInventoryAccess } from './auth';

vi.mock('@/features/access/server/reads', () => ({ getInventoryAccessForIdentity: vi.fn() }));

const profileUserId = '11111111-1111-4111-8111-111111111111';
const token = 'test-crm-token';
const member: MyInventoryAccessDto = {
  signedIn: true, isAdmin: false, roleName: 'CRM', canViewCatalog: true,
  canViewInventory: false, canViewDomesticInventory: false, canViewShipment: false,
  canViewAmount: false, canViewDomesticInventoryValue: false, canViewShipmentValue: false,
  canSuggestInventoryMapping: false, canViewOperations: false, canViewSync: false, canViewProcurement: false, canViewDomesticDispatch: false,
  warehouseCount: 0, scopeEmpty: true, warehouses: [], shipmentMarkets: [],
};

function request(authorization?: string) {
  return new Request('https://iceos.example.test/api/crm', {
    headers: authorization ? { Authorization: authorization } : {},
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('ICEOS_CRM_API_TOKEN', token);
  vi.stubEnv('ICEOS_CRM_PROFILE_ID', profileUserId);
});

afterEach(() => vi.unstubAllEnvs());

describe('CRM 服务身份', () => {
  it.each([
    ['ICEOS_CRM_API_TOKEN', ''],
    ['ICEOS_CRM_API_TOKEN', 'test crm-token'],
    ['ICEOS_CRM_API_TOKEN', 'test\tcrm-token'],
    ['ICEOS_CRM_API_TOKEN', 'test,crm-token'],
    ['ICEOS_CRM_PROFILE_ID', 'not-a-profile-uuid'],
  ])('配置缺失或格式错误时关闭入口 %s=%j', async (key, value) => {
    vi.stubEnv(key, value);
    expect(await getConfiguredCrmInventoryAccess()).toEqual({ ok: false, status: 503, access: null });
    expect(await getCrmInventoryAccess(request(`Bearer ${token}`))).toEqual({ ok: false, status: 503 });
    expect(getInventoryAccessForIdentity).not.toHaveBeenCalled();
  });

  it('保留首尾空白清理后的有效配置', async () => {
    vi.stubEnv('ICEOS_CRM_API_TOKEN', ` ${token} `);
    const access = { ...member, canViewInventory: true };
    vi.mocked(getInventoryAccessForIdentity).mockResolvedValue(access);
    const expected = { ok: true, identity: { profileUserId }, access };
    expect(await getConfiguredCrmInventoryAccess()).toEqual(expected);
    expect(await getCrmInventoryAccess(request(`Bearer ${token}`))).toEqual(expected);
  });

  it.each([undefined, 'Basic x', 'Bearer different-key!', 'Bearer short', 'Bearer test-crm-token,extra'])(
    '凭据无效时不访问数据库 %s', async (header) => {
      expect(await getCrmInventoryAccess(request(header))).toEqual({ ok: false, status: 401 });
      expect(getInventoryAccessForIdentity).not.toHaveBeenCalled();
    },
  );

  it.each(['canViewDomesticInventory', 'canViewInventory', 'canViewShipment'] as const)(
    '商品库与单一库存权限即可接入 %s', async (permission) => {
      const access = { ...member, [permission]: true };
      vi.mocked(getInventoryAccessForIdentity).mockResolvedValue(access);
      const result = await getCrmInventoryAccess(request(`bearer ${token}`));
      expect(getInventoryAccessForIdentity).toHaveBeenCalledWith({ profileUserId });
      expect(result).toEqual({ ok: true, identity: { profileUserId }, access });
    },
  );

  it.each([
    null,
    { ...member, canViewInventory: true, isAdmin: true },
    { ...member, canViewInventory: true, canViewCatalog: false },
    member,
  ])('拒绝停用、管理员或缺少必要权限的账号', async (access) => {
    vi.mocked(getInventoryAccessForIdentity).mockResolvedValue(access);
    expect(await getCrmInventoryAccess(request(`Bearer ${token}`))).toEqual({ ok: false, status: 403 });
  });
});
