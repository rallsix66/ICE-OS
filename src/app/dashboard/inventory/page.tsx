import type { Metadata } from 'next';
import { z } from 'zod';
import { WorkspaceReadView } from '@/ui/ice-v4/workspace-read-view';
import { ReadFailurePanel } from '@/features/inventory/components/display';
import { InventoryView } from '@/features/inventory/components/inventory-view';
import { InventoryPendingEntry } from '@/features/inventory/components/inventory-pending-entry';
import { InventorySuggestionEntry } from '@/features/inventory/components/inventory-suggestion-entry';
import { InventoryImportDialog } from '@/features/inventory/components/inventory-import-dialog';
import { DomesticSnapshotHistory } from '@/features/inventory/components/domestic-snapshot-history';
import { domesticIncludedInScope, mergeProductSummary, mergeWarehouseRowsPage } from '@/features/inventory/dual-view';
import {
  classifyReadFailure,
  confirmedWarehouseMarkets,
  errorMessageOf,
  INVENTORY_SNAPSHOT_BATCH_PAGE_SIZE,
  INVENTORY_SNAPSHOT_PAGE_SIZE,
  parseInventorySearchParams,
  pendingBlocksWrites,
  UNKNOWN_MARKET_TOKEN,
  type InventoryQueryState,
} from '@/features/inventory/model';
import {
  getInventoryItem,
  getInventoryProductSummary,
  getInventorySnapshotBatches,
  getInventorySnapshotRows,
  getInventorySyncOverview,
  getInventoryWarehouseRows,
  getMemberItemAmounts,
  getSourceBinding,
  requireInventoryReader,
  getInventoryMappingAccount,
} from '@/features/inventory/server/reads';
import { getInventoryForecastRows } from '@/features/inventory/server/forecast';
import { getInventoryProductTransit } from '@/features/shipment/server/reads';
import { getInventoryDomesticSnapshot, readDomesticHistory } from '@/features/inventory/server/domestic-reads';
import { requireCatalogAdmin } from '@/features/catalog/authorization';
import { catalogRepository } from '@/features/catalog/repository';
import { adoptedUnitCostFromFinancial } from '@/features/catalog/local-display/adopted-price';
import type { PreparedFinancial } from '@/features/catalog/types';
import type {
  InventoryDomesticSnapshotDto,
  InventoryItemDetailDto,
  InventoryOverviewDto,
  InventoryProductSummaryDto,
  InventorySnapshotBatchesDto,
  InventorySnapshotRowsDto,
  InventoryWarehouseDto,
  InventoryWarehouseRowDto,
  InventoryWarehouseRowsDto,
  SourceBindingDto,
} from '@/features/inventory/types';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
export const metadata: Metadata = { title: '商品库存 · 双视图' };

function toUrlSearchParams(sp: Record<string, string | string[] | undefined>): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(sp)) {
    if (value === undefined) continue;
    const first = Array.isArray(value) ? value[0] : value;
    if (first !== undefined) params.set(key, first);
  }
  return params;
}

/** 详情读取失败的短原因：不把 SQL/路径带到页面；“没找到该商品”不是网络失败。 */
function shortFailure(error: unknown): string | null {
  const message = errorMessageOf(error);
  if (/INVENTORY_ITEM_NOT_FOUND|INVENTORY_INVALID_INPUT/.test(message)) return null;
  const kind = classifyReadFailure(error);
  if (kind === 'forbidden') return '当前账号无权查看该商品';
  if (kind === 'unavailable') return '后台库存功能尚未就绪';
  return '网络或传输异常';
}

async function readInventoryCosts(readAmounts: () => Promise<ReadonlyMap<string, PreparedFinancial | null>>) {
  const costs: Record<string, string> = {};
  try {
    for (const [itemId, financial] of await readAmounts()) {
      const cost = adoptedUnitCostFromFinancial(financial);
      if (cost.state === 'priced') costs[itemId] = cost.amountCny;
    }
  } catch {
    // 金额权限仍有效，成本读取失败时行货值显示“—”。
  }
  return costs;
}

async function readCompleteProductSummary(
  identity: Parameters<typeof getInventoryProductSummary>[0],
  filters: { q: string; warehouse: string; market: string },
) {
  const limit = 200;
  const first = await getInventoryProductSummary(identity, { ...filters, limit, offset: 0 });
  if (first.total <= limit) return first;
  const more = await Promise.all(Array.from(
    { length: Math.ceil(first.total / limit) - 1 },
    (_, index) => getInventoryProductSummary(identity, { ...filters, limit, offset: (index + 1) * limit }),
  ));
  return { ...first, rows: first.rows.concat(more.flatMap((page) => page.rows)) };
}

/**
 * 商品库存页：默认「仓库明细」，同一入口切「商品汇总」。
 *
 * - 视图/来源范围/搜索/仓库/市场下钻/分页/详情全部由 URL 还原（刷新、前进后退不丢上下文）；
 * - 来源范围同时约束查询、行集合、列与计数：仅国内时只有国内有效商品（118），不混入海外-only 商品；
 * - 海外数量来自每仓最后完整成功批次；国内数量优先取最近导入批次，尚无批次时读取冻结快照；
 * - 两个来源分开计时、分开计数，不跨来源相加；失败/缺失/未对应都不写 0；
 * - 详情只有一个入口：URL 带 item/row 时首屏即渲染可见详情弹层，点击行时先在客户端立即打开再由 URL 还原数据。
 */
export default async function InventoryPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;

  let reader;
  try {
    reader = await requireInventoryReader('either');
  } catch (error) {
    return <ReadFailurePanel kind={classifyReadFailure(error)} backHref="/dashboard" backLabel="返回经营总览" />;
  }
  const identity = reader.identity;
  const isAdmin = reader.isAdmin;
  const allowOverseas = isAdmin || reader.access.canViewInventory;
  const allowDomestic = isAdmin || reader.access.canViewDomesticInventory;
  const params = toUrlSearchParams(sp);
  const parsed = parseInventorySearchParams(params);
  const hasWarehouseContext = parsed.warehouse !== 'all' || parsed.market !== 'all'
    || Boolean(parsed.item || parsed.row || parsed.focus || parsed.q);
  const defaultSource = parsed.view === 'warehouse' && !parsed.snapshot && parsed.source === 'all'
    ? hasWarehouseContext ? 'overseas' : 'domestic'
    : parsed.source;
  const query: InventoryQueryState = {
    ...parsed,
    source: allowDomestic && allowOverseas ? defaultSource : allowDomestic ? 'domestic' : 'overseas',
  };

  // 国内表格快照没有仓库/市场维度，只按商品筛选。
  const domesticScope = query.source === 'domestic';
  let domesticHistory = null;
  if (query.snapshot && domesticScope) {
    const selection = z.object({ batch: z.uuid().nullable(), compare: z.uuid().nullable() }).safeParse({
      batch: params.get('domesticBatch') || null,
      compare: params.get('domesticCompare') || null,
    });
    if (!selection.success) {
      return <ReadFailurePanel kind="unavailable" backHref="/dashboard/inventory?snap=1&source=domestic"
        backLabel="返回国内库存快照" extra={<p>所选国内库存批次无效。</p>} />;
    }
    const history = await readDomesticHistory(identity, selection.data.batch, selection.data.compare)
      .catch(() => null);
    domesticHistory = <DomesticSnapshotHistory history={history} />;
  }
  const warehouseFilter = domesticScope ? 'all' : query.warehouse;
  const marketFilter = domesticScope ? 'all' : query.market;
  const includeOverseas = allowOverseas && !domesticScope && !query.snapshot;
  const compareDomestic = query.view === 'product' && query.source === 'all' && warehouseFilter === 'all'
    && marketFilter !== 'all' && marketFilter !== UNKNOWN_MARKET_TOKEN;
  const includeDomestic = allowDomestic && !query.snapshot
    && (compareDomestic || domesticIncludedInScope({ source: query.source, warehouse: warehouseFilter, market: marketFilter }));
  const readDomesticAmount = includeDomestic && (query.view === 'warehouse' || domesticScope);

  // 预估货值只使用当前来源获授的成本，查询和排序都在服务端。
  let adminAmountAllowed = false;
  if (isAdmin && !query.snapshot) {
    try {
      await requireCatalogAdmin('amount:read');
      adminAmountAllowed = true;
    } catch {
      // 数量仍可读。
    }
  }
  const overseasAmountAllowed = includeOverseas && (isAdmin ? adminAmountAllowed : reader.canViewAmount);
  const domesticAmountAllowed = readDomesticAmount && (isAdmin ? adminAmountAllowed : reader.access.canViewDomesticInventoryValue);
  const adminCosts = isAdmin && (overseasAmountAllowed || domesticAmountAllowed)
    ? readInventoryCosts(() => catalogRepository.baselineAmountsMap(identity))
    : undefined;

  const [[warehouseSettled, summarySettled, domesticSettled, overviewSettled], overseasCostMap, domesticCostMap] = await Promise.all([
    Promise.allSettled([
      query.view === 'warehouse' && includeOverseas
        ? getInventoryWarehouseRows(
          identity,
          { q: query.q, warehouse: warehouseFilter, market: marketFilter },
          !query.sort ? { limit: query.limit, number: query.page } : undefined,
        )
        : Promise.resolve(null),
      query.view === 'product' && (includeOverseas || (isAdmin && includeDomestic))
        // 取完整商品汇总与国内快照合并后统一切页，管理员的国内视图沿用商品汇总中的主档字段。
        ? readCompleteProductSummary(identity, {
          q: query.q,
          warehouse: warehouseFilter,
          market: marketFilter,
        })
        : Promise.resolve(null),
      includeDomestic ? getInventoryDomesticSnapshot(identity) : Promise.resolve(null),
      isAdmin ? getInventorySyncOverview(identity) : Promise.resolve(null),
    ]),
    overseasAmountAllowed ? adminCosts ?? readInventoryCosts(() => getMemberItemAmounts(identity)) : undefined,
    domesticAmountAllowed ? adminCosts ?? readInventoryCosts(() => getMemberItemAmounts(identity, 'domestic')) : undefined,
  ]);

  const viewFailure = query.view === 'warehouse' ? warehouseSettled : summarySettled;
  if (viewFailure.status === 'rejected') {
    const message = errorMessageOf(viewFailure.reason);
    const invalidFilter = /INVENTORY_WAREHOUSE_UNKNOWN/.test(message);
    return (
      <ReadFailurePanel
        kind={classifyReadFailure(viewFailure.reason)}
        backHref={isAdmin ? '/dashboard/catalog' : '/dashboard'}
        backLabel={isAdmin ? '返回 ICE 商品库' : '返回经营总览'}
        extra={(
          <p style={{ margin: '10px 0 0', color: 'light-dark(#8d98a8, var(--ice-ui-muted))', fontSize: '12px' }}>
            {invalidFilter
              ? '所选仓库不在当前账号的仓库清单里；请清空筛选后重试。'
              : '库存读模型没有读到，因此不显示商品数量或“没有库存”的结论。'}
          </p>
        )}
      />
    );
  }

  const overview: InventoryOverviewDto | null = overviewSettled.status === 'fulfilled' ? overviewSettled.value : null;

  // 可见仓库：管理员取同步范围里的参与仓；成员取账号被授予的仓（服务端已按授权范围返回）。
  const warehouses: InventoryWarehouseDto[] = isAdmin
    ? (overview?.warehouses ?? [])
    : (allowOverseas ? reader.access.warehouses : []).map((warehouse) => ({
      id: warehouse.id,
      externalId: warehouse.externalId,
      name: warehouse.name,
      status: 'confirmed',
      market: warehouse.market,
    }));
  const scopeEmpty = allowOverseas && !domesticScope
    && (isAdmin ? overview?.scope.empty === true : reader.access.scopeEmpty);

  // 历史快照：只读选定海外仓的已发布批次；默认该仓最新批次。
  // 明确 snapBatch 时独立读取这一批并核对所属仓，不依赖它是否落在当前批次列表页；
  // 不存在/仓库不一致时不返回其他批次的数量，由页面给出明确提示。
  // 该视图不读当前库存列表/国内冻结快照，也不会改写它们的筛选。
  const snapshotWarehouses = warehouses.filter((warehouse) => warehouse.status === 'confirmed');
  // 书签里的仓已被收回授权：不要静默改选第一个授权仓，明确提示重新选仓。
  // 只有首次打开（URL 未指定仓库）才默认选中一个授权仓。
  const explicitSnapshotWarehouse = Boolean(query.snapWarehouse);
  const requestedSnapshotWarehouse = snapshotWarehouses.find((warehouse) => warehouse.id === query.snapWarehouse) ?? null;
  let snapshotWarehouseId = requestedSnapshotWarehouse?.id ?? '';
  let snapshotWarehouseSelectionLost = false;
  let snapshotBatches: InventorySnapshotBatchesDto | null = null;
  let snapshotDetailResult: InventorySnapshotRowsDto | null = null;
  let snapshotBatchPage = query.snapBPage > 0 ? query.snapBPage : 1;
  let snapshotBatchesError: string | null = null;
  let snapshotDetailError: string | null = null;
  let snapshotBatchNotice: {
    kind: 'not_found' | 'warehouse_mismatch' | 'no_account';
    batchWarehouseId: string;
    batchWarehouseName: string;
    observationAt: string;
  } | null = null;
  if (query.snapshot && !domesticScope) {
    const overviewFailed = isAdmin && overviewSettled.status === 'rejected';
    if (overviewFailed) {
      snapshotBatchesError = '仓库清单读取失败';
    } else if (warehouses.length === 0) {
      // 成员没有授权仓时不是“读取失败”，明确说明没有可用仓库。
      snapshotBatchesError = isAdmin ? '参与仓库为空' : '暂无授权的仓库';
    } else {
      if (query.snapBatch) {
        try {
          const detail = await getInventorySnapshotRows(identity, {
            // 直链只有批次编号时 warehouseId=null：只校验账号归属，再由批次自身确定仓库。
            warehouseId: requestedSnapshotWarehouse?.id ?? null,
            batchId: query.snapBatch,
            search: query.snapQ,
            page: query.snapPage,
            limit: INVENTORY_SNAPSHOT_PAGE_SIZE,
          });
          snapshotDetailResult = detail.ok ? detail : null;
          if (!detail.ok) {
            snapshotBatchNotice = {
              kind: detail.status === 'warehouse_mismatch' || detail.status === 'no_account'
                ? detail.status
                : 'not_found',
              batchWarehouseId: detail.batchWarehouseId ?? '',
              batchWarehouseName: detail.batchWarehouseName ?? '',
              observationAt: detail.batchObservationAt ?? '',
            };
          }
          if (detail.ok && detail.batch) snapshotWarehouseId = detail.batch.warehouseId;
        } catch (error) {
          snapshotDetailError = shortFailure(error) ?? '明细读取失败';
        }
      }
      if (!snapshotWarehouseId) {
        if (explicitSnapshotWarehouse) {
          snapshotWarehouseSelectionLost = true;
        } else {
          snapshotWarehouseId = snapshotWarehouses[0]?.id ?? '';
        }
      }
      if (snapshotWarehouseId) {
        // 直链批次不在第一批次页时，列表翻到它所在页：页面选择与直链看到的是同一批。
        const rankPage = snapshotDetailResult?.batchRank
          ? Math.ceil(snapshotDetailResult.batchRank / INVENTORY_SNAPSHOT_BATCH_PAGE_SIZE)
          : 1;
        // 未指定列表页（snapBPage=0）才按所选批次所在页自动定位；
        // 显式第 1 页（用户点“更新批次”）必须回到第 1 页，不能再次被批次位置拉回。
        const requestedBatchPage = query.snapBPage > 0 ? query.snapBPage : rankPage;
        try {
          snapshotBatches = await getInventorySnapshotBatches(identity, {
            warehouseId: snapshotWarehouseId,
            page: requestedBatchPage,
            limit: INVENTORY_SNAPSHOT_BATCH_PAGE_SIZE,
          });
          // 服务端会把超出末页的偏移回退到最后一页，页码以返回的 offset 为准。
          snapshotBatchPage = Math.floor(snapshotBatches.offset / Math.max(1, snapshotBatches.limit)) + 1;
        } catch (error) {
          snapshotBatchesError = shortFailure(error) ?? '批次读取失败';
        }
        if (!query.snapBatch) {
          // 未指定批次 = 默认最新批次；列表翻到更早页只影响左栏，不换右侧详情。
          let latestBatchId = snapshotBatches?.batches[0]?.batchId ?? '';
          let newestResolved = true;
          if (snapshotBatchPage > 1) {
            try {
              const newest = await getInventorySnapshotBatches(identity, {
                warehouseId: snapshotWarehouseId,
                page: 1,
                limit: 1,
              });
              latestBatchId = newest.batches[0]?.batchId ?? '';
            } catch (error) {
              newestResolved = false;
              snapshotDetailError = shortFailure(error) ?? '明细读取失败';
            }
          }
          if (newestResolved && latestBatchId) {
            try {
              const detail = await getInventorySnapshotRows(identity, {
                warehouseId: snapshotWarehouseId,
                batchId: latestBatchId,
                search: query.snapQ,
                page: query.snapPage,
                limit: INVENTORY_SNAPSHOT_PAGE_SIZE,
              });
              snapshotDetailResult = detail.ok ? detail : null;
            } catch (error) {
              snapshotDetailError = shortFailure(error) ?? '明细读取失败';
            }
          }
        }
      }
    }
  }

  // 「待处理」入口不再在此同步读清单或计数：徽标数量由客户端挂载后异步读取，
  // 完整清单由弹窗打开时懒加载。这样切换「仓库明细 / 商品汇总」时先看到视图和数据，
  // 不会为 5 页队列读取（约 1s）等待。绑定/待处理都是管理员维护动作，成员不渲染入口。
  const canConfirmMapping = includeOverseas && (isAdmin || reader.access.permissions.includes('inventory.overseas.confirm_mapping'));
  const mappingAccount = canConfirmMapping ? overview?.account.accountId ?? await getInventoryMappingAccount(identity) : null;
  const viewer = mappingAccount ? { actorId: identity.profileUserId, accountId: mappingAccount } : null;
  const pendingEntry = canConfirmMapping ? (
    <InventoryPendingEntry
      key="inventory-pending"
      viewer={viewer}
      pendingLocked={pendingBlocksWrites(overview?.pendingAction ?? null)}
      autoOpen={query.pending === 'open'}
      batchVersion={JSON.stringify([overview?.scope.version, overview?.mappingQueueTotal,
        overview?.warehouseState.map((warehouse) => [warehouse.warehouseId, warehouse.lastPublishAt])])}
    />
  ) : null;

  const domestic: InventoryDomesticSnapshotDto | null = domesticSettled.status === 'fulfilled' ? domesticSettled.value : null;
  const overseasRows: InventoryWarehouseRowsDto | null = warehouseSettled.status === 'fulfilled' ? warehouseSettled.value : null;
  const productSummary: InventoryProductSummaryDto | null = summarySettled.status === 'fulfilled' ? summarySettled.value : null;

  const warehouseRows = query.view === 'warehouse'
    ? mergeWarehouseRowsPage({
      query: { ...query, warehouse: warehouseFilter, market: marketFilter },
      overseas: overseasRows,
      domestic,
      costMap: overseasCostMap,
      domesticCostMap,
    })
    : null;
  const mergedSummary = query.view === 'product'
    ? mergeProductSummary({
      query: { ...query, warehouse: warehouseFilter, market: marketFilter },
      summary: productSummary,
      visibleMarkets: isAdmin && scopeEmpty ? ['TH', 'PH', 'MY', 'VN', 'ID']
        : confirmedWarehouseMarkets(warehouses).filter(market => market !== UNKNOWN_MARKET_TOKEN),
      domestic,
      costMap: domesticScope ? domesticCostMap : overseasCostMap,
      compareDomestic,
    })
    : null;

  // 详情目标行：优先 URL 的 row（来源+仓+SKU），其次 item（商品汇总/商品详情）。
  let detailRow: InventoryWarehouseRowDto | null = null;
  if (warehouseRows) {
    if (query.row) detailRow = warehouseRows.rows.find((row) => row.rowKey === query.row) ?? null;
    if (!detailRow && query.item) detailRow = warehouseRows.rows.find((row) => row.itemId === query.item) ?? null;
  }

  // 国内详情只用国内冻结记录（原数量/编码/文件日期），不混入海外各仓，也不提供 BS 对应动作。
  // 取数与显示复用列表的有效范围：仅国内可以；全部来源只在未限定海外仓/市场时分区展示；
  // 仅海外、或任意明确的海外仓/市场（含未知市场）筛选时不带国内，与列表/列/计数同一判断。
  const domesticDetailRows = query.item && domestic
    ? (domestic.rows ?? []).filter((row) => row.itemId === query.item)
    : [];

  // 仓库行详情直接用行内事实（数量/占用/来源时间/状态），不再多读一次；
  // 商品汇总行详情才需要按标准商品读取当前范围的各仓库存。旧式 ?item= 直链（不在当前页）也走这条。
  const needsItemDetail = Boolean(query.item) && !detailRow && includeOverseas;
  const detailMarket = query.view === 'product' ? query.detailMarket ?? marketFilter : marketFilter;
  const productItems = mergedSummary?.rows.map((row) => row.itemId) ?? [];
  const forecastItems = query.view === 'product'
    ? [...new Set([...(marketFilter !== 'all' ? productItems : []), ...(needsItemDetail ? [query.item] : [])])]
    : [];
  const forecastRead = forecastItems.length > 0 ? getInventoryForecastRows(identity, forecastItems) : null;
  const showTransit = query.view === 'product' && includeOverseas
    && (isAdmin || (reader.access.canViewShipment && reader.access.shipmentMarkets.length > 0));
  const showTransitValue = showTransit && (isAdmin ? adminAmountAllowed : reader.access.canViewShipmentValue);
  const detailRead = needsItemDetail ? getInventoryItem(identity, query.item, {
    warehouse: query.view === 'product' ? 'all' : warehouseFilter,
    market: detailMarket,
    allWarehouses: false,
    includeHistory: false,
  }) : null;
  const detailInSummary = Boolean(query.item)
    && (productSummary?.rows.some((row) => row.itemId === query.item) || domesticDetailRows.length > 0);
  const transitRead = showTransit && (productItems.length > 0 || query.item)
    ? (query.item && !detailInSummary ? Promise.allSettled([detailRead]) : Promise.resolve([]))
      .then(([result]) => {
        const detail = result?.status === 'fulfilled' ? result.value : null;
        const allowedDetail = detailInSummary || (detail && (isAdmin || detail.warehouses.some((row) =>
          row.status === 'current' || Boolean(row.mappedSkus?.length) || Boolean(row.adoptedSkus?.length))));
        const detailItemId = query.item && allowedDetail ? query.item : null;
        if (productItems.length === 0 && !detailItemId) return null;
        return getInventoryProductTransit(
          identity,
          detailItemId ? [...new Set([...productItems, detailItemId])] : productItems,
          detailItemId,
          showTransitValue,
          isAdmin ? undefined : reader.access.shipmentMarkets,
        );
      })
    : null;
  const [detailResult, forecastResult, transitResult] = await Promise.allSettled([
    detailRead,
    forecastRead,
    transitRead,
  ]);
  let itemDetail: InventoryItemDetailDto | null = null;
  let itemError: string | null = null;
  if (detailResult.status === 'fulfilled') itemDetail = detailResult.value;
  else itemError = shortFailure(detailResult.reason) ?? '没有找到该商品';
  const forecastRows = forecastResult.status === 'fulfilled' ? forecastResult.value ?? [] : [];
  const productTransit = transitResult.status === 'fulfilled' ? transitResult.value : null;

  const warehouseStates = overseasRows?.warehouses ?? productSummary?.warehouses ?? [];

  // 仓库行详情：读取固定来源（仓 + 原 SKU）的当前绑定，供详情内直接绑定/更换商品。
  // 国内行只读冻结快照，不提供 BigSeller 绑定；读取失败显示“可重试”，不当作“未绑定”。
  const bindingTarget = canConfirmMapping && detailRow && detailRow.source === 'bigseller' && detailRow.warehouseId
    ? detailRow : null;
  let sourceBinding: SourceBindingDto | null = null;
  let sourceBindingError: string | null = null;
  if (bindingTarget?.warehouseId) {
    try {
      const binding = await getSourceBinding(identity, bindingTarget.warehouseId, bindingTarget.externalSku);
      if (binding) {
        sourceBinding = binding;
      } else {
        // 读不到不等于“未绑定”：显示可重试，避免把未知写成未绑定。
        sourceBindingError = '没有读取到该来源的绑定信息';
      }
    } catch (error) {
      sourceBindingError = shortFailure(error) ?? '绑定信息读取失败';
    }
  }

  // 恢复入口只在有未完成原请求/本地未知记录时出现；身份用于判断本地记录是否属于当前管理员。
  // 成员不渲染恢复/绑定/待处理入口（这些是管理员维护动作），viewer 因此为 null。
  return (
    <WorkspaceReadView moduleHref="/dashboard/inventory">
    <InventoryView
      query={query}
      effectiveFilters={{ warehouse: warehouseFilter, market: marketFilter }}
      warehouses={warehouses}
      scopeEmpty={scopeEmpty}
      allowDomestic={allowDomestic}
      allowOverseas={allowOverseas}
      domesticHistory={domesticHistory}
      inventoryImport={isAdmin && !query.snapshot ? <InventoryImportDialog /> : null}
      warehouseRows={warehouseRows}
      productSummary={mergedSummary}
      warehouseStates={warehouseStates}
      domestic={domestic ? { available: domestic.available, reason: domestic.reason } : null}
      domesticDetailRows={domesticDetailRows}
      detailRow={detailRow}
      itemDetail={itemDetail}
      itemError={itemError}
      compareDomestic={compareDomestic}
      forecastRows={forecastRows}
      forecastUnavailable={forecastResult.status === 'rejected'}
      productTransit={productTransit}
      transitUnavailable={transitResult.status === 'rejected'}
      showTransit={showTransit}
      showTransitValue={showTransitValue}
      productUnitCost={query.item && (overseasAmountAllowed || domesticAmountAllowed)
        ? (overseasCostMap ?? domesticCostMap)?.[query.item] ?? null : null}
      pending={overview?.pendingAction ?? null}
      pendingEntry={pendingEntry}
      suggestEntry={!isAdmin && includeOverseas && reader.access.canSuggestInventoryMapping
        ? <InventorySuggestionEntry key="inventory-suggestion" /> : null}
      viewer={viewer}
      sourceBinding={sourceBinding}
      sourceBindingError={sourceBindingError}
      bindingReady={Boolean(bindingTarget)}
      showValue={Boolean(overseasCostMap || domesticCostMap)}
      snapshot={{
        warehouseId: snapshotWarehouseId,
        warehouseSelectionLost: snapshotWarehouseSelectionLost,
        batches: snapshotBatches?.batches ?? [],
        batchTotal: snapshotBatches?.batchTotal ?? 0,
        batchPage: snapshotBatchPage,
        batchLimit: snapshotBatches?.limit || INVENTORY_SNAPSHOT_BATCH_PAGE_SIZE,
        detail: snapshotDetailResult,
        batchNotice: snapshotBatchNotice,
        batchesError: snapshotBatchesError,
        detailError: snapshotDetailError,
      }}
    />
    </WorkspaceReadView>
  );
}
