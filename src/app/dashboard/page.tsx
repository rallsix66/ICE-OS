import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getCurrentActiveUser } from '@/lib/auth';
import { getMyInventoryAccess } from '@/features/access/server/reads';
import { ReadFailurePanel } from '@/features/inventory/components/display';
import { classifyReadFailure } from '@/features/inventory/model';
import { BusinessOverviewPage } from '@/features/overview/components/business-overview-page';
import { getBusinessOverviewData } from '@/features/overview/server/reads';
import { MemberOverviewPage } from '@/features/member-overview/components/member-overview-page';
import { getMemberOverviewSections } from '@/features/member-overview/server/reads';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
export const metadata: Metadata = { title: '经营总览' };

/**
 * /dashboard 经营总览（登录后的默认首页）。
 *
 * - 管理员：查看三阶段库存与货值、海外市场分布和待处理事项；
 * - 成员：只渲染「成员经营总览 v1」——海外库存按获授仓库汇总、物流按获授市场汇总，
 *   两块分别读取、分别失败；只获授一类时只显示可用板块，两类都无授权显示空态；
 * - 成员不再被重定向到商品库存/物流页，登录后就在 /dashboard 看自己负责的货。
 */
export default async function DashboardHomePage() {
  const actor = await getCurrentActiveUser();
  if (!actor) redirect('/auth/login');

  const access = await getMyInventoryAccess().catch(() => null);
  const isAdmin = actor.roleName === 'admin' || access?.isAdmin === true;

  if (!isAdmin) {
    if (!access) {
      return (
        <MemberOverviewPage
          canViewInventory={false}
          canViewShipment={false}
          inventory={{ data: null, error: null }}
          shipment={{ data: null, error: null }}
          accessError="权限读取失败，暂时无法确认可查看的库存与物流范围；请刷新重试。"
        />
      );
    }
    const canViewInventory = access.canViewInventory && access.warehouses.length > 0;
    const canViewShipment = access.canViewShipment && access.shipmentMarkets.length > 0;
    if (!canViewInventory && !canViewShipment) {
      return (
        <MemberOverviewPage
          canViewInventory={false}
          canViewShipment={false}
          inventory={{ data: null, error: null }}
          shipment={{ data: null, error: null }}
        />
      );
    }
    const sections = await getMemberOverviewSections({ ...access, canViewInventory, canViewShipment });
    return (
      <MemberOverviewPage
        canViewInventory={canViewInventory}
        canViewShipment={canViewShipment}
        inventory={sections.inventory}
        shipment={sections.shipment}
      />
    );
  }

  let data;
  try {
    data = await getBusinessOverviewData();
  } catch (error) {
    return (
      <ReadFailurePanel
        kind={classifyReadFailure(error)}
        backHref="/dashboard/sync"
        backLabel="前往数据同步"
      />
    );
  }

  return <BusinessOverviewPage data={data} />;
}
