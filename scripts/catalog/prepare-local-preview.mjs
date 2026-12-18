import crypto from 'node:crypto';
import { catalogSqlForReplay } from './replay-catalog-sql.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REPO_ROOT, readArgs, openRun, newEvidence, writeJson, safeEnv, runCommand, assertLiveInstance,
} from './prepare.mjs';
import { syncCatalogSqlIncrements } from './catalog-sql-increments.mjs';

const LOCAL_SQL = [
  'db/catalog/009_local_display.sql',
  'db/catalog/010_local_display_security.sql',
  'db/catalog/011_local_display_read_rpc.sql',
  'db/catalog/012_local_display_table_rls.sql',
  'db/catalog/013_baseline_amounts_batch.sql',
  'db/catalog/015_product_source_sync.sql',
  'db/catalog/036_product_source_review_flow.sql',
  'db/catalog/037_product_source_interpretation.sql',
  'db/catalog/058_product_source_code_adoption.sql',
];

// 依赖 016-035 的表/函数的目录 SQL（先物流在途、再历史快照）。catalog-only 预览还没有这些表时跳过，
// 由 prepare-instance 在 016-035 之后按顺序安装；已含表的实例重跑预览会就地补齐，避免版本分叉。
// 顺序不能提前：038-040 的 DECLARE 直接引用 catalog.shipment_item，041 引用 inventory_batch。
const DEPENDENT_SQL = [
  {
    path: 'db/catalog/038_shipment_association_history.sql',
    requires: ['catalog.shipment_item', 'catalog.shipment_source_snapshot'],
  },
  {
    path: 'db/catalog/039_shipment_association_rule_preview.sql',
    requires: ['catalog.shipment_item'],
  },
  {
    path: 'db/catalog/040_shipment_association_rule_impact.sql',
    requires: ['catalog.shipment_item'],
  },
  {
    path: 'db/catalog/041_inventory_snapshot_reads.sql',
    requires: ['catalog.inventory_batch', 'catalog.inventory_batch_row'],
  },
  {
    // 操作记录只读汇合（042）：要读商品/库存/物流三类的历史行；表未就绪时由 prepare-instance 安装。
    path: 'db/catalog/042_operation_records.sql',
    requires: [
      'catalog.audit_event', 'catalog.item_revision', 'catalog.inventory_audit',
      'catalog.inventory_sku_mapping', 'catalog.shipment_item_association_revision',
      'catalog.shipment_item_manual_revision', 'catalog.shipment_grouping_review',
    ],
  },
  {
    // 权限设置 v1（043）：需要 016-042 的库存读模型、历史快照函数与 profiles；
    // 目录预览还没有这些对象时跳过，由 prepare-instance 在 042 之后按顺序安装。
    path: 'db/catalog/043_permissions_v1.sql',
    requires: [
      'public.profiles', 'catalog.inventory_warehouse', 'catalog.inventory_batch',
      'catalog.inventory_batch_row', 'catalog.inventory_sync_settings', 'catalog.inventory_scope',
    ],
    requiresFunctions: [
      'catalog.read_inventory_warehouse_states()',
      'catalog.read_inventory_warehouse_rows(text,text,text)',
      'catalog.read_inventory_product_summary(text,text,text,integer,integer)',
      'catalog.read_inventory_item(uuid,text,text,boolean)',
      'catalog.read_inventory_snapshot_batches(uuid,integer,integer)',
      'catalog.read_inventory_snapshot_rows(uuid,uuid,text,integer,integer)',
      'catalog.inventory_scope_payload(uuid)',
    ],
  },
  {
    // 权限设置 v1 首轮补修（044）：必须晚于 043；只替换函数/补策略，重复准备保留角色与仓库授权。
    path: 'db/catalog/044_permissions_v1_fixes.sql',
    requires: ['catalog.access_role', 'catalog.account_access', 'catalog.account_access_warehouse'],
    requiresFunctions: [
      'catalog.inventory_scope_payload(uuid)',
      'catalog.inventory_effective_rows(uuid,uuid[])',
      'catalog.read_inventory_item(uuid,text,text,boolean)',
    ],
  },
  {
    // 成员按授权物流市场查看物流在途（045）：必须晚于 043/044 与 026 的货票读取函数；
    // 目录预览还没有物流表时跳过，由 prepare-instance 在 026-044 之后按顺序安装。
    path: 'db/catalog/045_member_logistics_markets.sql',
    requires: [
      'catalog.access_role', 'catalog.account_access', 'catalog.account_access_warehouse',
      'catalog.shipment', 'catalog.shipment_item', 'catalog.shipment_source_snapshot',
      'public.profiles',
    ],
    requiresFunctions: [
      'catalog.require_admin()',
      'catalog.is_admin()',
      'catalog.read_shipment_list(text,text,text,uuid,boolean,integer,integer)',
      'catalog.read_shipment_detail(uuid)',
      'catalog.read_shipment_manual_index()',
      'catalog.read_shipment_manual_history(uuid)',
      'catalog.read_shipment_source_status()',
      'catalog.read_my_inventory_access()',
      'catalog.access_account_rows(text,uuid,text,integer,integer)',
      'catalog.read_access_account(uuid)',
    ],
  },
  {
    // 成员物流在途 v1 补修（046）：必须晚于 045/030；恢复冲突字段并修正账号审计取值。
    path: 'db/catalog/046_member_logistics_markets_fixes.sql',
    requires: ['catalog.access_role', 'catalog.account_access', 'catalog.account_access_market', 'catalog.shipment', 'catalog.shipment_item'],
    requiresFunctions: [
      'catalog.require_shipment_read()',
      'catalog.access_member_markets()',
      'catalog.shipment_manual_quantity_conflict(uuid)',
      'catalog.shipment_effective_status_class(uuid)',
      'catalog.read_shipment_manual_index()',
      'catalog.update_access_account(uuid,text,uuid,boolean,uuid[],text[])',
    ],
  },
  {
    // 成员经营总览 v1（047）：必须晚于 028/030/045/046；物流市场汇总允许成员读取，
    // 非管理员只返回授权市场。
    path: 'db/catalog/047_member_overview.sql',
    requires: ['catalog.account_access_market', 'catalog.shipment', 'catalog.shipment_item'],
    requiresFunctions: [
      'catalog.require_shipment_read()',
      'catalog.access_member_markets()',
      'catalog.read_shipment_market_summary(text)',
    ],
  },
  {
    // 历史快照两次对比（048）：只依赖库存批次表与权限读取守卫。
    path: 'db/catalog/048_inventory_snapshot_compare.sql',
    requires: ['catalog.inventory_batch', 'catalog.inventory_batch_row', 'catalog.access_role'],
    requiresFunctions: ['catalog.require_inventory_read()'],
  },
  {
    // 飞书成本价格 + 图片（049）：依赖商品主档、商品成本版本与物流货票表。
    path: 'db/catalog/049_item_prices_images.sql',
    requires: [
      'catalog.catalog_item', 'catalog.item_current', 'catalog.shipment',
      'catalog.shipment_item',
    ],
    requiresFunctions: ['catalog.require_shipment_read()'],
  },
  {
    // 权限设置 v2（050）：依赖 043/045/047 的角色、账号、市场与物流汇总函数。
    path: 'db/catalog/050_permissions_v2.sql',
    requires: [
      'catalog.access_role', 'catalog.account_access', 'catalog.account_access_market',
      'catalog.account_access_warehouse', 'catalog.shipment', 'catalog.shipment_item',
      'catalog.inventory_warehouse', 'catalog.inventory_batch',
    ],
    requiresFunctions: [
      'catalog.require_shipment_read()',
      'catalog.read_shipment_market_summary(text)',
    ],
  },
  {
    path: 'db/catalog/051_access_role_delete.sql',
    requires: ['catalog.access_role', 'catalog.account_access', 'catalog.inventory_audit'],
    requiresFunctions: ['catalog.read_access_operation_records(uuid,timestamptz,timestamptz,text,integer,integer)'],
  },
  {
    path: 'db/catalog/052_catalog_list_images.sql',
    requires: ['catalog.item_image_ref'],
    requiresFunctions: ['catalog.require_admin()'],
  },
  {
    path: 'db/catalog/053_inventory_web_login_status.sql',
    requires: ['catalog.inventory_source_account', 'catalog.inventory_audit'],
    requiresFunctions: [
      'catalog.require_admin()', 'catalog.inventory_bound_account_id()',
      'catalog.inventory_audit_write(uuid,text,text,jsonb)',
    ],
  },
  {
    path: 'db/catalog/055_catalog_image_thumbnails.sql',
    requires: ['catalog.catalog_item', 'catalog.item_image_ref', 'catalog.item_image'],
    requiresFunctions: ['catalog.require_admin()', 'catalog.save_item_image(uuid,text,text,bytea,text)'],
  },
  {
    path: 'db/catalog/056_access_preset_role_delete.sql',
    requires: ['catalog.access_role', 'catalog.account_access', 'catalog.inventory_audit'],
    requiresFunctions: ['catalog.delete_access_role(uuid)'],
  },
  {
    path: 'db/catalog/057_feishu_login_accounts.sql',
    requires: ['p0_02_auth.account', 'p0_02_auth.user', 'p0_02_meta.ice_auth_user_map', 'catalog.account_access'],
  },
  {
    // 商品详情历史上一手数量（059）：必须晚于 016 的 read_inventory_item。
    // 目录预览还没有库存函数时跳过；已安装旧函数时只替换历史查询。
    path: 'db/catalog/059_inventory_item_history_previous.sql',
    requires: [],
    requiresFunctions: ['catalog.read_inventory_item(uuid,text,text,boolean)'],
  },
  {
    path: 'db/catalog/060_role_menu_permissions.sql',
    requires: ['catalog.access_role', 'catalog.account_access_market', 'catalog.domestic_review_decision'],
    requiresFunctions: [
      'catalog.read_member_item_amounts()',
      'catalog.read_access_operation_records(uuid,timestamptz,timestamptz,text,integer,integer)',
      'catalog.save_access_role(uuid,text,text,boolean,boolean,boolean,boolean)',
    ],
  },
  {
    path: 'db/catalog/061_member_menu_reads.sql',
    requires: ['catalog.access_role'],
    requiresFunctions: ['catalog.require_menu_read(text)'],
  },
  {
    path: 'db/catalog/062_feishu_admin_preauthorizations.sql',
    requires: ['p0_02_auth.account', 'p0_02_meta.ice_auth_user_map'],
    requiresFunctions: ['p0_02_meta.provision_feishu_profile()'],
  },
  {
    path: 'db/catalog/063_inventory_sale_forecasts.sql',
    requires: ['catalog.inventory_run_row'],
    requiresFunctions: ['catalog.register_inventory_export(uuid,uuid,jsonb)', 'catalog.require_inventory_read()'],
  },
  {
    path: 'db/catalog/064_warehouse_row_forecasts.sql',
    requires: ['catalog.inventory_run_row'],
    requiresFunctions: ['catalog.read_inventory_sale_forecasts(uuid[])', 'catalog.read_inventory_warehouse_rows(text,text,text)'],
  },
  {
    path: 'db/catalog/065_shipment_duplicate_reviews.sql',
    requires: ['catalog.shipment', 'catalog.shipment_item'],
    requiresFunctions: ['catalog.shipment_effective_status_class(uuid)', 'catalog.shipment_worker_role_allowed()'],
  },
  {
    path: 'db/catalog/066_integration_calls.sql',
    requires: [],
    requiresFunctions: ['catalog.is_admin()'],
  },
  {
    path: 'db/catalog/067_inventory_item_optional_history.sql',
    requires: [],
    requiresFunctions: ['catalog.read_inventory_item(uuid,text,text,boolean)'],
  },
  {
    path: 'db/catalog/068_inventory_workspace_reads.sql',
    requires: [],
    requiresFunctions: ['catalog.read_inventory_warehouse_rows(text,text,text)', 'catalog.read_shipment_market_summary_v2(text)'],
  },
  {
    path: 'db/catalog/069_phone_auth_and_scm_roles.sql',
    requires: ['p0_02_auth.user', 'catalog.account_access_market'],
    requiresFunctions: ['catalog.access_role_json(catalog.access_role)', 'catalog.read_access_account(uuid)'],
  },
  {
    path: 'db/catalog/070_procurement_v1.sql',
    requires: ['catalog.catalog_item', 'catalog.account_access'],
    requiresFunctions: ['catalog.require_menu_read(text)', 'catalog.read_member_catalog_items(text,integer,uuid)'],
  },
  {
    path: 'db/catalog/071_domestic_jst_import_alerts.sql',
    requires: ['catalog.scm_purchase_order'],
    requiresFunctions: ['catalog.require_menu_read(text)', 'catalog.read_inventory_domestic_links()'],
  },
  {
    path: 'db/catalog/072_domestic_dispatch_v1.sql',
    requires: ['catalog.shipment_item'],
    requiresFunctions: ['catalog.read_shipment_market_summary_v2(text)', 'catalog.require_menu_read(text)'],
  },
  {
    path: 'db/catalog/073_bigseller_manual_excel_import.sql',
    requires: ['catalog.inventory_sync_run'],
    requiresFunctions: ['catalog.register_inventory_export(uuid,uuid,jsonb)',
      'catalog.publish_inventory_warehouse(uuid,uuid,jsonb,jsonb)'],
  },
  {
    path: 'db/catalog/074_domestic_dispatch_ticket.sql',
    requires: ['catalog.scm_dispatch_order'],
  },
  {
    path: 'db/catalog/075_domestic_dispatch_feedback.sql',
    requires: ['catalog.scm_dispatch_order', 'catalog.inventory_warehouse'],
    requiresFunctions: ['catalog.read_domestic_dispatch()', 'catalog.is_admin()'],
  },
  {
    path: 'db/catalog/076_domestic_dispatch_warehouse_choice.sql',
    requires: ['catalog.scm_dispatch_order', 'catalog.inventory_warehouse'],
    requiresFunctions: ['catalog.save_domestic_dispatch(text,uuid,jsonb)'],
  },
  {
    path: 'db/catalog/077_domestic_dispatch_waybill_and_options.sql',
    requires: ['catalog.scm_dispatch_order', 'catalog.shipment'],
    requiresFunctions: ['catalog.save_domestic_dispatch(text,uuid,jsonb)', 'catalog.dispatch_warehouse()'],
  },
  {
    path: 'db/catalog/078_domestic_dispatch_shipment_link.sql',
    requires: ['catalog.scm_dispatch_order'],
    requiresFunctions: ['catalog.require_admin()'],
  },
  {
    path: 'db/catalog/079_domestic_shipment_details.sql',
    requires: ['catalog.scm_dispatch_order', 'catalog.shipment'],
    requiresFunctions: ['catalog.require_admin()'],
  },
  {
    path: 'db/catalog/080_performance_v2_indexes_and_reads.sql',
    requires: [
      'catalog.scm_purchase_order', 'catalog.scm_domestic_snapshot_batch', 'catalog.scm_domestic_snapshot_row',
      'catalog.scm_domestic_inventory_alert', 'catalog.scm_dispatch_order', 'catalog.scm_dispatch_order_item',
      'catalog.scm_dispatch_attachment', 'catalog.scm_dispatch_revision', 'catalog.scm_dispatch_route',
    ],
    requiresFunctions: [
      'catalog.inventory_effective_rows(uuid,uuid[])', 'catalog.inventory_scope_payload(uuid)',
      'catalog.require_inventory_read()', 'catalog.require_scm_domestic_read()',
      'catalog.procurement_role(uuid)', 'catalog.dispatch_warehouse()',
      'catalog.save_domestic_shipment_details(uuid,jsonb)',
    ],
  },
  {
    path: 'db/catalog/081_inventory_excel_import_fixes.sql',
    requires: ['catalog.scm_domestic_snapshot_batch', 'catalog.inventory_warehouse'],
    requiresFunctions: [
      'catalog.import_scm_domestic_snapshot(text,text,jsonb)', 'catalog.read_bigseller_upload_target()',
    ],
  },
  { path: 'db/catalog/082_permissions_v3_core.sql', requires: ['catalog.access_role', 'catalog.scm_purchase_order'] },
  { path: 'db/catalog/083_permissions_v3_scm_and_factory.sql', requires: ['catalog.scm_domestic_warehouse', 'catalog.scm_dispatch_route_option'],
    requiresFunctions: ['catalog.read_procurement_orders_page(integer,integer,text)'] },
  { path: 'db/catalog/084_permissions_v3_delegated_writes.sql', requires: ['catalog.shipment', 'catalog.inventory_sku_mapping', 'catalog.access_role'],
    requiresFunctions: ['catalog.scm_procurement_scope()', 'catalog.save_shipment_item_association_with_mapping(uuid,uuid,integer,text,boolean)'] },
  { path: 'db/catalog/085_dispatch_v2_fields_hold_and_overseas_marks.sql', requires: ['catalog.scm_dispatch_order'],
    requiresFunctions: ['catalog.scm_dispatch_scope()'] },
  { path: 'db/catalog/086_dispatch_v2_outbound_clerk_and_admin_history.sql', requires: ['catalog.scm_dispatch_order'],
    requiresFunctions: ['catalog.read_overseas_warehouse_marks()'] },
  { path: 'db/catalog/087_procurement_v2_lock_receive_and_new_items.sql', requires: ['catalog.scm_purchase_order'], requiresFunctions: ['catalog.scm_procurement_order_in_scope(uuid)', 'catalog.update_scm_domestic_alert(uuid,uuid)'] },
  { path: 'db/catalog/088_admin_deletes_and_procurement_delete.sql', requires: ['catalog.scm_purchase_order', 'catalog.scm_purchase_receipt'], requiresFunctions: ['catalog.delete_access_account(uuid)'] },
];

async function applyCatalogSql(run) {
  const instance = JSON.parse(fs.readFileSync(path.join(run.instanceRoot, 'catalog-instance.json'), 'utf8'));
  const ownerUrl = `postgres://${instance.bootstrapUser}:${instance.bootstrapPassword}@${instance.host}:${instance.port}/${instance.dbName}`;
  const { default: pg } = await import('pg');
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  const applied = [];
  const skipped = [];
  try {
    for (const relative of LOCAL_SQL) {
      const file = path.join(REPO_ROOT, relative);
      const sql = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
      await owner.query(sql);
      await owner.query('RESET ROLE; RESET ALL');
      applied.push({ path: relative, sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') });
    }
    for (const entry of DEPENDENT_SQL) {
      const missing = [];
      for (const table of entry.requires) {
        const present = (await owner.query('SELECT to_regclass($1) IS NOT NULL AS present', [table])).rows[0]?.present === true;
        if (!present) missing.push(table);
      }
      for (const fn of entry.requiresFunctions ?? []) {
        const present = (await owner.query('SELECT to_regprocedure($1) IS NOT NULL AS present', [fn])).rows[0]?.present === true;
        if (!present) missing.push(fn);
      }
      if (missing.length > 0) {
        skipped.push({ path: entry.path, missing, reason: 'required tables/functions are created later by prepare-instance (016-042)' });
        continue;
      }
      if (entry.path === 'db/catalog/071_domestic_jst_import_alerts.sql') {
        // 071 defines the old integer return type and cannot be replayed after 081.
        const { rows: [domesticImport] } = await owner.query(
          `SELECT to_regprocedure('catalog.import_scm_domestic_snapshot(text,text,jsonb)') IN (SELECT oid FROM pg_proc WHERE prorettype = 'jsonb'::regtype) AS upgraded`,
        );
        if (domesticImport.upgraded) {
          skipped.push({ path: entry.path, reason: 'superseded by 081' });
          continue;
        }
      }
      const file = path.join(REPO_ROOT, entry.path);
      const sql = await catalogSqlForReplay(owner, entry.path, fs.readFileSync(file, 'utf8'));
      await owner.query(sql);
      await owner.query('RESET ROLE; RESET ALL');
      applied.push({ path: entry.path, sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') });
    }
  } finally {
    await owner.end();
  }
  return { applied, skipped };
}

export async function prepareLocalPreview(argv = process.argv.slice(2)) {
  const args = readArgs(argv);
  const evidenceDir = newEvidence(args.root, 'prepare-local-preview');
  runCommand(process.execPath, [path.join(REPO_ROOT, 'scripts/catalog/prepare.mjs'), '--run-id', args.runId], { env: safeEnv(), evidenceDir, name: 'catalog-base-prepare' });
  const run = openRun(args);
  const sqlResult = await applyCatalogSql(run);
  const applied = sqlResult.applied;
  const instance = JSON.parse(fs.readFileSync(path.join(run.instanceRoot, 'catalog-instance.json'), 'utf8'));
  const ownerUrl = `postgres://${instance.bootstrapUser}:${instance.bootstrapPassword}@${instance.host}:${instance.port}/${instance.dbName}`;
  const { default: pg } = await import('pg');
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    /* 走真实增量链：manifest 命中仍核 DB；缺 014 时实际执行 014，不再 recordOnly 虚报。 */
    await syncCatalogSqlIncrements(owner, run.instanceRoot);
  } finally {
    await owner.end();
  }
  writeJson(path.join(evidenceDir, 'local-display-sql.json'), {
    applied: sqlResult.applied,
    skipped: sqlResult.skipped,
    runId: args.runId,
  });
  const env = safeEnv({
    ...run.env,
    CATALOG_RUN_ROOT: run.root,
    CATALOG_SOURCE_ROOT: REPO_ROOT,
    CATALOG_EVIDENCE_ROOT: path.join(run.root, 'private-evidence'),
  });
  runCommand(process.execPath, [path.join(REPO_ROOT, 'node_modules/vitest/vitest.mjs'), 'run', '--config', 'vitest.config.catalog.mts', 'tests/catalog/local-preview-seed.postgres.test.ts'], { env, evidenceDir, name: 'local-preview-seed' });
  const marker = { ...JSON.parse(fs.readFileSync(path.join(run.instanceRoot, 'catalog-instance.json'), 'utf8')), label: 'catalog-local-preview-v1', previewReady: true, seededAt: new Date().toISOString() };
  fs.writeFileSync(path.join(run.instanceRoot, 'catalog-instance.json'), `${JSON.stringify(marker, null, 2)}\n`);
  writeJson(path.join(run.root, 'local-preview-manifest.json'), { runId: args.runId, host: marker.host, port: marker.port, database: marker.dbName, applied, login: { email: 'admin@catalog.test', note: '密码写入 instance/login.local-preview.txt（不入库）' } });
  fs.writeFileSync(path.join(run.instanceRoot, 'login.local-preview.txt'), 'admin@catalog.test / CatalogAdmin123!\n', 'utf8');
  await assertLiveInstance(run);
  console.log(`catalog local preview ready: ${args.runId} @ ${marker.host}:${marker.port}`);
  return run;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareLocalPreview().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
