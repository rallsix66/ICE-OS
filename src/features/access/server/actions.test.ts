import { beforeEach, describe, expect, it, vi } from 'vitest';

const withAppDbMock = vi.fn();
const callAppRpcMock = vi.fn();
const provisionAuthAccountMock = vi.fn();
const setAuthAccountPasswordMock = vi.fn();

vi.mock('@/lib/database/app-db', () => ({
  withAppDb: (...args: unknown[]) => withAppDbMock(...args),
  callAppRpc: (...args: unknown[]) => callAppRpcMock(...args),
}));

vi.mock('./reads', () => ({
  requireAccessAdmin: async () => ({ profileUserId: 'admin-profile' }),
  getAccessAccount: async () => null,
}));

vi.mock('./auth-accounts', () => ({
  setAuthAccountPassword: (...args: unknown[]) => setAuthAccountPasswordMock(...args),
  provisionAuthAccount: (...args: unknown[]) => provisionAuthAccountMock(...args),
  deleteAuthAccount: vi.fn(),
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { createAccessAccountAction, resetAccessPasswordAction, saveAccessRoleAction, updateAccessAccountAction } from './actions';

const PROFILE = '11111111-1111-4111-8111-111111111104';
const ADMIN_PROFILE = '11111111-1111-4111-8111-111111111101';

function accountTarget(target: { authUserId?: string | null; isSystemAdmin?: boolean; email?: string | null } | null) {
  withAppDbMock.mockResolvedValue(target);
}

beforeEach(() => {
  withAppDbMock.mockReset();
  callAppRpcMock.mockReset();
  provisionAuthAccountMock.mockReset();
  setAuthAccountPasswordMock.mockReset();
});

describe('saveAccessRoleAction', () => {
  it('独立保存菜单权限，并关闭没有对应菜单的金额与操作权限', async () => {
    const role = {
      roleId: '22222222-2222-4222-8222-222222222222',
      name: '物流角色',
      description: null,
      canViewInventory: false,
      canViewAmount: false,
      canViewDomesticInventory: true,
      canViewDomesticInventoryValue: true,
      canSuggestInventoryMapping: false,
      canViewShipment: false,
      canViewShipmentValue: false,
      canViewCatalog: true,
      canViewOperations: false,
      canViewSync: true,
      presetKey: null,
      updatedAt: '2026-11-27T02:41:00+00:00',
    };
    callAppRpcMock.mockResolvedValue({ ok: true, role });

    const result = await saveAccessRoleAction({
      roleId: null,
      name: '物流角色',
      description: '',
      canViewInventory: false,
      canViewAmount: true,
      canViewDomesticInventory: true,
      canViewDomesticInventoryValue: true,
      canSuggestInventoryMapping: true,
      canViewShipment: false,
      canViewShipmentValue: true,
      canViewCatalog: true,
      canViewOperations: false,
      canViewSync: true,
    });

    expect(result).toEqual({ success: true, data: role });
    expect(callAppRpcMock).toHaveBeenCalledWith(
      { profileUserId: 'admin-profile' },
      'catalog.save_access_role',
      [null, '物流角色', '', false, false, false, false, true, true, false, true, false, true],
    );
  });
});

describe('updateAccessAccountAction（物流市场授权）', () => {
  it('仓库范围与物流市场分别提交：市场去空白/去重，未知值交给数据库入口校验', async () => {
    callAppRpcMock.mockResolvedValue({ ok: true });
    const result = await updateAccessAccountAction({
      profileId: PROFILE,
      displayName: '验收成员V1',
      roleId: '22222222-2222-4222-8222-222222222222',
      isActive: true,
      warehouseIds: ['33333333-3333-4333-8333-333333333333'],
      marketKeys: ['越南', ' 越南 ', '', '泰国', 123 as unknown as string],
    });
    expect(result).toEqual({ success: true });
    const [identity, spec, params] = callAppRpcMock.mock.calls[0];
    expect(identity).toEqual({ profileUserId: 'admin-profile' });
    expect(spec).toBe('catalog.update_access_account');
    expect(params[4]).toEqual(['33333333-3333-4333-8333-333333333333']);
    expect(params[5]).toEqual(['越南', '泰国']);
  });

  it('不传市场时提交空数组（不授予任何物流市场）', async () => {
    callAppRpcMock.mockResolvedValue({ ok: true });
    await updateAccessAccountAction({
      profileId: PROFILE,
      displayName: '验收成员V1',
      roleId: '22222222-2222-4222-8222-222222222222',
      isActive: true,
      warehouseIds: [],
      marketKeys: [],
    });
    expect(callAppRpcMock.mock.calls[0][2][5]).toEqual([]);
  });
});

describe('createAccessAccountAction', () => {
  it('拒绝用飞书登录专用地址开通密码账号', async () => {
    const result = await createAccessAccountAction({
      displayName: '成员',
      email: 'member@FEISHU.INVALID',
      password: 'ValidPassword1',
      roleId: '22222222-2222-4222-8222-222222222222',
      warehouseIds: [],
      marketKeys: [],
      isActive: true,
    });

    expect(result).toEqual({ success: false, error: '这是飞书登录专用的地址，请换一个邮箱。' });
    expect(provisionAuthAccountMock).not.toHaveBeenCalled();
    expect(callAppRpcMock).not.toHaveBeenCalled();
  });
});

describe('resetAccessPasswordAction', () => {
  it('普通成员：改密成功后写入重置留痕（只传目标，不含密码）', async () => {
    accountTarget({ authUserId: 'auth-user-1', isSystemAdmin: false });
    const result = await resetAccessPasswordAction({ profileId: PROFILE, password: 'NewPassword!1' });
    expect(result).toEqual({ success: true });
    expect(setAuthAccountPasswordMock).toHaveBeenCalledWith('auth-user-1', 'NewPassword!1');
    expect(callAppRpcMock).toHaveBeenCalledTimes(1);
    const [identity, spec, params] = callAppRpcMock.mock.calls[0];
    expect(identity).toEqual({ profileUserId: 'admin-profile' });
    expect(spec).toBe('catalog.record_access_password_reset');
    expect(params).toEqual([PROFILE]);
    expect(JSON.stringify(callAppRpcMock.mock.calls)).not.toContain('NewPassword!1');
  });

  it('管理员账号：服务端以现有账号类型标记拒绝，不改密码、不留痕', async () => {
    accountTarget({ authUserId: 'auth-admin', isSystemAdmin: true });
    const result = await resetAccessPasswordAction({ profileId: ADMIN_PROFILE, password: 'NewPassword!1' });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('管理员');
    expect(setAuthAccountPasswordMock).not.toHaveBeenCalled();
    expect(callAppRpcMock).not.toHaveBeenCalled();
  });

  it('飞书账号：服务端拒绝重置密码，不写重置记录', async () => {
    accountTarget({ authUserId: 'auth-feishu', isSystemAdmin: false, email: 'member@feishu.invalid' });
    const result = await resetAccessPasswordAction({ profileId: PROFILE, password: 'NewPassword!1' });
    expect(result).toEqual({ success: false, error: '飞书账号通过飞书登录，无法在 ICEOS 重置密码。' });
    expect(setAuthAccountPasswordMock).not.toHaveBeenCalled();
    expect(callAppRpcMock).not.toHaveBeenCalled();
  });

  it('缺少认证账号：按账号不存在处理，不改密码', async () => {
    accountTarget({ authUserId: null, isSystemAdmin: false });
    const result = await resetAccessPasswordAction({ profileId: PROFILE, password: 'NewPassword!1' });
    expect(result.success).toBe(false);
    expect(setAuthAccountPasswordMock).not.toHaveBeenCalled();
  });

  it('短密码在读取目标前就被拒绝', async () => {
    const result = await resetAccessPasswordAction({ profileId: PROFILE, password: 'short' });
    expect(result.success).toBe(false);
    expect(withAppDbMock).not.toHaveBeenCalled();
    expect(setAuthAccountPasswordMock).not.toHaveBeenCalled();
  });
});
