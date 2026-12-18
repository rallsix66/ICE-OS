import { NextResponse, type NextRequest } from 'next/server';

import { resolveDashboardHome, safeDashboardRedirect } from './dashboard-home';
import { loadP002Config } from './independent-platform/p0-02-config';

export async function updateSession(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  if (/^\/dashboard\/catalog\/[^/]+\/image$/.test(pathname)) {
    return NextResponse.next({ request });
  }

  const authOrigin = process.env.P0_02_BETTER_AUTH_URL || request.url;
  const user = loadP002Config()
    ? await (await import('./independent-platform/p0-02-session')).getP002AuthSessionUser(request.headers)
    : null;
  if (user && pathname === '/auth/login') {
    const [{ getCurrentActiveUser }, { getInventoryAccessV3ForIdentity }] = await Promise.all([
      import('./auth'),
      import('@/features/access/server/reads'),
    ]);
    const actor = await getCurrentActiveUser(user);
    const access = actor && await getInventoryAccessV3ForIdentity({ profileUserId: actor.id });
    const permissions: readonly string[] = access ? access.permissions : [];
    const home = actor?.roleName === 'admin'
      ? '/dashboard' : resolveDashboardHome(permissions) ?? '/dashboard';
    const requested = safeDashboardRedirect(request.nextUrl.searchParams.get('redirect'));
    const destination = requested && requested !== '/dashboard' ? requested : home;
    const response = NextResponse.redirect(new URL(destination, authOrigin));
    response.headers.set('Cache-Control', 'no-store');
    return response;
  }
  if (!user && pathname.startsWith('/dashboard')) {
    const loginUrl = new URL('/auth/login', authOrigin);
    loginUrl.searchParams.set('redirect', pathname);
    const response = NextResponse.redirect(loginUrl);
    response.headers.set('Cache-Control', 'no-store');
    return response;
  }
  const response = NextResponse.next({ request });
  if (pathname === '/auth/login') {
    response.headers.set('Cache-Control', 'no-store');
  }
  return response;
}
