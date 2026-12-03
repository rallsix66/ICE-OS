/**
 * Isolated replay for catalog.read_inventory_item history.
 *
 * Builds a throwaway PostgreSQL cluster, installs the catalog schema, and loads a
 * WM0043-shaped fixture (more than 50 history rows, five participating warehouses,
 * one excluded warehouse). It does not open an existing server and refuses the
 * official database name.
 *
 * Checks:
 *   - the previous function body and the patched function return the same 50 rows,
 *     in the same order, with the same previous-batch quantities;
 *   - those rows also match an independent SQL calculation of "latest 50, then
 *     previous adopted quantity";
 *   - the old function calls inventory_previous_batch_row once per history row,
 *     and the patched function calls it once per returned row (50).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(path.join(REPO_ROOT, 'package.json'));
const pg = require('pg');

const PG_BIN = '/usr/lib/postgresql/17/bin';
const PORT = 54329;
const DB_NAME = 'ice_item_history_replay';
const FORBIDDEN_DB = 'iceos_catalog_run_20261026T211500Z_11a22b33';
const ADMIN_ID = '11111111-1111-4111-8111-111111111101';
const OPERATOR_ID = '22222222-2222-4222-8222-222222222202';
const RELEASE_ID = '55555555-5555-4555-8555-555555555505';
const ITEM_ID = '44444444-4444-4444-8444-444444444043';
const ACCOUNT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const SCOPE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const SKU = '757577407120';
const ALT_SKU = '757577407999';
const SLOTS = 260;

const BASE_SQL = [
  'db/p0-02/001_instance_and_roles.sql',
  'db/p0-02/002_session_identity.sql',
  'db/p0-02/003_extensions.sql',
  'db/p0-02/010_public_schema.sql',
  'db/p0-02/007_reference_data.sql',
  'db/p0-02/006_least_privilege_grants.sql',
];

const CATALOG_SQL = [
  'db/catalog/001_catalog.sql',
  'db/catalog/002_catalog_security.sql',
  'db/catalog/003_source_identity.sql',
  'db/catalog/004_source_identity_security.sql',
  'db/catalog/007_new_item_intake.sql',
  'db/catalog/008_new_item_intake_security.sql',
  'db/catalog/009_local_display.sql',
  'db/catalog/010_local_display_security.sql',
  'db/catalog/011_local_display_read_rpc.sql',
  'db/catalog/012_local_display_table_rls.sql',
  'db/catalog/013_baseline_amounts_batch.sql',
  'db/catalog/015_product_source_sync.sql',
  'db/catalog/036_product_source_review_flow.sql',
  'db/catalog/037_product_source_interpretation.sql',
  'db/catalog/016_inventory_sync.sql',
  'db/catalog/018_inventory_sync_repair_v3.sql',
  'db/catalog/019_inventory_sync_repair_v4.sql',
  'db/catalog/020_inventory_sync_repair_v4_final.sql',
  'db/catalog/021_inventory_live_intake.sql',
  'db/catalog/016_inventory_sync_functions.sql',
];

const WAREHOUSES = [
  { id: '10000000-0000-4000-8000-000000000001', ext: 'WH-LZK', name: '龙仔厝', market: 'PH' },
  { id: '10000000-0000-4000-8000-000000000002', ext: 'WH-BKK', name: '泰国曼谷', market: 'TH' },
  { id: '10000000-0000-4000-8000-000000000003', ext: 'WH-ID', name: '印尼', market: 'ID' },
  { id: '10000000-0000-4000-8000-000000000004', ext: 'WH-VN', name: '越南青林湾仓库', market: 'VN' },
  { id: '10000000-0000-4000-8000-000000000005', ext: 'WH-PH', name: '菲律宾-新创启辰', market: 'PH' },
];
const EXCLUDED = {
  id: '10000000-0000-4000-8000-000000000099', ext: 'WH-EX', name: '昕兰PH自建仓', market: 'PH',
};

function run(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  if (result.status !== 0) {
    throw new Error(`${path.basename(cmd)} ${args.join(' ')} failed (${result.status}): ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

function extractDollar(sql, tag) {
  const open = `$${tag}$`;
  const start = sql.indexOf(open);
  if (start < 0) throw new Error(`missing ${open}`);
  const end = sql.indexOf(open, start + open.length);
  if (end < 0) throw new Error(`unclosed ${open}`);
  return sql.slice(start + open.length, end);
}

function historySignature(rows) {
  return rows.map((row) => [
    row.batchId, row.warehouseName, row.excelRow, row.externalSku,
    row.onHand, row.previousOnHand, row.rowStatus,
  ].join('|')).join('\n');
}

async function applyFile(client, relative) {
  const sql = fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8');
  try {
    await client.query(sql);
    await client.query('RESET ROLE; RESET ALL');
  } catch (error) {
    error.message = `${relative}: ${error.message}`;
    throw error;
  }
}

async function functionDef(client) {
  const row = (await client.query(
    `SELECT pg_get_functiondef('catalog.read_inventory_item(uuid,text,text,boolean)'::regprocedure) AS d`,
  )).rows[0];
  return row.d;
}

async function explainFunction(client, itemId, warehouseId) {
  const explained = await client.query(
    'EXPLAIN (ANALYZE, TIMING, FORMAT JSON) SELECT catalog.read_inventory_item($1,$2,NULL,false)',
    [itemId, warehouseId],
  );
  const plan = explained.rows[0]['QUERY PLAN'][0];
  return {
    executionMs: plan['Execution Time'],
    planningMs: plan['Planning Time'],
  };
}

async function readDetail(client, itemId, warehouseId) {
  const started = process.hrtime.bigint();
  const result = await client.query(
    'SELECT catalog.read_inventory_item($1,$2,NULL,false) AS result',
    [itemId, warehouseId],
  );
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  return { elapsedMs, detail: result.rows[0].result };
}

async function withAppRole(client, fn) {
  await client.query('BEGIN');
  await client.query('SET LOCAL ROLE ice_p0_02_app_runner');
  await client.query(`SELECT set_config('request.jwt.claim.sub',$1,true)`, [ADMIN_ID]);
  try {
    return await fn();
  } finally {
    await client.query('ROLLBACK');
  }
}

async function main() {
  if (DB_NAME === FORBIDDEN_DB) throw new Error('refusing official database name');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ice-item-history-'));
  const logFile = path.join(dataDir, 'postgres.log');
  const bin = (name) => path.join(PG_BIN, name);
  run(bin('initdb'), ['-D', dataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--locale=C']);
  run(bin('pg_ctl'), ['-D', dataDir, '-l', logFile, '-w', 'start', '-o',
    `-p ${PORT} -k ${dataDir} -c listen_addresses=127.0.0.1`]);
  const admin = new pg.Client({ host: '127.0.0.1', port: PORT, user: 'postgres', database: 'postgres' });
  await admin.connect();
  try {
    const identity = (await admin.query('SELECT current_database() AS db, inet_server_port() AS port')).rows[0];
    if (identity.db === FORBIDDEN_DB || Number(identity.port) === 59345) {
      throw new Error(`refusing official target ${identity.db}:${identity.port}`);
    }
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
    await admin.end();

    const db = new pg.Client({ host: '127.0.0.1', port: PORT, user: 'postgres', database: DB_NAME });
    await db.connect();
    try {
      const live = (await db.query('SELECT current_database() AS db')).rows[0];
      if (live.db !== DB_NAME) throw new Error(`connected to unexpected database ${live.db}`);

      for (const relative of BASE_SQL) await applyFile(db, relative);
      await db.query('ALTER SCHEMA public OWNER TO ice_p0_02_owner');
      await db.query(`INSERT INTO p0_02_meta.platform_instance(run_id,label) VALUES('item-history-replay','replay')`);
      await db.query(
        `INSERT INTO auth.users(id,email) VALUES ($1,'replay-admin@example.invalid'),($2,'replay-operator@example.invalid')`,
        [ADMIN_ID, OPERATOR_ID],
      );
      await db.query(
        `INSERT INTO public.profiles(id,display_name,role_id,is_active)
         SELECT $1,'Replay Admin',r.id,true FROM public.role r WHERE r.name='admin'`,
        [ADMIN_ID],
      );
      await db.query(
        `INSERT INTO public.profiles(id,display_name,role_id,is_active)
         SELECT $1,'Replay Operator',r.id,true FROM public.role r WHERE r.name='operator'`,
        [OPERATOR_ID],
      );
      for (const relative of CATALOG_SQL) await applyFile(db, relative);

      await db.query(
        `INSERT INTO catalog.baseline_release
          (id,release_key,bundle_sha256,effective_csv_sha256,parser_version,adoption_sha256,manifest,published,published_at)
         VALUES ($1,'replay-baseline',$2,$3,'item-history-replay',$4,'{}'::jsonb,true,now())`,
        [RELEASE_ID, 'a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)],
      );
      await db.query(
        `INSERT INTO catalog.catalog_item(id,first_release_id,new_product_confirmed) VALUES ($1,$2,false)`,
        [ITEM_ID, RELEASE_ID],
      );
      await db.query(
        `INSERT INTO catalog.item_revision
          (item_id,revision,previous_revision,name_cn,fields,evidence_ref,reason,actor_id)
         VALUES ($1,1,NULL,'CHIC PEAK 唇泥 P01- 1.8g','{}'::jsonb,'replay:synthetic','replay fixture',$2)`,
        [ITEM_ID, ADMIN_ID],
      );
      await db.query(
        `INSERT INTO catalog.item_current(item_id,revision,financial_revision) VALUES ($1,1,NULL)`,
        [ITEM_ID],
      );
      await db.query(
        `INSERT INTO catalog.catalog_item_code(item_id,ice_code,evidence_ref) VALUES ($1,'WM0043','replay:synthetic')`,
        [ITEM_ID],
      );

      await db.query('SET ROLE ice_p0_02_owner');
      await db.query(
        `INSERT INTO catalog.inventory_source_account
          (id,account_key,account_label,external_account_code,status)
         VALUES ($1,'replay-primary','replay','KNZX019402','active')`,
        [ACCOUNT_ID],
      );
      for (const warehouse of [...WAREHOUSES, { ...EXCLUDED, status: 'excluded' }]) {
        await db.query(
          `INSERT INTO catalog.inventory_warehouse
            (id,account_id,external_warehouse_id,external_name,normalized_name,status,market)
           VALUES ($1,$2,$3,$4,lower($4),$5,$6)`,
          [warehouse.id, ACCOUNT_ID, warehouse.ext, warehouse.name, warehouse.status ?? 'confirmed', warehouse.market],
        );
      }
      await db.query(
        `INSERT INTO catalog.inventory_scope(id,account_id,version,warehouse_ids,note)
         VALUES ($1,$2,1,$3::uuid[],'replay participating warehouses')`,
        [SCOPE_ID, ACCOUNT_ID, WAREHOUSES.map((warehouse) => warehouse.id)],
      );
      await db.query(
        `INSERT INTO catalog.inventory_sync_run
          (id,request_id,account_id,scope_id,trigger_kind,status,export_finished_at,finished_at)
         SELECT
          ('20000000-0000-4000-8000-' || lpad(to_hex(s),12,'0'))::uuid,
          ('21000000-0000-4000-8000-' || lpad(to_hex(s),12,'0'))::uuid,
          $1,$2,'schedule','success',
          timestamptz '2025-01-01 00:00:00+00' + (s * interval '1 minute'),
          timestamptz '2025-01-01 00:00:00+00' + (s * interval '1 minute')
         FROM generate_series(0,$3) s`,
        [ACCOUNT_ID, SCOPE_ID, SLOTS + 20],
      );
      await db.query(
        `INSERT INTO catalog.inventory_batch
          (id,run_id,warehouse_id,warehouse_name_snapshot,scope_id,source_file_sha256,
           row_count,adopted_count,unmapped_count,published_at,published_by,observation_at,source_row_count)
         SELECT
          ('30000000-0000-4000-8000-' || lpad(to_hex(s * 5 + w.ordinal),12,'0'))::uuid,
          ('20000000-0000-4000-8000-' || lpad(to_hex(s),12,'0'))::uuid,
          w.id,w.name,$1,$2,
          CASE WHEN s=259 AND w.ordinal=3 THEN 2 ELSE 1 END,
          CASE WHEN s=259 AND w.ordinal=3 THEN 2 ELSE 1 END,
          0,
          timestamptz '2025-01-01 00:00:00+00' + ((s * 5 + w.ordinal) * interval '1 minute'),
          'fixture',
          timestamptz '2025-01-01 00:00:00+00' + ((s * 5 + w.ordinal) * interval '1 minute'),
          CASE WHEN s=259 AND w.ordinal=3 THEN 2 ELSE 1 END
         FROM generate_series(0,$3) s
         CROSS JOIN (VALUES
          (0,'10000000-0000-4000-8000-000000000001'::uuid,'龙仔厝'),
          (1,'10000000-0000-4000-8000-000000000002'::uuid,'泰国曼谷'),
          (2,'10000000-0000-4000-8000-000000000003'::uuid,'印尼'),
          (3,'10000000-0000-4000-8000-000000000004'::uuid,'越南青林湾仓库'),
          (4,'10000000-0000-4000-8000-000000000005'::uuid,'菲律宾-新创启辰')
         ) AS w(ordinal,id,name)`,
        [SCOPE_ID, 'a'.repeat(64), SLOTS - 1],
      );
      await db.query(
        `INSERT INTO catalog.inventory_batch_row
          (batch_id,external_sku,item_id,on_hand,observation_at,row_hash,status,excel_row,item_revision)
         SELECT b.id,$1,$2,
          CASE WHEN b.warehouse_id='10000000-0000-4000-8000-000000000001'::uuid
            AND b.observation_at = timestamptz '2025-01-01 00:00:00+00' + ((259 * 5) * interval '1 minute')
           THEN 1000 + 258 ELSE 1000 + ((extract(epoch FROM (b.observation_at - timestamptz '2025-01-01 00:00:00+00'))::integer) / 60) / 5 END,
          b.observation_at,'row-' || b.id::text,'adopted',10,1
         FROM catalog.inventory_batch b
         WHERE b.id::text LIKE '30000000-0000-4000-8000-%'`,
        [SKU, ITEM_ID],
      );
      // Same-batch second SKU. Previous quantity is per SKU, so this row has no previous
      // and must not become the previous quantity of the main SKU.
      await db.query(
        `INSERT INTO catalog.inventory_batch_row
          (batch_id,external_sku,item_id,on_hand,observation_at,row_hash,status,excel_row,item_revision)
         SELECT id,$1,$2,7,observation_at,'alt-' || id::text,'adopted',2,1
         FROM catalog.inventory_batch
         WHERE id=('30000000-0000-4000-8000-' || lpad(to_hex(259 * 5 + 3),12,'0'))::uuid`,
        [ALT_SKU, ITEM_ID],
      );
      // Unmapped row between Vietnam slot 255 and 256. It is visible in history, but
      // previous-batch quantity only walks adopted rows, so 99999 is never a previous quantity.
      await db.query(
        `INSERT INTO catalog.inventory_sync_run
          (id,request_id,account_id,scope_id,trigger_kind,status,export_finished_at,finished_at)
         VALUES (
          '20000000-0000-4000-8000-000000001000'::uuid,
          '21000000-0000-4000-8000-000000001000'::uuid,
          $1,$2,'schedule','success',
          timestamptz '2025-01-01 00:00:00+00' + ((255 * 5 + 3) * interval '1 minute') + interval '30 seconds',
          timestamptz '2025-01-01 00:00:00+00' + ((255 * 5 + 3) * interval '1 minute') + interval '30 seconds')`,
        [ACCOUNT_ID, SCOPE_ID],
      );
      await db.query(
        `INSERT INTO catalog.inventory_batch
          (id,run_id,warehouse_id,warehouse_name_snapshot,scope_id,source_file_sha256,
           row_count,adopted_count,unmapped_count,published_at,published_by,observation_at,source_row_count)
         VALUES (
          '30000000-0000-4000-8000-000000001000'::uuid,
          '20000000-0000-4000-8000-000000001000'::uuid,
          '10000000-0000-4000-8000-000000000004'::uuid,
          '越南青林湾仓库',$1,$2,1,0,1,
          timestamptz '2025-01-01 00:00:00+00' + ((255 * 5 + 3) * interval '1 minute') + interval '30 seconds',
          'fixture',
          timestamptz '2025-01-01 00:00:00+00' + ((255 * 5 + 3) * interval '1 minute') + interval '30 seconds',
          1)`,
        [SCOPE_ID, 'b'.repeat(64)],
      );
      await db.query(
        `INSERT INTO catalog.inventory_batch_row
          (batch_id,external_sku,item_id,on_hand,observation_at,row_hash,status,excel_row,item_revision)
         VALUES (
          '30000000-0000-4000-8000-000000001000'::uuid,$1,$2,99999,
          timestamptz '2025-01-01 00:00:00+00' + ((255 * 5 + 3) * interval '1 minute') + interval '30 seconds',
          'unmapped-vn','unmapped',4,1)`,
        [SKU, ITEM_ID],
      );
      await db.query(
        `INSERT INTO catalog.inventory_batch
          (id,run_id,warehouse_id,warehouse_name_snapshot,scope_id,source_file_sha256,
           row_count,adopted_count,unmapped_count,published_at,published_by,observation_at,source_row_count)
         SELECT
          ('31000000-0000-4000-8000-' || lpad(to_hex(s),12,'0'))::uuid,
          ('20000000-0000-4000-8000-' || lpad(to_hex(s),12,'0'))::uuid,
          $1,'昕兰PH自建仓',$2,$3,1,1,0,
          timestamptz '2026-06-01 00:00:00+00' + (s * interval '1 minute'),
          'fixture',
          timestamptz '2026-06-01 00:00:00+00' + (s * interval '1 minute'),
          1
         FROM generate_series(0,99) s`,
        [EXCLUDED.id, SCOPE_ID, 'c'.repeat(64)],
      );
      await db.query(
        `INSERT INTO catalog.inventory_batch_row
          (batch_id,external_sku,item_id,on_hand,observation_at,row_hash,status,excel_row,item_revision)
         SELECT b.id,$2,$3,1,b.observation_at,'excluded-' || b.id::text,'adopted',1,1
         FROM catalog.inventory_batch b
         WHERE b.warehouse_id=$1`,
        [EXCLUDED.id, SKU, ITEM_ID],
      );
      await db.query('RESET ROLE');

      const patchSql = fs.readFileSync(path.join(REPO_ROOT, 'db/catalog/059_inventory_item_history_previous.sql'), 'utf8');
      const oldSql = extractDollar(patchSql, 'old');
      const newSql = extractDollar(patchSql, 'new');
      const installed = await functionDef(db);
      if (!installed.includes(newSql)) {
        throw new Error('installed read_inventory_item does not contain the new history SQL verbatim');
      }
      await db.query(installed.replace(newSql, oldSql));
      const oldBody = await functionDef(db);
      if (oldBody.includes('history-limit-before-previous')) {
        throw new Error('old function body still has the new marker');
      }

      const scopeIds = WAREHOUSES.map((warehouse) => warehouse.id);
      const counts = (await db.query(
        `SELECT
          count(*) FILTER (WHERE b.warehouse_id = ANY($2::uuid[]))::integer AS participating,
          count(*) FILTER (WHERE b.warehouse_id = $3::uuid)::integer AS vietnam
         FROM catalog.inventory_batch_row br
         JOIN catalog.inventory_batch b ON b.id=br.batch_id
         WHERE br.item_id=$1`,
        [ITEM_ID, scopeIds, WAREHOUSES[3].id],
      )).rows[0];

      const oracleSql = `
        SELECT row_number() OVER () AS ordinal, q.batch_id, q.warehouse_name, q.excel_row,
          q.external_sku, q.on_hand, q.previous_on_hand, q.status
        FROM (
          SELECT recent.batch_id, recent.warehouse_name, recent.excel_row, recent.external_sku,
            recent.on_hand, prev.on_hand AS previous_on_hand, recent.status
          FROM (
            SELECT br.batch_id, b.warehouse_name_snapshot AS warehouse_name, b.warehouse_id,
              br.excel_row, br.external_sku, br.item_id, br.on_hand, br.status,
              b.observation_at, b.published_at
            FROM catalog.inventory_batch_row br
            JOIN catalog.inventory_batch b ON b.id=br.batch_id
            WHERE br.item_id=$1 AND b.warehouse_id = ANY($2::uuid[])
            ORDER BY b.observation_at DESC, b.published_at DESC, b.id DESC, br.excel_row
            LIMIT 50
          ) recent
          LEFT JOIN LATERAL (
            SELECT br.on_hand
            FROM catalog.inventory_batch b
            JOIN catalog.inventory_batch_row br ON br.batch_id=b.id
            JOIN catalog.inventory_warehouse w ON w.id=b.warehouse_id AND w.account_id=$3
            WHERE b.warehouse_id=recent.warehouse_id AND br.external_sku=recent.external_sku
              AND br.item_id=recent.item_id AND br.status='adopted'
              AND (b.observation_at,b.published_at,b.id) < (recent.observation_at,recent.published_at,recent.batch_id)
            ORDER BY b.observation_at DESC, b.published_at DESC, b.id DESC
            LIMIT 1
          ) prev ON true
        ) q`;

      async function oracle(warehouseIds) {
        const rows = (await db.query(oracleSql, [ITEM_ID, warehouseIds, ACCOUNT_ID])).rows;
        return rows.map((row) => ({
          batchId: row.batch_id,
          warehouseName: row.warehouse_name,
          excelRow: row.excel_row,
          externalSku: row.external_sku,
          onHand: row.on_hand,
          previousOnHand: row.previous_on_hand,
          rowStatus: row.status,
        }));
      }

      async function measure(label, warehouseId) {
        const warmup = await withAppRole(db, () => explainFunction(db, ITEM_ID, warehouseId));
        const selects = [];
        const explains = [];
        let detail = null;
        for (let i = 0; i < 2; i += 1) {
          const read = await withAppRole(db, () => readDetail(db, ITEM_ID, warehouseId));
          selects.push(Math.round(read.elapsedMs * 10) / 10);
          detail = read.detail;
          const explained = await withAppRole(db, () => explainFunction(db, ITEM_ID, warehouseId));
          explains.push(Math.round(explained.executionMs * 10) / 10);
        }
        return {
          label,
          warmupMs: Math.round(warmup.executionMs * 10) / 10,
          selects,
          explains,
          history: detail.history,
        };
      }

      const previousDef = (await db.query(
        `SELECT pg_get_functiondef('catalog.inventory_previous_batch_row(uuid,uuid,text,uuid,timestamp with time zone,timestamp with time zone,uuid)'::regprocedure) AS d`,
      )).rows[0].d;
      await db.query('SET ROLE ice_p0_02_owner');
      await db.query(
        `CREATE TABLE catalog.previous_call_probe(id boolean PRIMARY KEY, calls integer NOT NULL)`,
      );
      await db.query(`INSERT INTO catalog.previous_call_probe(id,calls) VALUES (true,0)`);
      await db.query('RESET ROLE');

      async function countCalls(warehouseId) {
        await db.query('SET ROLE ice_p0_02_owner');
        await db.query(`
          CREATE OR REPLACE FUNCTION catalog.inventory_previous_batch_row(p_account uuid,p_warehouse uuid,
           p_sku text,p_item uuid,p_observation timestamptz,p_published timestamptz,p_batch uuid)
           RETURNS TABLE(batch_id uuid,on_hand integer,observation_at timestamptz,item_revision integer)
           LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $fn$
          BEGIN
            UPDATE catalog.previous_call_probe SET calls = calls + 1 WHERE id;
            RETURN QUERY
            SELECT b.id, br.on_hand, b.observation_at, br.item_revision
            FROM catalog.inventory_batch b
            JOIN catalog.inventory_batch_row br ON br.batch_id=b.id
            JOIN catalog.inventory_warehouse w ON w.id=b.warehouse_id AND w.account_id=p_account
            WHERE b.warehouse_id=p_warehouse AND br.external_sku=p_sku AND br.item_id=p_item
             AND br.status='adopted'
             AND (b.observation_at,b.published_at,b.id) < (p_observation,p_published,p_batch)
            ORDER BY b.observation_at DESC,b.published_at DESC,b.id DESC
            LIMIT 1;
          END
          $fn$`);
        await db.query('UPDATE catalog.previous_call_probe SET calls=0 WHERE id');
        await db.query('RESET ROLE');
        // Commit the read: the counter update happens inside this transaction, so a
        // rollback would hide the call count.
        await db.query('BEGIN');
        await db.query('SET LOCAL ROLE ice_p0_02_app_runner');
        await db.query(`SELECT set_config('request.jwt.claim.sub',$1,true)`, [ADMIN_ID]);
        await readDetail(db, ITEM_ID, warehouseId);
        await db.query('RESET ROLE');
        const calls = (await db.query('SELECT calls FROM catalog.previous_call_probe WHERE id')).rows[0].calls;
        await db.query('COMMIT');
        await db.query(previousDef);
        return calls;
      }

      const beforeAll = await measure('before-all-warehouses', null);
      const beforeVietnam = await measure('before-vietnam', WAREHOUSES[3].id);
      const beforeCalls = {
        allWarehouses: await countCalls(null),
        vietnam: await countCalls(WAREHOUSES[3].id),
      };

      await applyFile(db, 'db/catalog/059_inventory_item_history_previous.sql');
      const patched = await functionDef(db);
      if (!patched.includes('history-limit-before-previous')) {
        throw new Error('059 did not install the limited history query');
      }
      if (!patched.includes('PERFORM catalog.require_admin();')) {
        throw new Error('059 changed the read_inventory_item guard');
      }
      await applyFile(db, 'db/catalog/059_inventory_item_history_previous.sql');

      const afterAll = await measure('after-all-warehouses', null);
      const afterVietnam = await measure('after-vietnam', WAREHOUSES[3].id);
      const afterCalls = {
        allWarehouses: await countCalls(null),
        vietnam: await countCalls(WAREHOUSES[3].id),
      };

      const expectedAll = await oracle(scopeIds);
      const expectedVietnam = await oracle([WAREHOUSES[3].id]);
      const cases = [
        ['all warehouses', beforeAll.history, afterAll.history, expectedAll],
        ['Vietnam warehouse', beforeVietnam.history, afterVietnam.history, expectedVietnam],
      ];
      for (const [label, beforeHistory, afterHistory, expected] of cases) {
        if (historySignature(beforeHistory) !== historySignature(afterHistory)) {
          throw new Error(`${label}: patched history does not match the previous function`);
        }
        if (historySignature(afterHistory) !== historySignature(expected)) {
          throw new Error(`${label}: history does not match the independent previous-batch calculation`);
        }
        if (afterHistory.length !== 50) throw new Error(`${label}: expected 50 rows, got ${afterHistory.length}`);
        if (afterHistory.some((row) => row.warehouseName === EXCLUDED.name)) {
          throw new Error(`${label}: excluded warehouse leaked into history`);
        }
      }
      const vnNewest = afterAll.history.find((row) => row.warehouseName === '越南青林湾仓库' && row.externalSku === SKU && row.rowStatus === 'adopted');
      if (!vnNewest || vnNewest.onHand !== 1259 || vnNewest.previousOnHand !== 1258) {
        throw new Error(`Vietnam newest previous quantity mismatch: ${JSON.stringify(vnNewest)}`);
      }
      const sameQty = afterAll.history.find((row) => row.warehouseName === '龙仔厝' && row.externalSku === SKU && row.onHand === 1258);
      if (!sameQty || sameQty.previousOnHand !== 1258) {
        throw new Error(`unchanged quantity previous mismatch: ${JSON.stringify(sameQty)}`);
      }
      const unmapped = afterVietnam.history.find((row) => row.onHand === 99999);
      if (!unmapped || unmapped.rowStatus !== 'unmapped' || unmapped.previousOnHand !== 1255) {
        throw new Error(`unmapped previous mismatch: ${JSON.stringify(unmapped)}`);
      }
      const alt = afterVietnam.history.find((row) => row.externalSku === ALT_SKU);
      if (!alt || alt.previousOnHand !== null || alt.onHand !== 7) {
        throw new Error(`second SKU previous mismatch: ${JSON.stringify(alt)}`);
      }
      if (beforeCalls.allWarehouses !== counts.participating || beforeCalls.vietnam !== counts.vietnam) {
        throw new Error(`old call counts ${JSON.stringify(beforeCalls)} did not cover every history row ${JSON.stringify(counts)}`);
      }
      if (afterCalls.allWarehouses !== 50 || afterCalls.vietnam !== 50) {
        throw new Error(`new call counts were not limited to 50: ${JSON.stringify(afterCalls)}`);
      }

      const summary = {
        ok: true,
        database: DB_NAME,
        port: PORT,
        officialData: 'not used; this environment has no official WM0043 cluster',
        fixture: {
          slots: SLOTS,
          participatingWarehouses: WAREHOUSES.map((warehouse) => warehouse.name),
          participatingHistoryRows: counts.participating,
          vietnamHistoryRows: counts.vietnam,
          excludedWarehouseRows: 100,
        },
        previousBatchCalls: { before: beforeCalls, after: afterCalls },
        databaseMs: {
          beforeAllWarehouses: beforeAll.explains,
          beforeVietnam: beforeVietnam.explains,
          afterAllWarehouses: afterAll.explains,
          afterVietnam: afterVietnam.explains,
          warmup: {
            beforeAllWarehouses: beforeAll.warmupMs,
            beforeVietnam: beforeVietnam.warmupMs,
            afterAllWarehouses: afterAll.warmupMs,
            afterVietnam: afterVietnam.warmupMs,
          },
        },
        clientRoundTripMs: {
          beforeAllWarehouses: beforeAll.selects,
          beforeVietnam: beforeVietnam.selects,
          afterAllWarehouses: afterAll.selects,
          afterVietnam: afterVietnam.selects,
        },
        historyRows: {
          allWarehouses: afterAll.history.length,
          vietnam: afterVietnam.history.length,
        },
      };
      console.log(JSON.stringify(summary, null, 2));
    } finally {
      await db.end().catch(() => undefined);
    }
  } finally {
    try { await admin.end(); } catch { /* already closed after CREATE DATABASE */ }
    spawnSync(path.join(PG_BIN, 'pg_ctl'), ['-D', dataDir, '-w', '-m', 'fast', 'stop'], { encoding: 'utf8' });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
