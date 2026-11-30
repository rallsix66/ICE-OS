import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadP002Config } from './p0-02-config';

const env = {
  P0_02_ENABLED: 'true',
  P0_02_RUN_ID: 'run-feishu-test',
  P0_02_APP_DATABASE_URL: 'postgres://app_user@127.0.0.1:59345/iceos_run_feishu_test',
  P0_02_SYNC_DATABASE_URL: 'postgres://sync_user@127.0.0.1:59345/iceos_run_feishu_test',
  P0_02_AUTH_DATABASE_URL: 'postgres://auth_user@127.0.0.1:59345/iceos_run_feishu_test',
  P0_02_EXPECTED_HOST: '127.0.0.1',
  P0_02_EXPECTED_PORT: '59345',
  P0_02_EXPECTED_DATABASE: 'iceos_run_feishu_test',
  P0_02_EXPECTED_APP_USER: 'app_user',
  P0_02_EXPECTED_SYNC_USER: 'sync_user',
  P0_02_EXPECTED_AUTH_USER: 'auth_user',
  P0_02_BETTER_AUTH_SECRET: 'test-auth-secret',
  P0_02_BETTER_AUTH_URL: 'http://127.0.0.1:3011',
  P0_02_FEISHU_APP_ID: undefined,
  P0_02_FEISHU_APP_SECRET: undefined,
  P0_02_FEISHU_TENANT_KEY: undefined,
};

function configureFeishu(authUrl: string) {
  vi.stubEnv('P0_02_BETTER_AUTH_URL', authUrl);
  vi.stubEnv('P0_02_FEISHU_APP_ID', 'cli_test');
  vi.stubEnv('P0_02_FEISHU_APP_SECRET', 'test-secret');
  vi.stubEnv('P0_02_FEISHU_TENANT_KEY', 'tenant-test');
}

describe('Feishu login configuration', () => {
  beforeEach(() => {
    for (const [key, value] of Object.entries(env)) {
      vi.stubEnv(key, value);
    }
  });

  afterEach(() => vi.unstubAllEnvs());

  it('preserves the local password-login configuration without Feishu credentials', () => {
    const config = loadP002Config();
    expect(config?.betterAuthUrl).toBe('http://127.0.0.1:3011');
    expect(config?.feishu).toBeUndefined();
  });

  it('accepts the configured HTTPS origin and all Feishu credentials', () => {
    configureFeishu('https://iceos.example.test/');
    expect(loadP002Config()).toMatchObject({
      betterAuthUrl: 'https://iceos.example.test',
      feishu: { appId: 'cli_test', appSecret: 'test-secret', tenantKey: 'tenant-test' },
    });
  });

  it('rejects incomplete Feishu credentials', () => {
    vi.stubEnv('P0_02_FEISHU_APP_ID', 'cli_test');
    expect(() => loadP002Config()).toThrow(/同时配置/);
  });

  it('preserves loopback-only auth without Feishu credentials', () => {
    vi.stubEnv('P0_02_BETTER_AUTH_URL', 'https://iceos.example.test');
    expect(() => loadP002Config()).toThrow(/必须指向本机/);
  });

  it('requires an HTTPS origin for external Feishu login', () => {
    configureFeishu('http://iceos.example.test');
    expect(() => loadP002Config()).toThrow(/HTTPS 网站根地址/);
  });

  it.each([
    'https://iceos.example.test/api/auth/callback/feishu',
    'https://iceos.example.test/?query=value',
    'https://iceos.example.test/#fragment',
    'https://user:password@iceos.example.test',
  ])('rejects a non-origin auth URL %s', (url) => {
    configureFeishu(url);
    expect(() => loadP002Config()).toThrow(/必须是网站根地址/);
  });
});
