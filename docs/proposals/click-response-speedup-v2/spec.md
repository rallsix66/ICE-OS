# ICEOS 响应提速与抗增长改造 v2 · Codex 执行规格书

> **给执行方（Codex）的强制前置指令：**
> 1. 先读仓库根目录 [AGENTS.md](../../../AGENTS.md) 中的「审查与执行：控制复杂度与反过度防御（硬约束）」。写 Next.js 代码前，先读安装版本的 `node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/proxy.md` 与 `node_modules/next/dist/docs/01-app/02-guides/lazy-loading.md`。
> 2. 本文是 **唯一执行边界**：严格按本文给定的 3 个分包顺序、文件范围与约束直出实现。当前工作区已有未提交改动（含 `067`/`068`、UI 换新第 1–4 批、国内发货 `074–079`、右侧抽屉统一等）均为**起点基线**，在其上增量完成，**禁止回退、清理或顺手重构无关文件**。
> 3. **每个分包动笔写代码前，先用 ≤10 行列出准备新建/修改的文件、SQL 迁移和校验点**，经用户确认无方案外防御后再实现。
> 4. 严格执行「页面 / Action / Route → 业务函数 → SQL」直达路径。未经本文明确点名，**禁止**引入 Redis / 外部缓存、Node 跨请求业务缓存、WebSocket / SSE 长连接、乐观锁、版本号合并、分布式锁、幂等表、自研队列或重试框架、通用状态机、多层透传 `Service/Repository/Adapter` 壳、内部函数逐层判空、或吞错 `try/catch`。

---

## 一、本轮目标与已确认边界

本轮解决「当前响应偏沉」和「未来 SKU / 采购单 / 国内发货单 / 物流货票持续增长后越用越卡」两大类结构性瓶颈，业务边界已与用户确认如下：

1. **权限与身份校验（方案 A：撤权/停用立刻生效，砍掉重复查与图片堵路）**：
   - 不开启 Better Auth `cookieCache`，不做前端长连接推送弹窗，保持「管理员停用账号或调整权限后，下一次请求立刻生效」的安全底线；
   - 彻底消除 `proxy.ts` 发起的本地 HTTP 回环探针（改为 Node.js 进程内直接校验），并让商品图片路由绕过门卫重复鉴权（图片 Route Handler 内部已有 `requireActiveAdmin()`）+ 拉长带版本号缩略图的浏览器缓存，解除 20 张缩略图并发打满连接池（`authPool max: 5` / `appPool max: 10`）的问题。
2. **切页回访体验（5 分钟 + 策略 A）**：
   - 将侧栏跨模块回访有效期从 30 秒延长至 **5 分钟（`300_000ms`）**；
   - 保持「命中有效期先秒出旧画面与滚动位置 + 后台静默刷新最新数据 + 写操作立刻作废受影响模块缓存 + 撤权/换号立即清空」策略，兼顾丝滑切换与多人协作时效性。
3. **治本抗数据增长（精准索引 + 数据库分页 + 消除全量搬表与 N+1）**：
   - 为 `070–079` 新增的国内供应链表补齐面向真实查询条件的精准索引；
   - 国内发货「历史订单」与采购下单「已完成历史单」改为数据库分页，不再随时间无限全量下发；
   - 商品库存默认 `source=all`（无排序时）重新用上 `068` 海外仓数据库分页，库存单品详情改走单品国内快照查询，管理员首页授权海外仓压成 1 次只读 SQL RPC，物流详情消除 `2×N` 循环查库，商品库读路径切回只读事务并去掉单品全表扫描。

---

## 二、Explicit Non-Goals（本轮明确不做，禁止顺手实现）

以下事项**全部不在本轮范围**，执行与审查均不得擅自补写或作为验收阻断项：

- **不引入外部缓存或跨请求服务端内存缓存**：不加 Redis / Memcached，不在 Node 进程内缓存跨请求/跨用户的库存、货票、成本或权限数据（仅允许对进程启动后不变的 `loadP002Config()` 做非测试环境单次解析复用）。
- **不放宽权限与停用即时性**：不开启 `experimental.staleTimes.dynamic > 0`，不开启 Better Auth `session.cookieCache`，不新增 WebSocket / SSE 推送或权限弹窗踢人机制。
- **不修改任何历史迁移文件**：`00001–00052` 与 `db/catalog/001–079` 一律只读不改；本轮只新增 1 个幂等迁移 `db/catalog/080_performance_v2_indexes_and_reads.sql`。
- **不修改 `src/proxy.ts` 的 `matcher` 数组**：保持 `matcher: ['/dashboard/:path*', '/auth/login']` 原样（保护 `src/features/ice-demo/isolation.test.ts:137` 与 `src/proxy.test.ts:40-47` 既有契约）；图片放行放在 `src/lib/auth-middleware.ts` 的 `updateSession` 入口处理。
- **不改业务计算口径、默认筛选与权限范围**：`/dashboard/inventory` 仍默认 `source=all` 且保持「海外在前、国内在后」排序口径；不改任何库存、货值、在途、预测、采购、发货的计算公式；不改角色/仓库/市场/金额的裁剪规则。
- **不新增无关防御性测试**：只针对本轮改动的主流程、权限隔离与数据口径一致性补测；禁止为了假设的极端并发、乱序或降级场景反向给业务代码塞防御分支。
- **不清理无关目录与文件**：保留现有工作区所有未提交业务改动；不触碰 `.local/`、`.agents/`、`.codex/`、`out/`。

---

## 三、数据库增量与注册边界（仅在分包 2 新增）

本轮唯一数据库增量文件：**`db/catalog/080_performance_v2_indexes_and_reads.sql`**。

### 通用硬要求
- 全文件包裹在 `SET ROLE ice_p0_02_owner;` … `RESET ROLE;` 内；
- **必须 100% 幂等可重放**：所有索引使用 `CREATE INDEX IF NOT EXISTS`，所有函数使用 `CREATE OR REPLACE FUNCTION`；
- 所有新增函数均设置 `SECURITY DEFINER SET search_path = ''`（沿用现有只读 RPC 规范），末尾统一 `REVOKE ALL ON FUNCTION ... FROM PUBLIC;` 并 `GRANT EXECUTE ON FUNCTION ... TO ice_p0_02_app_runner;`；
- **保留所有既有 RPC 签名不变**（`read_domestic_dispatch()`、`read_procurement_orders()`、`read_scm_domestic_snapshot(uuid)` 等保持兼容），新分页/单品函数采用新函数名或新参数重载；
- **登记入口**：同步登记到 `scripts/inventory/prepare-instance.mjs`（`ensureSchema` 中 `079` 之后）和 `scripts/catalog/prepare-local-preview.mjs`（`DEPENDENT_SQL` 末尾，声明依赖 `070–079` 所建表与 `016` 函数）。不修改 `scripts/catalog/apply-catalog-increments.mjs` 与 `scripts/ci/database.mjs` 的既有基线清单。

### `080` 包含的 11 条精准索引（严禁额外乱加未命中热路径的索引）

| 表名 | 索引定义 | 对应已核实查询热路径 |
|---|---|---|
| `catalog.scm_purchase_order` | `(assignee_profile_id, created_at DESC, id DESC)` | `read_procurement_orders` 买手视角筛选与排序 |
| `catalog.scm_purchase_order` | `(created_at DESC, id DESC)` | 管理员/财务采购列表按时间倒序分页 |
| `catalog.scm_purchase_order` | `(product_item_id, created_at, id) WHERE received_qty < qty` | `read_scm_domestic_alerts` 未到齐采购单关联子查询（`071:164`） |
| `catalog.scm_domestic_snapshot_batch` | `(created_at DESC, id DESC)` | 最新国内批次与历史批次列表（`071:73,128,147`） |
| `catalog.scm_domestic_snapshot_row` | `(batch_id, source_row)` | 单批次明细按原表行号排序（`071:142`） |
| `catalog.scm_domestic_inventory_alert` | `(created_at DESC, id)` | 首页国内库存变动提醒倒序读取（`071:167`） |
| `catalog.scm_dispatch_order` | `(stage, created_at DESC, id)` | 管理员按阶段（待安排/处理中/历史）查询与分页（`075:30`） |
| `catalog.scm_dispatch_order` | `(warehouse_code, stage, created_at DESC, id)` | 外协国内仓按仓码+阶段查询与分页（`075:30`） |
| `catalog.scm_dispatch_order` | `(synced_shipment_id) WHERE synced_shipment_id IS NOT NULL` | `read_shipment_dispatch_order`（每次打开物流详情调用，`078:7`）与 `save_domestic_shipment_details`（`079:9`） |
| `catalog.scm_dispatch_order_item` | `(order_id, line_no)` | 发货单明细子查询与校验（`075:21`、`077:54`） |
| `catalog.scm_dispatch_attachment` | `(order_id, created_at, id)` | 发货单附件子查询与权限读取（`075:26`、`077:152`） |

*(注：`scm_dispatch_revision` 已有 `UNIQUE(order_id, version)`，`scm_domestic_snapshot_row` 已有主键 `(batch_id, product_item_id)`，无需重复建索引；共 11 条索引，全部直指真实 `WHERE`/`JOIN`/`ORDER BY`。)*

### `080` 包含的 4 个只读 SQL RPC 函数

1. **`catalog.read_overview_warehouse_summary() RETURNS jsonb`**
   - 权限：复用 `catalog.require_inventory_read()`，按当前账号 `inventory_scope_payload()` 收窄仓库范围（管理员返回所有 `status='confirmed'` 仓并按 `external_warehouse_id` 排序，与 `read_my_inventory_access()` 一致）。
   - 口径：**必须与 `src/features/member-overview/aggregate.ts:201-351` 及 `016_inventory_sync_functions.sql:1538-1563` 逐字段 100% 一致**：
     - 基于 `catalog.inventory_effective_rows(v_aid, v_scope)`；
     - 同仓同商品同单位多 SKU（`count(*) > 1`，`unit` 按 `IS NOT DISTINCT FROM` 比较）归为待核；
     - 跨仓出现超过 1 种不同 `unit`（`NULL` 视作独立值）的商品，该商品在所有仓均归为待核；
     - 同仓同商品内任一有效行 `unit IS NULL` 或 `on_hand IS NULL` 也归为待核；
     - 其余正常商品将 `sum(on_hand)` 计入该仓 `onHand`；无已知商品的仓 `onHand` 为 `null`（不写成 `0`）；
     - 返回数组项字段：`warehouseId`、`name`、`market`、`onHand`、`onHandUnknownRows`（固定 `0`）、`pendingProductCount`。
2. **`catalog.read_scm_domestic_snapshot_item(p_item uuid) RETURNS jsonb`**
   - 权限：沿用 `catalog.read_scm_domestic_snapshot(uuid)` 的国内库存可读鉴权；
   - 行为：取最新一条 `scm_domestic_snapshot_batch`，若库内无批次则返回 `null`（让 TS 层按原逻辑回退冻结文件）；若有批次，则直接按主键 `(batch_id, product_item_id)` 查 `p_item` 对应行（0 行时返回批次头 + `rows: []`），不再扫描整批全部 SKU。
3. **`catalog.read_domestic_dispatch_active() RETURNS jsonb` 与 `catalog.read_domestic_dispatch_archived_page(p_search text DEFAULT NULL, p_limit integer DEFAULT 50, p_offset integer DEFAULT 0, p_order_id uuid DEFAULT NULL) RETURNS jsonb`**
   - 权限与返回字段：严格沿用 `075` `read_domestic_dispatch()` 的角色/仓码隔离（管理员看全部、外协仓只看本人 `warehouse_code` 且不看 `pending`），**绝不下发采购价、成本或货值**；
   - `read_domestic_dispatch_active()`：仅返回 `routes`、活跃订单（`stage IN ('pending', 'warehouse')`，外协仓仅 `'warehouse'`）及 `archivedCount`（已归档总数）；
   - `read_domestic_dispatch_archived_page(...)`：对 `stage = 'archived'` 订单支持按 `ticket_no / country / logistics_no / items(ice_code, name)` 关键词搜索与 `LIMIT/OFFSET` 分页，返回 `{ total, limit, offset, orders, targetOrder }`；当传入 `p_order_id`（用于物流页跳转直链 `?tab=archived&order=...`）时，额外查出对应授权归档单作为 `targetOrder`（未找到或越权返回 `null`）。
4. **`catalog.read_procurement_orders_page(p_done_limit integer DEFAULT 50, p_done_offset integer DEFAULT 0, p_search text DEFAULT NULL) RETURNS jsonb`**
   - 权限与返回字段：严格沿用 `070` `read_procurement_orders()` 的角色隔离（买手仅见本人单、管理员与财务见全部，**不下发单价与总额**）；
   - 行为：返回 `buyers`、`activeOrders`（`received_qty < qty` 全量未到齐单，保证待处理状态计数准确）、`doneTotal`（已完成总数）、`doneOrders`（`received_qty >= qty` 按 `created_at DESC, id DESC` 分页切片，支持按 `order_no / batch_no / ice_code / name / factory` 搜索）。

---

## 四、3 个分包任务单（按顺序交给 Codex 执行）

### 分包 1：砍掉全站虚耗（纯应用层改动，零 SQL 迁移）

- **目标**：消除门卫回环与缩略图连接池拥堵、消除管理员首页连接池抢占与重复预测读取、消除物流详情 `2×N` 查库与后台空转轮询、并行化操作记录读取、清理双刷新。
- **精确范围**：
  1. **门卫去回环 + 放行商品图片 + `loadP002Config` 单次解析**
     - `src/lib/independent-platform/p0-02-session.ts`：`getP002AuthSessionUser(requestHeaders?: Headers)` 支持传入 `requestHeaders`（省略时沿用 `await headers()`）。
     - `src/lib/independent-platform/p0-02-config.ts`：当 `process.env.VITEST !== 'true'` 时在模块级缓存首次成功解析的 `P002Config`（`VITEST` 下保持实时解析，不破坏环境变量 stub 单测）。
     - `src/lib/auth-middleware.ts`：
       - 在 `updateSession(request)` 入口最前面，若 `/^\/dashboard\/catalog\/[^/]+\/image$/.test(pathname)`，直接 `return NextResponse.next({ request })`（由图片路由自身 `requireActiveAdmin()` 鉴权）；
       - 删除 `probeSession` 的本地 HTTP `fetch('/api/p0-02/session')`，改为直接进程内调用 `loadP002Config()` → `getP002AuthSessionUser(request.headers)` → `getCurrentActiveUser(user)`（保持未登录跳 `/auth/login?redirect=...`、已登录访 `/auth/login` 按 `warehouseOnly` 跳转、外协仓访非 `/dashboard/domestic-dispatch` 返回 `403 无权访问此页面。`、以及 `P0_02_BETTER_AUTH_URL` 域名逻辑完全一致）；
       - 保留 `src/proxy.ts` 与 `src/app/api/p0-02/session/route.ts` 原样不动。
     - `src/proxy.test.ts`：保留 `proxy.ts` 导出与 `matcher` 断言，将原先 mock `global.fetch('/api/p0-02/session')` 的测试更新为验证进程内鉴权行为、`/dashboard/catalog/<uuid>/image` 直放行、HTTPS 域名跳转与外协仓 403。
  2. **商品图片 `ETag` / `304` 与版本化缩略图长缓存**
     - `src/app/dashboard/catalog/[id]/image/route.ts`：`imageResponse` 增加 `ETag: "${image.sha256}"`；读取请求头 `If-None-Match`，命中相同 ETag 直接返回 `304`（保留 `Cache-Control` 与 `ETag`）；当 `variant === 'thumbnail'` 且 `query.get('v') === image.sha256` 时设置 `Cache-Control: private, max-age=86400, immutable`（其余保持 `private, max-age=300`）。
  3. **管理员首页停止重复风险预测与连接池抢占**
     - `src/features/member-overview/server/reads.ts`：为 `getMemberOverviewSections` 增加可选参数 `{ includeRisks?: boolean }`（默认 `true`，成员路径零变化；传入 `false` 时不触发 `loadInventoryRisks`）。
     - `src/app/dashboard/page.tsx`：管理员路径先 `await getBusinessOverviewData({ includeDetails: true })`，成功后再启动传给 `<Suspense>` 的 `warehouses` Promise（且传 `{ includeRisks: false }`），避免 8+ 个仓库查询在首屏关键 KPI 前抢占 `appPool` 并彻底消除被丢弃的重复 `getInventoryForecastRows`。（分包 2 会进一步把这 8 个查询压成 1 次 RPC。）
  4. **物流详情消除 `2×N` 循环查库 + 串行改并行 + 后台轮询暂停**
     - `src/features/catalog/repository.ts`：新增精简批量读方法 `listItemFactsByIds(identity, itemIds: string[])`（`withReadOnlyAppDb`，单条 `WHERE i.id = ANY($1::uuid[])`，**不 join `choice_counts`**），以及批量金额读 `amountsByIds(identity, itemIds: string[])`（复用单次只读查询或现有 `baselineAmountsMap` 过滤，不逐条开事务）。
     - `src/features/shipment/server/reads.ts`：
       - `attachProductCards` 改为一次性批量查商品事实 + 批量查金额，并**与 `loadPriceContext` 放进同一个 `Promise.all` 并行执行**；
       - `getShipmentList` 将 `readAutoReaderStatus(identity)` 并入现有 `Promise.all`；
       - `getShipmentSourceStatus` 将 `read_shipment_source_status` 与 `readAutoReaderStatus(identity)` 改为 `Promise.all` 并行。
     - `src/features/shipment/components/shipment-live-refresh.tsx`：定时轮询仅在 `document.visibilityState === 'visible'` 时执行，监听 `visibilitychange` 在标签页切回可见且距上次检查超过 `POLL_MS` 时立即补检一次（沿用 `sync-controls.tsx` 写法，不造轮子）。
  5. **操作记录并行读**
     - `src/features/operations/server/reads.ts`：`category === 'all'` 时，将 `read_operation_records` 与 `read_access_operation_records` 拆成两个并发 `withReadOnlyAppDb` 放进 `Promise.all`（分页继续拉取时同样并行），保持合并排序与总条数口径不变。
  6. **精确清理已核实的双刷新 `router.refresh()`**
     - **仅移除以下已确认服务端已 `revalidatePath` 当前路径的多余 `router.refresh()`**：
       - `src/features/shipment/components/shipment-view.tsx:345`（保留 `recentTickets.delete` 与 `invalidateShipmentViews()`）；
       - `src/features/shipment/components/shipment-value-view.tsx:208, 612`；
       - `src/features/inventory/components/inventory-detail-panel.tsx:179, 1133`；
       - `src/features/catalog/components/catalog-detail.tsx:525`；
       - `src/features/access/components/account-manager.tsx:99`；
       - `src/features/access/components/role-manager.tsx:129, 152`；
       - `src/features/domestic-dispatch/dispatch-view.tsx:506, 508, 510`。
     - **以下 `router.refresh()` 必须原样保留（禁止误删）**：
       - `shipment-grouping-review.tsx:270, 359`（首页挂载时动作未 revalidate `/dashboard`）；
       - `inventory-detail-panel.tsx:1034`（手动重试按钮）；
       - `catalog-detail-dialog.tsx:259, 760, 773` 与 `catalog-detail.tsx:559, 2206`；
       - `role-manager.tsx:142`（失败分支）；
       - `dispatch-view.tsx:306, 358`（附件走 Route Handler 非 Server Action）。
- **分包 1 验收**：
  - 受影响 Vitest 单测全部通过（含 `src/proxy.test.ts`、`src/features/ice-demo/isolation.test.ts`、`p0-02-config.test.ts`、物流/库存/商品库/总览/操作记录单测）；
  - 改动文件 ESLint `--max-warnings 0`、`git diff --check`、隔离 Webpack 生产构建通过；
  - 本地核对：打开商品库时缩略图返回 `ETag` 与 `max-age=86400, immutable`，且服务端日志/逻辑不触发 `proxy` 会话查询；物流详情、采购/权限保存后页面数据正常刷新且无双刷新。

---

### 分包 2：数据库索引、历史单分页与重查询治本（含 `080` 增量）

- **目标**：补齐国内供应链 11 条精准索引；完成国内发货与采购已完成历史单分页；压平管理员首页仓库汇总；恢复商品库存默认页 `068` 数据库分页与单品国内查询；商品库读路径切回只读事务并去掉单品全表扫描。
- **精确范围**：
  1. **新增并登记 `db/catalog/080_performance_v2_indexes_and_reads.sql`**
     - 按第三节实现 11 条幂等索引 + 4 组只读 RPC，并登记至 `scripts/inventory/prepare-instance.mjs` 与 `scripts/catalog/prepare-local-preview.mjs`。
  2. **管理员首页接入 `catalog.read_overview_warehouse_summary()`**
     - `src/features/overview/server/reads.ts`（或直接新增精简读取函数 `getOverviewWarehouseSummary(identity)`）调用 `catalog.read_overview_warehouse_summary()`；
     - `src/app/dashboard/page.tsx`：管理员 `warehouses` 改调 `getOverviewWarehouseSummary({ profileUserId: actor.id })`（由 8 次 RPC 降为 1 次 RPC，成员首页仍沿用 `getMemberOverviewSections`）。
  3. **国内发货「历史订单」数据库分页与按需检索**
     - `src/features/domestic-dispatch/server/reads.ts` 与 `actions.ts`：
       - 首屏 SSR（`src/app/dashboard/domestic-dispatch/page.tsx`，读取 `searchParams` 中可选 `tab` / `order`）调 `read_domestic_dispatch_active()`，当打开 `archived` 或携带 `order` 直链时再并行调 `read_domestic_dispatch_archived_page(..., p_order_id)`；
       - 新增 Server Action `loadDispatchArchivedPageAction({ q, page, limit })` 供「历史订单」页签切换、搜索与翻页调用；
       - 确认出库归档（`archive`）或补录运单号后，刷新活跃单并重新加载当前历史页（不破坏现有直链跳转 `?tab=archived&order=...` 与关闭保留筛选）。
     - `src/features/domestic-dispatch/dispatch-view.tsx`：历史订单页签展示 `archivedCount` 徽标、服务端关键词搜索（去抖或回车触发）与标准翻页控件；`pending`/`warehouse` 活跃单仍保持当前流畅本地交互。
  4. **采购下单已完成历史单数据库分页**
     - `src/features/procurement/server/reads.ts`、`actions.ts`、`src/app/dashboard/procurement/page.tsx`、`src/features/procurement/procurement-view.tsx`：
       - 首屏通过 `read_procurement_orders_page(50, 0, null)` 加载全部未到齐单 + 第 1 页已完成历史单 + `doneTotal`；
       - 保持现有状态筛选（`wait_buyer / overdue / due_soon / pending_invoice`）对未到齐单的精准计数，新增或清晰区隔「已全部入库」的分页翻页与关键词搜索（调 Server Action 加载后续页），避免历史采购单无限拉全表；
       - 写操作（建单/改交期/改开票）仍延续当前同事务返回刷新数据、零 `router.refresh()` 的模式。
  5. **商品库存默认页重新用上 `068` 海外分页 + 单品国内快照与并行在途**
     - `src/app/dashboard/inventory/page.tsx:183`：将 `!includeDomestic && !query.sort` 放宽为 `!query.sort`，使默认 `view=warehouse&source=all`（无排序时）也调用 `068` 的 `read_inventory_warehouse_rows_page` 只取当前页海外行；
     - `src/features/inventory/dual-view.ts`：`mergeWarehouseRowsPage` 在 `overseas?.paged` 且 `domesticIncluded` 时，利用既有 `compareRows` 中「`bigseller` 严格排在 `domestic` 之前」的不变量正确合并分页：
       - `total = overseas.total + domesticSourceRows.length`；
       - `counts` 合并 `overseas.counts` 与 `domesticAdopted / domesticUnmapped`；
       - 若 `offset < overseas.total`（含边界页）：先取 `overseas.rows`（注意 `068` 不会在 `offset < overseas.total` 时截断偏移），不足 `limit` 的尾数从排序后的 `domesticSourceRows` 头部补齐；
       - 若 `offset >= overseas.total`：本页无海外行，直接从 `domesticSourceRows.slice(offset - overseas.total, offset - overseas.total + limit)` 切片；
       - 若 `overseas.paged === false`（`068` 遇到补充平面字符回退全量时），沿用原有全量合并逻辑。
     - `src/features/inventory/server/domestic-reads.ts`：新增 `getInventoryDomesticSnapshotForItem(identity, itemId)`，优先调 `catalog.read_scm_domestic_snapshot_item(itemId)`（数据库无批次时回退既有冻结文件并只过滤该 `itemId`）。
     - `src/features/inventory/server/product-detail-action.ts`：单品详情改用 `getInventoryDomesticSnapshotForItem(identity, query.item)`，并将 `getInventoryProductTransit` 并入同一 `Promise.all`（不再串行等待前 4 个查询结束）。
  6. **商品库读路径只读事务化与去掉单品全表扫描**
     - `src/features/catalog/repository.ts`：将只读方法（`list`、`listItemFacts`、`listChoiceCounts`、`get`、`history`、`historyRevision`、`currentRevision`、`profileDisplayNames`、`bsNotCreatedItemIds`、`itemStatusFlags`、`sourceSearchTokensByItem`、`adminSummaryCounts`、`decisionsPage`、`observationsPage`、`allObservationsWithDecisions`、`observationsForItem`、`release`、`decisions`、`observations`、`artifacts`、`amounts`、`baselineAmountsMap`、`observationAmounts`、`evidence`、`request`、`bsSampleMeta`、`itemBsSampleRows`、`allBsSampleRows`）统一切换为 `withReadOnlyAppDb`（不再开读写 `BEGIN`/`COMMIT`）；
     - 单品 `get()` / `history()` / `historyRevision()` 不再全表聚合 `decision_evidence`（改按 `WHERE d.selected_item_id = $1` 定向计数）；
     - `src/features/catalog/service.ts:496-501`：`getCatalogAmounts(itemId)` 改为 `catalogRepository.observationsForItem(identity, item)`，不再全库拉取所有 `source_observation`。
- **分包 2 验收**：
  - 隔离 PostgreSQL 实例实测 `080_performance_v2_indexes_and_reads.sql` 首次安装 + 重复安装幂等，检查 11 条索引已创建且权限仅授予 `ice_p0_02_app_runner`；
  - 隔离库逐字段比对：`catalog.read_overview_warehouse_summary()` 与原 `summarizeMemberInventory` 产出的每个仓库 `onHand` / `pendingProductCount` 100% 一致；
  - 单测覆盖：`mergeWarehouseRowsPage` 在 `overseas.paged = true` 且 `source = all` 下的纯海外页、跨界混合页、纯国内页、末页越界与 `paged = false` 回退；国内发货/采购历史分页与角色隔离（外协仓不可见 `pending`、不下发金额/成本）；
  - 受影响单测、改动文件 ESLint `--max-warnings 0`、隔离生产构建、`git diff --check` 全通过。

---

### 分包 3：5 分钟丝滑切页与大抽屉按需加载（纯前端，零 SQL 迁移）

- **目标**：延长跨模块回访有效期至 5 分钟（策略 A），并为默认关闭的 5 个大抽屉/弹窗开启按需代码分割，降低首屏 JS 下载与解析开销。
- **精确范围**：
  1. **回访缓存延长至 5 分钟（策略 A）**
     - `src/ui/ice-v4/use-workspace-revisit.ts:7`：将 `REUSE_MS` 从 `30_000` 改为 `300_000`（5 分钟）；保持 `onPointerDown` 预校验、秒出旧画面与滚动位置恢复、后台 `startRevalidation(() => router.replace(...))` 静默更新、写操作 `WORKSPACE_READ_INVALIDATED` 立即作废、以及撤权/换号立即清空的全部逻辑不变。
  2. **5 个大抽屉/弹窗按需加载（`next/dynamic`）**
     - **`CatalogDetailDialog`**（自动带走 125 KB `catalog-detail.tsx` + 41 KB dialog + 20 KB `item-evidence-panel.tsx`）：
       - 在 `src/features/catalog/shell/catalog-shell.tsx` 与 `src/features/catalog/shell/catalog-direct-shell.tsx` 使用 `next/dynamic(() => import(...).then(m => m.CatalogDetailDialog), { ssr: false })`，并在调用处显式加守卫 `{url.detail ? <CatalogDetailDialog ... /> : null}`，确保关闭时不拉取代码分片。
     - **`InventoryDetailPanel`**（58 KB）：
       - 在 `src/features/inventory/components/inventory-detail-layer.tsx` 使用 `next/dynamic(() => import('./inventory-detail-panel').then(m => m.InventoryDetailPanel))`（**保持默认 `ssr: true`**，确保 `?item=`/`?row=` 直链首屏直出无水合闪烁），并在调用处加守卫 `{target ? <InventoryDetailPanel ... /> : null}`。
     - **`ShipmentDetailDrawer`**（36 KB）：
       - 在 `src/features/shipment/components/shipment-view.tsx` 使用 `next/dynamic(() => import('./shipment-detail-drawer').then(m => m.ShipmentDetailDrawer))`（**保持默认 `ssr: true`**，原位置已有 `{ticket ? ... : null}` 守卫）。
     - **`PendingBindingsPanel`**（34 KB）：
       - 在 `src/features/inventory/components/inventory-pending-entry.tsx` 保留 `import type { PendingBindingsCache }`，组件改为 `next/dynamic(() => import('./pending-bindings-panel').then(m => m.PendingBindingsPanel), { ssr: false })`（仅打开弹窗时挂载）。
     - **`ShipmentGroupingReview` 弹窗体**（27 KB）：
       - 从 `src/features/shipment/components/shipment-grouping-review.tsx` 拆出弹窗体组件，工具栏触发按钮保持同步渲染不闪烁，弹窗体使用 `next/dynamic(..., { ssr: false })` 仅在 `open === true` 时挂载。
- **分包 3 验收**：
  - 受影响单测、改动文件 ESLint `--max-warnings 0`、隔离 Webpack 生产构建、`git diff --check` 通过；
  - 隔离生产预览实测：
    1. 管理员与受限成员在经营总览 / 商品库 / 商品库存 / 采购下单 / 国内发货 / 物流在途之间间隔超过 35 秒（5 分钟内）往返切换，画面与位置秒开且后台静默刷新，F12 控制台 0 报错、0 水合警告；
    2. 写入操作（采购改交期、国内发货确认出库）后切往关联页立刻看到最新数据；
    3. 商品库、商品库存、物流在途关闭详情进入列表页后，点击打开详情抽屉、直链打开 `?item=` / `?ticket=`、打开待处理与重复单号弹窗均正常无报错。

---

## 五、直接发给 Codex 的启动 Prompt 模板（每包开场粘贴）

```text
请先阅读根目录 AGENTS.md 和 docs/proposals/click-response-speedup-v2/spec.md，
本次仅执行【分包 X】（不要提前实现其他分包，严格遵守 spec.md 的 Explicit Non-Goals）。

硬约束：
1. 当前工作区已有未提交业务改动是起点基线，禁止丢弃、回退或清理无关文件；禁止修改 00001–00052 及 db/catalog/001–079 历史迁移；禁止修改 src/proxy.ts 的 matcher 数组。
2. 动笔写代码前，先用 ≤10 行列出准备新建/修改的文件、SQL 迁移和校验点，等我确认无多余防御后再开始实现。
3. 禁止引入 Redis、跨请求业务内存缓存、Better Auth cookieCache、experimental.staleTimes.dynamic、WebSocket/SSE、乐观锁、幂等表、多层透传壳、逐层重复判空或吞错 try/catch。
4. 完成后按 spec.md 第六节「4 步轻量验收」汇报结果（明确区分已实现 / 已验证 / 待确认 / 既有失败），不写针对假设并发的防御性测试。
```

---

## 六、每包收尾：4 步轻量验收与 3 条复审红线

每完成一个分包，按以下 4 步收口：

1. **自动化底线（执行方完成）**：运行受影响 Vitest 单测、改动文件 ESLint（`--max-warnings 0`）、隔离 Webpack 生产构建、`git diff --check`；分包 2 须在隔离 PostgreSQL 库实测 `080` 首次安装与重复安装幂等，并核对管理员首页逐仓数与旧实现一致。
2. **轻量 Diff 复审（只查 3 条硬红线）**：
   - **权限与隔离底线**：管理员撤权或停用账号后下一次请求立刻生效；外协仓直链非发货页仍返回 403；商品图片仍执行 `requireActiveAdmin()`；国内发货/采购不下发成本或金额；不引入跨请求业务缓存；
   - **口径与历史兼容**：未修改 `001–079` 历史迁移；首页仓库汇总、库存 `source=all` 分页顺序与计数、采购与国内发货状态计数与改动前一致；
   - **反过度防御反弹**：未引入方案外的缓存框架、长连接、并发锁、多层抽象壳、吞错 `try/catch` 或冗余防御测试。
   - *铁律*：以上 3 条无硬伤即通过，不以“理论上更稳/假设并发/代码风格偏好”打回重做。
3. **浏览器主流程实测（分包 3 收口后）**：在隔离生产预览实测管理员 + 受限成员 + 昕兰仓主路径（含 5 分钟内回访、写后失效、抽屉按需打开、历史分页与直链、F12 控制台 0 报错），并记录代表路径改前/改后实测耗时，不编造数字。
4. **文档对齐**：3 个分包全部验完后，按 `AGENTS.md` 收尾要求同步更新 `docs/current-state.md` 与 `docs/tasks/current-task.md`。
