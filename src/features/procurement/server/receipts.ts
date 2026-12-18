import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { withAppDb, withReadOnlyAppDb } from '@/lib/database/app-db';

const storageRoot = process.env.ICEOS_PROCUREMENT_RECEIPT_DIR
  || path.join(homedir(), '.iceos', 'procurement-receipts', process.env.P0_02_RUN_ID ?? 'default');

const imageTypes: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
};

export function receiptImageType(filename: string) {
  return imageTypes[path.extname(filename).toLowerCase()];
}

export async function readReceiptFile(profileUserId: string, id: string) {
  const { rows } = await withReadOnlyAppDb({ profileUserId }, (client) =>
    client.query<{ file: { file_name: string; storage_path: string; sha256: string } }>(
      'SELECT catalog.read_procurement_receipt_file($1) AS file', [id],
    ));
  return rows[0].file;
}

export function readReceiptContent(storagePath: string) {
  return readFile(path.join(storageRoot, storagePath));
}

export async function removeReceiptFiles(paths: string[]) {
  await Promise.all(paths.map((file) => rm(path.join(storageRoot, file), { force: true })));
}

export async function recordReceipt(profileUserId: string, orderId: string, qty: number, note: string, file?: File) {
  let metadata = null;
  if (file) {
    const content = Buffer.from(await file.arrayBuffer());
    const mime = receiptImageType(file.name);
    const valid = (mime === 'image/jpeg' && content.subarray(0, 3).equals(Buffer.from([255, 216, 255])))
      || (mime === 'image/png' && content.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
      || (mime === 'image/gif' && /^(GIF87a|GIF89a)$/.test(content.toString('ascii', 0, 6)))
      || (mime === 'image/webp' && content.toString('ascii', 0, 4) === 'RIFF' && content.toString('ascii', 8, 12) === 'WEBP');
    if (!valid) return { error: '请选择有效的 JPG、PNG、WebP 或 GIF 图片。' };

    metadata = { file_name: file.name, storage_path: randomUUID(), size_bytes: file.size,
      sha256: createHash('sha256').update(content).digest('hex') };
    await mkdir(storageRoot, { recursive: true, mode: 0o700 });
    await writeFile(path.join(storageRoot, metadata.storage_path), content, { flag: 'wx', mode: 0o600 });
  }
  try {
    await withAppDb({ profileUserId }, (client) =>
      client.query('SELECT catalog.record_procurement_receipt($1,$2,$3,$4)', [orderId, qty, note || null, metadata]));
    return { saved: true };
  } catch (error) {
    if (metadata) await unlink(path.join(storageRoot, metadata.storage_path));
    throw error;
  }
}
