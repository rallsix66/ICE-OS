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

import { createAccessAccountAction, deleteAccessAccountAction, resetAccessPasswordAction, saveAccessRoleAction, updateAccessAccountAction } from './actions';

const PROFILE = '11111111-1111-4111-8111-111111111104';
const ADMIN_PROFILE = '11111111-1111-4111-8111-111111111101';

function accountTarget(target: { authUserId?: string | null; phone?: string | null; email?: string | null } | null) {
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
      canViewProcurement: true,
      canViewDomesticDispatch: false,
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
      canViewProcurement: true,
      canViewDomesticDispatch: false,
    });

    expect(result).toEqual({ success: true, data: role });
    expect(callAppRpcMock).toHaveBeenCalledWith(
      { profileUserId: 'admin-profile' },
      'catalog.save_access_role',
      [null, '物流角色', '', false, false, false, false, true, true, false, true, false, true, true, false],
    );
  });
});

describe('updateAccessAccountAction（物流市场授权）', () => {
  it('仓库范围与物流市场分别提交：市场去空白/去重，未知值交给数据库入口校验', async () => {
    callAppRpcMock.mockResolvedValue({ ok: true });
    const result = await updateAccessAccountAction({
      profileId: PROFILE,
      displayName: '验收成员V1',
      phone: '',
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
    expect(params[6]).toBeNull();
    expect(params[5]).toEqual(['越南', '泰国']);
  });

  it('不传市场时提交空数组（不授予任何物流市场）', async () => {
    callAppRpcMock.mockResolvedValue({ ok: true });
    await updateAccessAccountAction({
      profileId: PROFILE,
      displayName: '验收成员V1',
      phone: '',
      roleId: '22222222-2222-4222-8222-222222222222',
      isActive: true,
      warehouseIds: [],
      marketKeys: [],
    });
    expect(callAppRpcMock.mock.calls[0][2][5]).toEqual([]);
  });
});

describe('createAccessAccountAction', () => {
  it('按手机号开通账号，并向数据库传入指派角色', async () => {
    const roleId = '22222222-2222-4222-8222-222222222222';
    provisionAuthAccountMock.mockResolvedValue({ authUserId: 'auth-user', email: 'account@phone.invalid' });
    const result = await createAccessAccountAction({
      displayName: '广州昕兰仓', phone: '13800000005', password: 'ValidPassword1',
      roleId, warehouseIds: [], marketKeys: [], isActive: true,
    });
    expect(result).toEqual({ success: true });
    expect(callAppRpcMock).toHaveBeenCalledWith({ profileUserId: 'admin-profile' }, 'catalog.create_access_account',
      ['auth-user', 'account@phone.invalid', '广州昕兰仓', roleId, [], true, [], '13800000005']);
  });

  it('拒绝用不合规的手机号开通账号', async () => {
    const result = await createAccessAccountAction({
      displayName: '成员',
      phone: '12345678901',
      password: 'ValidPassword1',
      roleId: '22222222-2222-4222-8222-222222222222',
      warehouseIds: [],
      marketKeys: [],
      isActive: true,
    });

    expect(result).toEqual({ success: false, error: '请输入 11 位中国大陆手机号。' });
    expect(provisionAuthAccountMock).not.toHaveBeenCalled();
    expect(callAppRpcMock).not.toHaveBeenCalled();
  });
});

describe('resetAccessPasswordAction', () => {
  it('普通成员：改密成功后写入重置留痕（只传目标，不含密码）', async () => {
    accountTarget({ authUserId: 'auth-user-1', phone: '13800000002' });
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

  it('已绑定手机号的管理员可以重置密码', async () => {
    accountTarget({ authUserId: 'auth-admin', phone: '13800000001' });
    const result = await resetAccessPasswordAction({ profileId: ADMIN_PROFILE, password: 'NewPassword!1' });
    expect(result).toEqual({ success: true });
    expect(setAuthAccountPasswordMock).toHaveBeenCalledWith('auth-admin', 'NewPassword!1');
    expect(callAppRpcMock).toHaveBeenCalledTimes(1);
  });

  it('未绑定手机号的旧账号保持原有凭据', async () => {
    accountTarget({ authUserId: 'auth-feishu', phone: null, email: 'member@feishu.invalid' });
    const result = await resetAccessPasswordAction({ profileId: PROFILE, password: 'NewPassword!1' });
    expect(result).toEqual({ success: false, error: '请先为账号绑定手机号。' });
    expect(setAuthAccountPasswordMock).not.toHaveBeenCalled();
    expect(callAppRpcMock).not.toHaveBeenCalled();
  });

  it('缺少认证账号：按账号不存在处理，不改密码', async () => {
    accountTarget({ authUserId: null, phone: null });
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

describe('deleteAccessAccountAction', () => {
  it('允许调用删号 RPC 删除其他管理员，并映射删自己与最后管理员错误文案', async () => {
    callAppRpcMock.mockResolvedValueOnce({ mode: 'hard' });
    expect(await deleteAccessAccountAction(ADMIN_PROFILE)).toEqual({ success: true });
    expect(callAppRpcMock).toHaveBeenCalledWith(
      { profileUserId: 'admin-profile' },
      'catalog.delete_access_account',
      [ADMIN_PROFILE],
    );

    callAppRpcMock.mockRejectedValueOnce(new Error('ACCESS_ACCOUNT_DELETE_SELF'));
    expect(await deleteAccessAccountAction(ADMIN_PROFILE)).toEqual({ success: false, error: '不能删除当前登录的账号。' });

    callAppRpcMock.mockRejectedValueOnce(new Error('ACCESS_ADMIN_LAST_ACCOUNT'));
    expect(await deleteAccessAccountAction(ADMIN_PROFILE)).toEqual({ success: false, error: '至少需要保留一个启用中的系统管理员账号。' });
  });
});
