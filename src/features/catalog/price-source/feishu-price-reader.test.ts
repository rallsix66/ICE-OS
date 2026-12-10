import { describe, expect, it } from 'vitest';

import { buildPriceRows } from './feishu-price-reader';

const headers = ['聚水潭内部货号', '成本价格', '产品图片', '调价时间'];

describe('buildPriceRows', () => {
  it('指明非法价格的飞书行，仍读取该行有效的图片', () => {
    const read = buildPriceRows([
      headers,
      ['WM0101', '#REF!', { fileToken: 'image-a' }],
      ['WM0102', '--'],
    ], headers.length);

    expect(read.invalidPrices).toEqual([{ code: 'WM0101', row: 2 }]);
    expect(read.rows[0]).toMatchObject({ price: null, imageStatus: 'available' });
  });

  it('同号多价仍会回传图片冲突以清除旧图，且不提交成本价', () => {
    const read = buildPriceRows([
      headers,
      ['WM0094', '2.11', { fileToken: 'image-a', width: 402, height: 632 }, '2026-11-20'],
      ['WM0094', '3.11', { fileToken: 'image-b', width: 400, height: 600 }, '2026-11-21'],
    ], headers.length);

    expect(read.duplicateCodes).toEqual(['WM0094']);
    expect(read.ambiguousCodes).toEqual(['WM0094']);
    expect(read.rows).toEqual([{
      code: 'WM0094',
      price: null,
      effectiveAt: null,
      effectiveSource: 'first_seen',
      sourceRow: 2,
      imageStatus: 'ambiguous',
      imageToken: null,
      imageWidth: null,
      imageHeight: null,
    }]);
  });

  it('同号多价只有一份图片时可独立更新图片', () => {
    const image = { fileToken: 'image-a', width: 402, height: 632 };
    const read = buildPriceRows([
      headers,
      ['WM0094', '2.11', image],
      ['WM0094', '3.11', image],
    ], headers.length);

    expect(read.ambiguousCodes).toEqual(['WM0094']);
    expect(read.rows).toMatchObject([{
      code: 'WM0094',
      price: null,
      imageStatus: 'available',
      imageToken: image.fileToken,
      imageWidth: image.width,
      imageHeight: image.height,
    }]);
  });
});
