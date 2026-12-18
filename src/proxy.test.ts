import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { readFileSync, existsSync } from 'fs';
import { resolve } from 'path';
import { NextRequest } from 'next/server';
import { getInventoryAccessV3ForIdentity } from '@/features/access/server/reads';
import type { PermissionCode } from '@/features/access/permissions-catalog';
import { resolveDashboardHome, safeDashboardRedirect } from './lib/dashboard-home';
import { updateSession } from './lib/auth-middleware';

import { getCurrentActiveUser } from './lib/auth';
import { loadP002Config, type P002RuntimeConfig } from './lib/independent-platform/p0-02-config';
import { getP002AuthSessionUser } from './lib/independent-platform/p0-02-session';

vi.mock('@/features/access/server/reads', () => ({ getInventoryAccessV3ForIdentity: vi.fn() }));
vi.mock('./lib/auth', () => ({ getCurrentActiveUser: vi.fn() }));
vi.mock('./lib/independent-platform/p0-02-config', () => ({ loadP002Config: vi.fn() }));
vi.mock('./lib/independent-platform/p0-02-session', () => ({ getP002AuthSessionUser: vi.fn() }));

const user = { id: 'auth-user', email: 'user@example.test' };
const activeUser = {
  id: 'profile-user', email: user.email, displayName: 'User', roleName: 'admin', isActive: true as const,
  domesticWarehouseCode: null,
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(loadP002Config).mockReturnValue({ enabled: true } as P002RuntimeConfig);
  vi.mocked(getP002AuthSessionUser).mockResolvedValue(user);
  vi.mocked(getCurrentActiveUser).mockResolvedValue(activeUser);
  vi.mocked(getInventoryAccessV3ForIdentity).mockResolvedValue(null);
});

afterEach(() => vi.unstubAllEnvs());

const ROOT = resolve(__dirname, '..');

function readSrcFile(relativePath: string): string {
  return readFileSync(resolve(ROOT, relativePath), 'utf-8');
}

describe('NEXTJS16-PROXY-MIGRATION', () => {
  describe('文件存在性', () => {
    it('src/proxy.ts 存在', () => {
      expect(existsSync(resolve(ROOT, 'src/proxy.ts'))).toBe(true);
    });

    it('src/middleware.ts 已删除', () => {
      expect(existsSync(resolve(ROOT, 'src/middleware.ts'))).toBe(false);
    });
  });

  describe('proxy.ts 导出', () => {
    const content = readSrcFile('src/proxy.ts');

    it('导出名为 proxy 的函数（非 middleware）', () => {
      expect(content).toMatch(/export\s+async\s+function\s+proxy\s*\(/);
      expect(content).not.toMatch(/export\s+(async\s+)?function\s+middleware\s*\(/);
    });

    it('导出 config 对象', () => {
      expect(content).toMatch(/export\s+const\s+config\s*=/);
    });
  });

  describe('matcher 配置', () => {
    const content = readSrcFile('src/proxy.ts');

    it('matcher 有且仅有 /dashboard/:path* 与 /auth/login', () => {
      const matcherMatch = content.match(/matcher:\s*\[([^\]]+)\]/);
      expect(matcherMatch).not.toBeNull();
      const pathStrings = (matcherMatch![1].match(/'[^']*'/g) ?? []).map((value) => value.slice(1, -1));
      expect(pathStrings).toHaveLength(2);
      expect(pathStrings).toContain('/dashboard/:path*');
      expect(pathStrings).toContain('/auth/login');
    });
  });

  describe('认证保护逻辑', () => {
    const proxyContent = readSrcFile('src/proxy.ts');

    it('使用 Better Auth 会话守卫（本地 PostgreSQL），不再引用 Supabase', () => {
      expect(proxyContent).toMatch(/from\s+['"]@\/lib\/auth-middleware['"]/);
      expect(proxyContent).not.toMatch(/supabase/i);
    });

    it('proxy 函数体内调用 updateSession(request)', () => {
      expect(proxyContent).toMatch(/return\s+updateSession\s*\(\s*request\s*\)/);
    });
  });

  describe('会话守卫实现', () => {
    const middleware = readSrcFile('src/lib/auth-middleware.ts');

    it('不包含 Supabase 客户端或 cookie 刷新逻辑', () => {
      expect(middleware).not.toMatch(/supabase|createServerClient|createClient/i);
    });
  });

  describe('旧认证入口清理', () => {
    it('Supabase 服务端客户端目录已删除', () => {
      expect(existsSync(resolve(ROOT, 'src/lib/supabase'))).toBe(false);
    });

    it('旧 auth/callback 路由已删除', () => {
      expect(existsSync(resolve(ROOT, 'src/app/auth/callback'))).toBe(false);
    });
  });
});

describe('会话守卫的地址选择', () => {
  it('HTTPS 反代请求在进程内验证会话，并重定向到配置的网站地址', async () => {
    vi.stubEnv('P0_02_BETTER_AUTH_URL', 'https://iceos.example.test');
    const cookie = '__Secure-better-auth.session_token=present';
    const request = new NextRequest('https://127.0.0.1:3011/auth/login', {
      headers: { cookie, host: 'iceos.example.test', 'x-forwarded-proto': 'https' },
    });

    const result = await updateSession(request);

    expect(getP002AuthSessionUser).toHaveBeenCalledExactlyOnceWith(request.headers);
    expect(getCurrentActiveUser).toHaveBeenCalledExactlyOnceWith(user);
    expect(result.headers.get('location')).toBe('https://iceos.example.test/dashboard');
  });

  it('HTTPS 反代未登录请求回到网站的登录页', async () => {
    vi.stubEnv('P0_02_BETTER_AUTH_URL', 'https://iceos.example.test');
    vi.stubEnv('PORT', '3011');
    vi.mocked(getP002AuthSessionUser).mockResolvedValue(null);

    const result = await updateSession(new NextRequest('https://127.0.0.1:3011/dashboard/inventory'));

    expect(result.headers.get('location')).toBe('https://iceos.example.test/auth/login?redirect=%2Fdashboard%2Finventory');
  });

  it('未配置认证地址时继续使用当前本机请求地址', async () => {
    vi.stubEnv('P0_02_BETTER_AUTH_URL', undefined);
    vi.mocked(loadP002Config).mockReturnValue(null);

    const result = await updateSession(new NextRequest('http://localhost:3011/dashboard'));

    expect(getP002AuthSessionUser).not.toHaveBeenCalled();
    expect(result.headers.get('location')).toBe('http://localhost:3011/auth/login?redirect=%2Fdashboard');
  });
});

describe('成员登录落点', () => {
  beforeEach(() => {
    vi.stubEnv('P0_02_BETTER_AUTH_URL', 'http://localhost:3011');
    vi.mocked(getCurrentActiveUser).mockResolvedValue({ ...activeUser, roleName: 'operator', domesticWarehouseCode: 'xinlan' });
  });

  it.each<{ permissions: PermissionCode[]; path: string }>([
    { permissions: ['dispatch.view', 'catalog.view'], path: '/dashboard/domestic-dispatch' },
    { permissions: ['catalog.view'], path: '/dashboard/catalog' },
    { permissions: ['catalog.view', 'procurement.view'], path: '/dashboard/procurement' },
    { permissions: ['inventory.domestic.view'], path: '/dashboard/inventory' },
    { permissions: ['overview.view', 'dispatch.view'], path: '/dashboard' },
  ])('按授权顺序进入 $path', async ({ permissions, path }) => {
    vi.mocked(getInventoryAccessV3ForIdentity, { partial: true }).mockResolvedValue({ permissions });
    const result = await updateSession(new NextRequest('http://localhost:3011/auth/login'));
    expect(result.headers.get('location')).toBe('http://localhost:3011' + path);
    expect(getInventoryAccessV3ForIdentity).toHaveBeenCalledExactlyOnceWith({ profileUserId: activeUser.id });
  });

  it('成员访问业务直链时交由页面鉴权', async () => {
    const result = await updateSession(new NextRequest('http://localhost:3011/dashboard/catalog'));
    expect(result.headers.get('x-middleware-next')).toBe('1');
    expect(getInventoryAccessV3ForIdentity).not.toHaveBeenCalled();
  });

  it('登录页响应始终附带 no-store，并保留合法站内 redirect', async () => {
    vi.mocked(getP002AuthSessionUser).mockResolvedValueOnce(null);
    const loginPage = await updateSession(new NextRequest('http://localhost:3011/auth/login'));
    expect(loginPage.headers.get('cache-control')).toBe('no-store');

    vi.mocked(getInventoryAccessV3ForIdentity, { partial: true }).mockResolvedValue({ permissions: ['dispatch.view'] });
    const withRedirect = await updateSession(new NextRequest('http://localhost:3011/auth/login?redirect=%2Fdashboard%2Fprocurement'));
    expect(withRedirect.headers.get('location')).toBe('http://localhost:3011/dashboard/procurement');
    expect(withRedirect.headers.get('cache-control')).toBe('no-store');

    const unsafeRedirect = await updateSession(new NextRequest('http://localhost:3011/auth/login?redirect=%2F%2Fevil.test'));
    expect(unsafeRedirect.headers.get('location')).toBe('http://localhost:3011/dashboard/domestic-dispatch');
  });

  it('共用落点与安全重定向校验', () => {
    expect(resolveDashboardHome(['procurement.view'])).toBe('/dashboard/procurement');
    expect(resolveDashboardHome([])).toBeNull();
    expect(safeDashboardRedirect('/dashboard/domestic-dispatch?tab=archived')).toBe('/dashboard/domestic-dispatch?tab=archived');
    expect(safeDashboardRedirect('//evil.test')).toBeNull();
    expect(safeDashboardRedirect('/auth/login')).toBeNull();
  });
});

describe('会话守卫的权限边界', () => {
  it('由商品图片路由自行鉴权', async () => {
    const request = new NextRequest('http://localhost:3011/dashboard/catalog/34de52ce-103f-41b0-9f45-c87706d29585/image');
    const result = await updateSession(request);

    expect(result.headers.get('x-middleware-next')).toBe('1');
    expect(loadP002Config).not.toHaveBeenCalled();
    expect(getP002AuthSessionUser).not.toHaveBeenCalled();
    expect(getCurrentActiveUser).not.toHaveBeenCalled();
  });

  it('会话仍有效的停用账号交给控制台布局显示阻断页', async () => {
    vi.mocked(getCurrentActiveUser).mockResolvedValueOnce(null);
    vi.stubEnv('P0_02_BETTER_AUTH_URL', 'http://localhost:3011');

    const result = await updateSession(new NextRequest('http://localhost:3011/dashboard'));

    expect(result.headers.get('x-middleware-next')).toBe('1');
    expect(result.headers.get('location')).toBeNull();
  });
});
