import 'server-only';

import { createHash } from 'node:crypto';
import type { MyInventoryAccessDto } from '@/features/access/types';

/** 用同一标识比较两次服务端授权结果。 */
export function workspaceReadScope(userId: string, role: string, access: MyInventoryAccessDto | null) {
  if (!access) return null;
  const { warehouses, shipmentMarkets, ...permissions } = access;
  return createHash('sha256').update(JSON.stringify([
    userId, role, permissions, warehouses.map(({ id }) => id).sort(), [...shipmentMarkets].sort(),
  ])).digest('hex');
}
