import { getP002AuthSessionUser } from '@/lib/independent-platform/p0-02-session';
import { getCurrentActiveUser } from '@/lib/auth';
import { loadP002Config } from '@/lib/independent-platform/p0-02-config';

export async function GET() {
  if (!loadP002Config()) {
    return new Response(null, { status: 404 });
  }
  const user = await getP002AuthSessionUser();
  if (!user) {
    return new Response(null, { status: 401, headers: { 'Cache-Control': 'no-store' } });
  }
  const activeUser = await getCurrentActiveUser(user);
  const headers = new Headers({ 'Cache-Control': 'no-store' });
  if (activeUser?.domesticWarehouseCode) headers.set('X-ICEOS-Domestic-Warehouse', '1');
  return new Response(null, { status: 204, headers });
}
