import crypto from 'node:crypto';
import sharp from 'sharp';

/** @typedef {Pick<import('pg').ClientBase, 'query'>} DatabaseClient */
/** @typedef {<T>(fn: (client: DatabaseClient) => Promise<T>) => Promise<T>} DatabaseOperation */
/** @typedef {{item_id: string, file_token: string}} ThumbnailJob */
/** @typedef {{bytes: Buffer, contentType: string}} OriginalImage */

/** @param {DatabaseClient} client @param {string[] | null} itemIds @param {boolean} cachedOnly */
export async function listThumbnailJobs(client, itemIds, cachedOnly) {
  const result = await client.query(
    'SELECT item_id,file_token FROM catalog.list_catalog_thumbnail_jobs($1,$2)',
    [itemIds, cachedOnly],
  );
  return /** @type {ThumbnailJob[]} */ (result.rows);
}

/**
 * @param {ThumbnailJob} job
 * @param {{ readClient: DatabaseOperation, writeClient: DatabaseOperation, cachedOnly: boolean,
 *   download: (token: string) => Promise<OriginalImage> }} options
 */
async function prepareThumbnail(job, { readClient, writeClient, cachedOnly, download }) {
  const { rows } = await readClient((client) => client.query(
    'SELECT image_bytes FROM catalog.read_catalog_thumbnail_original($1,$2)',
    [job.item_id, job.file_token],
  ));
  const cached = /** @type {Buffer | undefined} */ (rows[0]?.image_bytes);
  if (!cached && cachedOnly) return false;
  const original = cached ? null : await download(job.file_token);
  const originalBytes = cached ?? original?.bytes;
  if (!originalBytes) return false;

  // 列表按 52 px 显示，生成两倍像素密度的 WebP。
  const thumbnail = await sharp(originalBytes).autoOrient()
    .resize(104, 104, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 76 })
    .toBuffer();
  const thumbSha = crypto.createHash('sha256').update(thumbnail).digest('hex');
  const originalSha = original ? crypto.createHash('sha256').update(original.bytes).digest('hex') : null;
  const saved = await writeClient((client) => client.query(
    'SELECT catalog.save_catalog_image_thumbnail($1,$2,$3,$4,$5,$6,$7) AS saved',
    [job.item_id, job.file_token, thumbnail, thumbSha, original?.contentType ?? null, original?.bytes ?? null, originalSha],
  ));
  return saved.rows[0]?.saved === true;
}

/**
 * @param {ThumbnailJob[]} jobs
 * @param {{ readClient: DatabaseOperation, writeClient: DatabaseOperation, cachedOnly: boolean,
 *   download: (token: string) => Promise<OriginalImage>,
 * }} options
 */
export async function prepareCatalogThumbnails(jobs, options) {
  const counts = { pending: jobs.length, generated: 0, failed: 0, skipped: 0, unfinishedItemIds: /** @type {string[]} */ ([]) };
  for (let offset = 0; offset < jobs.length; offset += 3) {
    const batch = jobs.slice(offset, offset + 3);
    const results = await Promise.allSettled(batch.map((job) => prepareThumbnail(job, options)));
    results.forEach((result, index) => {
      if (result.status === 'rejected' || !result.value) counts.unfinishedItemIds.push(batch[index].item_id);
      if (result.status === 'rejected') counts.failed += 1;
      else if (result.value) counts.generated += 1;
      else counts.skipped += 1;
    });
  }
  return counts;
}
