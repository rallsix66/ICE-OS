import 'server-only';

import { requireActiveAdmin, requireActiveAuth } from '@/lib/auth';
import { catalogRepository } from '@/features/catalog/repository';
import type { PreparedFinancial } from '@/features/catalog/types';
import { withReadOnlyAppDb, type DbIdentity } from '@/lib/database/app-db';
import type {
  InventoryProductTransit,
  ProductSearchRowDto,
  ProductShipmentLinksDto,
  ProductShipmentTransitDto,
  ShipmentAutoReaderStatusDto,
  ShipmentAssociationRulePreviewDto,
  ShipmentDetailDto,
  ShipmentGroupingContextDto,
  ShipmentGroupingReviewDto,
  ShipmentGroupingReviewsDto,
  ShipmentIdentityIndexRow,
  ShipmentLinkedProductDto,
  ShipmentListDto,
  ShipmentManualRevisionDto,
  ShipmentMarketSummaryDto,
  ShipmentSourceStatusDto,
  ShipmentStatusClass,
  ShipmentValueOverviewDto,
  ShipmentValuePageDto,
} from '../types';
import {
  mergeManualDetail,
  mergeManualListRows,
  normalizeAssociationHistory,
  normalizeAssociationRulePreview,
  normalizeAutoReaderStatus,
  normalizeDetail,
  normalizeDuplicateShipmentReviews,
  normalizeGroupingContext,
  normalizeGroupingReviewDetail,
  normalizeGroupingReviews,
  normalizeIdentityIndex,
  normalizeList,
  normalizeManualHistory,
  normalizeManualIndex,
  normalizeMarketSummary,
  normalizeProductLinks,
  normalizeProductSearch,
  normalizeProductTransit,
  normalizeSnapshotRaw,
  normalizeSourceStatus,
  type ShipmentAssociationHistoryRow,
  type ShipmentManualIndex,
  type ShipmentSnapshotRawDto,
} from './normalize';
import { buildShipmentProductCard } from './product-card';
import { normalizeProductName } from './parse';
import type { ShipmentMarketSummarySource, ShipmentMarketSummarySourceItem } from '../summary';
import {
  buildShipmentAssociationSuggestions,
  buildShipmentMarketSummary,
  buildShipmentTicketValue,
  buildShipmentValueOverview,
  buildShipmentValuePageSummary,
} from '../summary';
import type { ShipmentAssociationSuggestionDto } from '../types';
import { buildProductTransit } from '../product-transit';
import { buildInventoryProductTransit } from '../inventory-product-transit';
import { resolveShipmentItemPricing, type PriceContext } from '../pricing';
import { getItemPriceContext } from '@/features/catalog/price-source/reads';

/**
 * 货票与在途的服务端读取层（026 只读 RPC）。
 *
 * - 一律先做服务端鉴权（启用中的管理员），再走 app 角色的只读事务（withReadOnlyAppDb）；
 * - 只调用 026 的只读函数，返回值归一化为 types.ts 的 DTO；只读，不写任何表；
 * - 失败直接抛错（不吞错、不返回伪造空数据），由页面按读取失败分类展示。
 */

/** 市场筛选用“市场未提供”哨兵：来源国家列为空时按 market IS NULL 过滤。 */
export const SHIPMENT_UNKNOWN_MARKET = '__unknown__';

export type ShipmentListStatusFilter = 'all' | ShipmentStatusClass;

export interface ShipmentListQuery {
  /** 'all' 表示不筛；具体市场用 markets[].market 原值（null 用 SHIPMENT_UNKNOWN_MARKET）。 */
  market: string;
  /** 'all' 表示不筛。 */
  status: ShipmentListStatusFilter;
  /** 关键词：票号/运单号/采购单号/来源品名。 */
  q: string;
  /** 商品 itemId（空串=不筛）。 */
  product: string;
  /** 是否把「本次来源未见」的历史行也包含进列表与计数（默认 false）。 */
  includeAbsent: boolean;
  limit: number;
  offset: number;
}

/** 服务端鉴权：启用中的管理员 → 数据库身份（失败抛中文原因，由页面分类展示）。 */
export async function requireShipmentAdmin(): Promise<DbIdentity> {
  const actor = await requireActiveAdmin();
  return { profileUserId: actor.id };
}

/**
 * 物流读取鉴权（045）：管理员，或启用中且至少获授一个物流市场的成员。
 * 是否有市场、能看哪些市场都由数据库按 request.jwt.claim.sub 判断，页面不传市场范围。
 */
export async function requireShipmentReader(): Promise<DbIdentity> {
  const actor = await requireActiveAuth();
  return { profileUserId: actor.id };
}

async function callReadRpc<T>(identity: DbIdentity, functionSpec: string, params: unknown[]): Promise<T> {
  const placeholders = params.map((_, index) => `$${index + 1}`).join(', ');
  const sql = params.length > 0
    ? `SELECT ${functionSpec}(${placeholders}) AS result`
    : `SELECT ${functionSpec}() AS result`;
  return withReadOnlyAppDb(identity, async (client) => {
    const result = await client.query<{ result: T }>(sql, params);
    const rows = result.rows as Array<{ result: T }>;
    return rows[0]?.result as T;
  });
}

/** 一次读取范围内商品的价格历史（按发货时间选价的公共输入）。 */
async function loadPriceContext(identity: DbIdentity, itemIds: readonly string[]): Promise<PriceContext> {
  const ids = [...new Set(itemIds.filter(Boolean))];
  if (ids.length === 0) return { cutoffAt: null, rows: [] };
  const context = await getItemPriceContext(identity, ids);
  return { cutoffAt: context.cutoffAt, rows: context.prices };
}

/** 按票的「发出时间」解析发货时单价；商品未关联时返回 pending（不猜价）。 */
function priceForItem(input: {
  itemId: string | null;
  dispatchText: string | null;
  firstSeenAt: string | null;
  context: PriceContext;
}) {
  return resolveShipmentItemPricing({
    itemId: input.itemId,
    dispatchText: input.dispatchText,
    firstSeenAt: input.firstSeenAt,
    context: input.context,
  });
}

/**
 * 定时读取状态（027）：只读，读取失败时返回 null（状态条显示“状态读取失败”），
 * 不让自动读取状态读取失败把整个在途列表变成错误页。
 */
async function readAutoReaderStatus(identity: DbIdentity): Promise<ShipmentAutoReaderStatusDto | null> {
  try {
    const raw = await callReadRpc<unknown>(identity, 'catalog.read_shipment_auto_reader_status', []);
    return normalizeAutoReaderStatus(raw);
  } catch {
    return null;
  }
}

function marketParam(market: string): string | null {
  const value = market.trim();
  if (value === '' || value === 'all') return null;
  return value;
}

/**
 * 人工修正索引（029）：读取失败返回 null，只降级「有效状态/人工条数/明细人工字段」，
 * 不让列表或详情整页失败（与自动读取状态同一种降级口径）。
 */
async function readManualIndex(identity: DbIdentity): Promise<ShipmentManualIndex | null> {
  try {
    const raw = await callReadRpc<unknown>(identity, 'catalog.read_shipment_manual_index', []);
    return normalizeManualIndex(raw);
  } catch {
    return null;
  }
}

/** 单票人工修正历史（029）：读取失败返回 null，详情保留主数据。 */
async function readManualHistory(
  identity: DbIdentity,
  shipmentId: string,
): Promise<ShipmentManualRevisionDto[] | null> {
  try {
    const raw = await callReadRpc<unknown>(identity, 'catalog.read_shipment_manual_history', [shipmentId]);
    return normalizeManualHistory(raw);
  } catch {
    return null;
  }
}

/** 顶部来源状态：最近成功读取 + 最近一次尝试（失败不覆盖成功数据）。 */
export async function getShipmentSourceStatus(): Promise<ShipmentSourceStatusDto> {
  const identity = await requireShipmentAdmin();
  const raw = await callReadRpc<unknown>(identity, 'catalog.read_shipment_source_status', []);
  const status = normalizeSourceStatus(raw);
  return { ...status, autoReader: await readAutoReaderStatus(identity) };
}

export async function getShipmentList(
  query: ShipmentListQuery,
  options: { includeAdminMeta?: boolean } = {},
): Promise<ShipmentListDto> {
  const identity = await requireShipmentReader();
  const limit = Math.max(1, Math.min(Math.trunc(query.limit) || 20, 100));
  const offset = Math.max(0, Math.trunc(query.offset) || 0);
  const [raw, manualIndex] = await Promise.all([
    callReadRpc<unknown>(identity, 'catalog.read_shipment_list', [
      marketParam(query.market),
      query.status === 'all' ? null : query.status,
      query.q.trim() || null,
      query.product.trim() || null,
      query.includeAbsent === true,
      limit,
      offset,
    ]),
    readManualIndex(identity),
  ]);
  const list = normalizeList(raw);
  // 状态条同时显示后台自动读取状态（管理员）；成员只读不需要这次管理员读取。
  const autoReader = options.includeAdminMeta === false ? null : await readAutoReaderStatus(identity);
  return {
    ...list,
    rows: mergeManualListRows(list.rows, manualIndex),
    offset: list.offset || offset,
    limit: list.limit || limit,
    sourceStatus: { ...list.sourceStatus, autoReader },
  };
}

/**
 * 详情商品卡片补全（第四轮）：在途明细绑定商品后，按商品 ID 复用商品库现有读取链
 * （catalogRepository.get 主档 + catalogRepository.amounts = read_item_amounts）拿到
 * 规格/单位/采用进货价，拼成与商品库列表一致的单位成本文本；**不新增 SQL、不改 026**。
 *
 * - 只处理 items + missingItems 里真实出现过的 product.itemId（去重）；
 * - 逐个并行读取，单个商品读取失败只降级该明细的卡片（fallback 身份 + 缺价原因），
 *   不让详情整页失败；
 * - 主档读取失败 → 「商品资料读取失败」；主档正常但价格读取失败 → 「成本读取失败」；
 *   两者都只在对应明细显示，不写 0、不冒充已确认货值。
 */
async function attachProductCards(
  identity: DbIdentity,
  detail: ShipmentDetailDto,
  options: { withPricing?: boolean; memberValue?: boolean } = {},
): Promise<ShipmentDetailDto> {
  const fallbackById = new Map<string, { iceCode: string | null; nameCn: string | null }>();
  for (const row of [...detail.items, ...detail.missingItems]) {
    if (row.product && !fallbackById.has(row.product.itemId)) {
      fallbackById.set(row.product.itemId, { iceCode: row.product.iceCode, nameCn: row.product.nameCn });
    }
  }
  if (fallbackById.size === 0) return detail;

  const cards = new Map<string, ShipmentLinkedProductDto>();
  await Promise.all([...fallbackById].map(async ([itemId, fallback]) => {
    // 成员获授「查看在途货值」时只读价格历史，不借用管理员商品成本读取；
    // 单位成本列显示「按发货时间」，实际金额逐条用发货时单价。
    if (options.memberValue === true) {
      const card = buildShipmentProductCard(null, null, { itemId, ...fallback });
      card.unitCost = { state: 'missing', amountCny: null, label: '按发货时间', reason: null };
      cards.set(itemId, card);
      return;
    }
    const [itemResult, financialResult] = await Promise.allSettled([
      catalogRepository.get(identity, itemId),
      catalogRepository.amounts(identity, itemId),
    ]);
    const item = itemResult.status === 'fulfilled' ? itemResult.value : null;
    const financial = financialResult.status === 'fulfilled' ? financialResult.value : null;
    const card = buildShipmentProductCard(item, financial, { itemId, ...fallback });
    if (item && financialResult.status === 'rejected') {
      card.unitCost = { state: 'missing', amountCny: null, label: '成本待补充', reason: '成本读取失败' };
    }
    cards.set(itemId, card);
  }));

  const context = options.withPricing === false
    ? null
    : await loadPriceContext(identity, [...fallbackById.keys()]);

  const withCard = <T extends { product: ShipmentLinkedProductDto | null }>(row: T): T => {
    const card = row.product ? cards.get(row.product.itemId) : null;
    const next = card ? { ...row, product: card } : row;
    if (!context) return next;
    return {
      ...next,
      pricing: priceForItem({
        itemId: next.product?.itemId ?? null,
        dispatchText: detail.shipment.dispatchedText,
        firstSeenAt: detail.shipment.firstSeenAt,
        context,
      }),
    };
  };

  return {
    ...detail,
    items: detail.items.map(withCard),
    missingItems: detail.missingItems.map(withCard),
  };
}

/**
 * 单票详情；票不存在（例如 URL 里的 ticket 已失效）返回 null，由页面按空态处理。
 *
 * member=true（成员只读）：不读商品成本卡片、不读人工修正历史、不算本票货值；
 * 有效状态与剩余数量仍取同一份人工修正索引（与列表/管理员同口径）。
 * 未授权市场的票由数据库按「不存在」返回 NULL，服务端拿不到任何票面。
 */
export async function getShipmentDetail(
  shipmentId: string,
  options: { member?: boolean; withValue?: boolean } = {},
): Promise<ShipmentDetailDto | null> {
  const identity = await requireShipmentReader();
  const member = options.member === true;
  // 026 详情主数据与 029 的人工索引/历史并行读；人工两路失败只降级人工字段。
  const [raw, manualIndex, manualHistory, dispatchOrderId] = await Promise.all([
    callReadRpc<unknown>(identity, 'catalog.read_shipment_detail', [shipmentId]),
    readManualIndex(identity),
    member ? Promise.resolve([]) : readManualHistory(identity, shipmentId),
    member ? Promise.resolve(null) : callReadRpc<string | null>(identity, 'catalog.read_shipment_dispatch_order', [shipmentId]),
  ]);
  const detail = normalizeDetail(raw);
  if (!detail) return null;
  const merged = { ...mergeManualDetail(detail, manualIndex, manualHistory), dispatchOrderId };
  const withValue = !member || options.withValue === true;
  if (!withValue) return merged;
  const withCards = await attachProductCards(identity, merged, { withPricing: true, memberValue: member });
  return {
    ...withCards,
    ticketValue: buildShipmentTicketValue(withCards.items),
    // 成员即使能看货值也不再提供人工修正历史（写入仍只管理员）。
    manualRevisions: member ? [] : withCards.manualRevisions,
  };
}

/**
 * 在途市场汇总（第七轮）：028 只读 RPC 返回所选市场全部当前明细；
 * 价格沿用商品库现有批量读取（catalogRepository.list + baselineAmountsMap，与商品库列表同一
 * 采用进货价口径），组装商品卡片后按 026 的剩余在途口径汇总。任一读取失败都抛错，
 * 由页面显示「汇总没读到」，不伪造 0 或空货值。
 */
export async function getShipmentMarketSummary(market: string): Promise<ShipmentMarketSummaryDto> {
  const identity = await requireShipmentAdmin();
  const raw = await callReadRpc<unknown>(identity, 'catalog.read_shipment_market_summary_v2', [market]);
  const source = await attachSummaryPricing(identity, normalizeMarketSummary(raw));
  return buildShipmentMarketSummary(source, await loadSummaryCards(identity, source));
}

/**
 * 给 028 当前明细附加「发货时单价」：同一票的发出时间/首次进入时间来自来源行，
 * 价格历史一次读取。总计、市场汇总、经营总览都复用这一份结果。
 */
async function attachSummaryPricing(
  identity: DbIdentity,
  source: ShipmentMarketSummarySource,
  withPricing = true,
): Promise<ShipmentMarketSummarySource> {
  if (!withPricing) return source;
  const context = await loadPriceContext(
    identity,
    source.items.map((item) => item.productId).filter((id): id is string => Boolean(id)),
  );
  return {
    ...source,
    items: source.items.map((item) => ({
      ...item,
      pricing: priceForItem({
        itemId: item.productId,
        dispatchText: item.dispatchedText ?? null,
        firstSeenAt: item.firstSeenAt ?? null,
        context,
      }),
    })),
  };
}

/** 汇总用商品卡片：按商品库现有「采用进货价」口径组装（与商品库列表一致）。 */
async function loadSummaryCards(
  identity: DbIdentity,
  source: ShipmentMarketSummarySource,
  currentCosts: Promise<ReadonlyMap<string, PreparedFinancial | null>> = catalogRepository.baselineAmountsMap(identity),
): Promise<Map<string, ShipmentLinkedProductDto>> {
  const [catalogItems, financial] = await Promise.all([
    catalogRepository.listItemFacts(identity),
    currentCosts,
  ]);
  const productsById = new Map(catalogItems.map((item) => [item.itemId, item]));
  const cards = new Map<string, ShipmentLinkedProductDto>();
  for (const item of source.items) {
    if (item.productId === null || cards.has(item.productId)) continue;
    cards.set(item.productId, buildShipmentProductCard(
      productsById.get(item.productId) ?? null,
      financial.get(item.productId) ?? null,
      { itemId: item.productId, iceCode: null, nameCn: null },
    ));
  }
  return cards;
}

/**
 * 成员经营总览：一次读取当前成功快照的全部当前明细（028 的成员范围版本，047）。
 *
 * 047 把 028 的入口守卫换成 require_shipment_read()，非管理员只返回
 * access_member_markets() 内市场；管理员仍返回全部市场。这里只返回原始
 * 汇总 DTO，不组装商品卡片、不读成本，金额权限不会因此被打开。
 */
export async function getMemberShipmentMarketSource(): Promise<ShipmentMarketSummarySource> {
  return readShipmentMarketSource(await requireShipmentReader());
}

async function readShipmentMarketSource(identity: DbIdentity): Promise<ShipmentMarketSummarySource> {
  const raw = await callReadRpc<unknown>(identity, 'catalog.read_shipment_market_summary_v2', ['all']);
  return normalizeMarketSummary(raw);
}

/** 当前商品页的在途合计，沿用成员物流市场和每票发货时点的价格。 */
export async function getShipmentSummaryForProducts(
  identity: DbIdentity,
  products: ReadonlyArray<{ itemId: string; iceCode: string | null; nameCn: string }>,
  showValue: boolean,
): Promise<ShipmentMarketSummaryDto> {
  const source = await readShipmentMarketSource(identity);
  const cards = new Map(products.map((product) => [product.itemId, buildShipmentProductCard(null, null, product)]));
  const items = source.items.filter((item) => item.productId !== null && cards.has(item.productId));
  const selected = await attachSummaryPricing(identity, { ...source, items }, showValue);
  return buildShipmentMarketSummary(selected, cards);
}

/** 商品汇总批量取已关联的在途数量。报价只读取当前弹窗商品，权限与物流在途页一致。 */
export async function getInventoryProductTransit(
  identity: DbIdentity,
  itemIds: readonly string[],
  detailItemId: string | null,
  showValue: boolean,
  authorizedMarkets?: readonly string[],
): Promise<InventoryProductTransit> {
  const source = await callReadRpc<unknown>(identity, 'catalog.read_shipment_market_summary_v2', ['all', itemIds])
    .then(normalizeMarketSummary, (error: unknown) => {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === '42883')) throw error;
      return readShipmentMarketSource(identity);
    });
  const selected = new Set(itemIds);
  const items = source.items.filter((item) => item.productId && selected.has(item.productId));
  if (!detailItemId || !showValue || !source.latestReadAt) {
    return buildInventoryProductTransit({ ...source, items }, itemIds, detailItemId, authorizedMarkets);
  }

  const detailItems = items.filter((item) => item.productId === detailItemId);
  const priced = await attachSummaryPricing(identity, { ...source, items: detailItems }).catch(() => ({
    ...source,
    items: detailItems,
  }));
  return buildInventoryProductTransit(
    { ...source, items: [...items.filter((item) => item.productId !== detailItemId), ...priced.items] },
    itemIds,
    detailItemId,
    authorizedMarkets,
  );
}

/**
 * 货值汇总「全部市场」：一次取该来源全部当前明细（028 不过滤市场），
 * 服务端按市场分组后用同一套口径各自合计；价格读取失败直接抛错，不伪造 0。
 */
export async function getShipmentValueOverview(): Promise<ShipmentValueOverviewDto> {
  const identity = await requireShipmentAdmin();
  const raw = await callReadRpc<unknown>(identity, 'catalog.read_shipment_market_summary_v2', ['all']);
  const source = await attachSummaryPricing(identity, normalizeMarketSummary(raw));
  return buildShipmentValueOverview(source, await loadSummaryCards(identity, source));
}

/**
 * 货值汇总页（第十七轮）：一个 028「全部市场」读取 + 一份商品卡片，同时产出
 * - 顶部「全部市场」汇总；
 * - 每个市场的就地展开数据（商品构成 + 未计入明细，含原因/货票/商品）；
 * - 选中单个市场时的完整汇总（含逐商品明细）；
 * - 未关联明细的同市场同品名商品建议。
 * 页面点市场不再跳转/整页刷新；展开与关联保存后由 router.refresh() 重取同一份数据。
 */
/**
 * 未关联明细的建议 = 当前明细里同市场同品名已确认（既有） + **旧票上人工确认过**的商品（038）。
 *
 * 旧票建议带 `basis='manual'` 与旧票号/确认时间（来自 association_method='manual_selected'
 * 的真实人工选择记录），因此页面能写「旧单 POKNZX027378 上人工确认过」而不只是次数。
 * 同一商品合并为一条（旧票依据优先）；038 读取失败只降级建议，不影响货值汇总本身。
 */
async function buildValuePageSuggestions(
  identity: DbIdentity,
  source: ShipmentMarketSummarySource,
  cards: ReadonlyMap<string, ShipmentLinkedProductDto>,
): Promise<Record<string, ShipmentAssociationSuggestionDto[]>> {
  const base = buildShipmentAssociationSuggestions(source, cards);
  const unbound = source.items.filter((item) => (
    item.productId === null && typeof item.market === 'string' && item.market.trim() !== ''
  ));
  if (unbound.length === 0) return base;
  const pairs: Array<{ market: string; nameNorm: string }> = [];
  const seenPairs = new Set<string>();
  for (const item of unbound) {
    const market = (item.market ?? '').trim();
    const nameNorm = normalizeProductName(item.productNameRaw);
    if (!market || !nameNorm) continue;
    const key = `${market}\u0000${nameNorm}`;
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    pairs.push({ market, nameNorm });
  }
  if (pairs.length === 0) return base;
  let history: ShipmentAssociationHistoryRow[] = [];
  try {
    const raw = await callReadRpc<unknown>(identity, 'catalog.read_shipment_association_history', [JSON.stringify(pairs)]);
    history = normalizeAssociationHistory(raw);
  } catch {
    // 旧票人工记录读取失败：只丢这一层建议，页面仍可用当前明细建议与搜索。
    return base;
  }
  if (history.length === 0) return base;
  const historyByKey = new Map<string, ShipmentAssociationHistoryRow[]>();
  for (const row of history) {
    const key = `${row.market}\u0000${row.nameNorm}`;
    const bucket = historyByKey.get(key) ?? [];
    bucket.push(row);
    historyByKey.set(key, bucket);
  }
  const merged: Record<string, ShipmentAssociationSuggestionDto[]> = { ...base };
  for (const item of unbound) {
    const market = (item.market ?? '').trim();
    const rows = historyByKey.get(`${market}\u0000${normalizeProductName(item.productNameRaw)}`);
    if (!rows || rows.length === 0) continue;
    const combined = new Map<string, ShipmentAssociationSuggestionDto>();
    for (const suggestion of merged[item.itemId] ?? []) {
      combined.set(suggestion.productId, { ...suggestion, basis: suggestion.basis ?? 'current' });
    }
    for (const row of rows) {
      const existing = combined.get(row.productId);
      combined.set(row.productId, {
        productId: row.productId,
        iceCode: row.iceCode ?? existing?.iceCode ?? null,
        nameCn: row.nameCn ?? existing?.nameCn ?? null,
        count: Math.max(existing?.count ?? 0, row.confirmations),
        basis: 'manual',
        ticketNo: row.ticketNo,
        recordedAt: row.recordedAt,
      });
    }
    merged[item.itemId] = [...combined.values()]
      .sort((left, right) => (
        (right.basis === 'manual' ? 1 : 0) - (left.basis === 'manual' ? 1 : 0)
        || right.count - left.count
        || (left.iceCode ?? '').localeCompare(right.iceCode ?? '', 'zh-Hans-CN')
      ))
      .slice(0, 3);
  }
  return merged;
}

export async function getShipmentValuePage(selectedMarket: string): Promise<ShipmentValuePageDto> {
  const identity = await requireShipmentAdmin();
  const source = await readShipmentMarketSource(identity);
  const [priced, cards] = await Promise.all([
    attachSummaryPricing(identity, source),
    loadSummaryCards(identity, source),
  ]);
  const summary = buildShipmentValuePageSummary(priced, cards, selectedMarket);
  return {
    ...summary,
    suggestions: await buildValuePageSuggestions(identity, priced, cards),
  };
}

/**
 * 货值汇总/未计入列表里现场关联商品时用：明细当前关联版本（乐观并发）。
 * 只读 026 详情，找不到该明细返回 null（由动作返回结构化错误）。
 */
export async function getShipmentItemRevision(shipmentId: string, itemId: string): Promise<number | null> {
  const identity = await requireShipmentAdmin();
  const raw = await callReadRpc<unknown>(identity, 'catalog.read_shipment_detail', [shipmentId]);
  const detail = normalizeDetail(raw);
  if (!detail) return null;
  // 只有当前明细可以关联（本次来源未见的历史明细不提供关联入口）。
  const item = detail.items.find((row) => row.itemId === itemId) ?? null;
  return item ? item.revision : null;
}

/**
 * 经营总览首页专用：同一份 028 当前明细一次组装「全市场商品汇总 + 市场货值汇总 + 原始明细」，
 * 供首页计算在途阶段数量/货值/市场分布；口径与在途页完全一致（同一 build* 函数、同一采用进货价）。
 * 只读，不新增 SQL、不触发来源读取。
 */
export async function getShipmentHomeSummary(currentCosts?: Promise<ReadonlyMap<string, PreparedFinancial | null>>): Promise<{
  summary: ShipmentMarketSummaryDto;
  overview: ShipmentValueOverviewDto;
  items: ShipmentMarketSummarySourceItem[];
  latestReadAt: string | null;
}> {
  const identity = await requireShipmentAdmin();
  const raw = await readShipmentMarketSource(identity);
  const [source, cards] = await Promise.all([
    attachSummaryPricing(identity, raw),
    loadSummaryCards(identity, raw, currentCosts),
  ]);
  return {
    summary: buildShipmentMarketSummary(source, cards),
    overview: buildShipmentValueOverview(source, cards),
    items: source.items,
    latestReadAt: source.latestReadAt,
  };
}

/**
 * 页面自动更新探测：只读最近成功快照与自动读取状态的时间戳，供已打开页面判断
 * 「后台是否已保存新结果」；只读系统已有结果，**不触发**飞书读取。
 */
export async function getShipmentLiveStamp(): Promise<string> {
  const status = await getShipmentSourceStatus();
  return [
    status.lastSuccess?.snapshotId ?? '',
    status.lastSuccess?.readAt ?? '',
    status.autoReader?.lastReadAt ?? '',
    status.autoReader?.lastResult ?? '',
  ].join('|');
}

/** 商品详情「相关货票」：按商品查在途货票（只读，不新增异步读取链）。 */
export async function getProductShipmentLinks(itemId: string, limit = 20): Promise<ProductShipmentLinksDto> {  const identity = await requireShipmentAdmin();
  const raw = await callReadRpc<unknown>(identity, 'catalog.read_product_shipment_links', [
    itemId,
    Math.max(1, Math.min(Math.trunc(limit) || 20, 50)),
  ]);
  return normalizeProductLinks(raw);
}

/**
 * 商品详情「关联货票」/「在途库存」卡片（第十轮）：031 只读 RPC 返回该商品在当前成功读取里的
 * 逐票明细（已按票聚合、只算当前商品）；剩余、市场小计与待核条数由 product-transit.ts 计算，
 * 数量口径与物流在途页一致（人工修正后的 received_quantity；冲突待复核不计入）。
 */
export async function getProductShipmentInTransit(itemId: string): Promise<ProductShipmentTransitDto> {
  const identity = await requireShipmentAdmin();
  const raw = await callReadRpc<unknown>(identity, 'catalog.read_product_shipment_in_transit', [itemId]);
  return buildProductTransit(normalizeProductTransit(raw));
}

/** 关联编辑用的商品搜索（货号/名称/条码），返回商品主档行，不返回库存/价格。 */
export async function searchProductsForShipment(q: string, limit = 10): Promise<ProductSearchRowDto[]> {
  const identity = await requireShipmentAdmin();
  const raw = await callReadRpc<unknown>(identity, 'catalog.search_products_for_shipment', [
    q.trim() || null,
    Math.max(1, Math.min(Math.trunc(limit) || 10, 20)),
  ]);
  return normalizeProductSearch(raw);
}

/**
 * 040 只读：保存「以后同市场同品名也沿用」规则前的影响预告，按**当前所选商品**计算。
 *
 * 与 027 catalog.shipment_mapping_apply_core 同一命中条件，但：
 * - 已关联到所选商品的其他明细不再改动，计 0 条；
 * - 「将改关联」只统计会改成所选商品的明细。
 * 只读；失败由调用方静默降级。
 */
export async function getShipmentAssociationRulePreview(
  itemId: string,
  productId: string,
): Promise<ShipmentAssociationRulePreviewDto | null> {
  const id = typeof itemId === 'string' ? itemId.trim() : '';
  const product = typeof productId === 'string' ? productId.trim() : '';
  if (!isUuid(id) || !isUuid(product)) return null;
  const identity = await requireShipmentAdmin();
  const raw = await callReadRpc<unknown>(
    identity,
    'catalog.read_shipment_association_rule_preview_for_product',
    [id, product],
  );
  return normalizeAssociationRulePreview(raw);
}

function isUuid(value: string): boolean {
  return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(value);
}

/**
 * 身份匹配索引：现有票（含本次来源未见的历史行）的采购单号/运单号/市场/规范品名集合。
 * 只给刷新动作做 §1.3 匹配用，不直接发布给页面。
 */
export async function getShipmentIdentityIndex(): Promise<ShipmentIdentityIndexRow[]> {
  const identity = await requireShipmentAdmin();
  const raw = await callReadRpc<unknown>(identity, 'catalog.read_shipment_identity_index', []);
  return normalizeIdentityIndex(raw);
}

/**
 * 第十二轮：拆票/合票复核上下文（上次成功读取的当前分组 + 生效中的人工覆盖 + 已提醒签名）。
 * 读取失败直接抛错：检测不能建立在猜测的上次分组上。
 */
export async function getShipmentGroupingContext(): Promise<ShipmentGroupingContextDto> {
  const identity = await requireShipmentAdmin();
  const raw = await callReadRpc<unknown>(identity, 'catalog.read_shipment_grouping_state', []);
  return normalizeGroupingContext(raw);
}

/** 第十二轮：页面「待复核」与生效中人工分组（恢复按飞书判断的入口）。 */
export async function getShipmentGroupingReviews(): Promise<ShipmentGroupingReviewsDto> {
  const identity = await requireShipmentAdmin();
  const [grouping, duplicates] = await Promise.all([
    callReadRpc<unknown>(identity, 'catalog.read_shipment_grouping_reviews', []),
    callReadRpc<unknown>(identity, 'catalog.read_shipment_duplicate_reviews', []),
  ]);
  return { ...normalizeGroupingReviews(grouping), duplicateReviews: normalizeDuplicateShipmentReviews(duplicates) };
}

/**
 * 单条拆合票复核（含 evidence，任意状态）：保存决定/恢复时用于限定「本次复核涉及的票」。
 * 不存在时返回 null，由动作返回结构化错误，不伪造复核。
 */
export async function getShipmentGroupingReview(reviewId: string): Promise<ShipmentGroupingReviewDto | null> {
  const identity = await requireShipmentAdmin();
  const raw = await callReadRpc<unknown>(identity, 'catalog.read_shipment_grouping_review', [reviewId]);
  return normalizeGroupingReviewDetail(raw);
}

/** 第十二轮：最新成功快照的原始网格（人工决定后按当前覆盖重新解释一次）。 */
export async function getLatestShipmentSnapshotRaw(): Promise<ShipmentSnapshotRawDto | null> {
  const identity = await requireShipmentAdmin();
  const raw = await callReadRpc<unknown>(identity, 'catalog.read_shipment_latest_snapshot_raw', []);
  return normalizeSnapshotRaw(raw);
}
