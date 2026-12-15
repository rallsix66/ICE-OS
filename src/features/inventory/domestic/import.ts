import { read, utils } from '@e965/xlsx';
import { z } from 'zod';
import { parseDomesticQuantity } from './snapshot';

const column = (names: string[]) => z.array(z.string()).transform((headers) =>
  names.map((name) => headers.flatMap((header, index) => header.trim() === name ? [index] : []))
    .find((matches) => matches.length > 0) ?? [],
).pipe(z.tuple([z.number()])).transform(([index]) => index);

const columns = z.object({
  sku: column(['货号', '商品编码', '款式编码']),
  actual: column(['实际库存数', '实际库存', '实物库存']),
  available: column(['可用数', '可用库存']),
});

const quantity = z.unknown().transform((value, context) => {
  const { qty, state } = parseDomesticQuantity(value);
  if (state === 'invalid' || (qty !== null && (qty < -2147483648 || qty > 2147483647))) {
    context.addIssue({ code: 'custom', message: '库存须为整数，未知可留空' });
    return z.NEVER;
  }
  return qty;
});

const row = z.object({ sku: z.string().trim().min(1), actual: quantity, available: quantity });

export function parseDomesticImport(bytes: ArrayBuffer, fileName: string) {
  let workbook;
  if (/\.csv$/i.test(fileName)) {
    let csv;
    try {
      csv = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      csv = new TextDecoder('gb18030').decode(bytes);
    }
    workbook = read(csv, { type: 'string', raw: true, sheets: 0 });
  } else {
    workbook = read(bytes, { type: 'array', raw: true, sheets: 0 });
  }
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  if (!sheet) return { error: '表格没有工作表。' };
  const [headers = [], ...values] = utils.sheet_to_json<string[]>(sheet, {
    header: 1, raw: false, defval: '', blankrows: true, range: 0,
  });
  const header = columns.safeParse({ sku: headers, actual: headers, available: headers });
  if (!header.success) return { error: '请检查货号、实际库存及可用库存列是否缺失或重名。' };

  const rows = [];
  const seen = new Set<string>();
  for (const [index, cells] of values.entries()) {
    if (cells.every((cell) => cell.trim() === '')) continue;
    const line = index + 2;
    const parsed = row.safeParse({
      sku: cells[header.data.sku] ?? '',
      actual: cells[header.data.actual],
      available: cells[header.data.available],
    });
    if (!parsed.success) return { error: `第 ${line} 行缺少货号或库存格式不正确。` };
    const key = parsed.data.sku.toUpperCase();
    if (seen.has(key)) return { error: `第 ${line} 行货号重复（${parsed.data.sku}）。` };
    seen.add(key);
    rows.push({ ...parsed.data, line });
  }
  if (rows.length === 0) return { error: '表格没有库存记录。' };
  return { rows };
}
