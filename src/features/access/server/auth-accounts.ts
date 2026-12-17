import 'server-only';

import { randomUUID } from 'node:crypto';

import { betterAuth } from 'better-auth';
import type { BetterAuthOptions } from 'better-auth';
import { Pool } from 'pg';

import { requireP002Config } from '@/lib/independent-platform/p0-02-config';

// 账号管理使用与登录实例相同的认证库和密码哈希。
type AuthInstance = ReturnType<typeof betterAuth<BetterAuthOptions>>;

let provisionAuth: AuthInstance | null = null;

function getProvisionAuth(): AuthInstance {
  if (provisionAuth) return provisionAuth;
  const config = requireP002Config();
  const provisionPool = new Pool({
    connectionString: config.authDatabaseUrl,
    max: 3,
    idleTimeoutMillis: 5_000,
    connectionTimeoutMillis: 5_000,
  });
  provisionAuth = betterAuth({
    appName: 'iceos',
    baseURL: config.betterAuthUrl,
    basePath: '/api/auth',
    secret: config.betterAuthSecret,
    database: provisionPool,
    emailAndPassword: { enabled: true, disableSignUp: false },
    session: { cookieCache: { enabled: false } },
    rateLimit: { enabled: false },
    trustedOrigins: [config.betterAuthUrl],
  }) as unknown as AuthInstance;
  return provisionAuth;
}

/** Better Auth 需要邮箱字段，手机号账号使用不可投递的内部地址。 */
export async function provisionAuthAccount(input: {
  password: string;
  name: string;
}): Promise<{ authUserId: string; email: string }> {
  const auth = getProvisionAuth();
  const email = 'iceos-' + randomUUID() + '@phone.invalid';
  const created = await auth.api.signUpEmail({
    body: { email, password: input.password, name: input.name },
  });
  return { authUserId: created.user.id, email };
}

export async function setAuthAccountPassword(authUserId: string, password: string): Promise<void> {
  const { password: hasher, internalAdapter } = await getProvisionAuth().$context;
  const hash = await hasher.hash(password);
  if (await internalAdapter.findCredentialAccount(authUserId)) {
    await internalAdapter.updatePassword(authUserId, hash);
  } else {
    await internalAdapter.createAccount({
      userId: authUserId,
      providerId: 'credential',
      accountId: authUserId,
      password: hash,
    });
  }
}

/** 建号业务写失败时，清理刚创建的认证账号。 */
export async function deleteAuthAccount(authUserId: string): Promise<void> {
  const { internalAdapter } = await getProvisionAuth().$context;
  await internalAdapter.deleteUser(authUserId);
}

export async function changeAuthAccountPassword(authUserId: string, currentPassword: string, newPassword: string) {
  const { password, internalAdapter } = await getProvisionAuth().$context;
  const credential = await internalAdapter.findCredentialAccount(authUserId);
  if (!credential?.password || !await password.verify({ hash: credential.password, password: currentPassword })) {
    throw new Error('ACCESS_ACCOUNT_CURRENT_PASSWORD_INVALID');
  }
  await internalAdapter.updatePassword(authUserId, await password.hash(newPassword));
}
