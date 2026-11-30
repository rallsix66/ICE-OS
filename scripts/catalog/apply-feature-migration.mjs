/**
 * 通用：应用 catalog 功能迁移，并做已登记的结构探针。
 *
 * 默认 --rollback（事务内安装两次 → 探针 → ROLLBACK），不改目标库；
 * --commit 需要显式 --allow-live-commit 才能对现役库提交。
 *
 * 用法：
 *   node scripts/catalog/apply-feature-migration.mjs --file db/catalog/048_inventory_snapshot_compare.sql --run-id run-20261026T211500Z-11a22b33
 *   node scripts/catalog/apply-feature-migration.mjs --file db/catalog/050_permissions_v2.sql --run-id run-20261026T211500Z-11a22b33 --commit --allow-live-commit
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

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
const file = args.file;
if (!file || !fs.existsSync(path.join(REPO_ROOT, file))) {
  console.error('usage: --file <db/catalog/0xx.sql> --run-id <run-id> [--commit --allow-live-commit]');
  process.exit(1);
}
const instance = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.local', 'catalog', runId, 'instance', 'catalog-instance.json'), 'utf8'));
const ownerUrl = `postgres://${instance.bootstrapUser}:${instance.bootstrapPassword}@${instance.host}:${instance.port}/${instance.dbName}`;
const dbName = decodeURIComponent(new URL(ownerUrl).pathname.replace(/^\//, ''));
const live = dbName === 'iceos_catalog_run_20261026T211500Z_11a22b33';

const probes = {
  'db/catalog/048_inventory_snapshot_compare.sql': [
    ['function', 'catalog.read_inventory_snapshot_compare(uuid,text,uuid,uuid)'],
  ],
  'db/catalog/049_item_prices_images.sql': [
    ['table', 'catalog.item_price'],
    ['table', 'catalog.item_image_ref'],
    ['table', 'catalog.item_image'],
    ['function', 'catalog.read_item_price_context(uuid[])'],
    ['function', 'catalog.apply_item_price_import(jsonb)'],
    ['function', 'catalog.read_item_image(uuid)'],
  ],
  'db/catalog/050_permissions_v2.sql': [
    ['column', 'catalog.access_role.can_suggest_inventory_mapping'],
    ['column', 'catalog.access_role.can_view_shipment_value'],
    ['table', 'catalog.inventory_mapping_suggestion'],
    ['function', 'catalog.read_my_inventory_suggestion_targets()'],
    ['function', 'catalog.decide_inventory_mapping_suggestion(uuid,text,uuid,text,text)'],
    ['function', 'catalog.read_shipment_market_summary_v2(text)'],
    ['function', 'catalog.read_access_operation_records(uuid,timestamptz,timestamptz,text,integer,integer)'],
  ],
  'db/catalog/051_access_role_delete.sql': [
    ['function', 'catalog.delete_access_role(uuid)'],
  ],
  'db/catalog/052_catalog_list_images.sql': [
    ['function', 'catalog.read_catalog_list_images(uuid[])'],
  ],
  'db/catalog/053_inventory_web_login_status.sql': [
    ['function', 'catalog.confirm_inventory_web_login(text)'],
  ],
  'db/catalog/055_catalog_image_thumbnails.sql': [
    ['table', 'catalog.item_image_thumbnail'],
    ['function', 'catalog.read_catalog_list_thumbnails(uuid[])'],
    ['function', 'catalog.read_item_image_thumbnail(uuid,text)'],
    ['function', 'catalog.list_catalog_thumbnail_jobs(uuid[],boolean)'],
    ['function', 'catalog.read_catalog_thumbnail_original(uuid,text)'],
    ['function', 'catalog.save_catalog_image_thumbnail(uuid,text,bytea,text,text,bytea,text)'],
  ],
  'db/catalog/056_access_preset_role_delete.sql': [
    ['function', 'catalog.delete_access_role(uuid)'],
  ],
};

async function probe(client, [kind, name]) {
  if (kind === 'function') {
    const result = await client.query('SELECT to_regprocedure($1) IS NOT NULL AS present', [name]);
    return result.rows[0]?.present === true;
  }
  if (kind === 'table') {
    const result = await client.query('SELECT to_regclass($1) IS NOT NULL AS present', [name]);
    return result.rows[0]?.present === true;
  }
  const parts = name.split('.');
  const column = parts[parts.length - 1];
  const relation = parts.slice(0, -1).join('.');
  const result = await client.query(
    `SELECT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='catalog' AND table_name=$1 AND column_name=$2) AS present`,
    [relation.replace(/^catalog\./, ''), column],
  );
  return result.rows[0]?.present === true;
}

const commit = args.commit === true && args['allow-live-commit'] === true;
if (args.commit === true && live && args['allow-live-commit'] !== true) {
  console.error('LIVE_COMMIT_REQUIRES_ALLOW_LIVE_COMMIT');
  process.exit(1);
}

const client = new pg.Client({ connectionString: ownerUrl });
await client.connect();
let failed = 0;
try {
  await client.query('BEGIN');
  const sql = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
  await client.query(sql);
  await client.query('RESET ROLE; RESET ALL');
  for (const entry of probes[file] ?? []) {
    const ok = await probe(client, entry);
    console.log(`[${ok ? 'PASS' : 'FAIL'}] ${entry[0]} ${entry[1]}`);
    if (!ok) failed += 1;
  }
  // 幂等：同一事务内重复安装一次，仍应成功。
  await client.query(sql);
  await client.query('RESET ROLE; RESET ALL');
  console.log('[PASS] idempotent second install');
  if (commit) {
    await client.query('COMMIT');
    console.log(`[COMMIT] ${file} -> ${dbName}`);
  } else {
    await client.query('ROLLBACK');
    console.log(`[ROLLBACK] ${file} -> ${dbName}`);
  }
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  console.error(error.message);
  failed += 1;
} finally {
  await client.end();
}
process.exitCode = failed === 0 ? 0 : 1;
