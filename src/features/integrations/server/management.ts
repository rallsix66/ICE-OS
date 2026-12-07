import 'server-only';

import { getConfiguredCrmInventoryAccess } from '../crm/auth';

export async function getIntegrationManagementAccess() {
  const member = await getConfiguredCrmInventoryAccess();
  if (member.ok) return { status: 'ready', access: member.access } as const;
  return {
    status: member.status === 503 ? 'unconfigured' : 'forbidden',
    access: member.access,
  } as const;
}
