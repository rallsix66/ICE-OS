import 'server-only';

import { notFound, redirect } from 'next/navigation';
import { getCurrentActiveUser } from '@/lib/auth';
import { getInventoryAccessForIdentity } from '@/features/access/server/reads';
import { withReadOnlyAppDb } from '@/lib/database/app-db';
import type { DispatchData } from './orders';

export async function getDispatchActor() {
  const actor = await getCurrentActiveUser();
  if (!actor) return null;
  const access = await getInventoryAccessForIdentity({ profileUserId: actor.id });
  return access?.canViewDomesticDispatch ? actor : null;
}

export async function readDispatch() {
  const actor = await getDispatchActor();
  if (!actor) {
    if (!await getCurrentActiveUser()) redirect('/auth/login');
    notFound();
  }
  return withReadOnlyAppDb({ profileUserId: actor.id }, async (client) =>
    (await client.query<{ data: DispatchData }>(
      "SELECT catalog.read_domestic_dispatch() || jsonb_build_object('routeOptions',catalog.read_dispatch_route_options()) AS data",
    )).rows[0].data,
  );
}
