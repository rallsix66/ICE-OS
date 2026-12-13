import type { Metadata } from 'next';
import { Suspense } from 'react';
import { WorkspaceReadView } from '@/ui/ice-v4/workspace-read-view';
import { getCurrentActiveUser } from '@/lib/auth';
import { getMemberSyncStatus } from '@/features/access/server/member-menu-reads';
import { MemberSyncView } from '@/features/inventory/components/member-sync-view';
import { ReadFailurePanel } from '@/features/inventory/components/display';
import { SyncCardLoading, SyncView } from '@/features/inventory/components/sync-view';
import syncStyles from '@/features/inventory/components/sync-view.module.css';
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
import { getItemPriceSourceStateAction } from '@/features/catalog/price-source/actions';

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
      return <WorkspaceReadView moduleHref="/dashboard/sync"><ReadFailurePanel kind={classifyReadFailure(error)} backHref="/dashboard" backLabel="返回工作台" /></WorkspaceReadView>;
    }
    return <WorkspaceReadView moduleHref="/dashboard/sync"><MemberSyncView sources={sources} /></WorkspaceReadView>;
  }

  let identity;
  try {
    identity = await requireInventoryAdmin();
  } catch (error) {
    return <WorkspaceReadView moduleHref="/dashboard/sync"><ReadFailurePanel kind={classifyReadFailure(error)} backHref="/dashboard/catalog" backLabel="返回 ICE 商品库" /></WorkspaceReadView>;
  }

  const overviewRead = getInventorySyncOverview(identity);
  const warehouseRead = getInventoryWarehouseStates(identity).catch(() => null);
  const domesticRead = getInventoryDomesticSnapshot(identity).catch(() => null);
  const shipment = Promise.allSettled([getShipmentSourceStatus()]);
  const product = Promise.allSettled([getProductSourceSyncStatus()]);
  const price = getItemPriceSourceStateAction();
  const [overviewSettled] = await Promise.allSettled([overviewRead]);
  if (overviewSettled.status === 'rejected') {
    return (
      <WorkspaceReadView moduleHref="/dashboard/sync"><ReadFailurePanel
        kind={classifyReadFailure(overviewSettled.reason)}
        backHref="/dashboard/catalog"
        backLabel="返回 ICE 商品库"
        extra={<p style={{ margin: '10px 0 0', color: 'light-dark(#8d98a8, var(--ice-ui-muted))', fontSize: '12px' }}>同步总览没有读到，因此不显示任何任务数量或“全部成功”状态。</p>}
      /></WorkspaceReadView>
    );
  }
  const overview = overviewSettled.value;

  return (
    <WorkspaceReadView moduleHref="/dashboard/sync">
      <SyncView
        overview={overview}
        query={query}
        warehouseRead={warehouseRead}
        domesticRead={domesticRead}
        loginEnabled={isBigSellerLoginEnabled()}
        viewer={{ actorId: identity.profileUserId, accountId: overview.account.accountId ?? '' }}
        shipmentCard={(
          <Suspense key="shipment" fallback={<SyncCardLoading title="物流在途" className={syncStyles.cardFeishu} />}>
            <ShipmentSyncCard read={shipment} />
          </Suspense>
        )}
        productLibraryCard={(
          <Suspense key="product-library" fallback={<SyncCardLoading title="商品库更新" className={syncStyles.cardProduct} />}>
            <ProductSyncCard read={product} initialPanel={sp.panel === 'product-update'} />
          </Suspense>
        )}
        priceCard={(
          <Suspense key="prices" fallback={<SyncCardLoading title="成本价格与图片" />}>
            <PriceSyncCard read={price} />
          </Suspense>
        )}
      />
    </WorkspaceReadView>
  );
}

async function ShipmentSyncCard({ read }: {
  read: Promise<[PromiseSettledResult<Awaited<ReturnType<typeof getShipmentSourceStatus>>>]>;
}) {
  const [source] = await read;
  return <ShipmentSyncSource
    status={source.status === 'fulfilled' ? source.value : null}
    error={source.status === 'rejected' ? errorMessageOf(source.reason) : null}
  />;
}

async function ProductSyncCard({ read, initialPanel }: {
  read: Promise<[PromiseSettledResult<Awaited<ReturnType<typeof getProductSourceSyncStatus>>>]>;
  initialPanel: boolean;
}) {
  const [source] = await read;
  const forbidden = source.status === 'rejected' && source.reason instanceof Error
    && /无权|权限|停用|登录|FORBIDDEN|DENIED|42501/i.test(source.reason.message);
  return <ProductLibraryUpdate
    sourceStatus={source.status === 'fulfilled' ? source.value : null}
    fallbackReason={forbidden ? 'forbidden' : 'read_failed'}
    initialPanel={initialPanel}
  />;
}

async function PriceSyncCard({ read }: { read: ReturnType<typeof getItemPriceSourceStateAction> }) {
  const source = await read;
  return <PriceSourceCard initialState={source.data} readError={source.message} />;
}
