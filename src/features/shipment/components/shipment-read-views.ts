import { invalidateWorkspaceReadViews } from '@/ui/ice-v4/workspace-read-view';

export function invalidateShipmentViews() {
  invalidateWorkspaceReadViews('/dashboard/in-transit', '/dashboard/inventory', '/dashboard', '/dashboard/operations');
}
