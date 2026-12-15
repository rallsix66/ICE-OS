'use server';

import { requireCatalogAdmin } from '@/features/catalog/authorization';
import { adoptedUnitCostFromFinancial } from '@/features/catalog/local-display/adopted-price';
import { catalogRepository } from '@/features/catalog/repository';
import { getInventoryProductTransit } from '@/features/shipment/server/reads';
import { domesticIncludedInScope } from '../dual-view';
import { classifyReadFailure, errorMessageOf, parseInventorySearchParams, UNKNOWN_MARKET_TOKEN } from '../model';
import { getInventoryDomesticSnapshotForItem } from './domestic-reads';
import { getInventoryForecastRows } from './forecast';
import { getInventoryItem, getMemberItemAmounts, requireInventoryReader } from './reads';

function parseProductAddress(search: unknown) {
  if (typeof search !== 'string' || search.length > 2048) return null;
  const query = parseInventorySearchParams(new URLSearchParams(search));
  return query.item && !query.row && !query.snapshot ? query : null;
}

/** Read one drill-down without replaying the inventory list or its other products. */
export async function readInventoryProductDetailAction(search: unknown) {
  const query = parseProductAddress(search);
  if (!query) return { ok: false as const, error: '详情地址无效' };
  try {
    const { identity, isAdmin, access, canViewAmount } = await requireInventoryReader('either');
    const allowOverseas = isAdmin || access.canViewInventory;
    const allowDomestic = isAdmin || access.canViewDomesticInventory;
    const source = allowDomestic && allowOverseas ? query.source : allowDomestic ? 'domestic' : 'overseas';
    const includeOverseas = allowOverseas && source !== 'domestic';
    const market = query.view === 'product' ? query.detailMarket ?? query.market : query.market;
    const compareDomestic = query.view === 'product' && source === 'all' && query.warehouse === 'all'
      && query.market !== 'all' && query.market !== UNKNOWN_MARKET_TOKEN;
    const includeDomestic = allowDomestic && (compareDomestic || domesticIncludedInScope({ ...query, source }));
    const adminAmounts = isAdmin && (includeOverseas || includeDomestic)
      ? requireCatalogAdmin('amount:read').then(() => true, () => false)
      : Promise.resolve(false);
    const costs = adminAmounts.then(async (allowed) => {
      const financial = allowed
        ? await catalogRepository.amounts(identity, query.item)
        : !isAdmin && includeOverseas && canViewAmount
          ? (await getMemberItemAmounts(identity)).get(query.item)
          : !isAdmin && source === 'domestic' && includeDomestic && access.canViewDomesticInventoryValue
            ? (await getMemberItemAmounts(identity, 'domestic')).get(query.item)
            : null;
      const cost = adoptedUnitCostFromFinancial(financial);
      return cost.state === 'priced' ? cost.amountCny : null;
    });
    const itemRead = includeOverseas ? getInventoryItem(identity, query.item, {
      warehouse: query.view === 'product' ? 'all' : query.warehouse,
      market,
      allWarehouses: false,
      includeHistory: false,
    }) : null;
    const domesticRead = includeDomestic ? getInventoryDomesticSnapshotForItem(identity, query.item) : null;
    const transit = query.view === 'product' && includeOverseas
      && (isAdmin || (access.canViewShipment && access.shipmentMarkets.length > 0))
      ? Promise.all([itemRead, domesticRead, adminAmounts]).then(([itemDetail, domestic, allowAdminAmounts]) => {
        const eligible = Boolean(domestic?.rows.length) || (itemDetail && (isAdmin || itemDetail.warehouses.some((row) =>
          row.status === 'current' || Boolean(row.mappedSkus?.length) || Boolean(row.adoptedSkus?.length))));
        return eligible ? getInventoryProductTransit(
          identity, [query.item], query.item,
          isAdmin ? allowAdminAmounts : access.canViewShipmentValue,
          isAdmin ? undefined : access.shipmentMarkets,
        ).catch(() => null) : null;
      })
      : null;
    const [itemDetail, domestic, forecastRows, productUnitCost, productTransit] = await Promise.all([
      itemRead,
      domesticRead,
      query.view === 'product' && includeOverseas ? getInventoryForecastRows(identity, [query.item]).catch(() => []) : [],
      costs.catch(() => null),
      transit,
    ]);
    const domesticRows = domestic?.rows ?? [];
    if (includeOverseas && !itemDetail && domesticRows.length === 0) return { ok: false as const, error: '没有找到该商品' };
    return {
      ok: true as const,
      payload: { itemDetail, domesticRows, forecastRows, productUnitCost, productTransit },
    };
  } catch (error) {
    const kind = classifyReadFailure(error);
    if (kind === 'forbidden') return { ok: false as const, error: '当前账号无权查看该商品', forbidden: true };
    if (kind === 'unavailable') return { ok: false as const, error: '后台库存功能尚未就绪' };
    return {
      ok: false as const,
      error: /INVENTORY_ITEM_NOT_FOUND|INVENTORY_INVALID_INPUT/.test(errorMessageOf(error))
        ? '没有找到该商品' : '库存详情读取失败',
    };
  }
}

export async function readInventoryProductHistoryAction(search: unknown) {
  const query = parseProductAddress(search);
  if (!query || query.source === 'domestic') return { ok: false as const, error: '来源批次地址无效' };
  try {
    const { identity } = await requireInventoryReader();
    const detail = await getInventoryItem(identity, query.item, {
      warehouse: query.view === 'product' ? 'all' : query.warehouse,
      market: query.view === 'product' ? query.detailMarket ?? query.market : query.market,
      allWarehouses: false,
    });
    return detail
      ? { ok: true as const, history: detail.history ?? [] }
      : { ok: false as const, error: '没有找到该商品' };
  } catch (error) {
    const kind = classifyReadFailure(error);
    return { ok: false as const, error: kind === 'forbidden' ? '当前账号无权查看该商品' : '来源批次读取失败' };
  }
}
