import type { InventoryProductTransit, InventoryProductTransitQuantity } from '@/features/shipment/types';
import { formatQuantity, UNKNOWN_MARKET_TOKEN } from '../model';

const forecastNumber = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 12 });

export function forecastText(value: number | null | undefined): string {
  return value == null ? '—' : forecastNumber.format(value);
}

export function productTransitQuantity(
  transit: InventoryProductTransit | null,
  itemId: string,
  market: string,
): InventoryProductTransitQuantity | undefined {
  const product = transit?.byProduct[itemId];
  if (market === 'all') return product?.total;
  if (market === UNKNOWN_MARKET_TOKEN) return undefined;
  return product?.byMarket[market]
    ?? (transit?.latestReadAt && product && (transit.observedMarkets === null || transit.observedMarkets.includes(market))
      ? { remaining: 0, partial: false } : undefined);
}

export function productTransitText(value: InventoryProductTransitQuantity | undefined): string {
  if (value?.remaining == null) return value?.partial ? '待核' : '—';
  return formatQuantity(value.remaining);
}
