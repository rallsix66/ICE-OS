import 'server-only';

import { withReadOnlyAppDb, type DbIdentity } from '@/lib/database/app-db';
import type { MemberInventoryWarehouseDto } from '@/features/member-overview/types';

import { requireCatalogAdmin } from '@/features/catalog/authorization';
import { catalogRepository } from '@/features/catalog/repository';
import { getCatalogIssueToolbarModel } from '@/features/catalog/issues/service';
import { adoptedUnitCostFromFinancial } from '@/features/catalog/local-display/adopted-price';
import { getInventoryDomesticSnapshot } from '@/features/inventory/server/domestic-reads';
import { getInventoryForecastRows } from '@/features/inventory/server/forecast';
import {
  getInventoryProductSummary,
  getInventorySyncOverview,
  getInventoryWarehouseStates,
  requireInventoryAdmin,
} from '@/features/inventory/server/reads';
import { runStatusDisplay } from '@/features/inventory/model';
import type { PendingBindingsReadResult } from '@/features/inventory/pending-bindings';
import { getShipmentGroupingReviews, getShipmentHomeSummary, getShipmentSourceStatus } from '@/features/shipment/server/reads';
import type { InventoryWarehouseReadStateV2Dto } from '@/features/inventory/types';
import type { ShipmentGroupingReviewsDto, ShipmentSourceStatusDto } from '@/features/shipment/types';
import { aggregateHome, type HomeAggregateResult } from '../aggregate';
import { buildDomesticMonitor, type DomesticMonitor } from '../domestic-monitor';
import { MARKET_LABELS } from '../markets';
import type { HomePendingItem } from '../model';
import { buildOverviewRisks, type OverviewRisks } from '../risks';

/**
 * 经营总览首页服务端读取。
 *
 * 全部复用现有只读入口：国内冻结快照、商品汇总（按完整范围分页取全）、BigSeller 同步总览/
 * 逐仓状态、飞书在途市场汇总（028）、来源状态与拆合票复核、商品库批量采用进货价。首页读取当前分仓销售预测。
 * 国内冻结快照、在途与海外仓使用各自的来源时点，三个阶段分别汇总。
 * 首页不新增 SQL、不触发来源读取、不写任何表；金额只走 amount:read 权限。
 */

/** 商品汇总单次上限 200（RPC 限制）；按 total 分页取全，避免用可见页累加冒充总额。 */
const PRODUCT_PAGE_LIMIT = 200;
const PRODUCT_PAGE_MAX = 25;

export interface HomePageData {
  aggregate: HomeAggregateResult;
  details: {
    risks: Promise<OverviewRisks | null>;
    pending: Promise<HomePendingData>;
  } | null;
  amountsVisible: boolean;
  costReadFailed: boolean;
  domesticAvailable: boolean;
  domesticMonitor: DomesticMonitor | null;
  domesticReason: string | null;
  domesticFileDate: string | null;
  transitAvailable: boolean;
  transitError: string | null;
  transitTicketCount: number;
  transitItemCount: number;
  /** 同步页「待处理」总数与商品库存可处理范围的差额（已排除仓）；读不到待绑定数量时为 0（不显示该补充说明）。 */
  excludedWarehouseUnmappedRows: number;
}

export interface HomePendingData {
  items: HomePendingItem[];
  groupingReviews: ShipmentGroupingReviewsDto | null;
  groupingReviewsError: string | null;
}

async function loadAllProductSummary(identity: Awaited<ReturnType<typeof requireInventoryAdmin>>) {
  const readPage = (page: number) => getInventoryProductSummary(identity, {
    q: '',
    warehouse: 'all',
    market: 'all',
    limit: PRODUCT_PAGE_LIMIT,
    offset: page * PRODUCT_PAGE_LIMIT,
  });
  const first = await readPage(0);
  if (first.total <= PRODUCT_PAGE_LIMIT || first.rows.length === 0) return first;
  const pageCount = Math.min(PRODUCT_PAGE_MAX, Math.ceil(first.total / PRODUCT_PAGE_LIMIT));
  const remaining = await Promise.all(Array.from({ length: pageCount - 1 }, (_, i) => readPage(i + 1)));
  const { total, unmappedOverseasRows } = remaining.at(-1) ?? first;
  return { rows: first.rows.concat(...remaining.map((page) => page.rows)), total, unmappedOverseasRows };
}

/** 逐仓最近观测时间（优先观测时间，其次最近成功）。 */
function latestObservationAt(states: InventoryWarehouseReadStateV2Dto[]): string | null {
  let latest: string | null = null;
  for (const state of states) {
    const candidate = state.observationAt ?? state.lastSuccessAt;
    if (!candidate) continue;
    const time = Date.parse(candidate);
    if (!Number.isFinite(time)) continue;
    if (!latest || time > Date.parse(latest)) latest = candidate;
  }
  return latest;
}

function latestFileDate(fileDates: Array<{ fileDate: string }> | undefined): string | null {
  const dates = (fileDates ?? []).map((entry) => entry.fileDate).filter(Boolean).sort();
  return dates.length > 0 ? dates[dates.length - 1] : null;
}

function runStateLabel(status: string | null | undefined): string | null {
  if (!status) return null;
  const display = runStatusDisplay(status);
  return display?.label ?? null;
}

function buildPending(input: {
  /** 商品库存页同一份「待绑定商品」读取结果：数量必须与商品库存页待处理数字一致。 */
  pendingBindings: PendingBindingsReadResult;
  reviewsPending: number | null;
  reviewsError: boolean;
  aggregate: HomeAggregateResult;
  overview: Awaited<ReturnType<typeof getInventorySyncOverview>> | null;
  sourceStatus: ShipmentSourceStatusDto | null;
  transitAvailable: boolean;
  amountsVisible: boolean;
  costReadFailed: boolean;
  /** 商品库待处理索引数量；null = 未读到（不补 0）。 */
  catalogIssueCount: number | null;
  catalogIssueError: boolean;
}): HomePendingItem[] {
  const items: HomePendingItem[] = [];
  const { aggregate, overview, sourceStatus, reviewsPending } = input;

  if (input.catalogIssueCount !== null && input.catalogIssueCount > 0) {
    items.push({
      key: 'catalog-issues',
      category: '商品资料',
      title: `${input.catalogIssueCount} 项商品资料需要核对`,
      href: '/dashboard/catalog?pending=open',
      action: 'link',
      actionLabel: '核对商品资料',
    });
  } else if (input.catalogIssueError) {
    items.push({
      key: 'catalog-issues-unreadable',
      category: '商品资料',
      title: '商品库待处理读取失败',
      href: '/dashboard/catalog?pending=open',
      action: 'link',
      actionLabel: '查看商品资料',
    });
  }

  if (input.pendingBindings.state === 'ok') {
    if (input.pendingBindings.total > 0) {
      items.push({
        key: 'inventory-unmapped',
        category: '库存待对应',
        title: `${input.pendingBindings.total} 条来源 SKU 尚未绑定商品`,
        href: '/dashboard/inventory?view=warehouse&source=overseas&pending=open',
        action: 'link',
        actionLabel: '绑定商品',
      });
    }
  } else {
    items.push({
      key: 'inventory-unmapped-unreadable',
      category: '库存待对应',
      title: '库存待对应数量读取失败',
      href: '/dashboard/inventory?view=warehouse&source=overseas&pending=open',
      action: 'link',
      actionLabel: '查看待绑定商品',
    });
  }

  if (reviewsPending !== null && reviewsPending > 0) {
    items.push({
      key: 'shipment-review',
      category: '物流待复核',
      title: `${reviewsPending} 项货票待复核`,
      href: '/dashboard/in-transit',
      action: 'review',
      actionLabel: '复核货票',
    });
  } else if (input.reviewsError) {
    items.push({
      key: 'shipment-review-unreadable',
      category: '物流待复核',
      title: '物流待复核读取失败',
      href: '/dashboard/in-transit',
      action: 'review',
      actionLabel: '复核货票',
    });
  }

  if (input.transitAvailable && aggregate.stages.transit.excludedItems > 0) {
    const reasons = aggregate.valuation.transitExclusions;
    const parts = [
      reasons.unbound > 0 ? `未关联 ${reasons.unbound}` : null,
      reasons.quantityPending > 0 ? `数量待核 ${reasons.quantityPending}` : null,
      reasons.priceMissing > 0 ? `缺单价 ${reasons.priceMissing}` : null,
      reasons.reviewPending > 0 ? `待复核 ${reasons.reviewPending}` : null,
    ].filter(Boolean).join(' · ');
    items.push({
      key: 'transit-excluded',
      category: '在途未计入',
      title: `${aggregate.stages.transit.excludedItems} 条在途明细未计入货值`,
      detail: parts,
      href: '/dashboard/in-transit?view=value&excluded=open',
      action: 'link',
      actionLabel: '查看未计入货票',
    });
  }

  if (overview) {
    const lastRun = overview.lastRun;
    const lastRunLabel = runStateLabel(lastRun?.status);
    if (!overview.worker || !overview.worker.online) {
      items.push({
        key: 'inventory-worker-offline',
        category: '同步状态',
        title: '库存自动同步未运行',
        href: '/dashboard/sync',
        action: 'link',
        actionLabel: '查看同步',
      });
    } else if (overview.account.status === 'needs_login') {
      items.push({
        key: 'inventory-needs-login',
        category: '同步状态',
        title: 'BigSeller 登录失效',
        href: '/dashboard/sync',
        action: 'link',
        actionLabel: '重新登录 BigSeller',
      });
    } else if (!overview.settings.enabled) {
      items.push({
        key: 'inventory-disabled',
        category: '同步状态',
        title: '库存自动同步已关闭',
        href: '/dashboard/sync',
        action: 'link',
        actionLabel: '查看同步',
      });
    } else if (lastRun && lastRunLabel && ['failed', 'partial', 'needs_login'].includes(lastRun.status)) {
      items.push({
        key: 'inventory-last-run',
        category: '同步状态',
        title: `最近一次库存同步${lastRun.status === 'partial' ? '部分失败' : '失败'}`,
        href: '/dashboard/sync',
        action: 'link',
        actionLabel: '查看同步',
      });
    }
  } else {
    items.push({
      key: 'inventory-state-unreadable',
      category: '同步状态',
      title: '库存同步状态读取失败',
      href: '/dashboard/sync',
      action: 'link',
      actionLabel: '查看同步',
    });
  }

  if (sourceStatus) {
    const lastAttempt = sourceStatus.lastAttempt;
    if (lastAttempt?.status === 'failed') {
      items.push({
        key: 'shipment-read-failed',
        category: '同步状态',
        title: '物流在途最近一次读取失败',
        href: '/dashboard/sync',
        action: 'link',
        actionLabel: '查看同步',
      });
    }
    const reader = sourceStatus.autoReader;
    if (!reader) {
      items.push({
        key: 'shipment-reader-unknown',
        category: '同步状态',
        title: '在途自动读取状态不可用',
        href: '/dashboard/sync',
        action: 'link',
        actionLabel: '查看同步',
      });
    } else if (!reader.workerOnline) {
      items.push({
        key: 'shipment-reader-offline',
        category: '同步状态',
        title: '在途自动读取未运行',
        href: '/dashboard/sync',
        action: 'link',
        actionLabel: '查看同步',
      });
    } else if (reader.lastResult === 'failed') {
      items.push({
        key: 'shipment-reader-failed',
        category: '同步状态',
        title: '在途自动读取最近一次失败',
        href: '/dashboard/sync',
        action: 'link',
        actionLabel: '查看同步',
      });
    }
  } else {
    items.push({
      key: 'shipment-state-unreadable',
      category: '同步状态',
      title: '物流来源状态读取失败',
      href: '/dashboard/sync',
      action: 'link',
      actionLabel: '查看同步',
    });
  }

  if (input.amountsVisible && !input.costReadFailed && aggregate.valuation.missingCostProducts.length > 0) {
    items.push({
      key: 'inventory-missing-cost',
      // 与「商品资料待处理」分开：这是缺进货价的商品，不是商品库待处理事项，
      // 避免总览出现两条都叫「商品资料」、看起来像 5+2=7 的误读。
      category: '缺价商品',
      title: `${aggregate.valuation.missingCostProducts.length} 款商品缺进货价`,
      detail: `${aggregate.valuation.missingCostQuantity.toLocaleString('zh-CN')} 件未计入估算货值`,
      href: '/dashboard/catalog?pending=open',
      action: 'missing-cost',
      actionLabel: '查看缺价商品',
    });
  }

  return items;
}

export async function getBusinessOverviewData({ includeDetails = false } = {}): Promise<HomePageData> {
  const identity = await requireInventoryAdmin();

  const productsRead = loadAllProductSummary(identity).catch((error: unknown) => {
    // 商品汇总是首页数量的主来源，读取失败显示整页失败提示。
    throw new Error(`OVERVIEW_PRODUCT_SUMMARY_FAILED:${error instanceof Error ? error.message : 'unknown'}`);
  });

  // 金额列单独走 amount:read；无权限不读成本、不显示金额。
  const amountsAllowed = requireCatalogAdmin('amount:read').then(() => true, () => false);
  const costRead = amountsAllowed.then((allowed) => allowed ? catalogRepository.baselineAmountsMap(identity) : new Map());
  const mainReads = Promise.allSettled([
    getInventoryDomesticSnapshot(identity),
    getInventoryWarehouseStates(identity),
    getShipmentHomeSummary(costRead),
    getShipmentSourceStatus(),
    costRead,
  ]);
  const overviewRead = getInventorySyncOverview(identity).catch(() => null);
  const pendingReads = includeDetails ? Promise.allSettled([
    overviewRead,
    getShipmentGroupingReviews(),
    getCatalogIssueToolbarModel(),
  ]) : null;
  const forecastRead = includeDetails ? getInventoryForecastRows(identity).catch(() => null) : null;

  const [products, [domesticSettled, statesSettled, shipmentSettled, sourceSettled, costSettled], amountsVisible] =
    await Promise.all([productsRead, mainReads, amountsAllowed]);

  const domestic = domesticSettled.status === 'fulfilled' ? domesticSettled.value : null;
  const states = statesSettled.status === 'fulfilled' ? statesSettled.value : [];
  const shipment = shipmentSettled.status === 'fulfilled' ? shipmentSettled.value : null;
  const sourceStatus = sourceSettled.status === 'fulfilled' ? sourceSettled.value : null;
  const costReadFailed = amountsVisible && costSettled.status === 'rejected';

  const costMap: Record<string, string> = {};
  if (amountsVisible && costSettled.status === 'fulfilled') {
    for (const [itemId, financial] of costSettled.value) {
      const cost = adoptedUnitCostFromFinancial(financial);
      if (cost.state === 'priced') costMap[itemId] = cost.amountCny;
    }
  }

  const domesticFileDate = latestFileDate(domestic?.fileDates);
  const observationAt = latestObservationAt(states);
  const overview = !includeDetails || observationAt === null ? await overviewRead : null;
  const overseasTime = observationAt ?? overview?.scopeLastAllSuccessAt ?? null;
  const transitTime = sourceStatus?.lastSuccess?.readAt ?? shipment?.latestReadAt ?? null;

  const aggregate = aggregateHome({
    amountsVisible,
    costUnavailable: costReadFailed,
    domestic,
    products: products.rows,
    costMap,
    transit: shipment?.summary ?? {
      market: null,
      unknownMarket: false,
      latestReadAt: null,
      snapshotId: null,
      ticketCount: 0,
      itemCount: 0,
      products: [],
      totalValueCny: null,
      pricedItemCount: 0,
      unpricedItemCount: 0,
      quantityPendingCount: 0,
      reviewPendingCount: 0,
      unboundItemCount: 0,
      excludedItemCount: 0,
      excludedByReason: { unbound: 0, quantityPending: 0, priceMissing: 0, reviewPending: 0 },
      excludedItems: [],
    },
    transitMarkets: shipment?.overview ?? {
      latestReadAt: null,
      snapshotId: null,
      marketCount: 0,
      ticketCount: 0,
      itemCount: 0,
      totalValueCny: null,
      pricedItemCount: 0,
      excludedItemCount: 0,
      markets: [],
    },
    transitItems: shipment?.items ?? [],
    // 商品汇总已返回参与同步仓中的未对应来源行数。
    mappingQueueTotal: products.unmappedOverseasRows,
    marketLabels: MARKET_LABELS,
    domesticFileDate,
    overseasTime,
    transitTime,
  });

  const transitError = shipmentSettled.status === 'rejected'
    ? '在途来源读取失败，未显示在途数量与货值（可到数据同步页重试）'
    : null;

  const pending = pendingReads?.then(([overviewSettled, reviewsSettled, catalogIssuesSettled]): HomePendingData => {
    const syncOverview = overviewSettled.status === 'fulfilled' ? overviewSettled.value : null;
    const reviews = reviewsSettled.status === 'fulfilled' ? reviewsSettled.value : null;
    const catalogIssues = catalogIssuesSettled.status === 'fulfilled' ? catalogIssuesSettled.value : null;
    const catalogIssueCount = catalogIssues?.state === 'ok' ? catalogIssues.issueCount : null;
    const pendingBindings: PendingBindingsReadResult = syncOverview && Number.isFinite(products.unmappedOverseasRows)
      ? { state: 'ok', rows: [], total: products.unmappedOverseasRows }
      : { state: 'read_failed', rows: [], total: null, error: '库存同步状态未读取，无法确认待绑定数量；可刷新本页重试。' };
    return {
      items: buildPending({
        pendingBindings,
        reviewsPending: reviews ? reviews.pending.length + (reviews.duplicateReviews?.pending.length ?? 0) : null,
        reviewsError: reviewsSettled.status === 'rejected',
        aggregate,
        overview: syncOverview,
        sourceStatus,
        transitAvailable: Boolean(shipment),
        amountsVisible,
        costReadFailed,
        catalogIssueCount,
        catalogIssueError: catalogIssueCount === null,
      }),
      groupingReviews: reviews,
      groupingReviewsError: reviewsSettled.status === 'rejected' ? '物流待复核读取失败' : null,
    };
  });
  const risks = forecastRead?.then((forecast) => forecast === null
    ? null
    : buildOverviewRisks(forecast, aggregate.products, shipment?.summary.products ?? []));

  return {
    aggregate,
    details: risks && pending ? { risks, pending } : null,
    // 金额权限与成本读取状态分开：不要再把成本失败显示成「无金额权限」。
    amountsVisible,
    costReadFailed,
    domesticAvailable: Boolean(domestic?.available),
    domesticMonitor: includeDetails ? buildDomesticMonitor(domestic) : null,
    domesticReason: domestic?.available ? null : (domestic?.reason ?? '国内冻结快照未读取'),
    domesticFileDate,
    transitAvailable: Boolean(shipment),
    transitError,
    transitTicketCount: shipment?.summary.ticketCount ?? 0,
    transitItemCount: shipment?.summary.itemCount ?? 0,
    // 同步页队列总数 − 商品库存可处理数 = 已排除仓；待绑定读取失败时无法得出，保持 0（页面不显示该补充句）。
    excludedWarehouseUnmappedRows: overview && Number.isFinite(products.unmappedOverseasRows)
      ? Math.max(0, overview.mappingQueueTotal - products.unmappedOverseasRows)
      : 0,
  };
}


export async function getOverviewWarehouseSummary(identity: DbIdentity) {
  type Warehouse = Pick<MemberInventoryWarehouseDto,
    'warehouseId' | 'name' | 'market' | 'onHand' | 'onHandUnknownRows' | 'pendingProductCount'>;
  return withReadOnlyAppDb(identity, async (client) => {
    const { rows } = await client.query<{ result: Warehouse[] }>(
      'SELECT catalog.read_overview_warehouse_summary() AS result',
    );
    return rows[0].result;
  });
}
