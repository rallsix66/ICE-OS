import 'server-only';

import { getInventoryAccessV3ForIdentity } from '@/features/access/server/reads';
import { requireActiveAdmin, requireActiveAuth } from '@/lib/auth';
import { isIndependentPlatformRuntime } from '@/lib/database/runtime';
import type { DbIdentity } from '@/lib/database/app-db';

export type CatalogAction = 'catalog:read' | 'catalog:write' | 'history:read' | 'amount:read' | 'evidence:read';

/** No client permission flags are consumed: the server policy is active-admin only. */
export async function requireCatalogAdmin(action: CatalogAction = 'catalog:read'): Promise<DbIdentity> {
  if (!isIndependentPlatformRuntime()) throw new Error('CATALOG_UNAVAILABLE');
  const actor = await requireActiveAdmin();
  // This explicit allowlist also makes new action additions fail closed.
  if (!['catalog:read', 'catalog:write', 'history:read', 'amount:read', 'evidence:read'].includes(action)) {
    throw new Error('CATALOG_FORBIDDEN');
  }
  return { profileUserId: actor.id };
}

export async function requireCatalogPermission(permission: 'catalog.edit' | 'catalog.view_cost') {
  if (!isIndependentPlatformRuntime()) throw new Error('CATALOG_UNAVAILABLE');
  const actor = await requireActiveAuth();
  const identity = { profileUserId: actor.id, isAdmin: actor.roleName === 'admin' };
  if (!identity.isAdmin) {
    const access = await getInventoryAccessV3ForIdentity(identity);
    if (!access?.permissions.includes(permission)) throw new Error('CATALOG_FORBIDDEN');
  }
  return identity;
}
