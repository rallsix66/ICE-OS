import { createHash } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { getCurrentActiveUser } from '@/lib/auth';
import { withAppDb } from '@/lib/database/app-db';
import { parseDomesticImport } from '@/features/inventory/domestic/import';

const upload = z.file().min(1).max(20 * 1024 * 1024).refine((file) => /\.(xlsx|xls|csv)$/i.test(file.name));

export async function POST(request: Request) {
  const actor = await getCurrentActiveUser();
  if (request.headers.get('x-domestic-import') !== '1' || actor?.roleName !== 'admin' || actor.domesticWarehouseCode) {
    return Response.json({ error: '无权导入国内库存。' }, { status: 403 });
  }

  let file: FormDataEntryValue | null;
  try {
    file = (await request.formData()).get('file');
  } catch {
    return Response.json({ error: '无法读取上传文件。' }, { status: 400 });
  }
  const parsedFile = upload.safeParse(file);
  if (!parsedFile.success) {
    return Response.json({ error: '请选择 20 MB 以内的 Excel 或 CSV 文件。' }, { status: 400 });
  }
  const bytes = await parsedFile.data.arrayBuffer();
  let result;
  try {
    result = parseDomesticImport(bytes, parsedFile.data.name);
  } catch {
    return Response.json({ error: '无法解析 Excel 或 CSV 文件。' }, { status: 400 });
  }
  if (!result.rows) return Response.json({ error: result.error }, { status: 400 });

  try {
    const alerts = await withAppDb({ profileUserId: actor.id }, async (client) => {
      const { rows } = await client.query<{ count: number }>(
        'SELECT catalog.import_scm_domestic_snapshot($1,$2,$3) AS count',
        [parsedFile.data.name, createHash('sha256').update(new Uint8Array(bytes)).digest('hex'), JSON.stringify(result.rows)],
      );
      return rows[0].count;
    });
    revalidatePath('/dashboard/inventory');
    revalidatePath('/dashboard');
    return Response.json({ imported: result.rows.length, alerts });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === '42501') {
      return Response.json({ error: '无权导入国内库存。' }, { status: 403 });
    }
    if (error instanceof Error && error.message === 'DOMESTIC_PRODUCT_MAPPING' && 'detail' in error) {
      return Response.json({ error: `货号 ${error.detail} 未唯一对应 ICE 商品，或与表内其他货号对应同款。` }, { status: 400 });
    }
    throw error;
  }
}
