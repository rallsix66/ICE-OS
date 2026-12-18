const MEMBER_HOME_ROUTES = [
  ['overview.view', '/dashboard'],
  ['dispatch.view', '/dashboard/domestic-dispatch'],
  ['procurement.view', '/dashboard/procurement'],
  ['inventory.domestic.view', '/dashboard/inventory'],
  ['inventory.overseas.view', '/dashboard/inventory'],
  ['shipment.view', '/dashboard/in-transit'],
  ['catalog.view', '/dashboard/catalog'],
  ['operations.view_self', '/dashboard/operations'],
  ['sync.view', '/dashboard/sync'],
] as const;

export function resolveDashboardHome(permissions: readonly string[]): string | null {
  return MEMBER_HOME_ROUTES.find(([permission]) => permissions.includes(permission))?.[1] ?? null;
}

export function safeDashboardRedirect(value: string | null): string | null {
  if (!value || !value.startsWith('/dashboard') || value.startsWith('//') || value.includes('\\')) return null;
  return value;
}
