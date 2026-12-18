/**
 * Prepare the isolated instance for the inventory-sync repair round v4 (R1-R4).
 *
 * Steps:
 *   1. catalog isolated instance (p0-02 base + catalog 001/002 + local display 009-015 + 126 items)
 *      via prepare-local-preview.mjs (only when the instance is missing);
 *   2. schema handshake:
 *        - no 016 tables            -> apply 016 structure, then 018 v3 + 019 v4 + 020 v4-final + 021 v6;
 *        - old 016 without state    -> apply 017 v2 upgrade, then 018 v3 + 019 v4 + 020 + 021;
 *        - state version < 2        -> apply 017 v2 upgrade, then 018 v3 + 019 v4 + 020 + 021;
 *        - state version < 3        -> apply 018 v3 + 019 v4 + 020 + 021 (idempotent);
 *        - always re-apply the idempotent 019 v4 / 020 v4-final / 021 v6 increments and the functions
 *          file (CREATE OR REPLACE) so the database code can never silently lag behind db/catalog/*.sql;
 *        - record schema version 6 + the applied v6 structure and functions sha256;
 *   3. seed: account, 8 warehouses (7 confirmed + 1 excluded, markets based on explicit
 *      warehouse-name tokens or confirmed warehouse assignments), scope v1, settings disabled/60,
 *      and the historical BS sample decisions
 *      **as candidates only** (never confirmed);
 *   4. marker: package inventory-sync-v1, repair repair-v4, testWritable/validationInstance true,
 *      runId and database identity written to both instance and run-root markers so the F5.4 guard can
 *      prove a writable test target before any DB connection.
 *
 * Only writes inside the new run root; never touches 3011/3021/3022/3031/50499/59532/3033/53442.
 */
import crypto from 'node:crypto';
import { catalogSqlForReplay } from '../catalog/replay-catalog-sql.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, readArgs, openRun, safeEnv, writeJson } from '../catalog/prepare.mjs';
import { freezeWorkerSource } from './freeze-worker-source.mjs';

const DEFAULT_WEB_PORT = 3031;
const SCHEMA_VERSION = 6;
const V3_UPGRADE_FILE = 'db/catalog/018_inventory_sync_repair_v3.sql';
const V4_UPGRADE_FILE = 'db/catalog/019_inventory_sync_repair_v4.sql';
const V4_FINAL_UPGRADE_FILE = 'db/catalog/020_inventory_sync_repair_v4_final.sql';
const V6_UPGRADE_FILE = 'db/catalog/021_inventory_live_intake.sql';
const LEGACY_016_SHA256 = '7f12c313b68dedd4bb5ee727bbc772508ff5670e285ba469eb8d63286b08400e';

// The original task's user-confirmed decision: exclude the account's self-declared abandoned warehouse.
// Use confirmed warehouse assignments and explicit country or market tokens as evidence.
const BIGSELLER_WAREHOUSES = [
  {
    externalId: '56673', name: 'DEE-龙仔厝（ICE专属）', status: 'confirmed', market: 'TH',
    marketEvidence: {
      source: 'user_confirmation',
      method: 'confirmed_warehouse_assignment',
      reference: 'P5-SY8D',
      confirmedOn: '2026-12-03',
    },
  },
  { externalId: '52074', name: 'DEE泰国海外仓(曼谷仓）', status: 'confirmed', market: 'TH', token: '泰国' },
  { externalId: '54409', name: 'PH-彩妆日均万单简简单单仓', status: 'confirmed', market: 'PH', token: 'PH' },
  { externalId: '53252', name: '印尼-DEE仓库', status: 'confirmed', market: 'ID', token: '印尼' },
  { externalId: '54886', name: '喜运达MY仓', status: 'confirmed', market: 'MY', token: 'MY' },
  { externalId: '48787', name: '昕兰PH自建仓(弃用）', status: 'excluded', market: 'PH', token: 'PH' },
  { externalId: '56519', name: '菲律宾-新创启辰自建仓', status: 'confirmed', market: 'PH', token: '菲律宾' },
  { externalId: '50455', name: '越南青林湾仓库', status: 'confirmed', market: 'VN', token: '越南' },
];

const ACCOUNT = {
  accountKey: 'bigseller-primary',
  accountLabel: 'laiguoyong@KNZX019402',
  externalAccountCode: 'KNZX019402',
};

const PRIOR_RUN_ID = 'run-20261025T175500Z-f7a8b9c0';
const EVIDENCE_ROOT = path.join(REPO_ROOT, '.local', 'inventory-sync-repair-20261026');

function runNode(script, args, env) {
  const result = spawnSync(process.execPath, [path.join(REPO_ROOT, script), ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) throw new Error(`INVENTORY_PREPARE_STEP_FAILED:${script}:${result.status}`);
}

function hashFile(relative) {
  return crypto.createHash('sha256').update(fs.readFileSync(path.join(REPO_ROOT, relative))).digest('hex');
}

async function applySql(owner, relative) {
  const sql = await catalogSqlForReplay(owner, relative, fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8'));
  await owner.query(sql);
  await owner.query('RESET ROLE; RESET ALL');
  return { path: relative, sha256: hashFile(relative) };
}

async function readSchemaState(owner) {
  const present = (await owner.query(
    `SELECT to_regclass('catalog.inventory_schema_state') IS NOT NULL AS present,
            to_regclass('catalog.inventory_source_account') IS NOT NULL AS has_016`)).rows[0];
  if (!present.has_016) return { state: 'missing', present, row: null };
  if (!present.present) return { state: 'legacy', present, row: null };
  const row = (await owner.query(
    `SELECT version, source_sha256, functions_sha256, applied_at, upgraded_from
     FROM catalog.inventory_schema_state ORDER BY id LIMIT 1`)).rows[0] ?? null;
  return { state: 'present', present, row };
}

async function ensureSchema(owner, evidence) {
  const before = await readSchemaState(owner);
  const structureFile = 'db/catalog/016_inventory_sync.sql';
  const functionsFile = 'db/catalog/016_inventory_sync_functions.sql';
  const upgradeFile = 'db/catalog/017_inventory_sync_repair_v2.sql';
  const v3File = V3_UPGRADE_FILE;
  const v4File = V4_UPGRADE_FILE;
  const v4FinalFile = V4_FINAL_UPGRADE_FILE;
  const v6File = V6_UPGRADE_FILE;
  // 商品库存双视图 v1：只读读模型增量（022）与国内冻结表格快照关联（023）。
  // 详情内绑定编辑 v1：逐仓绑定读取/来源搜索/当前对应读取 + 单事务替换写函数（024）。
  // 人工复核应用 v1：国内最新复核决定追加表/写入函数，并替换 023 的国内读函数（025）。
  // 都是幂等的 CREATE OR REPLACE 函数/追加结构，不建通用平台。
  const dualViewFile = 'db/catalog/022_inventory_dual_view.sql';
  const domesticLinksFile = 'db/catalog/023_inventory_domestic.sql';
  const bindingInlineEditFile = 'db/catalog/024_binding_inline_edit.sql';
  const domesticReviewFile = 'db/catalog/025_domestic_review.sql';
  // 货票与在途管理 v1：新表 + 读写函数（026，幂等；必须晚于 024 的 search_inventory_items_v2）。
  const shipmentInTransitFile = 'db/catalog/026_shipment_in_transit.sql';
  // 货票定时读取 + 已确认商品对应复用（027，幂等；必须晚于 026 的 core 函数）。
  const shipmentAutoReaderFile = 'db/catalog/027_shipment_auto_reader.sql';
  // 物流在途市场汇总只读投影（028，幂等；必须晚于 026 的当前明细口径）。
  const shipmentMarketSummaryFile = 'db/catalog/028_shipment_market_summary.sql';
  // 第八轮「修正在途（人工）+ 逐商品到货口径」（029，幂等；必须晚于 026→027→028：
  // 替换 ingest core、加人工修正列/历史表/RPC）。
  const shipmentCorrectionFile = 'db/catalog/029_shipment_in_transit_correction.sql';
  // 第九轮集中补修（030，幂等；必须晚于 026→027→028→029：
  // 有效状态用于列表筛选取数、发货量变更与人工修正冲突标记）。
  const shipmentStatusConflictFile = 'db/catalog/030_shipment_in_transit_status_conflict.sql';
  // 第十轮商品详情「关联货票」在途数据层（031，只读 RPC，幂等；必须晚于 026→030：
  // 用最近成功快照 + 有效状态 + 人工数量冲突标记）。
  const productShipmentTransitFile = 'db/catalog/031_product_shipment_transit.sql';
  // 第十轮收尾补修（032，幂等；必须晚于 031：同一只读 RPC 改为返回逐条明细 items[]，
  // 供应用层先逐条算已知/待核再按票合成）。
  const productTransitItemRowsFile = 'db/catalog/032_product_transit_item_rows.sql';
  // 第十二轮拆票/合票复核（033，幂等；必须晚于 026→032：复核/人工分组覆盖表与读取、
  // 决定、恢复、绑定沿用 RPC）。
  const shipmentGroupingReviewFile = 'db/catalog/033_shipment_grouping_review.sql';
  // 第十三轮复核收口（034，幂等；必须晚于 033：复核签名按「上次成功快照」去重、
  // 分组上下文明细带 productId、按明确对应计划沿用原明细绑定）。
  const shipmentGroupingCarryoverFile = 'db/catalog/034_shipment_grouping_carryover.sql';
  // 第十四轮拆合票：原始分组相邻读取检测 + 人工确认后才沿用绑定（035，幂等；必须晚于 034：
  // 给 sync 角色读最近成功原始快照、停用本次复核涉及的覆盖、按复核范围 manual_selected 沿用）。
  const shipmentGroupingRawFile = 'db/catalog/035_shipment_grouping_raw.sql';
  // 物流关联历史/规则预告/影响（038-040，幂等；必须晚于 026-035：DECLARE 引用 catalog.shipment_item）。
  // 这些文件原先只写在 prepare-local-preview 的 LOCAL_SQL 里，但预览阶段还没有 026 的表，会整步失败。
  const shipmentAssociationHistoryFile = 'db/catalog/038_shipment_association_history.sql';
  const shipmentAssociationRulePreviewFile = 'db/catalog/039_shipment_association_rule_preview.sql';
  const shipmentAssociationRuleImpactFile = 'db/catalog/040_shipment_association_rule_impact.sql';
  // 海外库存「历史快照」只读读取（041，幂等；必须晚于 016 的 inventory_batch/inventory_batch_row：
  // 两个只读函数分页列批次、按明确批次核对所属仓；不建表、不改 016-040）。
  const inventorySnapshotFile = 'db/catalog/041_inventory_snapshot_reads.sql';
  // 「操作记录」只读汇合（042，幂等；必须晚于 026-035 的物流表与 016/024 的库存对应表：
  // 只读商品/库存/物流三类已保存的人工处理记录，不建表、不改 001-041）。
  const operationRecordsFile = 'db/catalog/042_operation_records.sql';
  // 权限设置 v1（043，幂等；必须晚于 016-042）：角色/账号/仓库范围三张表与成员读取守卫。
  const permissionsV1File = 'db/catalog/043_permissions_v1.sql';
  // 权限设置 v1 首轮补修（044，幂等；必须晚于 043）：后台范围读取、成员详情裁剪、
  // 成员金额读取与密码重置留痕。重复准备只替换函数/补策略，不动已有角色与仓库授权。
  const permissionsV1FixesFile = 'db/catalog/044_permissions_v1_fixes.sql';
  // 成员按授权物流市场查看物流在途（045，幂等；必须晚于 016-044）：物流市场范围表、
  // 成员物流读取守卫与货票读取按市场收窄；重复准备只替换函数/补策略，不动已有授权。
  const memberLogisticsMarketsFile = 'db/catalog/045_member_logistics_markets.sql';
  // 成员物流在途 v1 补修（046，幂等；必须晚于 045）：恢复 045 漏掉的数量冲突/原数量字段，
  // 修正账号保存审计 before.isActive 取值；保留成员市场过滤。
  const memberLogisticsFixesFile = 'db/catalog/046_member_logistics_markets_fixes.sql';
  // 成员经营总览 v1（047，幂等；必须晚于 028/030/045/046）：物流市场汇总允许成员读取，
  // 非管理员只返回授权市场；管理员口径不变。
  const memberOverviewFile = 'db/catalog/047_member_overview.sql';
  // 历史快照两次对比（048，幂等；晚于 041/043）：按 ICE 货号比较两个已发布批次。
  const snapshotCompareFile = 'db/catalog/048_inventory_snapshot_compare.sql';
  // 飞书成本价格 + 商品实图（049，幂等；晚于 016/026/043）：价格历史、发货时单价、图片引用。
  const itemPricesImagesFile = 'db/catalog/049_item_prices_images.sql';
  // 权限设置 v2（050，幂等；晚于 043/045/047）：两项角色权限、成员 SKU 建议、权限设置操作记录。
  const permissionsV2File = 'db/catalog/050_permissions_v2.sql';
  const accessRoleDeleteFile = 'db/catalog/051_access_role_delete.sql';
  const catalogListImagesFile = 'db/catalog/052_catalog_list_images.sql';
  const inventoryWebLoginStatusFile = 'db/catalog/053_inventory_web_login_status.sql';
  const catalogImageThumbnailsFile = 'db/catalog/055_catalog_image_thumbnails.sql';
  const accessPresetRoleDeleteFile = 'db/catalog/056_access_preset_role_delete.sql';
  const feishuLoginAccountsFile = 'db/catalog/057_feishu_login_accounts.sql';
  const productSourceCodeAdoptionFile = 'db/catalog/058_product_source_code_adoption.sql';
  // 商品详情历史上一手数量（059，幂等；必须晚于 016 函数重放，也晚于 043/044 对同一函数的文本补丁）：
  // 先取原来的最近 50 条，再只对这 50 条算上一手。016 已带新查询时本文件直接跳过。
  const inventoryItemHistoryPreviousFile = 'db/catalog/059_inventory_item_history_previous.sql';
  const roleMenuPermissionsFile = 'db/catalog/060_role_menu_permissions.sql';
  const memberMenuReadsFile = 'db/catalog/061_member_menu_reads.sql';
  const feishuAdminPreauthorizationsFile = 'db/catalog/062_feishu_admin_preauthorizations.sql';
  const inventorySaleForecastsFile = 'db/catalog/063_inventory_sale_forecasts.sql';
  const warehouseRowForecastsFile = 'db/catalog/064_warehouse_row_forecasts.sql';
  const shipmentDuplicateReviewsFile = 'db/catalog/065_shipment_duplicate_reviews.sql';
  const integrationCallsFile = 'db/catalog/066_integration_calls.sql';
  const inventoryItemOptionalHistoryFile = 'db/catalog/067_inventory_item_optional_history.sql';
  const inventoryWorkspaceReadsFile = 'db/catalog/068_inventory_workspace_reads.sql';
  const phoneAuthAndScmRolesFile = 'db/catalog/069_phone_auth_and_scm_roles.sql';
  const procurementFile = 'db/catalog/070_procurement_v1.sql';
  const domesticImportFile = 'db/catalog/071_domestic_jst_import_alerts.sql';
  const domesticDispatchFile = 'db/catalog/072_domestic_dispatch_v1.sql';
  const bigSellerUploadFile = 'db/catalog/073_bigseller_manual_excel_import.sql';
  const applied = [];
  let sqlState;
  const version = Number(before.row?.version ?? 0);
  if (before.state === 'missing') {
    applied.push(await applySql(owner, structureFile));
    applied.push(await applySql(owner, v3File));
    applied.push(await applySql(owner, v4File));
    applied.push(await applySql(owner, v4FinalFile));
    applied.push(await applySql(owner, v6File));
    sqlState = 'applied-fresh-v6';
  } else if (before.state === 'legacy' || version < 2) {
    const fromSha = before.row?.source_sha256 ?? LEGACY_016_SHA256;
    applied.push(await applySql(owner, upgradeFile));
    applied.push(await applySql(owner, v3File));
    applied.push(await applySql(owner, v4File));
    applied.push(await applySql(owner, v4FinalFile));
    applied.push(await applySql(owner, v6File));
    sqlState = `upgraded-from-${String(fromSha).slice(0, 12)}-v6`;
  } else if (version < 3) {
    applied.push(await applySql(owner, v3File));
    applied.push(await applySql(owner, v4File));
    applied.push(await applySql(owner, v4FinalFile));
    applied.push(await applySql(owner, v6File));
    sqlState = `upgraded-v6-from-v${version}`;
  } else {
    // Always re-apply the idempotent v4/v4-final/v6 increments so a partially applied instance converges.
    applied.push(await applySql(owner, v4File));
    applied.push(await applySql(owner, v4FinalFile));
    applied.push(await applySql(owner, v6File));
    sqlState = 'current';
  }
  // Always re-apply the idempotent function definitions so DB code cannot silently lag the files.
  applied.push(await applySql(owner, functionsFile));
  applied.push(await applySql(owner, dualViewFile));
  applied.push(await applySql(owner, domesticLinksFile));
  applied.push(await applySql(owner, bindingInlineEditFile));
  applied.push(await applySql(owner, domesticReviewFile));
  applied.push(await applySql(owner, shipmentInTransitFile));
  applied.push(await applySql(owner, shipmentAutoReaderFile));
  applied.push(await applySql(owner, shipmentMarketSummaryFile));
  applied.push(await applySql(owner, shipmentCorrectionFile));
  applied.push(await applySql(owner, shipmentStatusConflictFile));
  applied.push(await applySql(owner, productShipmentTransitFile));
  applied.push(await applySql(owner, productTransitItemRowsFile));
  applied.push(await applySql(owner, shipmentGroupingReviewFile));
  applied.push(await applySql(owner, shipmentGroupingCarryoverFile));
  applied.push(await applySql(owner, shipmentGroupingRawFile));
  // 依赖 026-035 的目录 SQL 放在库存/物流表创建之后，正常准备实例即可使用这些只读函数。
  applied.push(await applySql(owner, shipmentAssociationHistoryFile));
  applied.push(await applySql(owner, shipmentAssociationRulePreviewFile));
  applied.push(await applySql(owner, shipmentAssociationRuleImpactFile));
  // 041 依赖 016 的库存批次表：放在 016-035 之后，正常准备实例即可使用历史快照。
  applied.push(await applySql(owner, inventorySnapshotFile));
  // 042 依赖 026-035 的物流表与 016/024 的库存对应表：放在最后，正常准备实例即可使用操作记录。
  applied.push(await applySql(owner, operationRecordsFile));
  // 043/044 依赖 016-042（库存读模型、历史快照、权限表）：每次准备都按顺序重放，
  // 幂等且不覆盖已有角色/仓库授权；已安装 042 的库重跑不会被旧管理员守卫覆盖。
  applied.push(await applySql(owner, permissionsV1File));
  applied.push(await applySql(owner, permissionsV1FixesFile));
  applied.push(await applySql(owner, memberLogisticsMarketsFile));
  applied.push(await applySql(owner, memberLogisticsFixesFile));
  applied.push(await applySql(owner, memberOverviewFile));
  applied.push(await applySql(owner, snapshotCompareFile));
  applied.push(await applySql(owner, itemPricesImagesFile));
  applied.push(await applySql(owner, permissionsV2File));
  applied.push(await applySql(owner, accessRoleDeleteFile));
  applied.push(await applySql(owner, catalogListImagesFile));
  applied.push(await applySql(owner, inventoryWebLoginStatusFile));
  applied.push(await applySql(owner, catalogImageThumbnailsFile));
  applied.push(await applySql(owner, accessPresetRoleDeleteFile));
  applied.push(await applySql(owner, feishuLoginAccountsFile));
  applied.push(await applySql(owner, productSourceCodeAdoptionFile));
  applied.push(await applySql(owner, inventoryItemHistoryPreviousFile));
  applied.push(await applySql(owner, roleMenuPermissionsFile));
  applied.push(await applySql(owner, memberMenuReadsFile));
  applied.push(await applySql(owner, feishuAdminPreauthorizationsFile));
  applied.push(await applySql(owner, inventorySaleForecastsFile));
  applied.push(await applySql(owner, warehouseRowForecastsFile));
  applied.push(await applySql(owner, shipmentDuplicateReviewsFile));
  applied.push(await applySql(owner, integrationCallsFile));
  applied.push(await applySql(owner, inventoryItemOptionalHistoryFile));
  applied.push(await applySql(owner, inventoryWorkspaceReadsFile));
  applied.push(await applySql(owner, phoneAuthAndScmRolesFile));
  applied.push(await applySql(owner, procurementFile));
  // 071 defines the old integer return type and cannot be replayed after 081.
  const { rows: [domesticImport] } = await owner.query(
    `SELECT to_regprocedure('catalog.import_scm_domestic_snapshot(text,text,jsonb)') IN (SELECT oid FROM pg_proc WHERE prorettype = 'jsonb'::regtype) AS upgraded`,
  );
  if (!domesticImport.upgraded) applied.push(await applySql(owner, domesticImportFile));
  applied.push(await applySql(owner, domesticDispatchFile));
  applied.push(await applySql(owner, bigSellerUploadFile));
  applied.push(await applySql(owner, 'db/catalog/074_domestic_dispatch_ticket.sql'));
  applied.push(await applySql(owner, 'db/catalog/075_domestic_dispatch_feedback.sql'));
  applied.push(await applySql(owner, 'db/catalog/076_domestic_dispatch_warehouse_choice.sql'));
  applied.push(await applySql(owner, 'db/catalog/077_domestic_dispatch_waybill_and_options.sql'));
  applied.push(await applySql(owner, 'db/catalog/078_domestic_dispatch_shipment_link.sql'));
  applied.push(await applySql(owner, 'db/catalog/079_domestic_shipment_details.sql'));
  applied.push(await applySql(owner, 'db/catalog/080_performance_v2_indexes_and_reads.sql'));
  applied.push(await applySql(owner, 'db/catalog/081_inventory_excel_import_fixes.sql'));
  applied.push(await applySql(owner, 'db/catalog/082_permissions_v3_core.sql'));
  applied.push(await applySql(owner, 'db/catalog/083_permissions_v3_scm_and_factory.sql'));
  applied.push(await applySql(owner, 'db/catalog/084_permissions_v3_delegated_writes.sql'));
  applied.push(await applySql(owner, 'db/catalog/085_dispatch_v2_fields_hold_and_overseas_marks.sql'));
  applied.push(await applySql(owner, 'db/catalog/086_dispatch_v2_outbound_clerk_and_admin_history.sql'));
  applied.push(await applySql(owner, 'db/catalog/087_procurement_v2_lock_receive_and_new_items.sql'));
  applied.push(await applySql(owner, 'db/catalog/088_admin_deletes_and_procurement_delete.sql'));
  const structureSha = hashFile(v6File);
  const functionsSha = hashFile(functionsFile);
  await owner.query(
    `UPDATE catalog.inventory_schema_state
     SET version=$1, source_sha256=$2, functions_sha256=$3, applied_at=now()
     WHERE id = (SELECT id FROM catalog.inventory_schema_state ORDER BY id LIMIT 1)`,
    [SCHEMA_VERSION, structureSha, functionsSha]);
  const after = await readSchemaState(owner);
  if (!after.row || Number(after.row.version) !== SCHEMA_VERSION
    || after.row.source_sha256 !== structureSha || after.row.functions_sha256 !== functionsSha) {
    throw new Error('INVENTORY_SCHEMA_STATE_MISMATCH');
  }
  evidence.schema = { sqlState, applied, structureSha, functionsSha, version: SCHEMA_VERSION };
  return { sqlState, applied, structureSha, functionsSha };
}

async function seedInventory(owner, evidence) {
  const accountId = (await owner.query(
    `INSERT INTO catalog.inventory_source_account (account_key, account_label, external_account_code, source_system, status)
     VALUES ($1,$2,$3,'bigseller','active')
     ON CONFLICT (account_key) DO UPDATE SET account_label=EXCLUDED.account_label, external_account_code=EXCLUDED.external_account_code
     RETURNING id`, [ACCOUNT.accountKey, ACCOUNT.accountLabel, ACCOUNT.externalAccountCode])).rows[0].id;

  const warehouseIds = [];
  for (const warehouse of BIGSELLER_WAREHOUSES) {
    const marketEvidence = warehouse.marketEvidence ?? (warehouse.market
      ? {
        source: 'bigseller_warehouse_name',
        token: warehouse.token,
        method: 'exact_country_or_market_token',
        note: '市场只从仓库名称中明确出现的国家/市场词读取；未出现则保持待确认，不猜值',
      }
      : {});
    const row = (await owner.query(
      `INSERT INTO catalog.inventory_warehouse (account_id, external_warehouse_id, external_name, normalized_name, status, evidence, market, market_evidence)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8::jsonb)
       ON CONFLICT (account_id, external_warehouse_id)
       DO UPDATE SET external_name=EXCLUDED.external_name, normalized_name=EXCLUDED.normalized_name,
         status=EXCLUDED.status, market=EXCLUDED.market, market_evidence=EXCLUDED.market_evidence
       RETURNING id`,
      [accountId, warehouse.externalId, warehouse.name, warehouse.name.trim().toLowerCase(), warehouse.status,
        JSON.stringify({ source: 'bigseller.warehouse.getWarehouseInfoVoList', discoveredAt: new Date().toISOString() }),
        warehouse.market, JSON.stringify(marketEvidence)],
    )).rows[0];
    if (warehouse.status === 'confirmed') warehouseIds.push(row.id);
  }
  if (warehouseIds.length === 0) throw new Error('INVENTORY_SEED_SCOPE_EMPTY');

  const scopeId = (await owner.query(
    `INSERT INTO catalog.inventory_scope (account_id, version, warehouse_ids, note, created_at)
     VALUES ($1, 1, $2::uuid[], $3, now())
     ON CONFLICT (account_id, version) DO UPDATE SET warehouse_ids=EXCLUDED.warehouse_ids, note=EXCLUDED.note
     RETURNING id`,
    [accountId, warehouseIds,
      `首次范围：沿用原任务用户确认的参与仓（原实例 ${PRIOR_RUN_ID}）；排除账号自述“弃用”的昕兰PH自建仓，空范围=停止发布`])).rows[0].id;

  await owner.query(
    `INSERT INTO catalog.inventory_sync_settings (account_id, enabled, interval_minutes, scope_id, next_run_at, plan_anchor_at, config_version)
     VALUES ($1,false,60,$2,NULL,NULL,1)
     ON CONFLICT (account_id) DO NOTHING`, [accountId, scopeId]);

  // Historical BS sample decisions are evidence-bearing CANDIDATES only. They are never confirmed by
  // the preparation script: an administrator must explicitly confirm account/warehouse/item/unit.
  const candidateInsert = await owner.query(
    `WITH src AS (
        SELECT DISTINCT ON (r.sku, w.id)
               r.sku AS external_sku, w.id AS warehouse_id, r.selected_item_id AS item_id,
               jsonb_build_object('source','bs_sample_export','exportLabel',e.export_label,
                 'excelRow',r.excel_row,'legacySelectionState',r.selection_state,
                 'note','旧BS样表人工决定，仅作有出处候选；需管理员核实账号/仓库/商品/单位后明确确认') AS evidence
        FROM catalog.bs_sample_inventory_row r
        JOIN catalog.bs_sample_export e ON e.id = r.export_id
        JOIN catalog.inventory_warehouse w ON w.account_id = $1 AND w.external_name = r.warehouse
        WHERE r.selection_state = 'confirmed' AND r.selected_item_id IS NOT NULL AND btrim(r.sku) <> ''
        ORDER BY r.sku, w.id, r.excel_row
     ), ins AS (
        INSERT INTO catalog.inventory_mapping_candidate (account_id, warehouse_id, external_sku, suggested_item_id, evidence)
        SELECT $1, s.warehouse_id, s.external_sku, s.item_id, s.evidence
        FROM src s
        ON CONFLICT (account_id, coalesce(warehouse_id,'00000000-0000-0000-0000-000000000000'::uuid), external_sku)
        DO NOTHING
        RETURNING 1)
     SELECT (SELECT count(*) FROM src) AS candidates, (SELECT count(*) FROM ins) AS inserted`,
    [accountId]);

  const counts = {
    account: accountId,
    warehouses: warehouseIds.length,
    excludedWarehouses: BIGSELLER_WAREHOUSES.length - warehouseIds.length,
    markets: BIGSELLER_WAREHOUSES.filter((w) => w.market).length,
    unknownMarketWarehouses: BIGSELLER_WAREHOUSES.filter((w) => !w.market).length,
    scope: scopeId,
    mappingCandidates: Number(candidateInsert.rows[0].candidates),
    mappingCandidatesInserted: Number(candidateInsert.rows[0].inserted),
    confirmedMappings: 0,
    variants: 0,
  };
  evidence.seed = counts;
  fs.mkdirSync(evidence.runRoot, { recursive: true });
  writeJson(path.join(evidence.runRoot, 'inventory-seed-counts.json'), counts);
  return { accountId, scopeId, warehouseIds, counts };
}

export async function prepareInventoryInstance(argv = process.argv.slice(2)) {
  const args = readArgs(argv);
  const webPort = Number(process.env.INVENTORY_PREVIEW_PORT ?? DEFAULT_WEB_PORT);
  if (!Number.isInteger(webPort) || webPort < 1 || webPort > 65535) throw new Error('INVENTORY_WEB_PORT_INVALID');
  const evidence = { runRoot: args.root };
  const instanceMarker = path.join(args.instanceRoot, 'catalog-instance.json');

  if (!fs.existsSync(instanceMarker)) {
    runNode('scripts/catalog/prepare-local-preview.mjs', ['--run-id', args.runId], safeEnv());
  } else {
    console.log(`instance already prepared: ${args.runId}`);
  }

  const run = openRun(args);
  const { default: pg } = await import('pg');
  const ownerUrl = `postgres://${run.instance.bootstrapUser}:${run.instance.bootstrapPassword}@${run.instance.host}:${run.instance.port}/${run.instance.dbName}`;
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  // Post-connect identity proof (read-only) before any schema write: the bootstrap URL must resolve
  // to exactly this new isolated instance (host/port/database), not a protected/delivered one.
  await owner.query('BEGIN READ ONLY');
  const liveIdentity = (await owner.query(
    `SELECT current_database() AS db, inet_server_port() AS port`)).rows[0];
  await owner.query('ROLLBACK');
  if (!liveIdentity || String(liveIdentity.db) !== run.instance.dbName
    || Number(liveIdentity.port) !== Number(run.instance.port)) {
    await owner.end();
    throw new Error(`INVENTORY_PREPARE_DB_IDENTITY_MISMATCH:${JSON.stringify(liveIdentity)}`);
  }
  let schema;
  let seed;
  let frozen;
  try {
    schema = await ensureSchema(owner, evidence);
    seed = await seedInventory(owner, evidence);
  } finally {
    await owner.end();
  }

  const workDir = path.join(args.root, 'inventory-work');
  fs.mkdirSync(path.join(workDir, 'exports'), { recursive: true });
  fs.mkdirSync(path.join(workDir, 'logs'), { recursive: true });
  const env = JSON.parse(fs.readFileSync(path.join(args.instanceRoot, 'env.catalog.json'), 'utf8'));
  const inventoryEnv = {
    runId: args.runId,
    runRoot: args.root,
    instanceRoot: args.instanceRoot,
    host: run.instance.host,
    port: run.instance.port,
    database: run.instance.dbName,
    appDbUrl: env.P0_02_APP_DATABASE_URL,
    syncDbUrl: env.P0_02_SYNC_DATABASE_URL,
    ownerDbUrl: ownerUrl,
    webPort,
    previewUrl: `http://127.0.0.1:${webPort}`,
    workDir,
    evidenceRoot: EVIDENCE_ROOT,
    accountLabel: ACCOUNT.accountLabel,
    loginFile: path.join(args.instanceRoot, 'login.local-preview.txt'),
    schemaVersion: SCHEMA_VERSION,
    schemaHashes: { structure: schema.structureSha, functions: schema.functionsSha },
  };
  writeJson(path.join(args.instanceRoot, 'env.inventory.json'), inventoryEnv);
  writeJson(path.join(args.instanceRoot, 'inventory-worker.json'), {
    runId: args.runId,
    appDbUrl: env.P0_02_APP_DATABASE_URL,
    syncDbUrl: env.P0_02_SYNC_DATABASE_URL,
    workDir,
    workerId: `inv-worker-${run.instance.port}`,
    version: 'inv-sync-v2',
    leaseSeconds: 120,
    exportTimeoutSeconds: 300,
    logPath: path.join(workDir, 'logs'),
    exportDir: path.join(workDir, 'exports'),
  });
  frozen = freezeWorkerSource(args.instanceRoot, {
    mode: process.argv.includes('--refresh-worker-source') ? 'refresh' : 'first-only',
  });
  fs.writeFileSync(path.join(args.instanceRoot, 'password.local.txt'), 'admin@catalog.test / CatalogAdmin123!\n');

  const marker = {
    package: 'inventory-sync-v1',
    repair: 'repair-v4-final',
    testWritable: true,
    validationInstance: true,
    runId: args.runId,
    preparedAt: new Date().toISOString(),
    webPort,
    previewUrl: `http://127.0.0.1:${webPort}`,
    database: { host: run.instance.host, port: run.instance.port, name: run.instance.dbName },
    schema: { version: SCHEMA_VERSION, sqlState: schema.sqlState, applied: schema.applied, structureSha: schema.structureSha, functionsSha: schema.functionsSha },
    seed: seed.counts,
    workerSource: { snapshotHash: frozen.source.snapshotHash, frozenAt: frozen.source.frozenAt, files: Object.keys(frozen.source.files).length },
  };
  writeJson(path.join(args.instanceRoot, 'inventory-instance.json'), marker);
  writeJson(path.join(args.root, 'inventory-manifest.json'), marker);
  console.log(`inventory instance ready: ${args.runId} web http://127.0.0.1:${webPort} db ${run.instance.host}:${run.instance.port}`);
  console.log(
    `schema=${schema.sqlState} v${SCHEMA_VERSION} candidates=${seed.counts.mappingCandidatesInserted}/${seed.counts.mappingCandidates} `
    + `confirmed=0 scopeWarehouses=${seed.counts.warehouses} workerSource=${frozen.source.snapshotHash.slice(0, 12)}`,
  );
  return marker;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareInventoryInstance().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
