import { NextResponse, type NextRequest } from 'next/server';

// 路由会话守卫 —— 只使用 Better Auth 的 P0-02 session 探针，不再回退旧认证。
async function hasValidSession(request: NextRequest, probeOrigin: string): Promise<boolean> {
  const probeUrl = new URL('/api/p0-02/session', probeOrigin);
  try {
    const response = await fetch(probeUrl, {
      method: 'GET',
      headers: {
        cookie: request.headers.get('cookie') ?? '',
      },
      cache: 'no-store',
    });
    return response.status === 204;
  } catch {
    return false;
  }
}

export async function updateSession(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  const authOrigin = process.env.P0_02_BETTER_AUTH_URL || request.url;
  const port = process.env.PORT;
  // 反代的 HTTPS 是浏览器侧协议，预览服务的会话探针仍走本机 HTTP。
  const probeOrigin = port && new URL(authOrigin).protocol === 'https:'
    ? `http://127.0.0.1:${port}`
    : request.url;
  const authenticated = await hasValidSession(request, probeOrigin);

  if (authenticated && pathname === '/auth/login') {
    return NextResponse.redirect(new URL('/dashboard', authOrigin));
  }
  if (!authenticated && pathname.startsWith('/dashboard')) {
    const loginUrl = new URL('/auth/login', authOrigin);
    loginUrl.searchParams.set('redirect', pathname);
    return NextResponse.redirect(loginUrl);
  }
  return NextResponse.next({ request });
}
