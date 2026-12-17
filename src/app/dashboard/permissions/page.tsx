import type { Metadata } from 'next';

import { RoleManager } from '@/features/access/components/role-manager';
import { AccessDeniedPanel } from '@/features/access/components/denied';
import { getAccessRoles, getAccessWarehouseOptions, getAccessMarketOptions, getAccessDomesticWarehouseOptions, getAccessFactoryOptions } from '@/features/access/server/reads';
import { PageHeading } from '@/ui/ice-v4/data-surface';
import { WorkspaceReadView } from '@/ui/ice-v4/workspace-read-view';
import styles from '@/features/access/components/access.module.css';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
export const metadata: Metadata = { title: '权限设置 · 角色管理' };

/** 权限设置 · 普通成员角色管理（仅管理员）。 */
export default async function PermissionsRolesPage() {
  let roles, warehouses, markets, domesticWarehouses, factories;
  try {
    [roles, warehouses, markets, domesticWarehouses, factories] = await Promise.all([
      getAccessRoles(), getAccessWarehouseOptions(), getAccessMarketOptions(), getAccessDomesticWarehouseOptions(), getAccessFactoryOptions(),
    ]);
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    return <AccessDeniedPanel message={/FORBIDDEN|管理员/.test(message) ? undefined : '权限设置暂时读取不到，请稍后重试。'} />;
  }

  return (
    <WorkspaceReadView moduleHref="/dashboard/permissions"><div className={styles.page} data-ledger="">
      <PageHeading title="权限设置" />
      <RoleManager roles={roles} warehouses={warehouses} markets={markets.map(({ market }) => market)} domesticWarehouses={domesticWarehouses} factories={factories} />
    </div></WorkspaceReadView>
  );
}
