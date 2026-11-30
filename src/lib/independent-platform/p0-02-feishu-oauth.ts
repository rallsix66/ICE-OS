import 'server-only';

import { createHash } from 'node:crypto';
import type { GenericOAuthConfig } from 'better-auth/plugins/generic-oauth';
import { z } from 'zod';

import type { P002RuntimeConfig } from './p0-02-config';

const tokenResponse = z.object({
  code: z.literal(0),
  access_token: z.string().min(1),
});

const userInfoResponse = z.object({
  code: z.literal(0),
  data: z.object({
    tenant_key: z.string().min(1),
    open_id: z.string().min(1),
    name: z.string().trim().min(1).max(100),
  }),
});

export function feishuOAuth(config: NonNullable<P002RuntimeConfig['feishu']>): GenericOAuthConfig<'feishu'> {
  return {
    providerId: 'feishu',
    clientId: config.appId,
    authorizationUrl: 'https://accounts.feishu.cn/open-apis/authen/v1/authorize',
    pkce: true,
    async getToken({ code, codeVerifier, redirectURI }) {
      const response = await fetch('https://open.feishu.cn/open-apis/authen/v2/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          client_id: config.appId,
          client_secret: config.appSecret,
          redirect_uri: redirectURI,
          code_verifier: codeVerifier,
          code,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error(`飞书登录换取凭证失败（HTTP ${response.status}）`);
      const token = tokenResponse.safeParse(await response.json());
      if (!token.success) throw new Error('飞书登录未返回有效凭证');

      // Generic OAuth 只持久化标准 token 字段。飞书凭证仅用于此次读取身份。
      return { raw: { accessToken: token.data.access_token } };
    },
    async getUserInfo({ raw }) {
      if (typeof raw?.accessToken !== 'string') return null;
      try {
        const response = await fetch('https://open.feishu.cn/open-apis/authen/v1/user_info', {
          headers: { Authorization: `Bearer ${raw.accessToken}` },
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) return null;
        const user = userInfoResponse.safeParse(await response.json());
        if (!user.success || user.data.data.tenant_key !== config.tenantKey) return null;

        const { name, open_id: openId } = user.data.data;
        const id = createHash('sha256')
          .update(JSON.stringify([config.appId, config.tenantKey, openId]))
          .digest('hex');
        return { id, name, email: `${id}@feishu.invalid`, emailVerified: false };
      } catch (error) {
        // Better Auth 的 callback 会把 null 转为登录失败，并返回登录页。
        console.error('读取飞书登录身份失败', error instanceof Error ? error.name : 'UnknownError');
        return null;
      }
    },
  };
}
