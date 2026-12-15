import { utils, write } from '@e965/xlsx';
import { describe, expect, it } from 'vitest';
import { parseDomesticImport } from './import';

describe('聚水潭库存表导入', () => {
  it('读取无 BOM 的 UTF-8 CSV，保留货号前导零与实际零值', () => {
    const bytes = new TextEncoder().encode('货号,实际库存数,可用数\n0001,0,\n0002,,"1,200"').buffer;
    expect(parseDomesticImport(bytes, '库存.csv')).toEqual({ rows: [
      { sku: '0001', actual: 0, available: null, line: 2 },
      { sku: '0002', actual: null, available: 1200, line: 3 },
    ] });
  });

  it('读取 Excel 常用表头，优先商品编码并保留缺失数量', () => {
    const workbook = utils.book_new();
    utils.book_append_sheet(workbook, utils.aoa_to_sheet([
      ['商品编码', '款式编码', '实物库存', '可用库存'],
      ['ICE100', 'STYLE100', 8, null],
    ]));
    const bytes: ArrayBuffer = write(workbook, { type: 'array', bookType: 'xlsx' });
    expect(parseDomesticImport(bytes, '库存.xlsx')).toEqual({
      rows: [{ sku: 'ICE100', actual: 8, available: null, line: 2 }],
    });
  });

  it('拒绝没有实物列的表格和非整数库存', () => {
    const encode = (text: string) => new TextEncoder().encode(text).buffer;
    expect(parseDomesticImport(encode('货号,可用数\nICE100,2'), '库存.csv')).toHaveProperty('error');
    expect(parseDomesticImport(encode('货号,实际库存,可用数\nICE100,1.5,2'), '库存.csv')).toHaveProperty('error');
  });
});
