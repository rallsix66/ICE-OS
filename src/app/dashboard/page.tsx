import type { Metadata } from 'next';
import { LoadingRows } from '@/ui/ice-v4/data-surface';
import { Suspense } from 'react';
import { WorkspaceReadView } from '@/ui/ice-v4/workspace-read-view';
import { redirect } from 'next/navigation';
import { getCurrentActiveUser } from '@/lib/auth';
import { resolveDashboardHome } from '@/lib/dashboard-home';
import { getMyInventoryAccess } from '@/features/access/server/reads';
import { ReadFailurePanel } from '@/features/inventory/components/display';
import { classifyReadFailure } from '@/features/inventory/model';
import { getInventoryDomesticSnapshot } from '@/features/inventory/server/domestic-reads';
import { BusinessOverviewPage } from '@/features/overview/components/business-overview-page';
import { DomesticInventoryAlerts } from '@/features/overview/components/domestic-inventory-alerts';
import { getBusinessOverviewData, getOverviewWarehouseSummary } from '@/features/overview/server/reads';
import { MemberOverviewPage } from '@/features/member-overview/components/member-overview-page';
import { getMemberOverviewSections } from '@/features/member-overview/server/reads';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
export const metadata: Metadata = { title: '经营总览' };

/**
 * /dashboard 经营总览（登录后的默认首页）。
 *
 * - 管理员：查看三阶段库存与货值、库存风险、海外市场分布和待处理事项；
 * - 成员：国内库存按获授快照展示，海外库存按获授仓库汇总，物流按获授市场汇总；
 * - 成员不再被重定向到商品库存/物流页，登录后就在 /dashboard 看自己负责的货。
 */
export default async function DashboardHomePage() {
  const actor = await getCurrentActiveUser();
  if (!actor) redirect('/auth/login');

  const access = await getMyInventoryAccess();
  const isAdmin = actor.roleName === 'admin' || access?.isAdmin === true;
  const domesticAlerts = isAdmin || access?.canViewDomesticInventory ? (
    <Suspense fallback={<LoadingRows />}>
      <DomesticInventoryAlerts actorId={actor.id} admin={isAdmin} />
    </Suspense>
  ) : null;

  if (!isAdmin) {
    if (!access?.permissions.includes('overview.view')) {
      const fallback = resolveDashboardHome(access?.permissions ?? []);
      if (fallback && fallback !== '/dashboard') redirect(fallback);
      return (
        <WorkspaceReadView moduleHref="/dashboard">
          <MemberOverviewPage canViewInventory={false} canViewShipment={false} />
        </WorkspaceReadView>
      );
    }
    const canViewInventory = access.canViewInventory && access.warehouses.length > 0;
    const canViewShipment = access.canViewShipment && access.shipmentMarkets.length > 0;
    if (!access.canViewDomesticInventory && !canViewInventory && !canViewShipment) {
      return (
        <WorkspaceReadView moduleHref="/dashboard">
          <MemberOverviewPage canViewInventory={false} canViewShipment={false} />
        </WorkspaceReadView>
      );
    }
    const identity = { profileUserId: actor.id };
    const sections = getMemberOverviewSections(identity, { ...access, canViewInventory, canViewShipment });
    const domestic = access.canViewDomesticInventory ? getInventoryDomesticSnapshot(identity) : null;
    return (
      <WorkspaceReadView moduleHref="/dashboard">
        <MemberOverviewPage
          canViewInventory={canViewInventory}
          canViewShipment={canViewShipment}
          domestic={domestic}
          domesticAlerts={domesticAlerts}
          sections={sections}
        />
      </WorkspaceReadView>
    );
  }

  let data;
  try {
    data = await getBusinessOverviewData({ includeDetails: true });
  } catch (error) {
    return (
      <ReadFailurePanel
        kind={classifyReadFailure(error)}
        backHref="/dashboard/sync"
        backLabel="前往数据同步"
      />
    );
  }

  const warehouses = access?.canViewInventory
    ? getOverviewWarehouseSummary({ profileUserId: actor.id }).catch(() => null)
    : null;

  return (
    <WorkspaceReadView moduleHref="/dashboard">
      <BusinessOverviewPage data={data} warehouses={warehouses} domesticAlerts={domesticAlerts} />
    </WorkspaceReadView>
  );
}
