import { describe, expect, it } from 'vitest';
import { buildInventoryProductTransit } from './inventory-product-transit';
import type { ShipmentMarketSummarySource, ShipmentMarketSummarySourceItem } from './summary';

function item(overrides: Partial<ShipmentMarketSummarySourceItem> = {}): ShipmentMarketSummarySourceItem {
  return {
    itemId: 'line-1',
    shipmentId: 'shipment-1',
    ticketNo: 'T-1',
    purchaseOrder: null,
    waybillsText: null,
    market: '菲律宾',
    statusClass: 'in_transit',
    productId: 'product-1',
    productNameRaw: '商品',
    associationStatus: 'manual',
    shippedQuantity: 20,
    receivedQuantity: 0,
    receiptBasis: 'status_in_transit_zero',
    manualShippedQuantity: null,
    manualConflict: false,
    remainingQuantity: 20,
    remainingState: 'known',
    ...overrides,
  };
}

function snapshot(items: ShipmentMarketSummarySourceItem[]): ShipmentMarketSummarySource {
  return {
    market: null,
    unknownMarket: false,
    latestReadAt: '2026-11-19T09:24:00+08:00',
    snapshotId: 'snapshot-1',
    ticketCount: new Set(items.map(({ shipmentId }) => shipmentId)).size,
    itemCount: items.length,
    items,
  };
}

describe('商品汇总在途', () => {
  it('按目的市场和货票合并同款明细，冲突标待核，只返回当前弹窗的票', () => {
    const source = snapshot([
      item(),
      item({ itemId: 'line-2', remainingQuantity: 5 }),
      item({ itemId: 'line-3', manualConflict: true }),
      item({ itemId: 'line-4', market: '泰国', shipmentId: 'shipment-2', remainingQuantity: 12 }),
      item({ itemId: 'line-5', shipmentId: 'shipment-3', productId: 'product-2', remainingQuantity: 8 }),
      item({ itemId: 'line-6', shipmentId: 'shipment-4', productId: null }),
      item({ itemId: 'line-7', shipmentId: 'shipment-5', remainingQuantity: 0 }),
    ]);
    const result = buildInventoryProductTransit(source, ['product-1', 'product-2'], 'product-1');
    expect(result.byProduct['product-1']).toEqual({
      total: { remaining: 37, partial: true },
      byMarket: { PH: { remaining: 25, partial: true }, TH: { remaining: 12, partial: false } },
    });
    expect(result.tickets.map(({ shipmentId, remaining, partial }) => [shipmentId, remaining, partial]))
      .toEqual([['shipment-1', 25, true], ['shipment-2', 12, false]]);
    expect(result.byProduct['product-2'].total.remaining).toBe(8);
    expect(result.tickets.every((ticket) => ticket.valueCny === null && ticket.unitPriceCny === null)).toBe(true);
  });

  it('区分无快照、已观测零在途及剩余待核，并保留授权市场口径', () => {
    const source = snapshot([item({ remainingQuantity: null, remainingState: 'pending' })]);
    const ids = ['product-1', 'product-2'];
    const result = buildInventoryProductTransit(source, ids, null, ['菲律宾']);
    expect(result.observedMarkets).toEqual(['PH']);
    expect(result.byProduct['product-1'].total).toEqual({ remaining: null, partial: true });
    expect(result.byProduct['product-2'].total).toEqual({ remaining: 0, partial: false });
    expect(buildInventoryProductTransit({ ...source, latestReadAt: null }, ids, null).byProduct['product-2'].total)
      .toEqual({ remaining: null, partial: false });
  });

  it('按各明细发货单价累计已知货值，价格不一致时不展示一个统一单价', () => {
    const pricing = (amountCny: string): ShipmentMarketSummarySourceItem['pricing'] => ({
      state: 'priced', amountCny, label: amountCny, basis: 'legacy',
      dispatchAt: null, effectiveAt: '1970-01-01T00:00:00Z', reason: '历史价',
    });
    const source = snapshot([
      item({ pricing: pricing('2.001') }),
      item({ itemId: 'line-2', remainingQuantity: 5, pricing: pricing('3') }),
    ]);
    expect(buildInventoryProductTransit(source, ['product-1'], 'product-1').tickets[0])
      .toMatchObject({ remaining: 25, valueCny: '55.02', unitPriceCny: null });
  });
});
