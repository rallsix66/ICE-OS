import 'server-only';

import { headers } from 'next/headers';

import { getP002BetterAuth } from './p0-02-auth';
import { loadP002Config } from './p0-02-config';
import { resolveProfileUserId } from './p0-02-tx-context';

export type P002AuthSessionUser = { id: string; email?: string };

export async function getP002AuthSessionUser(requestHeaders?: Headers): Promise<P002AuthSessionUser | null> {
  const config = loadP002Config();
  if (!config) {
    return null;
  }
  const auth = getP002BetterAuth();
  const session = await auth.api.getSession({ headers: requestHeaders ?? await headers() });
  if (!session?.user?.id) {
    return null;
  }
  return { id: session.user.id, email: session.user.email ?? undefined };
}

export async function getP002ProfileUserId(authUserId?: string): Promise<string | null> {
  const userId = authUserId ?? (await getP002AuthSessionUser())?.id;
  if (!userId) return null;
  try {
    return await resolveProfileUserId(userId);
  } catch {
    return null;
  }
}
