import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { catalogSourceRoot, storePrivateArtifact } from '@/features/catalog/evidence-store';
import { getCurrentActiveUser } from '@/lib/auth';
import { callAppRpc } from '@/lib/database/app-db';

const runParser = promisify(execFile);
const upload = z.file().min(1).max(20 * 1024 * 1024).refine((file) => /\.xlsx$/i.test(file.name));

type Target = { label: string; warehouses: { externalId: string; name: string; included: boolean }[] };
type Parsed = { error: string } | {
  observedAt: string;
  payload: { file: { storageRelpath: string }; rows: unknown[] };
  warehouses: { externalId: string; rows: unknown[] }[];
};
type PublishedWarehouse = { warehouse: string; rowCount: number; unmapped: number; observationStale: boolean };

export async function POST(request: Request) {
  const actor = await getCurrentActiveUser();
  if (request.headers.get('x-bigseller-import') !== '1' || actor?.roleName !== 'admin' || actor.domesticWarehouseCode) {
    return Response.json({ error: '无权导入 BigSeller 库存。' }, { status: 403 });
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return Response.json({ error: '无法读取上传文件。' }, { status: 400 });
  }
  const input = upload.safeParse(form.get('file'));
  if (!input.success) {
    return Response.json({ error: '请选择 20 MB 以内的 BigSeller .xlsx 表。' }, { status: 400 });
  }

  const file = input.data;
  const identity = { profileUserId: actor.id };
  const target = await callAppRpc<Target | null>(identity, 'catalog.read_bigseller_upload_target', []);
  if (!target) {
    return Response.json({ error: '请先在数据同步中配置 BigSeller 账号。' }, { status: 400 });
  }
  if (!target.warehouses.some((warehouse) => warehouse.included)) {
    return Response.json({ error: '当前没有参与同步的 BigSeller 仓库。' }, { status: 400 });
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const temp = await mkdtemp(path.join(tmpdir(), 'iceos-bigseller-upload-'));
  let parsed: Parsed;
  try {
    const inputFile = path.join(temp, 'inventory.xlsx');
    await writeFile(inputFile, bytes, { mode: 0o600 });
    const root = catalogSourceRoot();
    const python = process.env.ICEOS_PYTHON_BIN?.trim() || (process.platform === 'win32' ? 'python' : 'python3');
    const { stdout } = await runParser(python, [
      '-X', 'utf8', path.join(root, 'tools', 'inventory-sync', 'parse_manual_upload.py'),
      inputFile, JSON.stringify(target.warehouses),
    ], { cwd: root, windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    parsed = JSON.parse(stdout);
  } catch (error) {
    console.error('BigSeller upload parser failed', error instanceof Error ? error.name : typeof error);
    return Response.json({ error: 'BigSeller 表格解析服务不可用，请查看服务状态。' }, { status: 503 });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  if ('error' in parsed) return Response.json({ error: parsed.error }, { status: 400 });
  if (Date.parse(parsed.observedAt) > Date.now()) {
    return Response.json({ error: '文件生成时间晚于当前时间，请核对原始导出文件。' }, { status: 400 });
  }

  const artifact = await storePrivateArtifact(file.name, bytes);
  parsed.payload.file.storageRelpath = artifact.storageHandle;
  try {
    const published = await callAppRpc<PublishedWarehouse[]>(identity, 'catalog.import_bigseller_workbook', [
      target.label, file.name, parsed.observedAt, JSON.stringify(parsed.payload), JSON.stringify(parsed.warehouses),
    ]);
    revalidatePath('/dashboard/inventory');
    revalidatePath('/dashboard/catalog');
    revalidatePath('/dashboard/sync');
    revalidatePath('/dashboard');
    return Response.json({ published });
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      if (error.code === '42501') return Response.json({ error: '无权导入 BigSeller 库存。' }, { status: 403 });
      if ('constraint' in error && error.constraint === 'inventory_sync_run_one_active_per_account') {
        return Response.json({ error: 'BigSeller 有同步任务正在运行，请等它完成后再上传。' }, { status: 409 });
      }
      if (error.code === '22023' || error.message.startsWith('INVENTORY_OBSERVATION_CONFLICT')) {
        return Response.json({ error: '文件与当前仓库范围或已有批次冲突，请核对仓库和导出时间。' }, { status: 400 });
      }
    }
    throw error;
  }
}
