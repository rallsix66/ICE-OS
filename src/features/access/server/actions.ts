'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireActiveAuth } from '@/lib/auth';
import { getP002AuthSessionUser } from '@/lib/independent-platform/p0-02-session';
import { permissionsCatalog, roleTypes } from '../permissions-catalog';
import { mainlandPhone } from '@/lib/phone-number';

import { callAppRpc, withAppDb } from '@/lib/database/app-db';
import { getAccessAccount, requireAccessAdmin } from './reads';
import { changeAuthAccountPassword, deleteAuthAccount, provisionAuthAccount, setAuthAccountPassword } from './auth-accounts';
import { isFeishuAccountEmail, type AccessAccountDetailDto, type AccessRoleDto, type RolePermissions } from '../types';

/**
 * 权限设置 v1 的写入动作（角色 / 账号 / 范围 / 启停 / 重置密码）。
 *
 * - 一律先做「启用中的管理员」鉴权，再经既有 catalog RPC 写；数据库侧还有 require_admin 与审计；
 * - 建号分两步：先用 Better Auth 建认证账号（密码只在这里出现一次，不落业务表、不进日志），
 *   再用 catalog.create_access_account 落业务行；业务写失败时补偿删除认证账号；
 * - 错误只回中文短句：不把 SQL、参数值或哈希带到页面。
 */

export type AccessActionResult = { success: true } | { success: false; error: string };
type SavedAccessRole = Omit<AccessRoleDto, 'accountCount'>;
type AccessRoleSaveResult = { success: true; data: SavedAccessRole } | { success: false; error: string };

const KNOWN_ERRORS: Record<string, string> = {
  ACCESS_ROLE_PERMISSION_FORBIDDEN: '该角色类型、权限组合或数据范围不可用。',
  ACCESS_ACCOUNT_CURRENT_PASSWORD_INVALID: '原密码不正确。',
  ACCESS_ROLE_NAME_REQUIRED: '请填写角色名称。',
  ACCESS_ROLE_NAME_TOO_LONG: '角色名称最多 20 个字。',
  ACCESS_ROLE_DESCRIPTION_TOO_LONG: '角色说明最多 200 个字。',
  ACCESS_ROLE_NAME_RESERVED: '「管理员」是系统角色名，不能用作普通角色。',
  ACCESS_ROLE_AMOUNT_REQUIRES_VIEW: '要允许查看金额，必须先允许库存查看。',
  ACCESS_ROLE_NOT_FOUND: '角色不存在或已被删除，请刷新后重试。',
  ACCESS_ROLE_IN_USE: '仍有账号使用此角色，请先在账号管理中为这些账号更换角色。',
  ACCESS_ACCOUNT_NOT_FOUND: '账号不存在，请刷新后重试。',
  ACCESS_ACCOUNT_NAME_REQUIRED: '请填写姓名。',
  ACCESS_ACCOUNT_NAME_TOO_LONG: '姓名最多 60 个字。',
  ACCESS_ACCOUNT_AUTH_USER_REQUIRED: '账号创建缺少认证账号，请重试。',
  ACCESS_ACCOUNT_AUTH_USER_TAKEN: '该认证账号已绑定其他资料。',
  ACCESS_ACCOUNT_PHONE_INVALID: '请输入 11 位中国大陆手机号。',
  ACCESS_ACCOUNT_PHONE_REQUIRED: '请先为账号绑定手机号。',
  ACCESS_ROLE_SCM_PRESET: '国内供应链预置角色不能删除。',
  ACCESS_ACCOUNT_PASSWORD_INVALID: '密码不符合要求，请重新填写。',
  ACCESS_ACCOUNT_PASSWORD_UNAVAILABLE: '当前认证服务无法修改密码，请稍后重试。',
  ACCESS_ACCOUNT_DELETE_SELF: '不能删除当前登录的账号。',
  ACCESS_ADMIN_LAST_ACCOUNT: '至少需要保留一个启用中的系统管理员账号。',
  ACCESS_ADMIN_ACCOUNT_IMMUTABLE: '管理员账号的角色不能直接改为普通角色。',
  CATALOG_FORBIDDEN: '当前账号没有权限执行这个操作。',
  '未登录或账户已停用': '登录状态已失效，请重新登录。',
  '无权限：需要管理员角色': '当前账号没有权限执行这个操作。',
};

function messageOf(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const code = raw.split(':')[0]?.trim() ?? raw;
  if (KNOWN_ERRORS[code]) return KNOWN_ERRORS[code];
  if (/auth_user_phone_unique|profile_phone_unique/.test(raw)) return '该手机号已绑定其他账号。';
  if (raw.includes('access_role_domestic_warehouse_menus')) return '外协国内仓仅可使用国内发货。';
  if (raw.includes('access_role_name_unique') || /duplicate key/i.test(raw)) return '已经有同名角色，请换一个名称。';
  if (raw.includes('access_role_name_check')) return '角色名称需要 1–20 个字。';
  if (raw.includes('access_role_amount_requires_view')) return '要允许查看金额，必须先允许库存查看。';
  if (error instanceof z.ZodError) return error.issues[0]?.message ?? '请检查账号设置。';
  if (/ACCESS_ACCOUNT_AUTH_FAILED/.test(raw)) return '认证服务没有建成这个账号，请稍后重试。';
  return '操作没有完成，请刷新后重试；如果反复失败，请查看服务端日志。';
}

async function perform(fn: () => Promise<void>, mutation?: boolean): Promise<AccessActionResult>;
async function perform(fn: () => Promise<SavedAccessRole>): Promise<AccessRoleSaveResult>;
async function perform(fn: () => Promise<void | SavedAccessRole>, mutation = true): Promise<AccessActionResult | AccessRoleSaveResult> {
  try {
    const data = await fn();
    if (mutation) {
      try {
        revalidatePath('/dashboard/permissions', 'layout');
      } catch {
        /* 已提交的写入不因缓存刷新失败而判失败 */
      }
    }
    return data === undefined ? { success: true } : { success: true, data };
  } catch (error) {
    return { success: false, error: messageOf(error) };
  }
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function uuidOrNull(value: unknown): string | null {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
    ? value : null;
}

const accountFields = z.object({
  displayName: z.string().trim().min(1, '请填写姓名。').max(60, '姓名最多 60 个字。'),
  roleId: z.union([z.literal('admin'), z.guid()]).transform((id) => id === 'admin' ? null : id),
  warehouseIds: z.array(z.guid()),
  marketKeys: z.array(z.unknown()).transform((keys) => [...new Set(keys
    .filter((key): key is string => typeof key === 'string')
    .map((key) => key.trim())
    .filter((key) => key.length > 0 && key.length <= 40))].slice(0, 20)),
  isActive: z.boolean(),
});
const accountPassword = z.string().min(8, '密码至少需要 8 位。').max(128, '密码最多 128 位。');
const newAccount = accountFields.extend({ phone: mainlandPhone, password: accountPassword });
const accountProfileId = z.guid();
const accountUpdate = accountFields.extend({
  profileId: accountProfileId,
  phone: z.literal('').transform(() => null).or(mainlandPhone),
});
const passwordReset = z.object({ profileId: accountProfileId, password: accountPassword });

/** 编辑弹窗打开时读取账号详情（含仓库范围）；只服务管理员。 */
export async function getAccessAccountDetailAction(
  profileId: string,
): Promise<{ success: true; data: AccessAccountDetailDto } | { success: false; error: string }> {
  try {
    const profile = uuidOrNull(profileId);
    if (!profile) throw new Error('ACCESS_ACCOUNT_NOT_FOUND');
    const detail = await getAccessAccount(profile);
    if (!detail) throw new Error('ACCESS_ACCOUNT_NOT_FOUND');
    return { success: true, data: detail };
  } catch (error) {
    return { success: false, error: messageOf(error) };
  }
}

export async function saveAccessRoleAction(input: RolePermissions & {
  roleId: string | null;
  name: string;
  description: string;
}): Promise<AccessRoleSaveResult> {
  return perform(async () => {
    const identity = await requireAccessAdmin();
    const roleId = uuidOrNull(input.roleId);
    const name = cleanText(input.name, 40);
    const description = cleanText(input.description, 240);
    const canViewInventory = input.canViewInventory === true;
    const canViewAmount = canViewInventory && input.canViewAmount === true;
    const canSuggestInventoryMapping = canViewInventory && input.canSuggestInventoryMapping === true;
    const canViewDomesticInventory = input.canViewDomesticInventory === true;
    const canViewShipment = input.canViewShipment === true;
    const { role } = await callAppRpc<{ role: SavedAccessRole }>(identity, 'catalog.save_access_role', [
      roleId,
      name,
      description,
      canViewInventory,
      canViewAmount,
      canSuggestInventoryMapping,
      canViewShipment && input.canViewShipmentValue === true,
      canViewDomesticInventory,
      canViewDomesticInventory && input.canViewDomesticInventoryValue === true,
      canViewShipment,
      input.canViewCatalog === true,
      input.canViewOperations === true,
      input.canViewSync === true,
      input.canViewProcurement === true,
      input.canViewDomesticDispatch === true,
    ]);
    return role;
  });
}

export async function deleteAccessRoleAction(roleId: string): Promise<AccessActionResult> {
  return perform(async () => {
    const identity = await requireAccessAdmin();
    const role = uuidOrNull(roleId);
    if (!role) throw new Error('ACCESS_ROLE_NOT_FOUND');
    await callAppRpc(identity, 'catalog.delete_access_role', [role]);
  });
}

export async function createAccessAccountAction(input: {
  displayName: string;
  phone: string;
  password: string;
  roleId: string;
  warehouseIds: string[];
  marketKeys: string[];
  isActive: boolean;
}): Promise<AccessActionResult> {
  return perform(async () => {
    const identity = await requireAccessAdmin();
    const { displayName, phone, password, roleId, warehouseIds, marketKeys, isActive } = newAccount.parse(input);
    const { authUserId, email } = await provisionAuthAccount({ password, name: displayName });
    try {
      await callAppRpc(identity, 'catalog.create_access_account',
        [authUserId, email, displayName, roleId, warehouseIds, isActive, marketKeys, phone]);
    } catch (error) {
      await deleteAuthAccount(authUserId).catch((cleanupError: unknown) => {
        console.error('清理未完成的手机号账号失败', cleanupError);
      });
      throw error;
    }
  });
}

export async function updateAccessAccountAction(input: {
  profileId: string;
  displayName: string;
  phone: string;
  roleId: string;
  isActive: boolean;
  warehouseIds: string[];
  marketKeys: string[];
}): Promise<AccessActionResult> {
  return perform(async () => {
    const identity = await requireAccessAdmin();
    const { profileId, displayName, phone, roleId, warehouseIds, marketKeys, isActive } = accountUpdate.parse(input);
    await callAppRpc(identity, 'catalog.update_access_account', [
      profileId, displayName, roleId, isActive, warehouseIds, marketKeys, phone,
    ]);
  });
}

export async function setAccessAccountActiveAction(input: {
  profileId: string;
  isActive: boolean;
}): Promise<AccessActionResult> {
  return perform(async () => {
    const identity = await requireAccessAdmin();
    const profileId = uuidOrNull(input.profileId);
    if (!profileId) throw new Error('ACCESS_ACCOUNT_NOT_FOUND');
    await callAppRpc(identity, 'catalog.set_access_account_active', [profileId, input.isActive === true]);
  });
}

export async function resetAccessPasswordAction(input: {
  profileId: string;
  password: string;
}): Promise<AccessActionResult> {
  return perform(async () => {
    const identity = await requireAccessAdmin();
    const { profileId, password } = passwordReset.parse(input);
    const target = await withAppDb(identity, async (client) => {
      const result = await client.query<{
        result: { authUserId: string | null; phone: string | null; email: string | null; isSystemAdmin: boolean } | null;
      }>('SELECT catalog.read_access_account($1) AS result', [profileId]);
      return result.rows[0]?.result ?? null;
    });
    if (!target?.authUserId) throw new Error('ACCESS_ACCOUNT_NOT_FOUND');
    if (!target.phone && (target.isSystemAdmin || isFeishuAccountEmail(target.email))) {
      throw new Error('ACCESS_ACCOUNT_PHONE_REQUIRED');
    }
    await setAuthAccountPassword(target.authUserId, password);
    // 成功改密后留痕：操作者由 audit.actor_id 记录，detail 只有目标与动作，不含密码/哈希。
    await callAppRpc(identity, 'catalog.record_access_password_reset', [profileId]);
  });
}

const roleV3 = z.object({
  roleId: z.guid().nullable(),
  name: z.string().trim().min(1).max(20),
  description: z.string().trim().max(200),
  roleType: z.enum(roleTypes),
  permissions: z.array(z.enum(permissionsCatalog.map(({ code }) => code))),
  overseasScope: z.enum(['all', 'assigned']),
  logisticsScope: z.enum(['all', 'assigned']),
  procurementScope: z.enum(['all', 'assigned', 'factory']),
  dispatchScope: z.enum(['all', 'warehouse']),
  warehouseIds: z.array(z.guid()),
  logisticsMarkets: z.array(z.string().trim().min(1).max(40)),
  domesticWarehouses: z.array(z.string().trim().min(1)),
  factories: z.array(z.string().trim().min(1)),
});

export async function saveAccessRoleV3Action(input: z.input<typeof roleV3>): Promise<AccessRoleSaveResult> {
  return perform(async () => {
    const identity = await requireAccessAdmin();
    const data = roleV3.parse(input);
    const { role } = await callAppRpc<{ role: SavedAccessRole }>(identity, 'catalog.save_access_role_v3', [
      data.roleId, data.name, data.description, data.roleType, data.permissions,
      data.overseasScope, data.logisticsScope, data.procurementScope, data.dispatchScope,
      data.warehouseIds, data.logisticsMarkets, data.domesticWarehouses, data.factories,
    ]);
    return role;
  });
}

const newAccountV3 = newAccount.omit({ warehouseIds: true, marketKeys: true, isActive: true });
const accountUpdateV3 = accountUpdate.omit({ warehouseIds: true, marketKeys: true, isActive: true });

export async function createAccessAccountV3Action(input: z.input<typeof newAccountV3>): Promise<AccessActionResult> {
  return perform(async () => {
    const identity = await requireAccessAdmin();
    const { displayName, phone, password, roleId } = newAccountV3.parse(input);
    const { authUserId, email } = await provisionAuthAccount({ password, name: displayName });
    try {
      await callAppRpc(identity, 'catalog.create_access_account_v3', [authUserId, email, displayName, roleId, phone]);
    } catch (error) {
      await deleteAuthAccount(authUserId).catch((cleanupError: unknown) => {
        console.error('清理未完成的手机号账号失败', cleanupError);
      });
      throw error;
    }
  });
}

export async function updateAccessAccountV3Action(input: z.input<typeof accountUpdateV3>): Promise<AccessActionResult> {
  return perform(async () => {
    const identity = await requireAccessAdmin();
    const { profileId, displayName, phone, roleId } = accountUpdateV3.parse(input);
    await callAppRpc(identity, 'catalog.update_access_account_v3', [profileId, displayName, roleId, phone]);
  });
}

const domesticWarehouseOption = z.object({
  code: z.string().trim().min(1).max(40),
  name: z.string().trim().min(1).max(60),
  isActive: z.boolean(),
});

export async function saveDomesticWarehouseOptionAction(input: z.input<typeof domesticWarehouseOption>): Promise<AccessActionResult> {
  return perform(async () => {
    const identity = await requireAccessAdmin();
    const { code, name, isActive } = domesticWarehouseOption.parse(input);
    await callAppRpc(identity, 'catalog.save_domestic_warehouse_option', [code, name, isActive]);
  });
}

export async function deleteAccessAccountAction(profileId: string): Promise<AccessActionResult> {
  return perform(async () => {
    const identity = await requireAccessAdmin();
    await callAppRpc(identity, 'catalog.delete_access_account', [accountProfileId.parse(profileId)]);
  });
}

const selfPasswordChange = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: accountPassword,
});

export async function changeMyPasswordAction(input: z.input<typeof selfPasswordChange>): Promise<AccessActionResult> {
  return perform(async () => {
    const actor = await requireActiveAuth();
    const authUser = await getP002AuthSessionUser();
    if (!authUser) throw new Error('未登录或账户已停用');
    const { currentPassword, newPassword } = selfPasswordChange.parse(input);
    await changeAuthAccountPassword(authUser.id, currentPassword, newPassword);
    await callAppRpc({ profileUserId: actor.id }, 'catalog.record_self_password_changed', []);
  }, false);
}
