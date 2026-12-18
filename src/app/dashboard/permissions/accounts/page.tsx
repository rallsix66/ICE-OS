import type { Metadata } from 'next';
import { WorkspaceReadView } from '@/ui/ice-v4/workspace-read-view';
import Link from 'next/link';

import { AccountManager } from '@/features/access/components/account-manager';
import { AccessDeniedPanel } from '@/features/access/components/denied';
import { getCurrentActiveUser } from '@/lib/auth';
import { getAccessAccounts, getAccessDomesticWarehouseOptions, getAccessRoles, getAccessWarehouseOptions } from '@/features/access/server/reads';
import { PageHeading } from '@/ui/ice-v4/data-surface';
import styles from '@/features/access/components/access.module.css';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
export const metadata: Metadata = { title: '权限设置 · 账号管理' };

const ROLE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function PermissionsAccountsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const pick = (key: string): string => {
    const value = sp[key];
    const first = Array.isArray(value) ? value[0] : value;
    return typeof first === 'string' ? first.trim() : '';
  };
  const roleFilter = pick('role');
  const filters = {
    q: pick('q').slice(0, 60),
    role: ROLE_RE.test(roleFilter) ? roleFilter : '',
  };

  const pageNumber = Math.max(1, Number.parseInt(pick('page'), 10) || 1);
  const pageSize = 100;
  let actor;
  let roles;
  let warehouses;
  let domesticWarehouses;
  let page;
  try {
    [actor, roles, warehouses, domesticWarehouses, page] = await Promise.all([
      getCurrentActiveUser(),
      getAccessRoles(),
      getAccessWarehouseOptions(),
      getAccessDomesticWarehouseOptions(),
      getAccessAccounts({
        search: filters.q,
        roleId: filters.role || null,
        status: null,
        page: pageNumber,
        limit: pageSize,
      }),
    ]);
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    return <AccessDeniedPanel message={/FORBIDDEN|管理员/.test(message) ? undefined : '账号列表暂时读取不到，请稍后重试。'} />;
  }

  return (
    <WorkspaceReadView moduleHref="/dashboard/permissions"><div className={styles.page} data-ledger="">
      <PageHeading title="权限设置" />
      <nav className={styles.tabs} data-segments="" aria-label="权限设置页签">
        <Link className={styles.tab} href="/dashboard/permissions">角色管理</Link>
        <Link className={`${styles.tab} ${styles.tabActive}`} href="/dashboard/permissions/accounts" aria-current="page">
          账号管理
        </Link>
      </nav>
      <AccountManager
        accounts={page.accounts}
        total={page.total}
        pageNumber={pageNumber}
        pageSize={pageSize}
        roles={roles}
        warehouses={warehouses}
        domesticWarehouses={domesticWarehouses}
        filters={filters}
        currentProfileId={actor?.id ?? null}
      />
    </div></WorkspaceReadView>
  );
}
