import type { Metadata } from 'next';
import { WorkspaceReadView } from '@/ui/ice-v4/workspace-read-view';
import { getCurrentActiveUser } from '@/lib/auth';
import { getMemberSyncStatus } from '@/features/access/server/member-menu-reads';
import { MemberSyncView } from '@/features/inventory/components/member-sync-view';
import { ReadFailurePanel } from '@/features/inventory/components/display';
import { SyncView } from '@/features/inventory/components/sync-view';
import { PriceSourceCard } from '@/features/inventory/components/price-source-card';
import { ShipmentSyncSource } from '@/features/shipment/components/shipment-sync-source';
import { getShipmentSourceStatus } from '@/features/shipment/server/reads';
import {
  classifyReadFailure,
  errorMessageOf,
  parseSyncSearchParams,
} from '@/features/inventory/model';
import {
  getInventorySyncOverview,
  getInventoryWarehouseStates,
  requireInventoryAdmin,
} from '@/features/inventory/server/reads';
import { getInventoryDomesticSnapshot } from '@/features/inventory/server/domestic-reads';
import { isBigSellerLoginEnabled } from '@/features/inventory/server/bigseller-login';
import { ProductLibraryUpdate } from '@/features/catalog/components/product-library-update';
import { getProductSourceSyncStatus } from '@/features/catalog/product-source/service';
import type {
  InventoryDomesticSnapshotDto,
  InventoryOverviewDto,
  InventoryWarehouseReadStateV2Dto,
} from '@/features/inventory/types';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
export const metadata: Metadata = { title: '数据同步' };

/** 服务端 searchParams（可能为数组）→ URLSearchParams。 */
function toUrlSearchParams(sp: Record<string, string | string[] | undefined>): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(sp)) {
    if (value === undefined) continue;
    const first = Array.isArray(value) ? value[0] : value;
    if (first !== undefined) params.set(key, first);
  }
  return params;
}

/**
 * 数据同步页（R6 紧凑来源总览）：首屏按数据来源一行展示真实状态、最后成功数据时间、
 * 下次计划、待处理对应与关键操作；逐仓结果/任务历史/失败详情/原请求核对收进同一来源「详情」，
 * 频率/参与仓/保存与后台诊断收进「设置」，均按需展开。
 * 数据仍走既有只读入口：总览、逐仓最后完整成功批次、国内冻结表格快照；不新增 API 或权限。
 */
export default async function SyncPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const query = parseSyncSearchParams(toUrlSearchParams(sp));

  const activeUser = await getCurrentActiveUser().catch(() => null);
  if (activeUser && activeUser.roleName !== 'admin') {
    let sources;
    try {
      sources = await getMemberSyncStatus({ profileUserId: activeUser.id });
    } catch (error) {
      return <ReadFailurePanel kind={classifyReadFailure(error)} backHref="/dashboard" backLabel="返回工作台" />;
    }
    return <WorkspaceReadView moduleHref="/dashboard/sync"><MemberSyncView sources={sources} /></WorkspaceReadView>;
  }

  let identity;
  try {
    identity = await requireInventoryAdmin();
  } catch (error) {
    return <ReadFailurePanel kind={classifyReadFailure(error)} backHref="/dashboard/catalog" backLabel="返回 ICE 商品库" />;
  }

  const [overviewSettled, warehouseStatesSettled, domesticSettled, shipmentSource, productSource] = await Promise.allSettled([
    getInventorySyncOverview(identity),
    getInventoryWarehouseStates(identity),
    getInventoryDomesticSnapshot(identity),
    getShipmentSourceStatus(),
    getProductSourceSyncStatus(),
  ]);
  if (overviewSettled.status === 'rejected') {
    return (
      <ReadFailurePanel
        kind={classifyReadFailure(overviewSettled.reason)}
        backHref="/dashboard/catalog"
        backLabel="返回 ICE 商品库"
        extra={<p style={{ margin: '10px 0 0', color: 'light-dark(#8d98a8, var(--ice-ui-muted))', fontSize: '12px' }}>同步总览没有读到，因此不显示任何任务数量或“全部成功”状态。</p>}
      />
    );
  }
  const overview: InventoryOverviewDto = overviewSettled.value;
  const warehouseStates: InventoryWarehouseReadStateV2Dto[] | null = warehouseStatesSettled.status === 'fulfilled'
    ? warehouseStatesSettled.value
    : null;
  const warehouseStatesError = warehouseStatesSettled.status === 'rejected'
    ? (classifyReadFailure(warehouseStatesSettled.reason) === 'forbidden' ? '当前账号无权读取逐仓状态' : '逐仓状态读取失败（网络或后台异常）')
    : null;
  // 国内快照读取失败时保持 null：来源行显示“未读取/文件日期见库存页”，不显示 0 或假成功。
  const domesticSnapshot: InventoryDomesticSnapshotDto | null = domesticSettled.status === 'fulfilled'
    ? domesticSettled.value
    : null;

  const productSourceForbidden = productSource.status === 'rejected' && productSource.reason instanceof Error
    && /无权|权限|停用|登录|FORBIDDEN|DENIED|42501/i.test(productSource.reason.message);

  return (
    <WorkspaceReadView moduleHref="/dashboard/sync">
      <SyncView
        overview={overview}
        query={query}
        warehouseStates={warehouseStates}
        warehouseStatesError={warehouseStatesError}
        domesticSnapshot={domesticSnapshot}
        loginEnabled={isBigSellerLoginEnabled()}
        viewer={{ actorId: identity.profileUserId, accountId: overview.account.accountId ?? '' }}
        shipmentCard={(
          <ShipmentSyncSource
            key="sync-shipment"
            status={shipmentSource.status === 'fulfilled' ? shipmentSource.value : null}
            error={shipmentSource.status === 'rejected' ? errorMessageOf(shipmentSource.reason) : null}
          />
        )}
        productLibraryCard={(
          <ProductLibraryUpdate
            key="sync-product-library"
            sourceStatus={productSource.status === 'fulfilled' ? productSource.value : null}
            fallbackReason={productSourceForbidden ? 'forbidden' : 'read_failed'}
            initialPanel={sp.panel === 'product-update'}
          />
        )}
        priceCard={<PriceSourceCard key="sync-price" />}
      />
    </WorkspaceReadView>
  );
}
