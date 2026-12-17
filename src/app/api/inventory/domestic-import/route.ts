import { createHash } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { getCurrentActiveUser } from '@/lib/auth';
import { withAppDb } from '@/lib/database/app-db';
import { parseDomesticImport } from '@/features/inventory/domestic/import';

const fileSchema = z.file().min(1).max(20 * 1024 * 1024).refine((file) => /\.(xlsx|xls|csv)$/i.test(file.name));

const upload = z.array(fileSchema).min(1).max(10);

type ImportResult = { imported: number; skipped: number; alerts: number; missingCodes: string[] };

export async function POST(request: Request) {
  const actor = await getCurrentActiveUser();
  if (request.headers.get('x-domestic-import') !== '1' || actor?.roleName !== 'admin' || actor.domesticWarehouseCode) {
    return Response.json({ error: '无权导入国内库存。' }, { status: 403 });
  }

  let files: FormDataEntryValue[];
  try {
    files = (await request.formData()).getAll('file');
  } catch {
    return Response.json({ error: '无法读取上传文件。' }, { status: 400 });
  }
  const parsedFiles = upload.safeParse(files);
  if (!parsedFiles.success) {
    return Response.json({ error: '请选择 1–10 个 Excel 或 CSV 文件，每个文件不超过 20 MB。' }, { status: 400 });
  }
  const mergedRows: NonNullable<ReturnType<typeof parseDomesticImport>['rows']> = [];
  const seen = new Set<string>();
  const hashes = [];
  for (const file of parsedFiles.data) {
    const bytes = await file.arrayBuffer();
    let result;
    try {
      result = parseDomesticImport(bytes, file.name);
    } catch {
      return Response.json({ error: `无法解析文件 ${file.name}。` }, { status: 400 });
    }
    if (!result.rows) return Response.json({ error: `${file.name}：${result.error}` }, { status: 400 });
    for (const row of result.rows) {
      const key = row.sku.toUpperCase();
      if (seen.has(key)) {
        return Response.json({ error: `多个文件包含重复货号（${row.sku}）。` }, { status: 400 });
      }
      seen.add(key);
      mergedRows.push(row);
    }
    hashes.push(createHash('sha256').update(new Uint8Array(bytes)).digest('hex'));
  }
  const fileName = parsedFiles.data.map((file) => file.name).join('、');
  const sha = hashes.length === 1 ? hashes[0] : createHash('sha256').update(hashes.join('')).digest('hex');

  try {
    const result = await withAppDb({ profileUserId: actor.id }, async (client) => {
      const { rows } = await client.query<{ result: ImportResult }>(
        'SELECT catalog.import_scm_domestic_snapshot($1,$2,$3) AS result',
        [fileName, sha, JSON.stringify(mergedRows)],
      );
      return rows[0].result;
    });
    revalidatePath('/dashboard/inventory');
    revalidatePath('/dashboard/sync');
    revalidatePath('/dashboard');
    return Response.json(result);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === '42501') {
      return Response.json({ error: '无权导入国内库存。' }, { status: 403 });
    }
    if (error instanceof Error && error.message === 'DOMESTIC_NO_MATCHED_ROWS') {
      return Response.json({ error: '表内没有匹配到 ICE 商品库的货号。' }, { status: 400 });
    }
    if (error instanceof Error && error.message === 'DOMESTIC_PRODUCT_MAPPING' && 'detail' in error) {
      return Response.json({ error: `货号 ${error.detail} 对应多个 ICE 商品，或与表内其他货号对应同款。` }, { status: 400 });
    }
    throw error;
  }
}
