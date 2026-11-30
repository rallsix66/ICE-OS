/**
 * 读取飞书成本表并写入价格历史/图片引用（049）。
 *
 * 与网页「数据同步 → 成本价格与图片 → 读取」共用同一份解析与 SQL 函数；
 * 供本机手动刷新或以后挂定时任务使用，不写飞书原表。
 *
 * 用法：
 *   node scripts/catalog/read-price-source.mjs --run-id run-20261026T211500Z-11a22b33 [--dry-run]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createTsLoader } from './feishu-source/ts-loader.mjs';
import { listThumbnailJobs, prepareCatalogThumbnails } from '../../src/features/catalog/price-source/thumbnail-preparation.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(path.join(REPO_ROOT, 'package.json'));
const pg = require('pg');

function readArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) args[key] = true;
    else { args[key] = next; i += 1; }
  }
  return args;
}

const args = readArgs(process.argv.slice(2));
const runId = args['run-id'] ?? 'run-20261026T211500Z-11a22b33';
const instance = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.local', 'catalog', runId, 'instance', 'catalog-instance.json'), 'utf8'));
const ownerUrl = `postgres://${instance.bootstrapUser}:${instance.bootstrapPassword}@${instance.host}:${instance.port}/${instance.dbName}`;
const adminId = '11111111-1111-4111-8111-111111111101';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iceos-read-price-source-'));
let client;
try {
  const loader = createTsLoader({ tempDir });
  const reader = await loader.load('./src/features/catalog/price-source/feishu-price-reader.ts');
  const sheet = reader.readPriceSheet();
  client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  const codes = await client.query(
    `SELECT c.item_id, c.ice_code FROM catalog.catalog_item_code c`,
  );
  const byCode = new Map(codes.rows.map((row) => [row.ice_code.toUpperCase(), row.item_id]));
  const unmatched = new Set();
  const rows = [];
  for (const row of sheet.rows) {
    const itemId = byCode.get(row.code);
    if (!itemId) { unmatched.add(row.code); continue; }
    rows.push({
      itemId,
      code: row.code,
      price: row.price,
      effectiveAt: row.effectiveAt,
      effectiveSource: row.effectiveSource,
      sourceRow: row.sourceRow,
      imageToken: row.imageToken,
      imageStatus: row.imageStatus,
      imageWidth: row.imageWidth,
      imageHeight: row.imageHeight,
    });
  }
  const payload = {
    readAt: sheet.readAt,
    revision: sheet.revision,
    docTitle: sheet.docTitle,
    rawSha256: sheet.rawSha256,
    rows,
    unmatchedCodes: [...unmatched].sort(),
    ambiguousCodes: sheet.ambiguousCodes,
    duplicateCodes: sheet.duplicateCodes,
  };
  if (args['dry-run']) {
    console.log(JSON.stringify({
      dryRun: true,
      rows: rows.length,
      unmatched: payload.unmatchedCodes,
      ambiguous: sheet.ambiguousCodes,
      sample: rows.slice(0, 3),
    }, null, 2));
  } else {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE ice_p0_02_app_runner');
    await client.query("SELECT set_config('request.jwt.claim.sub',$1,true)", [adminId]);
    const result = await client.query('SELECT catalog.apply_item_price_import($1::jsonb) AS result', [JSON.stringify(payload)]);
    await client.query('COMMIT');
    const applied = result.rows[0]?.result ?? null;
    const imageIds = rows.filter((row) => row.imageStatus === 'available').map((row) => row.itemId);
    if (applied?.ok && imageIds.length) {
      try {
        await client.query('SET ROLE ice_p0_02_app_runner');
        await client.query("SELECT set_config('request.jwt.claim.sub',$1,false)", [adminId]);
        const jobs = await listThumbnailJobs(client, imageIds, false);
        applied.thumbnails = await prepareCatalogThumbnails(jobs, {
          readClient: (read) => read(client), writeClient: (write) => write(client),
          cachedOnly: false, download: reader.downloadPriceImage,
        });
      } catch {
        applied.thumbnailError = '缩略图准备失败，可再次读取重试。';
      }
    }
    console.log(JSON.stringify(applied, null, 2));
  }
} finally {
  if (client) await client.end().catch(() => {});
  fs.rmSync(tempDir, { recursive: true, force: true });
}
