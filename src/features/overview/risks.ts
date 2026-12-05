import { formatMoney } from '@/features/catalog/local-display/decimal';
import { estimateValueScaled } from '@/features/inventory/dual-view';
import type { InventoryForecastRow } from '@/features/inventory/server/forecast';
import type { ShipmentSummaryItemDto, ShipmentSummaryProductDto } from '@/features/shipment/types';
import type { HomeProductRow } from './aggregate';
import { marketCodeFromLabel } from './markets';

export type OverviewForecastRow = Pick<InventoryForecastRow,
  'itemId' | 'market' | 'warehouseId' | 'warehouseName' | 'externalSku' | 'onHand' | 'unit' |
  'forecastDailySales' | 'estimatedSellableDays'
>;

export type OverviewRiskProduct = Pick<HomeProductRow, 'itemId' | 'iceCode' | 'nameCn' | 'unit' | 'domesticOnHand' | 'costCny'>;

interface OverviewRiskRow extends OverviewForecastRow {
  productName: string;
  forecastDailySales: number;
  estimatedSellableDays: number;
  domesticOnHand: number | null;
  transitRemaining: number | null;
  valueCny: string | null;
}

export interface OverviewRisks {
  shortage: OverviewRiskRow[];
  excess: OverviewRiskRow[];
}

const NON_RETAIL_ITEM = /售[后後]卡|赠品专用|赠品卡|包材|包装袋|快递袋|气泡袋|快递盒|感谢卡|说明卡|贈品專用/;
const MAX_RISK_PRODUCTS = 10;

export function buildOverviewRisks(
  forecasts: readonly OverviewForecastRow[],
  products: readonly OverviewRiskProduct[],
  shipmentProducts: readonly (Pick<ShipmentSummaryProductDto, 'productId'> & {
    items: readonly Pick<ShipmentSummaryItemDto, 'market' | 'quantityIncluded' | 'remainingQuantity'>[];
  })[],
  { rankExcessByDays = false }: { rankExcessByDays?: boolean } = {},
): OverviewRisks {
  const productById = new Map(products.map((product) => [product.itemId, product]));
  const transitByProduct = new Map<string, Map<string | null, number>>();
  for (const product of shipmentProducts) {
    const marketTotals = new Map<string | null, number>();
    for (const item of product.items) {
      if (!item.quantityIncluded || item.remainingQuantity === null) continue;
      const market = marketCodeFromLabel(item.market) ?? (item.market?.trim() || null);
      marketTotals.set(market, (marketTotals.get(market) ?? 0) + item.remainingQuantity);
    }
    transitByProduct.set(product.productId, marketTotals);
  }

  const known = forecasts.flatMap((forecast) => {
    const { forecastDailySales, estimatedSellableDays, onHand } = forecast;
    const product = productById.get(forecast.itemId);
    const productName = product?.nameCn ?? product?.iceCode ?? forecast.externalSku;
    if (!product || NON_RETAIL_ITEM.test(productName) ||
      forecastDailySales === null || forecastDailySales <= 0 ||
      estimatedSellableDays === null || estimatedSellableDays < 0) return [];

    return [{
      ...forecast,
      productName,
      forecastDailySales,
      estimatedSellableDays,
      domesticOnHand: product.domesticOnHand,
      transitRemaining: transitByProduct.get(forecast.itemId)?.get(forecast.market) ?? null,
      valueScaled: !rankExcessByDays && product.unit && product.unit === forecast.unit
        ? estimateValueScaled(onHand, product.costCny)
        : null,
    }];
  });
  const shortage = [...known].sort((a, b) =>
    a.estimatedSellableDays - b.estimatedSellableDays || b.forecastDailySales - a.forecastDailySales,
  );
  const longCoverage = known.filter((row) => (row.onHand ?? 0) > 0)
    .sort((a, b) => b.estimatedSellableDays - a.estimatedSellableDays);
  const quartile = longCoverage[Math.ceil(longCoverage.length / 4) - 1]?.estimatedSellableDays;
  const excessCandidates = quartile === undefined
    ? []
    : longCoverage.filter((row) => row.estimatedSellableDays >= quartile);
  const excess = rankExcessByDays ? excessCandidates : excessCandidates
    .filter((row): row is typeof row & { valueScaled: bigint } => row.valueScaled !== null)
    .sort((a, b) => {
      if (a.valueScaled === b.valueScaled) return b.estimatedSellableDays - a.estimatedSellableDays;
      return a.valueScaled > b.valueScaled ? -1 : 1;
    });
  const display = (rows: typeof known): OverviewRiskRow[] => {
    const products = new Set<string>();
    const ranked: OverviewRiskRow[] = [];
    for (const { valueScaled, ...row } of rows) {
      if (products.has(row.itemId)) continue;
      products.add(row.itemId);
      ranked.push({ ...row, valueCny: valueScaled === null ? null : formatMoney(valueScaled) });
      if (ranked.length === MAX_RISK_PRODUCTS) break;
    }
    return ranked;
  };
  return { shortage: display(shortage), excess: display(excess) };
}
