import { getInventoryAccessV3ForIdentity } from '@/features/access/server/reads';
import { getCurrentActiveUser } from '@/lib/auth';
import { workspaceReadScope } from '@/ui/ice-v4/workspace-read-scope';

export async function GET() {
  const headers = { 'Cache-Control': 'private, no-store' };
  const user = await getCurrentActiveUser();
  if (!user) return new Response(null, { status: 401, headers });
  const access = await getInventoryAccessV3ForIdentity({ profileUserId: user.id });
  const scope = workspaceReadScope(user.id, user.roleName, access);
  return scope ? new Response(scope, { headers }) : new Response(null, { status: 403, headers });
}
