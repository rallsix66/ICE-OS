import 'server-only';

import { timingSafeEqual } from 'node:crypto';
import { getInventoryAccessForIdentity } from '@/features/access/server/reads';
import type { MyInventoryAccessDto } from '@/features/access/types';
import { isUuid } from '@/features/inventory/model';
import type { DbIdentity } from '@/lib/database/app-db';

type CrmInventoryAccess =
  | { ok: true; identity: DbIdentity; access: MyInventoryAccessDto }
  | { ok: false; status: 401 | 403 | 503 };

function readConfiguration() {
  const token = process.env.ICEOS_CRM_API_TOKEN?.trim();
  const profileUserId = process.env.ICEOS_CRM_PROFILE_ID?.trim();
  if (!token || /[\s,]/.test(token) || !profileUserId || !isUuid(profileUserId)) return null;
  return { token, profileUserId };
}

async function readMember(profileUserId: string) {
  const identity = { profileUserId };
  const access = await getInventoryAccessForIdentity(identity);
  if (!access || access.isAdmin) return { ok: false, status: 403, access: null } as const;
  if (!access.canViewCatalog ||
      !(access.canViewInventory || access.canViewDomesticInventory || access.canViewShipment)) {
    return { ok: false, status: 403, access } as const;
  }
  return { ok: true, identity, access } as const;
}

export async function getConfiguredCrmInventoryAccess() {
  const configured = readConfiguration();
  return configured ? readMember(configured.profileUserId) : { ok: false, status: 503, access: null } as const;
}

export async function getCrmInventoryAccess(request: Request): Promise<CrmInventoryAccess> {
  const configured = readConfiguration();
  if (!configured) return { ok: false, status: 503 };

  const bearer = /^Bearer +([^\s,]+)$/i.exec(request.headers.get('authorization') ?? '');
  if (!bearer) return { ok: false, status: 401 };
  const supplied = Buffer.from(bearer[1]);
  const expected = Buffer.from(configured.token);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return { ok: false, status: 401 };
  }

  const member = await readMember(configured.profileUserId);
  return member.ok ? member : { ok: false, status: member.status };
}
