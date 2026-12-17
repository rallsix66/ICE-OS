import { NextResponse, type NextRequest } from 'next/server';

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
    const routes = [
      ['overview.view', '/dashboard'],
      ['dispatch.view', '/dashboard/domestic-dispatch'],
      ['procurement.view', '/dashboard/procurement'],
      ['inventory.domestic.view', '/dashboard/inventory'],
      ['inventory.overseas.view', '/dashboard/inventory'],
      ['shipment.view', '/dashboard/in-transit'],
      ['catalog.view', '/dashboard/catalog'],
      ['operations.view_self', '/dashboard/operations'],
      ['sync.view', '/dashboard/sync'],
    ];
    const home = actor?.roleName === 'admin'
      ? '/dashboard' : routes.find(([permission]) => permissions.includes(permission))?.[1] ?? '/dashboard';
    return NextResponse.redirect(new URL(home, authOrigin));
  }
  if (!user && pathname.startsWith('/dashboard')) {
    const loginUrl = new URL('/auth/login', authOrigin);
    loginUrl.searchParams.set('redirect', pathname);
    return NextResponse.redirect(loginUrl);
  }
  return NextResponse.next({ request });
}
