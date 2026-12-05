import { formatMoney, multiplyMoneyByQuantity, parseMoney } from '@/features/catalog/local-display/decimal';
import { marketCodeFromLabel } from '@/features/overview/markets';
import { knownShipmentRemaining, type ShipmentMarketSummarySource } from './summary';
import type { InventoryProductTransit, InventoryProductTransitQuantity } from './types';

function addQuantity(total: InventoryProductTransitQuantity, remaining: number | null) {
  if (remaining === null) total.partial = true;
  else total.remaining = (total.remaining ?? 0) + remaining;
}

export function buildInventoryProductTransit(
  source: ShipmentMarketSummarySource,
  itemIds: readonly string[],
  detailItemId: string | null,
  authorizedMarkets?: readonly string[],
): InventoryProductTransit {
  const byProduct: InventoryProductTransit['byProduct'] = {};
  const tickets = new Map<string, {
    row: InventoryProductTransit['tickets'][number];
    prices: Set<string>;
    value: bigint | null;
    missingPrice: boolean;
  }>();
  const observedMarkets = authorizedMarkets?.map((label) => marketCodeFromLabel(label) ?? label) ?? null;

  for (const itemId of itemIds) {
    byProduct[itemId] = { total: { remaining: null, partial: false }, byMarket: {} };
  }
  if (!source.latestReadAt) return { latestReadAt: null, observedMarkets, byProduct, tickets: [] };

  for (const item of source.items) {
    if (!item.productId || !Object.hasOwn(byProduct, item.productId)) continue;
    const product = byProduct[item.productId];
    const market = marketCodeFromLabel(item.market) ?? item.market;
    const remaining = knownShipmentRemaining(item);
    addQuantity(product.total, remaining);
    if (market) {
      const subtotal = product.byMarket[market] ?? { remaining: null, partial: false };
      addQuantity(subtotal, remaining);
      product.byMarket[market] = subtotal;
    }

    if (item.productId !== detailItemId || remaining === 0) continue;
    let ticket = tickets.get(item.shipmentId);
    if (!ticket) {
      ticket = {
        row: {
          shipmentId: item.shipmentId,
          ticketNo: item.ticketNo,
          market,
          statusClass: item.statusClass,
          remaining: null,
          partial: false,
          unitPriceCny: null,
          valueCny: null,
        },
        prices: new Set(),
        value: null,
        missingPrice: false,
      };
      tickets.set(item.shipmentId, ticket);
    }
    addQuantity(ticket.row, remaining);
    const price = item.pricing?.state === 'priced' ? parseMoney(item.pricing.amountCny) : null;
    if (price === null) ticket.missingPrice = true;
    else {
      ticket.prices.add(formatMoney(price));
      if (remaining !== null) {
        ticket.value = (ticket.value ?? BigInt(0)) + multiplyMoneyByQuantity(price, BigInt(remaining));
      }
    }
  }

  for (const product of Object.values(byProduct)) {
    if (product.total.remaining === null && !product.total.partial) product.total.remaining = 0;
  }
  return {
    latestReadAt: source.latestReadAt,
    observedMarkets,
    byProduct,
    tickets: [...tickets.values()].map(({ row, prices, value, missingPrice }) => ({
      ...row,
      unitPriceCny: !missingPrice && prices.size === 1 ? [...prices][0] : null,
      valueCny: value === null ? null : formatMoney(value),
    })),
  };
}
