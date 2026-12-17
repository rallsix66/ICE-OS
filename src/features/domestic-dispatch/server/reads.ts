import 'server-only';

import { notFound, redirect } from 'next/navigation';
import { getCurrentActiveUser } from '@/lib/auth';
import { getInventoryAccessV3ForIdentity } from '@/features/access/server/reads';
import { withReadOnlyAppDb, type DbIdentity } from '@/lib/database/app-db';
import type { DispatchData, OutboundFilter } from './orders';

export async function getDispatchActor() {
  const actor = await getCurrentActiveUser();
  if (!actor) return null;
  const access = await getInventoryAccessV3ForIdentity({ profileUserId: actor.id });
  return actor.roleName === 'admin' || access?.permissions.includes('dispatch.view') ? actor : null;
}

export type DispatchArchivedPage = Pick<DispatchData, 'capabilities' | 'domesticWarehouses'> & {
  total: number;
  pendingOutboundCount: number;
  doneOutboundCount: number;
  limit: number;
  offset: number;
  orders: DispatchData['orders'];
  targetOrder: DispatchData['orders'][number] | null;
};

export async function readDispatchArchivedPage(identity: DbIdentity, q: string, page: number, limit: number, orderId?: string, outboundStatus: OutboundFilter = 'all') {
  return withReadOnlyAppDb(identity, async (client) => {
    const { rows } = await client.query<{ data: DispatchArchivedPage }>(
      'SELECT catalog.read_domestic_dispatch_archived_page($1,$2,$3,$4,$5) AS data',
      [q || null, limit, (page - 1) * limit, orderId ?? null, outboundStatus],
    );
    return rows[0].data;
  });
}

export async function readDispatch(archived?: { q: string; page: number; orderId?: string }) {
  const actor = await getDispatchActor();
  if (!actor) {
    if (!await getCurrentActiveUser()) redirect('/auth/login');
    notFound();
  }
  const identity = { profileUserId: actor.id };
  const [data, history] = await Promise.all([
    withReadOnlyAppDb(identity, async (client) =>
      (await client.query<{ data: DispatchData & { archivedCount: number } }>(
        "SELECT catalog.read_domestic_dispatch_active() || jsonb_build_object('routeOptions',catalog.read_dispatch_route_options()) AS data",
      )).rows[0].data,
    ),
    archived ? readDispatchArchivedPage(identity, archived.q, archived.page, 50, archived.orderId) : null,
  ]);
  return { data, history };
}
