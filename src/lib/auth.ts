// 服务端认证工具 — 获取当前用户、角色、权限校验。
// 认证统一使用 Better Auth（本地 PostgreSQL）；旧 Supabase 登录回退已移除。
import { cache } from 'react';
import { withAppDb } from '@/lib/database/app-db';
import { getP002AuthSessionUser, getP002ProfileUserId, type P002AuthSessionUser } from '@/lib/independent-platform/p0-02-session';

export interface CurrentUser {
  id: string;
  email: string | undefined;
  displayName: string;
  roleName: string;
}

interface CachedAuthProfile {
  authUser: { id: string; email?: string } | null;
  profile: { display_name: string | null; is_active: boolean; domestic_warehouse_code: string | null; role: { name: string } | null } | null;
  profileError: string | null;
}

async function loadProfileForUser(profileUserId: string): Promise<{
  profile: CachedAuthProfile['profile'];
  profileError: string | null;
}> {
  return withAppDb({ profileUserId }, async (client) => {
    const result = await client.query<{
      display_name: string;
      is_active: boolean;
      role_name: string | null;
      domestic_warehouse_code: string | null;
    }>(
      `SELECT p.display_name, p.is_active, p.domestic_warehouse_code, r.name AS role_name
       FROM profiles p
       JOIN role r ON r.id = p.role_id
       WHERE p.id = $1
       LIMIT 1`,
      [profileUserId],
    );
    if (result.rowCount === 0) {
      return { profile: null, profileError: null };
    }
    const row = result.rows[0]!;
    return {
      profile: {
        display_name: row.display_name,
        is_active: row.is_active,
        domestic_warehouse_code: row.domestic_warehouse_code,
        role: { name: row.role_name ?? 'operator' },
      },
      profileError: null,
    };
  });
}

const cachedGetAuthProfile = cache(async (verifiedUser?: P002AuthSessionUser): Promise<CachedAuthProfile> => {
  const sessionUser = verifiedUser ?? await getP002AuthSessionUser();
  if (!sessionUser) {
    return { authUser: null, profile: null, profileError: null };
  }
  const profileUserId = await getP002ProfileUserId(sessionUser.id);
  if (!profileUserId) {
    return { authUser: null, profile: null, profileError: null };
  }
  try {
    const { profile, profileError } = await loadProfileForUser(profileUserId);
    return {
      authUser: { id: profileUserId, email: sessionUser.email },
      profile,
      profileError,
    };
  } catch {
    return {
      authUser: { id: profileUserId, email: sessionUser.email },
      profile: null,
      profileError: '数据库错误：无法获取用户资料',
    };
  }
});

export async function getCurrentUser(): Promise<CurrentUser | null> {
  const { authUser, profile } = await cachedGetAuthProfile(undefined);
  if (!authUser) return null;

  return {
    id: authUser.id,
    email: authUser.email,
    displayName: profile?.display_name ?? authUser.email?.split('@')[0] ?? '用户',
    roleName: profile?.role?.name ?? 'operator',
  };
}

export async function requireAdmin(): Promise<CurrentUser> {
  const user = await getCurrentUser();
  if (!user) throw new Error('未登录');
  if (user.roleName !== 'admin') throw new Error('无权限：需要管理员角色');
  return user;
}

export async function requireAuth(): Promise<CurrentUser> {
  const user = await getCurrentUser();
  if (!user) throw new Error('未登录');
  return user;
}

export interface CurrentActiveUser extends CurrentUser {
  isActive: true;
  domesticWarehouseCode: string | null;
}

export async function getCurrentActiveUser(verifiedUser?: P002AuthSessionUser): Promise<CurrentActiveUser | null> {
  const { authUser, profile, profileError } = await cachedGetAuthProfile(verifiedUser);
  if (!authUser) return null;
  if (profileError) throw new Error(profileError);
  if (!profile || !profile.is_active) return null;

  return {
    id: authUser.id,
    email: authUser.email,
    displayName: profile.display_name ?? authUser.email?.split('@')[0] ?? '用户',
    roleName: profile.role?.name ?? 'operator',
    isActive: true,
    domesticWarehouseCode: profile.domestic_warehouse_code,
  };
}

export async function requireActiveAuth(): Promise<CurrentActiveUser> {
  const user = await getCurrentActiveUser();
  if (!user) throw new Error('未登录或账户已停用');
  return user;
}

export async function requireActiveAdmin(): Promise<CurrentActiveUser> {
  const user = await getCurrentActiveUser();
  if (!user) throw new Error('未登录或账户已停用');
  if (user.roleName !== 'admin') throw new Error('无权限：需要管理员角色');
  return user;
}
