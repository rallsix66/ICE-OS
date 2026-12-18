/**
 * CI database check: install the current P0-02 + catalog surface into an empty
 * PostgreSQL 17 database, then verify the real app role can read, save through
 * an existing business RPC, read operation and integration call records, and
 * is denied unauthorized writes. The catalog list follows prepare-instance
 * through 084, including 043-064, because 067 and 068 patch functions those
 * increments install.
 *
 * This is intentionally a temporary-database entry point. It does not use
 * .local, initdb.exe, pg_dump.exe, instance markers, or live business data.
 * The target must be empty: no objects in public and no user/ICE schemas.
 * Set CI=true (GitHub Actions) or CI_DATABASE_RESET=1 explicitly for a locally
 * created scratch database; the script never drops or truncates existing objects.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { betterAuth } from 'better-auth';
import { getMigrations } from 'better-auth/db/migration';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

const ADMIN_ID = '11111111-1111-4111-8111-111111111101';
const OPERATOR_ID = '22222222-2222-4222-8222-222222222202';
const REQUEST_ID = '33333333-3333-4333-8333-333333333303';
const ITEM_ID = '44444444-4444-4444-8444-444444444404';
const RELEASE_ID = '55555555-5555-4555-8555-555555555505';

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
  'db/catalog/022_inventory_dual_view.sql',
  'db/catalog/023_inventory_domestic.sql',
  'db/catalog/024_binding_inline_edit.sql',
  'db/catalog/025_domestic_review.sql',
  'db/catalog/026_shipment_in_transit.sql',
  'db/catalog/027_shipment_auto_reader.sql',
  'db/catalog/028_shipment_market_summary.sql',
  'db/catalog/029_shipment_in_transit_correction.sql',
  'db/catalog/030_shipment_in_transit_status_conflict.sql',
  'db/catalog/031_product_shipment_transit.sql',
  'db/catalog/032_product_transit_item_rows.sql',
  'db/catalog/033_shipment_grouping_review.sql',
  'db/catalog/034_shipment_grouping_carryover.sql',
  'db/catalog/035_shipment_grouping_raw.sql',
  'db/catalog/038_shipment_association_history.sql',
  'db/catalog/039_shipment_association_rule_preview.sql',
  'db/catalog/040_shipment_association_rule_impact.sql',
  'db/catalog/041_inventory_snapshot_reads.sql',
  'db/catalog/042_operation_records.sql',
  'db/catalog/043_permissions_v1.sql',
  'db/catalog/044_permissions_v1_fixes.sql',
  'db/catalog/045_member_logistics_markets.sql',
  'db/catalog/046_member_logistics_markets_fixes.sql',
  'db/catalog/047_member_overview.sql',
  'db/catalog/048_inventory_snapshot_compare.sql',
  'db/catalog/049_item_prices_images.sql',
  'db/catalog/050_permissions_v2.sql',
  'db/catalog/051_access_role_delete.sql',
  'db/catalog/052_catalog_list_images.sql',
  'db/catalog/053_inventory_web_login_status.sql',
  'db/catalog/055_catalog_image_thumbnails.sql',
  'db/catalog/056_access_preset_role_delete.sql',
  'db/catalog/057_feishu_login_accounts.sql',
  'db/catalog/058_product_source_code_adoption.sql',
  'db/catalog/059_inventory_item_history_previous.sql',
  'db/catalog/060_role_menu_permissions.sql',
  'db/catalog/061_member_menu_reads.sql',
  'db/catalog/062_feishu_admin_preauthorizations.sql',
  'db/catalog/063_inventory_sale_forecasts.sql',
  'db/catalog/064_warehouse_row_forecasts.sql',
  'db/catalog/065_shipment_duplicate_reviews.sql',
  'db/catalog/066_integration_calls.sql',
  'db/catalog/067_inventory_item_optional_history.sql',
  'db/catalog/068_inventory_workspace_reads.sql',
  'db/catalog/069_phone_auth_and_scm_roles.sql',
  'db/catalog/070_procurement_v1.sql',
  'db/catalog/071_domestic_jst_import_alerts.sql',
  'db/catalog/072_domestic_dispatch_v1.sql',
  'db/catalog/073_bigseller_manual_excel_import.sql',
  'db/catalog/074_domestic_dispatch_ticket.sql',
  'db/catalog/075_domestic_dispatch_feedback.sql',
  'db/catalog/076_domestic_dispatch_warehouse_choice.sql',
  'db/catalog/077_domestic_dispatch_waybill_and_options.sql',
  'db/catalog/078_domestic_dispatch_shipment_link.sql',
  'db/catalog/079_domestic_shipment_details.sql',
  'db/catalog/080_performance_v2_indexes_and_reads.sql',
  'db/catalog/081_inventory_excel_import_fixes.sql',
  'db/catalog/082_permissions_v3_core.sql',
  'db/catalog/083_permissions_v3_scm_and_factory.sql',
  'db/catalog/084_permissions_v3_delegated_writes.sql',
  'db/catalog/085_dispatch_v2_fields_hold_and_overseas_marks.sql',
  'db/catalog/086_dispatch_v2_outbound_clerk_and_admin_history.sql',
  'db/catalog/087_procurement_v2_lock_receive_and_new_items.sql',
  'db/catalog/088_admin_deletes_and_procurement_delete.sql',
];

async function applyBetterAuthSchema() {
  const pool = new pg.Pool({
    connectionString: `${connectionString()}?options=${encodeURIComponent('-c search_path=p0_02_auth')}`,
  });
  try {
    const auth = betterAuth({
      appName: 'iceos-ci-database',
      baseURL: 'http://127.0.0.1:3000',
      basePath: '/api/auth',
      secret: 'ci-database-check-secret-32chars-min',
      database: pool,
      emailAndPassword: { enabled: true, disableSignUp: true },
      // The client checks for tables before runMigrations creates them.
      logger: { disabled: true },
    });
    await (await getMigrations(auth.options)).runMigrations();
  } finally {
    await pool.end();
  }
}

async function requireProcedure(client, signature) {
  const present = (await client.query('SELECT to_regprocedure($1) IS NOT NULL AS present', [signature])).rows[0].present;
  if (!present) throw new Error(`CI_DATABASE_FUNCTION_MISSING:${signature}`);
}

async function requireRelation(client, name) {
  const present = (await client.query('SELECT to_regclass($1) IS NOT NULL AS present', [name])).rows[0].present;
  if (!present) throw new Error(`CI_DATABASE_RELATION_MISSING:${name}`);
}

async function requireFunctionBody(client, signature, marker) {
  await requireProcedure(client, signature);
  const definition = (await client.query('SELECT pg_get_functiondef($1::regprocedure) AS definition', [signature])).rows[0].definition;
  if (!String(definition).includes(marker)) throw new Error(`CI_DATABASE_FUNCTION_BODY_MISSING:${signature}:${marker}`);
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`CI_DATABASE_ENV_MISSING:${name}`);
  return value;
}

function connectionString() {
  return process.env.CI_DATABASE_URL || `postgres://${encodeURIComponent(requireEnv('PGUSER'))}:${encodeURIComponent(requireEnv('PGPASSWORD'))}@${requireEnv('PGHOST')}:${requireEnv('PGPORT')}/${requireEnv('PGDATABASE')}`;
}

async function applyFile(client, relative) {
  const file = path.join(REPO_ROOT, relative);
  if (!fs.existsSync(file)) throw new Error(`CI_DATABASE_SQL_MISSING:${relative}`);
  const sql = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  try {
    await client.query(sql);
    await client.query('RESET ROLE; RESET ALL');
  } catch (error) {
    error.message = `${relative}: ${error.message}`;
    throw error;
  }
  return { relative, sha256: crypto.createHash('sha256').update(sql).digest('hex') };
}

async function setIdentity(client, profileId) {
  await client.query("SELECT set_config('request.jwt.claim.sub',$1,true)", [profileId]);
}

async function expectSqlError(client, sql, params, allowedCodes, label) {
  await client.query('SAVEPOINT ci_expect');
  try {
    await client.query(sql, params);
    throw new Error(`CI_DATABASE_EXPECTED_ERROR:${label}`);
  } catch (error) {
    if (error.message.startsWith('CI_DATABASE_EXPECTED_ERROR')) throw error;
    if (!allowedCodes.includes(error.code)) {
      error.message = `${label}: expected ${allowedCodes.join('/')}, got ${error.code}: ${error.message}`;
      throw error;
    }
    await client.query('ROLLBACK TO SAVEPOINT ci_expect');
    return { code: error.code, message: error.message };
  }
}

async function main() {
  const isCi = process.env.CI === 'true';
  if (!isCi && process.env.CI_DATABASE_RESET !== '1') {
    throw new Error('CI_DATABASE_RESET_NOT_AUTHORIZED: set CI=true or CI_DATABASE_RESET=1 for an empty scratch database');
  }

  const admin = new pg.Client({ connectionString: connectionString() });
  await admin.connect();
  const applied = [];
  try {
    const identity = (await admin.query('SELECT current_database() AS db, current_user AS usr, rolsuper FROM pg_roles WHERE rolname=current_user')).rows[0];
    if (!identity?.rolsuper) throw new Error(`CI_DATABASE_ADMIN_NOT_SUPERUSER:${identity?.usr ?? 'unknown'}`);

    const occupied = (await admin.query(`SELECT
      EXISTS(SELECT 1 FROM pg_namespace WHERE nspname IN ('catalog','catalog_private','p0_02_meta','p0_02_auth')) AS ice_schema,
      EXISTS(SELECT 1 FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%' AND nspname NOT IN ('public','information_schema')) AS other_user_schema,
      EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public') AS public_relation,
      EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public') AS public_routine,
      EXISTS(SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public') AS public_type`)).rows[0];
    if (occupied.ice_schema || occupied.other_user_schema || occupied.public_relation || occupied.public_routine || occupied.public_type) {
      throw new Error(`CI_DATABASE_NOT_EMPTY:${identity.db}`);
    }

    // A fresh database already has the default empty public schema; install
    // into it without dropping or replacing it (or any pre-existing object).
    for (const relative of BASE_SQL) applied.push(await applyFile(admin, relative));
    await admin.query('ALTER SCHEMA public OWNER TO ice_p0_02_owner');
    await admin.query(`INSERT INTO p0_02_meta.platform_instance(run_id,label) VALUES('ci-database-check','ci')`);
    // 043–062 read Better Auth's p0_02_auth.user/account. Instance prepare installs
    // that schema before the catalog increments; the check does the same.
    applied.push(await applyFile(admin, 'db/p0-02/003_auth_schema_grants.sql'));
    await applyBetterAuthSchema();

    // Two synthetic identities: one admin (allowed) and one operator (denied).
    await admin.query(`INSERT INTO auth.users(id,email) VALUES ($1,'ci-admin@example.invalid'),($2,'ci-operator@example.invalid')`, [ADMIN_ID, OPERATOR_ID]);
    await admin.query(`INSERT INTO public.profiles(id,display_name,role_id,is_active)
      SELECT $1,'CI Admin',r.id,true FROM public.role r WHERE r.name='admin'`, [ADMIN_ID]);
    await admin.query(`INSERT INTO public.profiles(id,display_name,role_id,is_active)
      SELECT $1,'CI Operator',r.id,true FROM public.role r WHERE r.name='operator'`, [OPERATOR_ID]);

    for (const relative of CATALOG_SQL) applied.push(await applyFile(admin, relative));
    await requireRelation(admin, 'catalog.integration_call');
    await requireFunctionBody(admin, 'catalog.read_inventory_item(uuid,text,text,boolean)', 'catalog.skip_inventory_item_history');
    await requireFunctionBody(
      admin,
      'catalog.read_inventory_warehouse_rows_page(text,text,text,integer,integer)',
      'forecastDailySales',
    );
    await requireProcedure(admin, 'catalog.read_shipment_market_summary_v2(text)');
    await requireFunctionBody(admin, 'catalog.read_shipment_market_summary_v2(text,uuid[])', 'p_products');

    // Synthetic, local-only fixtures for the existing RPC + operation query.
    await admin.query(`INSERT INTO catalog.baseline_release
      (id,release_key,bundle_sha256,effective_csv_sha256,parser_version,adoption_sha256,manifest,published,published_at)
      VALUES ($1,'ci-baseline',$2,$3,'ci-database-check',$4,'{}'::jsonb,true,now())`,
      [RELEASE_ID, 'a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)]);
    await admin.query(`INSERT INTO catalog.catalog_item(id,first_release_id,new_product_confirmed)
      VALUES ($1,$2,false)`, [ITEM_ID, RELEASE_ID]);
    await admin.query(`INSERT INTO catalog.item_revision
      (item_id,revision,previous_revision,name_cn,fields,evidence_ref,reason,actor_id)
      VALUES ($1,1,NULL,'CI Synthetic Item','{}'::jsonb,'ci:synthetic','ci synthetic baseline',$2)`, [ITEM_ID, ADMIN_ID]);
    await admin.query(`INSERT INTO catalog.item_current(item_id,revision,financial_revision) VALUES ($1,1,NULL)`, [ITEM_ID]);

    const app = new pg.Client({ connectionString: connectionString() });
    await app.connect();
    try {
      await app.query('BEGIN');
      await app.query('SET LOCAL ROLE ice_p0_02_app_runner');
      await setIdentity(app, ADMIN_ID);

      const readable = (await app.query('SELECT id FROM catalog.catalog_item WHERE id=$1', [ITEM_ID])).rows;
      if (readable.length !== 1) throw new Error('CI_DATABASE_APP_READ_FAILED');

      const intent = crypto.createHash('sha256').update('ci-database-check:assign_initial_code').digest('hex');
      const saved = (await app.query(
        'SELECT catalog.assign_initial_code($1,$2,$3,$4,$5,$6,$7) AS r',
        [REQUEST_ID, intent, ITEM_ID, 1, 'CI-0001', 'ci synthetic initial code', 'ci:synthetic'],
      )).rows[0].r;
      if (saved?.iceCode !== 'CI-0001' || saved?.revision !== 2) {
        throw new Error(`CI_DATABASE_RPC_RESULT_INVALID:${JSON.stringify(saved)}`);
      }

      const operations = (await app.query(
        "SELECT catalog.read_operation_records('catalog',NULL,NULL,NULL,'CI-0001',50,0) AS r",
      )).rows[0].r;
      const serialized = JSON.stringify(operations);
      if (!operations || operations.total < 1 || !serialized.includes('CI-0001') || !serialized.includes('assign_initial_code')) {
        throw new Error(`CI_DATABASE_OPERATIONS_READ_FAILED:${serialized.slice(0, 400)}`);
      }

      const insertCall = `INSERT INTO catalog.integration_call
        (id,protocol,source,ice_code,page,http_status,matched,returned,duration_ms)
        VALUES ($1,$2,$3,'CI-0001',1,200,1,1,0)`;
      const managementCallId = crypto.randomUUID();
      const externalCallId = crypto.randomUUID();
      await app.query(insertCall, [managementCallId, 'rest', 'management']);

      await setIdentity(app, OPERATOR_ID);
      await app.query(insertCall, [externalCallId, 'mcp', 'external']);
      const memberCalls = await app.query('SELECT id FROM catalog.integration_call');
      if (memberCalls.rowCount !== 0) throw new Error('CI_DATABASE_MEMBER_CALL_READ_ALLOWED');
      const memberManagementCall = await expectSqlError(
        app, insertCall, [crypto.randomUUID(), 'rest', 'management'], ['42501'],
        'CI_DATABASE_MEMBER_MANAGEMENT_CALL',
      );
      await setIdentity(app, '');
      const anonymousExternalCall = await expectSqlError(
        app, insertCall, [crypto.randomUUID(), 'rest', 'external'], ['42501'],
        'CI_DATABASE_ANONYMOUS_EXTERNAL_CALL',
      );
      await setIdentity(app, OPERATOR_ID);
      const denied = await expectSqlError(
        app,
        "SELECT catalog.read_operation_records('all',NULL,NULL,NULL,NULL,50,0)",
        [],
        ['42501'],
        'CI_DATABASE_UNAUTHORIZED_IDENTITY',
      );
      await setIdentity(app, ADMIN_ID);
      const calls = (await app.query(
        'SELECT id,protocol,source FROM catalog.integration_call WHERE id IN ($1,$2)',
        [managementCallId, externalCallId],
      )).rows;
      if (calls.length !== 2 ||
          !calls.some((row) => row.id === managementCallId && row.protocol === 'rest' && row.source === 'management') ||
          !calls.some((row) => row.id === externalCallId && row.protocol === 'mcp' && row.source === 'external')) {
        throw new Error('CI_DATABASE_ADMIN_CALL_READ_FAILED');
      }

      // A read-only transaction must refuse business writes even for the app role.
      await app.query('COMMIT');
      await app.query('BEGIN READ ONLY');
      await app.query('SET LOCAL ROLE ice_p0_02_app_runner');
      await setIdentity(app, ADMIN_ID);
      // A read-only transaction must fail with 25006 specifically. 42501 would
      // only prove that the app role lacks INSERT, so it cannot satisfy this check.
      const writeDenied = await expectSqlError(
        app,
        `INSERT INTO catalog.audit_event(request_id,intent_sha256,actor_id,action,result)
         VALUES ($1,$2,$3,'ci_forbidden_write','{}'::jsonb)`,
        [crypto.randomUUID(), '0'.repeat(64), ADMIN_ID],
        ['25006'],
        'CI_DATABASE_READ_ONLY_WRITE',
      );
      await app.query('ROLLBACK');

      const catalogTables = Number((await admin.query(`SELECT count(*) FROM information_schema.tables WHERE table_schema IN ('catalog','catalog_private')`)).rows[0].count);
      const catalogFunctions = Number((await admin.query(`SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('catalog','catalog_private')`)).rows[0].count);
      const operationFunction = (await admin.query(`SELECT to_regprocedure('catalog.read_operation_records(text,uuid,timestamp with time zone,timestamp with time zone,text,integer,integer)') IS NOT NULL AS present`)).rows[0].present;
      if (!operationFunction) throw new Error('CI_DATABASE_OPERATION_FUNCTION_MISSING');

      await admin.query(`INSERT INTO catalog_private.item_financial_revision VALUES
        ($1,1,'{"cost":{"state":"observed","meaning":"value","raw":"12.50"}}')`, [ITEM_ID]);
      await admin.query('UPDATE catalog.item_current SET financial_revision=1 WHERE item_id=$1', [ITEM_ID]);
      await admin.query(`INSERT INTO catalog.account_access(profile_id,access_role_id,created_by,updated_by)
        SELECT $1,id,$2,$2 FROM catalog.access_role WHERE preset_key='buyer'
        ON CONFLICT (profile_id) DO UPDATE SET access_role_id=EXCLUDED.access_role_id`, [OPERATOR_ID, ADMIN_ID]);
      await admin.query(`UPDATE catalog.access_role SET permissions=permissions || ARRAY['procurement.create']
        WHERE preset_key='buyer' AND NOT ('procurement.create'=ANY(permissions))`);
      await app.query('BEGIN');
      await app.query('SET LOCAL ROLE ice_p0_02_app_runner');
      await setIdentity(app, ADMIN_ID);
      const sqlValue = async (sql, values = []) => (await app.query(sql, values)).rows[0].result;
      const oldProduct = (await sqlValue("SELECT catalog.search_procurement_products('CI-0001') AS result"))[0];
      if (oldProduct.defaultUnitPrice !== 12.5) throw new Error('CI_PROCUREMENT_DEFAULT_PRICE');

      await setIdentity(app, OPERATOR_ID);
      const buyerProduct = (await sqlValue("SELECT catalog.search_procurement_products('CI-0001') AS result"))[0];
      if ('defaultUnitPrice' in buyerProduct) throw new Error('CI_PROCUREMENT_PRODUCT_PRICE_LEAK');
      const newProduct = await sqlValue("SELECT catalog.create_procurement_new_product('CI New Product',NULL,'Box','CI Factory') AS result");
      await app.query("SELECT catalog.create_procurement_orders($1,'CI-PO',ARRAY[$2::uuid,$3::uuid],ARRAY[4,4],'pending',NULL)",
        [OPERATOR_ID, newProduct.itemId, ITEM_ID]);
      const procurementPage = () => sqlValue('SELECT catalog.read_procurement_orders_page() AS result');
      const buyerPage = await procurementPage();
      const order = buyerPage.activeOrders.find((entry) => entry.nameCn === 'CI New Product');
      if (!order || order.iceCode !== null || 'unitPrice' in order || buyerPage.capabilities.isAdmin) {
        throw new Error('CI_PROCUREMENT_PENDING_OR_PRICE_LEAK');
      }
      await app.query("SELECT catalog.assign_procurement_product_code($1,'CI-NEW')", [order.id]);
      await expectSqlError(app, "SELECT catalog.assign_procurement_product_code($1,'CI-OVERWRITE')", [order.id], ['22023'], 'CI_PROCUREMENT_CODE_IMMUTABLE');
      await app.query("SELECT catalog.set_procurement_expected_date($1,'2027-01-15')", [order.id]);
      await expectSqlError(app, "SELECT catalog.set_procurement_expected_date($1,'2027-01-16','forbidden')", [order.id], ['22023'], 'CI_PROCUREMENT_DATE_LOCK');
      await expectSqlError(app, "SELECT catalog.close_procurement_order($1,true,'forbidden')", [order.id], ['42501'], 'CI_PROCUREMENT_ADMIN_CLOSE');
      await app.query("SELECT catalog.set_procurement_progress_note($1,'Production update')", [order.id]);
      await app.query("SELECT catalog.record_procurement_receipt($1,2,'First receipt')", [order.id]);

      await setIdentity(app, ADMIN_ID);
      let page = await procurementPage();
      const current = page.activeOrders.find((entry) => entry.id === order.id);
      if (!page.capabilities.isAdmin || current.unitPrice !== null ||
          page.activeOrders.find((entry) => entry.iceCode === 'CI-0001').unitPrice !== 12.5 ||
          !current.expectedDateLocked || current.iceCode !== 'CI-NEW' ||
          current.progressNote !== 'Production update' || current.receivedQty !== 2) {
        throw new Error('CI_PROCUREMENT_ACCEPT_OR_PARTIAL_RECEIPT');
      }
      const batchId = crypto.randomUUID();
      const alertId = crypto.randomUUID();
      await app.query('RESET ROLE');
      await app.query("INSERT INTO catalog.scm_domestic_snapshot_batch(id,file_name,file_sha256,created_by) VALUES ($1,'CI',$2,$3)",
        [batchId, 'd'.repeat(64), ADMIN_ID]);
      await app.query("INSERT INTO catalog.scm_domestic_snapshot_row(batch_id,product_item_id,sku,ice_code,source_row) VALUES ($1,$2,'CI-NEW','CI-NEW',1)",
        [batchId, newProduct.itemId]);
      await app.query('INSERT INTO catalog.scm_domestic_inventory_alert(id,batch_id,product_item_id,prev_on_hand,curr_on_hand,delta) VALUES ($1,$2,$3,0,3,3)',
        [alertId, batchId, newProduct.itemId]);
      await app.query('SET LOCAL ROLE ice_p0_02_app_runner');
      await app.query("SELECT catalog.set_procurement_expected_date($1,'2027-01-16','Factory change')", [order.id]);
      await app.query('SELECT catalog.update_scm_domestic_alert($1,$2)', [alertId, order.id]);
      page = await procurementPage();
      const completed = page.doneOrders.find((entry) => entry.id === order.id);
      if (!completed || completed.receivedQty !== 4 || completed.receipts.length !== 2 ||
          !completed.logs.some((log) => log.action === 'admin_change_date' && log.detail.reason === 'Factory change')) {
        throw new Error('CI_PROCUREMENT_RECONCILIATION_OR_AUDIT');
      }
      await app.query("SELECT catalog.record_procurement_receipt($1,-1,'Count correction')", [order.id]);
      await app.query("SELECT catalog.close_procurement_order($1,true,'Short shipment')", [order.id]);
      page = await procurementPage();
      if (!page.doneOrders.find((entry) => entry.id === order.id)?.closedManually) throw new Error('CI_PROCUREMENT_MANUAL_CLOSE');
      await app.query("SELECT catalog.close_procurement_order($1,false,'Factory will replenish')", [order.id]);
      page = await procurementPage();
      if (page.activeOrders.find((entry) => entry.id === order.id)?.receivedQty !== 3) throw new Error('CI_PROCUREMENT_REOPEN');
      await setIdentity(app, OPERATOR_ID);
      await expectSqlError(app, 'SELECT catalog.delete_procurement_order($1)', [order.id], ['42501'], 'CI_PROCUREMENT_DELETE_FORBIDDEN');
      await setIdentity(app, ADMIN_ID);
      await app.query('SELECT catalog.delete_procurement_order($1)', [order.id]);
      page = await procurementPage();
      if (page.activeOrders.some((entry) => entry.id === order.id) || page.doneOrders.some((entry) => entry.id === order.id)) {
        throw new Error('CI_PROCUREMENT_DELETE_FAILED');
      }
      const alertsAfterDelete = await sqlValue('SELECT catalog.read_scm_domestic_alerts() AS result');
      const remainingAlert = alertsAfterDelete.find((entry) => entry.id === alertId);
      if (!remainingAlert || !remainingAlert.isRead || remainingAlert.reconciled) {
        throw new Error('CI_PROCUREMENT_DELETE_ALERT_STATE');
      }
      await expectSqlError(app, 'SELECT catalog.delete_access_account($1)', [ADMIN_ID], ['42501'], 'CI_ADMIN_DELETE_SELF');
      const extraAdminId = crypto.randomUUID();
      await app.query('RESET ROLE');
      await app.query("INSERT INTO auth.users(id,email) VALUES ($1,'ci-extra-admin@example.test')", [extraAdminId]);
      await app.query("INSERT INTO public.profiles(id,display_name,role_id,is_active) SELECT $1,'Extra Admin',r.id,true FROM public.role r WHERE r.name='admin'", [extraAdminId]);
      await app.query('SET LOCAL ROLE ice_p0_02_app_runner');
      await setIdentity(app, ADMIN_ID);
      await app.query('SELECT catalog.delete_access_account($1)', [extraAdminId]);
      await app.query('ROLLBACK');
      console.log(JSON.stringify({
        ok: true,
        database: identity.db,
        sqlFiles: applied.length,
        catalogTables,
        catalogFunctions,
        checks: {
          appRead: readable.length,
          rpcSaved: saved,
          operationsTotal: operations.total,
          integrationCalls: {
            adminRows: calls.length,
            memberRows: memberCalls.rowCount,
            memberManagementDenied: memberManagementCall.code,
            anonymousExternalDenied: anonymousExternalCall.code,
          },
          workspaceReads: {
            optionalHistory: true,
            warehouseRowsPage: true,
            shipmentSummaryProducts: true,
          },
          procurementV2: true,
          unauthorizedIdentity: denied.code,
          readOnlyWrite: writeDenied.code,
        },
      }, null, 2));
    } finally {
      await app.end().catch(() => {});
    }
  } finally {
    await admin.end().catch(() => {});
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
