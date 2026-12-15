import { NextResponse, type NextRequest } from 'next/server';

import { loadP002Config } from './independent-platform/p0-02-config';

export async function updateSession(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  if (/^\/dashboard\/catalog\/[^/]+\/image$/.test(pathname)) {
    return NextResponse.next({ request });
  }

  const authOrigin = process.env.P0_02_BETTER_AUTH_URL || request.url;
  let authenticated = false;
  let warehouseOnly = false;
  if (loadP002Config()) {
    const [{ getCurrentActiveUser }, { getP002AuthSessionUser }] = await Promise.all([
      import('./auth'),
      import('./independent-platform/p0-02-session'),
    ]);
    const user = await getP002AuthSessionUser(request.headers);
    authenticated = user !== null;
    const activeUser = user ? await getCurrentActiveUser(user) : null;
    warehouseOnly = Boolean(activeUser?.domesticWarehouseCode);
  }
  const warehouseHome = '/dashboard/domestic-dispatch';

  if (authenticated && pathname === '/auth/login') {
    return NextResponse.redirect(new URL(warehouseOnly ? warehouseHome : '/dashboard', authOrigin));
  }
  if (!authenticated && pathname.startsWith('/dashboard')) {
    const loginUrl = new URL('/auth/login', authOrigin);
    loginUrl.searchParams.set('redirect', pathname);
    return NextResponse.redirect(loginUrl);
  }
  if (warehouseOnly && pathname !== warehouseHome) {
    return new NextResponse('无权访问此页面。', {
      status: 403,
      headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
  return NextResponse.next({ request });
}
