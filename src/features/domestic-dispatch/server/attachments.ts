import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { withAppDb, withReadOnlyAppDb } from '@/lib/database/app-db';
import type { CurrentActiveUser } from '@/lib/auth';
import type { Attachment, AttachmentKind } from './orders';

type AttachmentScope = { stage: 'pending' | 'warehouse' | 'archived'; warehouse_code: string };
type StoredAttachment = Attachment & AttachmentScope & { order_id: string; storage_path: string; sha256: string };
const storageRoot = process.env.ICEOS_DISPATCH_ATTACHMENT_DIR
  || path.join(homedir(), '.iceos', 'dispatch-attachments', process.env.P0_02_RUN_ID ?? 'default');

export async function readAttachmentMetadata(actor: CurrentActiveUser, id: string) {
  const { rows } = await withReadOnlyAppDb({ profileUserId: actor.id }, (client) =>
    client.query<{ file: StoredAttachment }>(
      "SELECT catalog.domestic_dispatch_attachment('read',$1,NULL,NULL,NULL) AS file", [id],
    ),
  );
  return rows[0].file;
}

export function readAttachmentContent(file: StoredAttachment) {
  return readFile(path.join(storageRoot, file.storage_path));
}

export async function storeAttachment(actor: CurrentActiveUser, order: string, kind: AttachmentKind, file: File) {
  await withAppDb({ profileUserId: actor.id }, (client) =>
    client.query("SELECT catalog.domestic_dispatch_attachment('check',NULL,$1,$2,NULL)", [order, kind]),
  );
  const id = randomUUID();
  const content = Buffer.from(await file.arrayBuffer());
  const diskPath = path.join(storageRoot, id);
  await mkdir(storageRoot, { recursive: true, mode: 0o700 });
  await writeFile(diskPath, content, { flag: 'wx', mode: 0o600 });
  try {
    await withAppDb({ profileUserId: actor.id }, (client) =>
      client.query("SELECT catalog.domestic_dispatch_attachment('add',$1,$2,$3,$4)", [
        id, order, kind, {
          file_name: file.name, storage_path: id, size_bytes: file.size,
          sha256: createHash('sha256').update(content).digest('hex'),
        },
      ]),
    );
  } catch (error) {
    await unlink(diskPath);
    throw error;
  }
}

export async function deleteDispatchOrder(actor: CurrentActiveUser, id: string) {
  const { rows } = await withAppDb({ profileUserId: actor.id }, (client) =>
    client.query<{ paths: string[] }>('SELECT catalog.delete_domestic_dispatch($1) AS paths', [id]),
  );
  await Promise.all(rows[0].paths.map((file) => rm(path.join(storageRoot, file), { force: true })));
}

export async function removeAttachment(actor: CurrentActiveUser, id: string) {
  const file = await withAppDb({ profileUserId: actor.id }, async (client) => {
    const { rows } = await client.query<{ file: StoredAttachment & { retained: boolean } }>(
      "SELECT catalog.domestic_dispatch_attachment('remove',$1,NULL,NULL,NULL) AS file", [id],
    );
    return rows[0].file;
  });
  if (!file.retained) await unlink(path.join(storageRoot, file.storage_path));
}
