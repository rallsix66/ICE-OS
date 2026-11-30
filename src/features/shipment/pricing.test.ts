import { describe, expect, it } from 'vitest';
import { parseDispatchTime, resolveShipmentItemPricing, type PriceContext } from './pricing';

const context: PriceContext = {
  cutoffAt: '2026-11-26T10:00:00+08:00',
  rows: [
    { itemId: 'item-1', unitPrice: '3.00', effectiveAt: '1970-01-01T00:00:00+00:00', effectiveSource: 'legacy' },
    { itemId: 'item-1', unitPrice: '2.80', effectiveAt: '2026-11-20T10:00:00+08:00', effectiveSource: 'explicit' },
  ],
};

describe('parseDispatchTime', () => {
  it('解析明确发货时间、缺年份的月日与人民币带时间的日期', () => {
    expect(parseDispatchTime('2026-11-19')).toBe('2026-11-19T00:00:00+08:00');
    expect(parseDispatchTime('2026/11/20 09:30')).toBe('2026-11-20T09:30:00+08:00');
    expect(parseDispatchTime('11/20', '2026-11-27T00:00:00+08:00')).toBe('2026-11-20T00:00:00+08:00');
    expect(parseDispatchTime('1月1日', '2026-12-31T16:00:00Z')).toBe('2027-01-01T00:00:00+08:00');
    expect(parseDispatchTime('11/20')).toBeNull();
    expect(parseDispatchTime('12月31日', '2027-01-01T00:00:00+08:00')).toBeNull();
    expect(parseDispatchTime('')).toBeNull();
    expect(parseDispatchTime('已清关')).toBeNull();
  });
});

describe('resolveShipmentItemPricing', () => {
  it('跨年重读不改历史票的发出年份，来源含不明确的日期时待核', () => {
    const input = {
      itemId: 'item-1', dispatchText: '11/20', firstSeenAt: '2026-11-25T00:00:00+08:00', context,
    };
    expect(resolveShipmentItemPricing(input)).toMatchObject({ dispatchAt: '2026-11-20T00:00:00+08:00', amountCny: '3.00' });
    expect(resolveShipmentItemPricing({ ...input, dispatchText: '12/28' })).toMatchObject({ state: 'pending', amountCny: null });
  });

  it('调价前发旧价、调价后发新价', () => {
    const before = resolveShipmentItemPricing({
      itemId: 'item-1', dispatchText: '2026-11-15', firstSeenAt: '2026-11-27T00:00:00+08:00', context,
    });
    const after = resolveShipmentItemPricing({
      itemId: 'item-1', dispatchText: '2026-11-21', firstSeenAt: '2026-11-27T00:00:00+08:00', context,
    });
    expect(before.state).toBe('priced');
    expect(before.amountCny).toBe('3.00');
    expect(before.basis).toBe('legacy');
    expect(after.state).toBe('priced');
    expect(after.amountCny).toBe('2.80');
    expect(after.basis).toBe('dispatch');
  });

  it('旧票没有发出时间时沿用首次接入历史价', () => {
    const result = resolveShipmentItemPricing({
      itemId: 'item-1', dispatchText: null, firstSeenAt: '2026-11-18T00:00:00+08:00', context,
    });
    expect(result.state).toBe('priced');
    expect(result.amountCny).toBe('3.00');
    expect(result.basis).toBe('legacy');
  });

  it('新票没有发出时间时成本待核，不拿当前价顶替', () => {
    const result = resolveShipmentItemPricing({
      itemId: 'item-1', dispatchText: null, firstSeenAt: '2026-11-27T00:00:00+08:00', context,
    });
    expect(result.state).toBe('pending');
    expect(result.amountCny).toBeNull();
    expect(result.reason).toContain('发出时间未提供');
  });

  it('未关联商品或没有历史价格时成本待核', () => {
    expect(resolveShipmentItemPricing({
      itemId: null, dispatchText: '2026-11-15', firstSeenAt: null, context,
    }).state).toBe('pending');
    expect(resolveShipmentItemPricing({
      itemId: 'item-2', dispatchText: '2026-11-15', firstSeenAt: null,
      context: { cutoffAt: null, rows: [] },
    }).state).toBe('pending');
  });

  it('验收样例：调价前后各发 100 件分别 300/280；旧批到货 40 件后剩余 180', () => {
    const before = resolveShipmentItemPricing({
      itemId: 'item-1', dispatchText: '2026-11-15', firstSeenAt: '2026-11-27T00:00:00+08:00', context,
    });
    const after = resolveShipmentItemPricing({
      itemId: 'item-1', dispatchText: '2026-11-21', firstSeenAt: '2026-11-27T00:00:00+08:00', context,
    });
    const beforeValue = 100 * Number(before.amountCny);
    const afterValue = 100 * Number(after.amountCny);
    const remainingOldBatchValue = (100 - 40) * Number(before.amountCny);
    expect(beforeValue).toBe(300);
    expect(afterValue).toBe(280);
    expect(remainingOldBatchValue).toBe(180);
  });
});
