# ICEOS 点击响应与页面加载提速 v1 · Codex 执行规格书

> **给执行方（Codex）的强制前置指令：**
> 1. 先读仓库根目录 [AGENTS.md](../../../AGENTS.md) 中的「控制复杂度与反过度防御（硬约束）」。写 Next.js 代码前，先读安装版本的 `node_modules/next/dist/docs/01-app/02-guides/prefetching.md` 与 `node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/loading.md`。
> 2. 本文是 **唯一执行边界**：严格按本文给定的 3 个分包顺序、文件范围与约束直出实现。当前工作区已有的 `workspace-loading-v1`（含 `067`/`068`）及同步页飞书卡片未提交改动是**起点基线**，在它们之上增量完成，**禁止推倒重来、禁止清理或回退无关未提交改动**。
> 3. **每个分包写代码前，先用 ≤10 行列出准备新建/修改的文件、SQL 迁移和校验点**，等用户确认无方案外防御后再动笔。
> 4. 未经本文明确要求，**禁止**自行引入：Redis/外部缓存、进程内跨请求业务数据缓存、乐观锁、幂等表、自研队列或重试框架、通用状态机、多层 `Service/Repository/Adapter` 透传壳，禁止逐层重复判空或用 `try/catch` 吞错。

---

## 一、全链路目标与当前基线

一次侧栏点击或列表点详情的真实等待由 4 段组成：

```text
① 点击意图与路由切换（前端外壳 / Next.js 预取 / loading 边界 / 回访复用）
      ↓
② 服务端“起步税”（连接池建连 → Better Auth 会话 → 身份映射 → 资料查询 → 权限摘要）
      ↓
③ 页面业务读取（并发 vs 串行瀑布、全量 vs 单品、数据库分页）
      ↓
④ 首屏流式输出与按需详情（Suspense 分段、详情复用列表行、历史按需展开）
```

### 工作区已有基线（已实现、待本轮一起验收提交，勿重复造轮子）
- 详见 [workspace-loading-v1.md](../workspace-loading-v1.md)：
  - 跨侧栏只读视图回访与位置恢复（`use-workspace-revisit.ts`、`workspace-read-view.tsx`、`workspace-read-scope.ts`、`/api/workspace-revisit`）。
  - 商品库存按需详情（`product-detail-action.ts`、`067` 可选跳过历史、`068` 仓库明细分页与按商品查在途）、物流单票接口（`/api/shipments/in-transit/ticket` + 最近 12 票复用）、商品库详情跳过历史、成员总览与数据同步 `<Suspense>` 分段流式输出。
  - 与 `sync/page.tsx` 耦合的飞书商品库 & 成本价一键更新卡片及问题弹窗。

### 本轮 3 个分包要补齐的剩余瓶颈
1. **服务端起步税过重**：每次只读 RPC 必跑一条业务代码不使用的 `evidence` 诊断 SQL；鉴权在 `appPool` 串行开 2 个读写事务；`getMyInventoryAccess` 缺请求内 `React.cache()`；连接池空闲超时仅 5 秒；`068` 在 Windows CRLF 及已装 `072` 的库上存在锚点失败。
2. **高频重页面仍有明显串行等待与过量读取**：商品库首屏先 `await listItemFacts` 再并行查 5 项互不依赖的数据；库存单品详情拉全库成本表；总览商品汇总仍用 `for` 循环串行翻页。
3. **前端点击切屏体验缺口**：删空 `dashboard/loading.tsx` 导致首次点击与超期复访既无即时切换反馈又失去 Next.js 16 动态路由自动预取；新上线的「采购下单」「国内发货」未接入回访复用与失效联动；侧栏点击在按下到松手阶段未提前启动回访校验。

---

## 二、Explicit Non-Goals（本轮明确不做，禁止顺手实现）

以下内容 **全部不在本轮范围**，执行与审查均不得擅自补写或作为阻断项：

- **不引入外部缓存或跨请求内存缓存**：不加 Redis、Memcached，不在 Node 服务端做跨请求/跨用户的库存、货票、成本或权限缓存。
- **不放宽权限收回即时性**：**不开启** `next.config.ts` 的 `experimental.staleTimes.dynamic > 0`，**不开启** Better Auth 的 `session.cookieCache`（保留「管理员撤权或停用账号后，下一次页面/接口读取立刻生效」的现行红线）。
- **不新增业务数据库表，不修改已提交历史迁移**：`00001–00052`、`db/catalog/001–066`、`069–073` 一律不动；本轮不新增 `074+` 迁移（仅修补工作区未提交的 `068` 兼容性）。
- **不改动商品库存默认筛选与业务口径**：`/dashboard/inventory` 仍保持默认 `source=all`，不擅自改成默认「海外库存」或拆分国内页签；不改任何库存、货值、在途、预测、采购或发货计算公式。
- **不做侧栏全量后台预拉或定时轮询**：不得在页面加载后把所有未点击模块的数据提前拉一遍（避免占满默认 `poolMax = 10` 连接池）。
- **不重构同步页飞书卡片业务逻辑与后台 worker**：保留工作区现有的飞书商品/价格一键更新功能，不在本轮做业务改版。
- **不做手机端适配、不新增性能监控后台或埋点表**。

---

## 三、数据库增量与兼容性边界

当前分支最新已提交迁移为 `db/catalog/073_bigseller_manual_excel_import.sql`；`067` 与 `068` 仍留在工作区未提交、未上生产：

- **`db/catalog/067_inventory_item_optional_history.sql`**：保持现有实现不变。
- **`db/catalog/068_inventory_workspace_reads.sql`（仅修 2 处安装兼容性缺陷）**：
  1. **修复 Windows CRLF 锚点失败**：像 `067` 一样，对 `pg_get_functiondef(...)` 取回的 `warehouse_sql` 与 `transit_sql` 先执行 `replace(..., E'\r\n', E'\n')`，避免 Windows 环境下报 `INVENTORY_WORKSPACE_READ_PAGE_ANCHOR` / `INVENTORY_WORKSPACE_TRANSIT_ANCHOR`。
  2. **修复与 `072_domestic_dispatch_v1.sql` 的安装顺序兼容**：`072` 会把 `read_shipment_market_summary_v2(text)` 中的 `s.last_seen_snapshot_id=v_latest)` 改写为 `s.last_seen_snapshot_id=v_latest OR s.source_key='domestic_dispatch')`。修改 `068` 创建 `read_shipment_market_summary_v2(text, uuid[])` 时的定位逻辑，使其同时兼容 `072` 之前和 `072` 之后的 `WHERE` 语句，确保无论目标库先装 `068` 再装 `072`，还是先装 `072` 再装 `068`，都能幂等安装且不丢失国内发货同步的在途货票。
- 核对 `scripts/inventory/prepare-instance.mjs`、`scripts/catalog/prepare-local-preview.mjs`、`scripts/ci/database.mjs` 中 `067`、`068` 接线正确，不修改 `001–066`、`069–073`。

---

## 四、3 个分包任务单（按顺序交给 Codex 执行）

### 分包 1：服务端“起步税”削减与 `068` 兼容修复（零 UI 风险）

- **范围**：
  1. **去掉生产读 RPC 冗余诊断 SQL**（`src/lib/database/app-db.ts`）：
     - `withReadOnlyAppDb` 仅在调用方实际接收第 2 个参数（`fn.length >= 2`）时才执行 `SELECT pg_backend_pid() ... transaction_read_only`；平时仍严格执行 `BEGIN READ ONLY`、`set_config('request.jwt.claim.sub', ...)`、`fn(client)`、`ROLLBACK`，并保留 `ReadOnlyDbSessionEvidence` 导出类型，确保 `tests/catalog/read-only-app-db.postgres.test.ts` 与 `tests/catalog/candidate-pool-equivalence.postgres.test.ts` 原样通过。
  2. **合并鉴权在 `appPool` 上的两次串行事务**（`src/lib/auth.ts`）：
     - 在 `cachedGetAuthProfile` 内，将原先串行打开两个读写事务的 `resolveProfileUserId(sessionUser.id)` + `loadProfileForUser(profileUserId)` 合并为 **1 次只读事务**（同一连接上顺序执行 `BEGIN READ ONLY` → `SELECT p0_02_meta.resolve_profile_user_id($1)` → 若命中则 `SELECT set_config('request.jwt.claim.sub', $1, true)` → `SELECT p.display_name, p.is_active, p.domestic_warehouse_code, r.name AS role_name FROM profiles p JOIN role r ON r.id = p.role_id WHERE p.id = $1 LIMIT 1` → `ROLLBACK`）。
     - 保持 `getCurrentUser` / `getCurrentActiveUser` / `requireActiveAuth` / `requireActiveAdmin` 的签名、RLS 上下文、`is_active` 阻断和错误处理完全一致。
  3. **请求级去重权限摘要读取**（`src/features/access/server/reads.ts`）：
     - 使用 `react` 的 `cache()` 包装按 `profileUserId` 读取 `catalog.read_my_inventory_access` 的只读函数（`getInventoryAccessForIdentity` / `getMyInventoryAccess` 复用同一 `cache` 入口），消除同一次 RSC 请求里 `dashboard/layout.tsx` 与子页面重复调用权限 RPC。
     - 仅限单次服务端请求生命周期内去重，不引入任何跨请求内存缓存或 TTL。
  4. **调整连接池空闲回收时间**（`src/lib/independent-platform/p0-02-pools.ts`、`src/lib/independent-platform/p0-02-auth.ts`）：
     - 将 `appPool`、`syncPool`、`authPool` 的 `idleTimeoutMillis` 从 `5_000` 调整为 `30_000`，消除用户停顿数秒后下一次点击重新建连的额外耗时；`connectionTimeoutMillis: 5_000`、`max` 配置与 `session.cookieCache.enabled: false` 均保持不变。
  5. **修补 `db/catalog/068_inventory_workspace_reads.sql`**：按第三节完成 CRLF 规范化与 `072` 前/后双锚点兼容。
- **验收**：
  - 单元测试覆盖 `withReadOnlyAppDb`（1 参数回调不发诊断 SQL、2 参数回调仍返回有效 `evidence`）、`auth.ts` 合并事务与停用账号阻断、`getMyInventoryAccess` 同请求去重。
  - 在隔离 PostgreSQL 库分别实测「`067 → 068 → 072`」和「`072 → 068`」两种安装顺序与重复安装幂等，验证 `read_inventory_warehouse_rows_page` 与 `read_shipment_market_summary_v2(text, uuid[])`（含国内发货货票）结果正确。

### 分包 2：高频重页面查询路径减负（商品库、库存详情、经营总览）

- **范围**：
  1. **商品库首屏消除串行瀑布**（`src/features/catalog/service.ts`）：
     - `getCatalogListPage` 中，将 `catalogRepository.listItemFacts(identity, { baselinePublishedOnly: true })` 与不依赖它的 5 项辅助读取（`sourceSearchTokensByItem`、`bsNotCreatedItemIds`、`baselineAmountsMap`、`inventoryCatalogSources`、`basisDocumentSha256`）合入同一个 `Promise.all`（主档读取失败时仍返回与原逻辑一致的 `catalogListFailure`）。
     - 保持搜索、排序、分页、权限、金额可见性与返回值逐字段不变。
  2. **库存单品详情改查单条采用成本**（`src/features/inventory/server/product-detail-action.ts`）：
     - 管理员有 `amount:read` 权限时，改为调用已有的单品查询 `catalogRepository.amounts(identity, query.item)`，不再调用全库 `catalogRepository.baselineAmountsMap(identity)`。
     - 成员路径及无金额权限不下发金额的规则保持不变。
  3. **经营总览商品汇总改为并行翻页**（`src/features/overview/server/reads.ts`、`src/features/member-overview/server/reads.ts`）：
     - 将 `loadAllProductSummary` 与 `loadWarehouseProductSummary` 改为先读第 1 页（`limit = 200, offset = 0`）拿到 `total`，若 `total > 200` 则用 `Promise.all` 并行读取剩余分页（上限仍为 25 页），结果顺序与合并口径与原实现完全一致。
- **验收**：
  - 受影响的单测（`catalog`、`inventory`、`overview`、`member-overview`）全部通过。
  - 管理员与受限成员（无金额、部分仓）在商品库、商品库存详情、经营总览展示的数值与改动前逐字段一致，无金额字段泄漏。

### 分包 3：工作台点击切换、回访补全与整体收口验收

- **范围**：
  1. **恢复轻量 `loading.tsx`**（`src/app/dashboard/loading.tsx`、`src/app/dashboard/loading.module.css`）：
     - 恢复极简轻量加载占位，仅在首次点击未访问模块或超期未命中缓存时给出即时切换反馈，并重新激活 Next.js 16 生产态对 `force-dynamic` 动态路由的 `<Link>` 自动预取。
     - 与 `IceV4WorkspaceShell` 中 `preview !== null || showSync` 的隐藏逻辑配合，确保**回访命中时不闪现整页加载骨架**。
  2. **新模块接入工作台回访与写后失效**：
     - `src/ui/ice-v4/workspace-read-view.tsx`：`WorkspaceReadModule` 增加 `'/dashboard/procurement'` 与 `'/dashboard/domestic-dispatch'`。
     - `src/app/dashboard/procurement/page.tsx` 与 `src/app/dashboard/domestic-dispatch/page.tsx`：包裹 `<WorkspaceReadView>`。
     - `src/features/procurement/procurement-view.tsx`：建单、保存交期、改开票成功后调用 `invalidateWorkspaceReadViews('/dashboard/procurement')`。
     - `src/features/domestic-dispatch/dispatch-view.tsx`：路线/下单/待安排编辑/下发/修改/回档/附件操作成功后调用 `invalidateWorkspaceReadViews('/dashboard/domestic-dispatch')`；「确认出库并同步至物流在途」成功后同步失效 `'/dashboard/domestic-dispatch', '/dashboard/in-transit', '/dashboard/inventory', '/dashboard'`。
  3. **侧栏指针按下预热**（`src/ui/ice-v4/workspace-shell.tsx`、`src/ui/ice-v4/use-workspace-revisit.ts`）：
     - 在侧栏一级 `<Link>` 增加 `onPointerDown` 回调：仅当目标模块已在 `saved` 中且处于 `REUSE_MS` 有效期内（或 `/dashboard/sync` 已保活）时，提前发起一次 `/api/workspace-revisit` 校验并保留在途 Promise；紧接的 `onNavigate` 直接复用同一 Promise，不重复请求；切走、取消或进入其他操作时按原 `AbortController` 中止。
     - 权限核验口径与撤权立即失效规则保持零变化。
  4. **与工作区现有提速基线统一验收与收尾**：
     - 连同工作区原有的 `workspace-loading-v1` 及同步页飞书卡片一起验证，补齐必要的 `docs/current-state.md`、`docs/tasks/current-task.md` 记录（明确区分已实现 / 已验证 / 待确认 / 既有失败）。
- **验收**：
  - 跑通以下真实路径（生产模式 `next build` + 隔离预览实例，管理员 + 受限成员 + 昕兰仓各验一遍）：
    1. 首次点击侧栏各模块（含经营总览、商品库、采购下单、商品库存、国内发货、物流在途、数据同步）：点击瞬间有轻量反馈，无白屏报错。
    2. 跨侧栏回访：库存筛选/翻页/滚动 → 点物流在途 → 点回商品库存；国内发货/采购下单往返切换。确认 URL、筛选、滚动位置立即恢复且**无整页加载框闪现**。
    3. 详情交互：库存连续点开 A → B → A、展开来源批次历史；物流连续点开多票；商品库开关详情。确认无旧数据串行、无未授权金额。
    4. 写后失效与权限撤回：采购建单 / 国内发货确认出库后切去物流在途立刻可见新货票；管理员收回成员部分权限后，成员点侧栏回访不再显示已撤权内容或金额；退出换号后清空标签页缓存。
    5. 生产模式实测耗时记录：分别记录改前/改后代表路径的首次点击与有效回访耗时（如列表可见、详情可见），不编造数字。

---

## 五、直接发给 Codex 的启动 Prompt 模板（每包开场粘贴）

```text
请阅读根目录 AGENTS.md 和 docs/proposals/click-response-speedup-v1/spec.md，
本次仅执行【分包 X】（不要提前实现其他分包，严格遵守 spec.md 的 Explicit Non-Goals）。

硬约束：
1. 当前工作区已有的 workspace-loading-v1（含 067/068）及同步页飞书卡片未提交改动是起点基线，禁止丢弃或回退它们，也不要清理无关未跟踪文件。
2. 开写代码前，先用 10 行以内列出准备新建/修改的文件、SQL 迁移和校验点，等我确认后再动手。
3. 禁止引入 Redis、跨请求内存缓存、experimental.staleTimes.dynamic、Better Auth cookieCache、乐观锁、幂等表、多层透传壳或吞错 try/catch。
4. 完成后按 spec.md 第六节「4 步轻量验收」汇报结果，不写与本包无关的防御性测试。
```

---

## 六、每包收尾：4 步轻量验收与 3 条复审红线

每完成一个分包，按以下 4 步收口：

1. **自动化底线（执行方完成）**：运行受影响 Vitest 单测、改动文件 ESLint（`--max-warnings 0`）、隔离生产构建、`git diff --check`；分包 1 须在隔离库实测 `068` 在 `072` 前/后两种顺序安装与幂等重装。
2. **轻量 Diff 复审（只查 3 条硬红线）**：
   - **权限与数据隔离**：撤权/停用账号后下一次请求立刻拦截；成员/外协仓无越权仓库、市场或金额字段泄漏；不引入跨请求或跨用户缓存；
   - **数据口径与旧库兼容**：未改动 `001–066`、`069–073` 历史迁移；页面汇总/详情数值与改动前逐字段一致；`068` 兼容 Windows CRLF 与 `072` 双顺序；
   - **反过度防御反弹**：未偷偷引入方案外的缓存框架、并发锁、多层抽象壳或吞错 `try/catch`。
   - *铁律*：以上 3 条无硬伤即通过，不以“假设并发/风格偏好/理论上更稳”打回重做。
3. **浏览器主流程实测（人工 3 分钟）**：分包 3 收口后在隔离生产预览实点全部主路径与受限角色路径，确认 F12 控制台 0 报错并记录实测点击响应耗时。
4. **提交节奏建议**：
   - 分包 1、2 完成后先在工作区保留并逐包复核（避免把未收口的前端提速半成品拆碎提交）；
   - 分包 3 全部验收通过后，再将工作区剩余改动按逻辑收尾提交（例如：① 同步页飞书商品/价格更新卡片；② 点击响应与页面加载提速 v1 整包），本地 `.local/`、`.agents/`、`.codex/`、`pnpm-*`、探针文件继续保持不提交。
