import 'server-only';

import { createHash } from 'node:crypto';
import type { MyInventoryAccessV3Dto } from '@/features/access/types';

/** 用同一标识比较两次服务端授权结果。 */
export function workspaceReadScope(userId: string, role: string, access: MyInventoryAccessV3Dto | null) {
  if (!access) return null;
  const { warehouses, shipmentMarkets, domesticWarehouses, factories, ...permissions } = access;
  return createHash('sha256').update(JSON.stringify([
    userId, role, permissions, warehouses.map(({ id }) => id).sort(), [...shipmentMarkets].sort(),
    [...domesticWarehouses].sort(), [...factories].sort(),
  ])).digest('hex');
}
