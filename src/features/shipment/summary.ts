/**
 * 物流在途「市场汇总」纯计算（第七轮，无 DB / 无环境变量 / 无 React）。
 *
 * 口径（用户 2026-11-04 第七轮确认，见 docs/tasks/shipment-in-transit-v1.md §13）：
 * - 范围 = 028 返回的所选市场当前明细（最近一次成功读取；来源已移除的不进入）；
 * - 数量 = 026 已算好的剩余在途：只有「剩余数量明确」的明细计入商品数量；
 *   已到货上架（剩余 0）仍计入（显示 0，不当作未知）；
 * - 数量待核（分批到货但来源没有逐商品累计到货量）不计入数量，也不计入金额；
 * - 货值 = 每条剩余在途数量 × 该票发货时的单价（不含运费）；
 * - 缺单价：数量保留、金额不计入；未关联商品：商品与单价都确定不了；
 * - 未知值一律 null（页面显示「未计入/待核」），绝不写 0 冒充。
 */

import { formatMoney, multiplyMoneyByQuantity, parseMoney } from '@/features/catalog/local-display/decimal';
import type {
  ShipmentAssociationSuggestionDto,
  ShipmentAssociationStatus,
  ShipmentDetailItemDto,
  ShipmentItemPricingDto,
  ShipmentLinkedProductDto,
  ShipmentMarketSummaryDto,
  ShipmentReceiptBasis,
  ShipmentRemainingState,
  ShipmentStatusClass,
  ShipmentSummaryExclusion,
  ShipmentSummaryItemDto,
  ShipmentSummaryProductDto,
  ShipmentSummaryUnitCost,
  ShipmentTicketValueDto,
  ShipmentValueMarketDetailDto,
  ShipmentValueMarketRowDto,
  ShipmentValueOverviewDto,
  ShipmentValueProductRowDto,
} from './types';
import { normalizeProductName } from './server/parse';

/** 028 返回的一条当前明细（已归一化）。 */
export interface ShipmentMarketSummarySourceItem {
  itemId: string;
  shipmentId: string;
  ticketNo: string;
  purchaseOrder: string | null;
  waybillsText: string | null;
  market: string | null;
  statusClass: ShipmentStatusClass;
  productId: string | null;
  productNameRaw: string;
  associationStatus: ShipmentAssociationStatus;
  shippedQuantity: number;
  receivedQuantity: number | null;
  receiptBasis: ShipmentReceiptBasis;
  /** 保存人工修正时的发货量；没有人工修正为 null。 */
  manualShippedQuantity: number | null;
  /** 原表发货量与人工确认矛盾（待复核，不计货值）。 */
  manualConflict: boolean;
  remainingQuantity: number | null;
  remainingState: ShipmentRemainingState;
  /** 票级「发出时间」原文（来自飞书物流表；空 = 未提供）。 */
  dispatchedText?: string | null;
  /** 票首次进入系统的时间（判断旧票用）。 */
  firstSeenAt?: string | null;
  /** 发货时单价（读取层按价格历史解析后附加；缺省=未计算）。 */
  pricing?: ShipmentItemPricingDto;
}

export interface ShipmentMarketSummarySource {
  market: string | null;
  unknownMarket: boolean;
  latestReadAt: string | null;
  snapshotId: string | null;
  ticketCount: number;
  itemCount: number;
  items: ShipmentMarketSummarySourceItem[];
}

export const SHIPMENT_SUMMARY_EXCLUSION_TEXT: Record<ShipmentSummaryExclusion, string> = {
  unbound: '未关联商品',
  quantity_pending: '数量待核',
  price_missing: '缺单价',
  review_pending: '待复核',
};

/** 价格字符串 → 定标金额；卡片已校验过格式，非法值按缺价处理（不抛给页面）。 */
function priceScaled(amountCny: string | null): bigint | null {
  if (amountCny === null) return null;
  try {
    return parseMoney(amountCny);
  } catch {
    return null;
  }
}

export function knownShipmentRemaining(item: ShipmentMarketSummarySourceItem): number | null {
  if (item.manualConflict || item.remainingState !== 'known') return null;
  const value = item.remainingQuantity;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.trunc(value);
}

function exclusionOf(
  item: ShipmentMarketSummarySourceItem,
  remaining: number | null,
  valueScaled: bigint | null,
): ShipmentSummaryExclusion | null {
  // 原表发货量与原人工数量矛盾：优先标「待复核」，数量与金额都不计入。
  if (item.manualConflict) return 'review_pending';
  if (item.productId === null) return 'unbound';
  if (remaining === null) return 'quantity_pending';
  if (valueScaled === null) return 'price_missing';
  return null;
}

function summaryItem(
  item: ShipmentMarketSummarySourceItem,
  card: ShipmentLinkedProductDto | null,
): { dto: ShipmentSummaryItemDto; valueScaled: bigint | null; unitPriceScaled: bigint | null } {
  // 冲突未解决前不计入数量/货值；数字保留在详情页的旧→新发货量说明里。
  const remaining = knownShipmentRemaining(item);
  // 货值统一用「发货时单价」：有 pricing 时以它为准；没附加价格（例如成员无货值权限）才退回卡片当前价口径。
  const price = item.pricing
    ? (item.pricing.state === 'priced' ? priceScaled(item.pricing.amountCny) : null)
    : (card ? priceScaled(card.unitCost.amountCny) : null);
  const valueScaled = remaining !== null && price !== null
    ? multiplyMoneyByQuantity(price, BigInt(remaining))
    : null;
  const exclusion = exclusionOf(item, remaining, valueScaled);
  return {
    valueScaled,
    unitPriceScaled: valueScaled === null ? null : price,
    dto: {
      itemId: item.itemId,
      shipmentId: item.shipmentId,
      ticketNo: item.ticketNo,
      purchaseOrder: item.purchaseOrder,
      waybillsText: item.waybillsText,
      market: item.market,
      productNameRaw: item.productNameRaw,
      product: card,
      shippedQuantity: item.shippedQuantity,
      receivedQuantity: item.receivedQuantity,
      receiptBasis: item.receiptBasis,
      manualShippedQuantity: item.manualShippedQuantity,
      manualConflict: item.manualConflict,
      remainingQuantity: remaining,
      remainingState: item.manualConflict ? 'pending' : item.remainingState,
      quantityIncluded: remaining !== null,
      valueCny: valueScaled === null ? null : formatMoney(valueScaled),
      pricing: item.pricing,
      exclusion,
      exclusionReason: exclusion === null ? null : (
        exclusion === 'price_missing' && item.pricing?.reason
          ? item.pricing.reason
          : SHIPMENT_SUMMARY_EXCLUSION_TEXT[exclusion]
      ),
    },
  };
}

interface ProductAccumulator {
  card: ShipmentLinkedProductDto;
  remainingQuantity: number;
  quantityKnownItemCount: number;
  quantityPendingCount: number;
  reviewPendingCount: number;
  pricedItemCount: number;
  unpricedItemCount: number;
  valueScaled: bigint | null;
  items: ShipmentSummaryItemDto[];
  unitPrices: Set<bigint>;
  ticketIds: Set<string>;
}

function emptyProduct(card: ShipmentLinkedProductDto): ProductAccumulator {
  return {
    card,
    remainingQuantity: 0,
    quantityKnownItemCount: 0,
    quantityPendingCount: 0,
    reviewPendingCount: 0,
    pricedItemCount: 0,
    unpricedItemCount: 0,
    valueScaled: null,
    items: [],
    unitPrices: new Set<bigint>(),
    ticketIds: new Set<string>(),
  };
}

function summarizeUnitCost(prices: ReadonlySet<bigint>): ShipmentSummaryUnitCost {
  if (prices.size > 1) {
    return { state: 'mixed', amountCny: null, label: '多档发货价', reason: '各票分别使用发货单价' };
  }
  const price = prices.values().next().value;
  if (price === undefined) {
    return { state: 'missing', amountCny: null, label: '—', reason: '当前没有计入货值的明细' };
  }
  const amountCny = formatMoney(price);
  return {
    state: 'priced', amountCny,
    label: `¥${Number(amountCny).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`,
    reason: null,
  };
}

function productSortKey(product: ShipmentSummaryProductDto): string {
  return `${product.iceCode ?? ''}\u0000${product.nameCn ?? ''}\u0000${product.productId}`;
}

function tradeThenTicket(a: ShipmentSummaryItemDto, b: ShipmentSummaryItemDto): number {
  return a.ticketNo.localeCompare(b.ticketNo, 'zh-Hans-CN')
    || a.productNameRaw.localeCompare(b.productNameRaw, 'zh-Hans-CN')
    || a.itemId.localeCompare(b.itemId);
}

const EXCLUSION_ORDER: Record<ShipmentSummaryExclusion, number> = {
  review_pending: 0,
  quantity_pending: 1,
  price_missing: 2,
  unbound: 3,
};

/**
 * 把 028 的当前明细 + 已组装好的商品卡片（含采用进货价）汇总成市场 DTO。
 * `cards` 必须为范围内每个非空 productId 提供卡片（缺失时调用方用 fallback 卡片兜底）。
 */
export function buildShipmentMarketSummary(
  source: ShipmentMarketSummarySource,
  cards: ReadonlyMap<string, ShipmentLinkedProductDto>,
): ShipmentMarketSummaryDto {
  const products = new Map<string, ProductAccumulator>();
  const excludedItems: ShipmentSummaryItemDto[] = [];
  let pricedItemCount = 0;
  let totalValueScaled: bigint | null = null;
  const excludedByReason = {
    unbound: 0, quantityPending: 0, priceMissing: 0, reviewPending: 0,
  };

  for (const item of source.items) {
    const card = item.productId === null ? null : cards.get(item.productId) ?? null;
    const { dto, valueScaled, unitPriceScaled } = summaryItem(item, card);

    if (dto.exclusion !== null) {
      excludedItems.push(dto);
      if (dto.exclusion === 'unbound') excludedByReason.unbound += 1;
      else if (dto.exclusion === 'quantity_pending') excludedByReason.quantityPending += 1;
      else if (dto.exclusion === 'review_pending') excludedByReason.reviewPending += 1;
      else excludedByReason.priceMissing += 1;
    }
    if (valueScaled !== null) {
      pricedItemCount += 1;
      totalValueScaled = (totalValueScaled ?? BigInt(0)) + valueScaled;
    }

    if (item.productId === null || card === null) continue;
    let group = products.get(item.productId);
    if (!group) {
      group = emptyProduct(card);
      products.set(item.productId, group);
    }
    group.items.push(dto);
    group.ticketIds.add(item.shipmentId);
    if (dto.quantityIncluded) {
      group.quantityKnownItemCount += 1;
      group.remainingQuantity += dto.remainingQuantity ?? 0;
    } else if (dto.exclusion === 'review_pending') {
      group.reviewPendingCount += 1;
    } else {
      group.quantityPendingCount += 1;
    }
    if (valueScaled !== null) {
      group.pricedItemCount += 1;
      group.valueScaled = (group.valueScaled ?? BigInt(0)) + valueScaled;
    } else if (dto.quantityIncluded) {
      group.unpricedItemCount += 1;
    }
    if (unitPriceScaled !== null) group.unitPrices.add(unitPriceScaled);
  }

  const productList: ShipmentSummaryProductDto[] = [...products.values()]
    .map((group) => ({
      productId: group.card.itemId,
      iceCode: group.card.iceCode,
      nameCn: group.card.nameCn,
      specificationText: group.card.specificationText,
      specificationSource: group.card.specificationSource,
      unitText: group.card.unitText,
      unitCost: summarizeUnitCost(group.unitPrices),
      remainingQuantity: group.remainingQuantity,
      quantityKnownItemCount: group.quantityKnownItemCount,
      quantityPendingCount: group.quantityPendingCount,
      reviewPendingCount: group.reviewPendingCount,
      pricedItemCount: group.pricedItemCount,
      unpricedItemCount: group.unpricedItemCount,
      itemCount: group.items.length,
      ticketCount: group.ticketIds.size,
      valueCny: group.valueScaled === null ? null : formatMoney(group.valueScaled),
      items: group.items.slice().sort(tradeThenTicket),
    }))
    .sort((a, b) => {
      // 已能算出的货值大的在前；无货值的商品随后，按货号/名称。
      const aValue = a.valueCny === null ? null : parseMoney(a.valueCny);
      const bValue = b.valueCny === null ? null : parseMoney(b.valueCny);
      if (aValue !== null && bValue !== null && aValue !== bValue) return aValue > bValue ? -1 : 1;
      if (aValue === null && bValue !== null) return 1;
      if (aValue !== null && bValue === null) return -1;
      return productSortKey(a).localeCompare(productSortKey(b), 'zh-Hans-CN');
    });

  excludedItems.sort((a, b) => {
    const aOrder = a.exclusion === null ? 9 : EXCLUSION_ORDER[a.exclusion];
    const bOrder = b.exclusion === null ? 9 : EXCLUSION_ORDER[b.exclusion];
    return aOrder - bOrder || tradeThenTicket(a, b);
  });

  return {
    market: source.market,
    unknownMarket: source.unknownMarket,
    latestReadAt: source.latestReadAt,
    snapshotId: source.snapshotId,
    ticketCount: source.ticketCount,
    itemCount: source.itemCount,
    products: productList,
    totalValueCny: totalValueScaled === null ? null : formatMoney(totalValueScaled),
    pricedItemCount,
    unpricedItemCount: excludedByReason.priceMissing,
    quantityPendingCount: excludedByReason.quantityPending,
    reviewPendingCount: excludedByReason.reviewPending,
    unboundItemCount: excludedByReason.unbound,
    excludedItemCount: excludedItems.length,
    excludedByReason,
    excludedItems,
  };
}

/**
 * 货值汇总「全部市场」：028 返回的全部当前明细按市场分组，每个市场各自套用同一套
 * 剩余在途 × 采用进货价口径（不把不同市场的商品数量混加；金额是 CNY 才相加）。
 */
export function buildShipmentValueOverview(
  source: ShipmentMarketSummarySource,
  cards: ReadonlyMap<string, ShipmentLinkedProductDto>,
): ShipmentValueOverviewDto {
  const groups = new Map<string, ShipmentMarketSummarySourceItem[]>();
  for (const item of source.items) {
    const key = item.market === null ? '\u0000unknown' : `m:${item.market}`;
    const bucket = groups.get(key) ?? [];
    bucket.push(item);
    groups.set(key, bucket);
  }
  const rows: Array<ShipmentValueMarketRowDto & { scaled: bigint | null }> = [];
  let totalScaled: bigint | null = null;
  let totalPriced = 0;
  let totalExcluded = 0;
  for (const items of groups.values()) {
    const market = items[0]!.market;
    const summary = buildShipmentMarketSummary({
      market,
      unknownMarket: market === null,
      latestReadAt: source.latestReadAt,
      snapshotId: source.snapshotId,
      ticketCount: new Set(items.map((item) => item.shipmentId)).size,
      itemCount: items.length,
      items,
    }, cards);
    const scaled = summary.totalValueCny === null ? null : parseMoney(summary.totalValueCny);
    if (scaled !== null) totalScaled = (totalScaled ?? BigInt(0)) + scaled;
    totalPriced += summary.pricedItemCount;
    totalExcluded += summary.excludedItemCount;
    rows.push({
      market,
      unknownMarket: market === null,
      ticketCount: summary.ticketCount,
      itemCount: summary.itemCount,
      totalValueCny: summary.totalValueCny,
      pricedItemCount: summary.pricedItemCount,
      excludedItemCount: summary.excludedItemCount,
      unboundItemCount: summary.unboundItemCount,
      quantityPendingCount: summary.quantityPendingCount,
      reviewPendingCount: summary.reviewPendingCount,
      priceMissingItemCount: summary.excludedByReason.priceMissing,
      scaled,
    });
  }
  rows.sort((a, b) => {
    if (a.scaled !== null && b.scaled !== null && a.scaled !== b.scaled) return a.scaled > b.scaled ? -1 : 1;
    if (a.scaled === null && b.scaled !== null) return 1;
    if (a.scaled !== null && b.scaled === null) return -1;
    return (a.market ?? '未提供').localeCompare(b.market ?? '未提供', 'zh-Hans-CN');
  });
  return {
    latestReadAt: source.latestReadAt,
    snapshotId: source.snapshotId,
    marketCount: rows.length,
    ticketCount: source.ticketCount,
    itemCount: source.itemCount,
    totalValueCny: totalScaled === null ? null : formatMoney(totalScaled),
    pricedItemCount: totalPriced,
    excludedItemCount: totalExcluded,
    markets: rows.map((row) => ({
      market: row.market,
      unknownMarket: row.unknownMarket,
      ticketCount: row.ticketCount,
      itemCount: row.itemCount,
      totalValueCny: row.totalValueCny,
      pricedItemCount: row.pricedItemCount,
      excludedItemCount: row.excludedItemCount,
      unboundItemCount: row.unboundItemCount,
      quantityPendingCount: row.quantityPendingCount,
      reviewPendingCount: row.reviewPendingCount,
      priceMissingItemCount: row.priceMissingItemCount,
    })),
  };
}

function compareValueRows(
  a: { scaled: bigint | null; market: string | null },
  b: { scaled: bigint | null; market: string | null },
): number {
  if (a.scaled !== null && b.scaled !== null && a.scaled !== b.scaled) return a.scaled > b.scaled ? -1 : 1;
  if (a.scaled === null && b.scaled !== null) return 1;
  if (a.scaled !== null && b.scaled === null) return -1;
  return (a.market ?? '未提供').localeCompare(b.market ?? '未提供', 'zh-Hans-CN');
}

/** 市场分组键：来源未提供国家用 '__unknown__' 哨兵（与页面市场筛选一致）。 */
export function shipmentMarketGroupKey(item: Pick<ShipmentMarketSummarySourceItem, 'market'>): string {
  return item.market === null ? '__unknown__' : item.market;
}

interface MarketSourceGroup {
  market: string | null;
  unknownMarket: boolean;
  ticketCount: number;
  items: ShipmentMarketSummarySourceItem[];
}

function groupSourceByMarket(source: ShipmentMarketSummarySource): Map<string, MarketSourceGroup> {
  const groups = new Map<string, MarketSourceGroup>();
  for (const item of source.items) {
    const key = shipmentMarketGroupKey(item);
    let group = groups.get(key);
    if (!group) {
      group = { market: item.market === null ? null : item.market, unknownMarket: item.market === null, ticketCount: 0, items: [] };
      groups.set(key, group);
    }
    group.items.push(item);
  }
  return groups;
}

function ticketCountOf(items: readonly ShipmentMarketSummarySourceItem[]): number {
  return new Set(items.map((item) => item.shipmentId)).size;
}

function toValueProductRow(product: ShipmentSummaryProductDto): ShipmentValueProductRowDto {
  return {
    productId: product.productId,
    iceCode: product.iceCode,
    nameCn: product.nameCn,
    specificationText: product.specificationText,
    unitText: product.unitText,
    unitCost: product.unitCost,
    remainingQuantity: product.remainingQuantity,
    itemCount: product.itemCount,
    ticketCount: product.ticketCount,
    valueCny: product.valueCny,
    quantityPendingCount: product.quantityPendingCount,
    reviewPendingCount: product.reviewPendingCount,
    unpricedItemCount: product.unpricedItemCount,
  };
}

/**
 * 货值汇总「按市场就地展开」的数据：与 buildShipmentValueOverview 同源同口径，
 * 每个市场额外返回商品构成（聚合，不带逐条明细）和未计入明细（可打开原票/现场关联）。
 * 排序与「全部市场」表一致（能算出的货值大在前，其次市场名），页面可按顺序一一对应。
 */
export function buildShipmentValueMarketDetails(
  source: ShipmentMarketSummarySource,
  cards: ReadonlyMap<string, ShipmentLinkedProductDto>,
): ShipmentValueMarketDetailDto[] {
  const rows = [...groupSourceByMarket(source).values()].map((group) => {
    const summary = buildShipmentMarketSummary({
      market: group.market,
      unknownMarket: group.unknownMarket,
      latestReadAt: source.latestReadAt,
      snapshotId: source.snapshotId,
      ticketCount: ticketCountOf(group.items),
      itemCount: group.items.length,
      items: group.items,
    }, cards);
    return {
      scaled: summary.totalValueCny === null ? null : parseMoney(summary.totalValueCny),
      detail: {
        market: summary.market,
        unknownMarket: summary.unknownMarket,
        ticketCount: summary.ticketCount,
        itemCount: summary.itemCount,
        totalValueCny: summary.totalValueCny,
        pricedItemCount: summary.pricedItemCount,
        excludedItemCount: summary.excludedItemCount,
        products: summary.products.map(toValueProductRow),
        excludedItems: summary.excludedItems,
      } satisfies ShipmentValueMarketDetailDto,
    };
  });
  rows.sort((a, b) => compareValueRows(
    { scaled: a.scaled, market: a.detail.market },
    { scaled: b.scaled, market: b.detail.market },
  ));
  return rows.map((row) => row.detail);
}

/**
 * 单个市场的完整汇总（含逐商品明细，可打开原票）：从同一份「全部市场」028 结果里切出该市场，
 * 口径与 getShipmentMarketSummary(market) 完全一致；未知市场用 '__unknown__'。
 */
export function buildShipmentMarketSummaryFor(
  source: ShipmentMarketSummarySource,
  cards: ReadonlyMap<string, ShipmentLinkedProductDto>,
  marketToken: string,
): ShipmentMarketSummaryDto {
  const unknown = marketToken === '__unknown__';
  const items = source.items.filter((item) => (unknown ? item.market === null : item.market === marketToken));
  return buildShipmentMarketSummary({
    market: unknown ? null : marketToken,
    unknownMarket: unknown,
    latestReadAt: source.latestReadAt,
    snapshotId: source.snapshotId,
    ticketCount: ticketCountOf(items),
    itemCount: items.length,
    items,
  }, cards);
}

/**
 * 未关联明细的可选商品建议（不新增 SQL、不读对应表）：
 * 从同一份当前明细里找「同市场 + 同规范化品名」的其它明细已经关联的商品，按出现次数、
 * 货号排序，最多 3 个；来源市场为空的明细不参与（人工对应映射要求市场非空）。
 *
 * 说明：`catalog.shipment_product_mapping` 里历史确认过、但当前明细里已不存在的对应，
 * 应用角色没有该表读取权限（027 明确 REVOKE），因此本轮只能给「当前明细里可见」的建议；
 * 需要读对应表时要另加只读 RPC（本轮禁止改 SQL，已在 impl 文档登记）。
 */
export function buildShipmentAssociationSuggestions(
  source: ShipmentMarketSummarySource,
  cards: ReadonlyMap<string, ShipmentLinkedProductDto>,
): Record<string, ShipmentAssociationSuggestionDto[]> {
  const peers = new Map<string, Map<string, number>>();
  for (const item of source.items) {
    const market = item.market === null || item.market.trim() === '' ? null : item.market;
    if (item.productId === null || market === null) continue;
    const key = `${market}\u0000${normalizeProductName(item.productNameRaw)}`;
    const bucket = peers.get(key) ?? new Map<string, number>();
    bucket.set(item.productId, (bucket.get(item.productId) ?? 0) + 1);
    peers.set(key, bucket);
  }
  const suggestions: Record<string, ShipmentAssociationSuggestionDto[]> = {};
  for (const item of source.items) {
    if (item.productId !== null) continue;
    const market = item.market === null || item.market.trim() === '' ? null : item.market;
    if (market === null) continue;
    const bucket = peers.get(`${market}\u0000${normalizeProductName(item.productNameRaw)}`);
    if (!bucket) continue;
    const rows = [...bucket.entries()]
      .map(([productId, count]): ShipmentAssociationSuggestionDto => {
        const card = cards.get(productId) ?? null;
        return { productId, iceCode: card?.iceCode ?? null, nameCn: card?.nameCn ?? null, count };
      })
      .sort((a, b) => b.count - a.count
        || (a.iceCode ?? '').localeCompare(b.iceCode ?? '', 'zh-Hans-CN')
        || a.productId.localeCompare(b.productId));
    if (rows.length > 0) suggestions[item.itemId] = rows.slice(0, 3);
  }
  return suggestions;
}

/**
 * 单票在途货值（第十三轮，详情头部）：与市场汇总同一口径逐条计算。
 * - 当前有效剩余数量（人工修正后的 remaining；conflict 待复核不计）；
 * - 商品库采用进货价（不含运费；沿用同一份商品卡片/金额权限）；
 * - 明确全部上架（剩余 0）计入并显示 ¥0.00；一条都算不出时 totalValueCny=null，
 *   页面写「暂无法计算」，不写 0。
 */
export function buildShipmentTicketValue(
  items: readonly ShipmentDetailItemDto[],
): ShipmentTicketValueDto {
  let totalScaled: bigint | null = null;
  let pricedItemCount = 0;
  for (const item of items) {
    if (item.manualConflict) continue;
    const remaining = item.remainingState === 'known'
      && typeof item.remainingQuantity === 'number'
      && Number.isFinite(item.remainingQuantity)
      && item.remainingQuantity >= 0
      ? Math.trunc(item.remainingQuantity)
      : null;
    if (remaining === null) continue;
    // 货票详情与市场汇总共用同一条「发货时单价」；没有 pricing 时才退回商品卡片当前价。
    const price = item.pricing
      ? (item.pricing.state === 'priced' ? priceScaled(item.pricing.amountCny) : null)
      : (item.product ? priceScaled(item.product.unitCost.amountCny) : null);
    if (price === null) continue;
    pricedItemCount += 1;
    totalScaled = (totalScaled ?? BigInt(0)) + multiplyMoneyByQuantity(price, BigInt(remaining));
  }
  return {
    totalValueCny: totalScaled === null ? null : formatMoney(totalScaled),
    pricedItemCount,
    excludedItemCount: items.length - pricedItemCount,
    itemCount: items.length,
  };
}
