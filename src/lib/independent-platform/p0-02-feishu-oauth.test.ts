import { createHash } from 'node:crypto';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { genericOAuth } from 'better-auth/plugins/generic-oauth';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { feishuOAuth } from './p0-02-feishu-oauth';

const baseURL = 'https://iceos.example.test';
const provider = feishuOAuth({ appId: 'cli_test', appSecret: 'test-secret', tenantKey: 'company-tenant' });

function setup() {
  const records = { user: [], account: [], session: [], verification: [] };
  const auth = betterAuth({
    baseURL,
    secret: 'test-only-secret-for-iceos-oauth-0123456789',
    database: memoryAdapter(records),
    account: { accountLinking: { enabled: false } },
    onAPIError: { errorURL: `${baseURL}/auth/login?feishu=failed` },
    plugins: [genericOAuth({ config: [provider] })],
  });

  return {
    records,
    async signIn() {
      const start = await auth.handler(new Request(`${baseURL}/api/auth/sign-in/social`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', origin: baseURL },
        body: JSON.stringify({ provider: 'feishu', callbackURL: '/dashboard', disableRedirect: true }),
      }));
      expect(start.status).toBe(200);
      const { url } = await start.json();
      const authorization = new URL(url);
      expect(authorization.origin).toBe('https://accounts.feishu.cn');
      expect(authorization.searchParams.get('redirect_uri')).toBe(`${baseURL}/api/auth/callback/feishu`);
      expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
      expect(authorization.searchParams.has('scope')).toBe(false);
      const state = authorization.searchParams.get('state');
      expect(state).toBeTruthy();
      const cookie = start.headers.getSetCookie().map((setCookie) => setCookie.split(';')[0]).join('; ');
      return auth.handler(new Request(`${baseURL}/api/auth/callback/feishu?code=code-test&state=${state}`, {
        headers: { cookie },
      }));
    },
  };
}

function mockFeishuUser(tenantKey: string) {
  const fetch = vi.fn(async () => Response.json({
    code: 0,
    data: { tenant_key: tenantKey, open_id: 'ou_user_test', name: '测试同事', email: 'person@example.test' },
  })).mockImplementationOnce(async () => Response.json({ code: 0, access_token: 'test-user-token' }));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

afterEach(() => vi.unstubAllGlobals());

describe('飞书网页登录', () => {
  it('基于经过验证的飞书身份创建一个账号，重复登录复用账号且无需保存飞书凭证', async () => {
    const { records, signIn } = setup();
    const fetch = mockFeishuUser('company-tenant');

    const first = await signIn();
    expect(first.headers.get('location')).toBe('/dashboard');
    expect(first.headers.getSetCookie().some((cookie) => cookie.includes('session_token='))).toBe(true);
    const accountId = createHash('sha256')
      .update(JSON.stringify(['cli_test', 'company-tenant', 'ou_user_test']))
      .digest('hex');
    expect(records.user).toEqual([expect.objectContaining({ name: '测试同事', email: `${accountId}@feishu.invalid` })]);
    expect(records.account).toEqual([expect.objectContaining({ providerId: 'feishu', accountId })]);
    expect(JSON.stringify(records.account)).not.toContain('test-user-token');
    expect(fetch).toHaveBeenNthCalledWith(1, 'https://open.feishu.cn/open-apis/authen/v2/oauth/token', expect.objectContaining({
      body: expect.stringContaining('code_verifier'),
    }));
    expect(fetch).toHaveBeenNthCalledWith(2, 'https://open.feishu.cn/open-apis/authen/v1/user_info', expect.objectContaining({
      headers: { Authorization: 'Bearer test-user-token' },
    }));

    mockFeishuUser('company-tenant');
    const second = await signIn();
    expect(second.headers.get('location')).toBe('/dashboard');
    expect(records.user).toHaveLength(1);
    expect(records.account).toHaveLength(1);
  });

  it('外部租户无法创建本地账号或会话', async () => {
    const { records, signIn } = setup();
    mockFeishuUser('different-tenant');
    const response = await signIn();
    expect(response.headers.get('location')).toContain('/auth/login?feishu=failed');
    expect(records.user).toHaveLength(0);
    expect(records.account).toHaveLength(0);
    expect(records.session).toHaveLength(0);
  });
});
