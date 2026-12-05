import { describe, expect, it } from 'vitest';
import type { HomeProductRow } from './aggregate';
import { buildOverviewRisks, type OverviewForecastRow } from './risks';

function product(itemId: string, overrides: Partial<HomeProductRow> = {}): HomeProductRow {
  return {
    itemId,
    iceCode: itemId,
    nameCn: itemId,
    gtin: null,
    unit: '件',
    domesticOnHand: 578,
    overseasOnHand: 287,
    transitRemaining: null,
    transitPending: false,
    pendingTotal: false,
    costCny: '4.15',
    inventoryValueCny: null,
    valueIncomplete: false,
    ...overrides,
  };
}

function forecast(itemId: string, overrides: Partial<OverviewForecastRow> = {}): OverviewForecastRow {
  return {
    itemId,
    market: 'PH',
    warehouseId: 'ph',
    warehouseName: '菲律宾仓',
    externalSku: itemId,
    unit: '件',
    onHand: 287,
    forecastDailySales: 109.75,
    estimatedSellableDays: 2,
    ...overrides,
  };
}

describe('首页库存风险', () => {
  it('保留来源零天，按天数和预测日销排序，只合计本市场数量明确的已关联在途', () => {
    const products = [
      product('first'),
      product('second'),
      product('third'),
      product('zero-forecast'),
      product('missing-days'),
      product('gift', { nameCn: '赠品专用礼品' }),
    ];
    const rows = [
      forecast('third'),
      forecast('first', { estimatedSellableDays: 0 }),
      forecast('second', { forecastDailySales: 150 }),
      forecast('zero-forecast', { forecastDailySales: 0, estimatedSellableDays: 0 }),
      forecast('missing-days', { estimatedSellableDays: null }),
      forecast('gift', { estimatedSellableDays: 0 }),
    ];
    const actual = buildOverviewRisks(rows, products, [{
      productId: 'second',
      items: [
        { market: '菲律宾', remainingQuantity: 11_760, quantityIncluded: true },
        { market: '菲律宾', remainingQuantity: 8_224, quantityIncluded: true },
        { market: '泰国', remainingQuantity: 492, quantityIncluded: true },
        { market: '菲律宾', remainingQuantity: 900, quantityIncluded: false },
      ],
    }]);
    expect(actual.shortage.map((row) => row.itemId)).toEqual(['first', 'second', 'third']);
    expect(actual.shortage[0]).toMatchObject({ estimatedSellableDays: 0, transitRemaining: null });
    expect(actual.shortage[1]).toMatchObject({ transitRemaining: 19_984, domesticOnHand: 578 });
  });

  it('积压榜在可售天数最长的四分之一内按本仓货值排序，保留天数并列候选', () => {
    const days = [900, 700, 700, 500, 400, 300, 200, 100];
    const rows = days.map((estimatedSellableDays, index) =>
      forecast(String(index), { estimatedSellableDays, onHand: (index + 1) * 10 }),
    );
    const products = rows.map((row) => product(row.itemId, {
      costCny: row.itemId === '1' ? null : '4.15',
    }));
    const actual = buildOverviewRisks(rows, products, []);
    expect(actual.excess.map((row) => ({ item: row.itemId, value: row.valueCny }))).toEqual([
      { item: '2', value: '124.5' },
      { item: '0', value: '41.5' },
    ]);
  });

  it('库存单位不一致时保留可售天数，避免用采购单价计算积压货值', () => {
    const actual = buildOverviewRisks([forecast('different-unit', { unit: '箱' })], [product('different-unit')], []);
    expect(actual.shortage).toHaveLength(1);
    expect(actual.shortage[0].valueCny).toBeNull();
    expect(actual.excess).toEqual([]);
  });

  it('按可售天数展示积压时，货值不会影响排序，也不会下发金额', () => {
    const rows = Array.from({ length: 8 }, (_, index) =>
      forecast(String(index), { estimatedSellableDays: 90 - index, onHand: (index + 1) * 10 }),
    );
    const products = rows.map(({ itemId }) => product(itemId, { costCny: itemId === '0' ? null : '100' }));
    const actual = buildOverviewRisks(rows, products, [], { rankExcessByDays: true });
    expect(actual.excess.map(({ itemId, valueCny }) => ({ itemId, valueCny }))).toEqual([
      { itemId: '0', valueCny: null }, { itemId: '1', valueCny: null },
    ]);
    expect(actual.shortage.every((row) => row.valueCny === null)).toBe(true);
  });

  it('每榜最多十款商品，同款保留该榜排名最高的仓库 SKU', () => {
    const products = Array.from({ length: 48 }, (_, index) => product(String(index)));
    const rows = products.map(({ itemId }, index) =>
      forecast(itemId, { estimatedSellableDays: index + 2, onHand: index + 10 }),
    );
    const actual = buildOverviewRisks([
      ...rows,
      forecast('0', { estimatedSellableDays: 0, externalSku: 'shorter' }),
      forecast('47', { estimatedSellableDays: 60, onHand: 100, externalSku: 'more-value' }),
    ], products, []);
    expect(actual.shortage.map(({ itemId }) => itemId)).toEqual(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9']);
    expect(actual.shortage[0].externalSku).toBe('shorter');
    expect(actual.excess.map(({ itemId }) => itemId)).toEqual(['47', '46', '45', '44', '43', '42', '41', '40', '39', '38']);
    expect(actual.excess[0].externalSku).toBe('more-value');
  });
});
