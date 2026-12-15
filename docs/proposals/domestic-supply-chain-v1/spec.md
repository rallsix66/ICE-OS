# ICEOS 国内供应链协同升级 v1 · Codex 执行规格书

> **给执行方（Codex）的强制前置指令：**
> 1. 先读仓库根目录 [AGENTS.md](../../../AGENTS.md) 中的「控制复杂度与反过度防御（硬约束）」。
> 2. 本文是 **唯一执行边界**：严格按本文给定的数据库表、路由和 4 个分包顺序直出实现；**交互样式与业务流程以同目录 [demo.html](./demo.html) 为视觉与操作参考**，严格长在现有 ICEOS 左侧深蓝导航栏（`src/ui/ice-v4/workspace-shell.tsx`）内。
> 3. **每个分包写代码前，先用 ≤10 行列出准备新建/修改的文件、SQL 迁移和校验点**，确认无方案外防御后再动笔。
> 4. 未经本文明确要求，**禁止**自行引入：乐观锁/并发冲突合并、幂等键表、自研队列/重试机制、通用状态机/审批流框架、多层 `Service/Repository/Adapter` 透传壳。

---

## 一、全链路目标（串联国内与海外两套库存）

```text
① 采购下单（运营下给明新/大胡 → 对接工厂、财务定开票、货期防忘单）
      ↓ 工厂生产入国内仓（广州昕兰仓）
② 国内库存（现有「商品库存 → 国内库存」导入聚水潭库存表 → 历史快照 + 首页变动通知）
      ↓ 国内仓有货，下达发货指令
③ 国内发货（下单 → 待安排分配国家/报关/渠道/箱唛与标签 → 仓库处理中修改高亮+回档）
      ↓ 仓库确认出库归档
④ 物流在途（自动同步进入 ICEOS 现有「物流在途」）
      ↓ 海外仓收货上架
⑤ 海外仓库存（ICEOS 现有 BigSeller 7 仓售卖库存）
```

---

## 二、Explicit Non-Goals（v1 明确不做，禁止顺手实现）

以下内容 **全部不在 v1 范围**，执行与审查均不得擅自补写或作为阻断项：

- **不做手机端适配 / 移动端 App**（放到 v2）。
- **不做出厂检验单**（留待后续工厂端直出，不在采购单加检验单字段或上传）。
- **不做短信验证码网关**（v1 用「手机号 + 密码」登录，密码继续用 Better Auth 现有哈希机制）。
- **不做多用户并发编辑锁 / 乐观锁 / 字段级冲突合并**（内部运营同时仅 1–2 人编辑，整票事务覆盖保存 + 插入版本快照行即可）。
- **不做文件分片上传 / 断点续传 / 病毒扫描 / 对象存储抽象**（附件单文件 ≤ 20MB，校验大小与扩展名后直接存实例私有目录并记录 SHA-256）。
- **不做聚水潭自动抓取或 API 对接**（v1 仅 Excel/CSV 手动导入）。
- **不做物流账单核重 / 核尺寸对账**（放到 v2）。
- **不做旧飞书发货表双向同步**（新系统直接替代飞书发货表，不再写回飞书）。
- **不重构现有海外库存、商品库、操作记录和飞书定时同步 worker**。
- **不保留原飞书表冗余字段**：下单页不展示「路线预览/预计文字箱唛」提示框；「特殊备注」统一简写为「备注」；待安排与仓库处理中**不加**「整票备注」和「装袋」。

---

## 三、固定数据库增量设计（严格按此建表，不自增多余表）

现有最新迁移为 `db/catalog/068_inventory_workspace_reads.sql`；不修改 `001–068`，新增 4 个按包递增的增量 SQL，并按项目惯例接入 `prepare-instance.mjs` / `prepare-local-preview.mjs`：

### 1. `db/catalog/069_phone_auth_and_scm_roles.sql`（包 1）
- 为账号认证与资料补齐 `phone`（中国大陆 11 位手机号字符串，唯一非空约束，用于全新手机号登录）与可选角色标记：
  - 系统角色扩展（复用现有 `access_role` / 菜单权限 `060`）：`admin`（管理员/运营）、`buyer`（采购负责人：明新、大胡）、`finance`（财务）、`domestic_warehouse`（外协国内仓：广州昕兰仓）。
  - 菜单权限新增两项：`procurement`（采购下单）、`domestic_dispatch`（国内发货）。
  - 外协国内仓账号绑定 `domestic_warehouse_code`（如 `'xinlan'`），仅可见 `domestic_dispatch` 菜单。

### 2. `db/catalog/070_procurement_v1.sql`（包 2）
- 仅新增 **1 张表** `catalog.scm_purchase_order`（避免无意义主从拆分）：
  - `id uuid PK`、`order_no text UNIQUE`（如 `PO-20261212-01`）
  - `assignee_profile_id uuid NOT NULL`（指派给明新或大胡）
  - `product_item_id uuid NOT NULL REFERENCES catalog.catalog_item(id)`（唯一商品源：ICEOS 商品库）
  - `qty integer NOT NULL CHECK (qty > 0)`、`received_qty integer NOT NULL DEFAULT 0 CHECK (received_qty >= 0)`
  - `factory_name text`（明新/大胡对接工厂后回填）
  - `unit_price numeric(12, 4)`、`expected_date date`
  - `invoice_status text NOT NULL DEFAULT 'pending' CHECK (invoice_status IN ('pending','need_invoice','invoiced','no_invoice'))`
  - `status text NOT NULL DEFAULT 'wait_buyer' CHECK (status IN ('wait_buyer','producing','done'))`（临期 ≤3 天与已超期由查询时按 `expected_date` 与 `received_qty < qty` 实时判定，不另建定时状态机）
  - `remark text`、`created_by uuid NOT NULL`、`created_at timestamptz`、`updated_at timestamptz`

### 3. `db/catalog/071_domestic_jst_import_alerts.sql`（包 3）
- 复用现有国内库存表/批次机制落地每次导入快照（使「商品库存 → 历史快照」自动包含每次聚水潭导入批次，支持按批次查看与两次对比）。
- 新增 **1 张表** `catalog.scm_domestic_inventory_alert`：
  - `id uuid PK`、`batch_id uuid NOT NULL`（关联本次导入批次）、`product_item_id uuid NOT NULL REFERENCES catalog.catalog_item(id)`
  - `prev_on_hand integer NOT NULL`、`curr_on_hand integer NOT NULL`、`delta integer NOT NULL`（仅存非 0 变动）
  - `reconciled_po_id uuid REFERENCES catalog.scm_purchase_order(id)`（新增入库一键核销关联）
  - `is_read boolean NOT NULL DEFAULT false`、`created_at timestamptz NOT NULL DEFAULT now()`

### 4. `db/catalog/072_domestic_dispatch_v1.sql`（包 4）
- 新增 **5 张表**：
  1. `catalog.scm_dispatch_route`：货代与路线目录（`country, carrier, clearance, channel, site, address, overseas_warehouse, inbound_system, mark_rule_json, enabled`）。
  2. `catalog.scm_dispatch_order`：出货单票头（`id, ticket_no UNIQUE, stage CHECK (stage IN ('pending','warehouse','archived')), warehouse_code, plan_date, urgency, country, carrier, clearance, channel, cargo, site, address, overseas_warehouse, inbound_system, purchase_inbound_no, logistics_no, head_mark_text, overseas_mark_text, product_label_note, extra_mark_note, plate_no, pallets, actual_ship_date, current_version, warehouse_ack_version, synced_shipment_id, created_by, created_at, updated_at`）。
  3. `catalog.scm_dispatch_order_item`：商品明细（`id, order_id FK, line_no, product_item_id FK catalog_item, boxes, pack, actual_override, label, note`）。其中 `pack`（每箱件数）默认取自商品库但允许单行独立保存覆盖值。
  4. `catalog.scm_dispatch_revision`：版本快照（`id, order_id FK, version, actor_id, summary, diffs_json, snapshot_json, created_at`），支撑修改高亮标注与一键回档。
  5. `catalog.scm_dispatch_attachment`：附件登记（`id, order_id FK, kind CHECK (kind IN ('head_mark','overseas_mark','product_label','extra_mark','delivery_slip')), file_name, storage_path, size_bytes, sha256, uploaded_by, created_at`）。
- 归档同步：仓库点「确认出库并同步至物流在途」时，在同一数据库事务中将出货单改为 `archived`，并在现有 ICEOS 物流在途表写入对应货票及明细（标记来源为国内发货），回填 `synced_shipment_id`。

---

## 四、4 个分包任务单（按顺序交给 Codex 执行）

### 分包 1：全新手机号登录与角色隔离
- **范围**：
  - 安装 `069_phone_auth_and_scm_roles.sql`。
  - 重做登录页 `/auth/login` 为**手机号 + 密码**登录（基于现有 Better Auth，不再依赖飞书登录）；同步更新「权限设置 → 账号管理」支持按手机号新建/编辑账号、重置密码、分配角色（管理员/运营、采购负责人明新与大胡、财务、外协国内仓昕兰仓）。
  - 左侧边栏（`src/ui/ice-v4/workspace-shell.tsx`）按角色权限裁剪菜单（如外协仓库仅见「国内发货」）。
- **验收**：5 类手机号账号各自可登录；外协仓库直链访问 `/dashboard`、`/dashboard/inventory`、`/dashboard/procurement` 均被服务端拒绝且无成本/货值泄漏。

### 分包 2：采购下单（下给明新 / 大胡）
- **范围**：
  - 安装 `070_procurement_v1.sql`。
  - 新增页面 `/dashboard/procurement`（左侧一级菜单「采购下单」）。
  - 顶部状态筛选：全部 / 待采购接单 / 已超期（标红）/ 临期（≤3天）/ 待财务定开票。
  - **宽敞大弹窗（≥760px）新建采购单**：指派给明新或大胡、**实时搜索选择器**从 ICEOS 商品库搜货号/品名/69条码/规格选品、填需求数量、开票初始态、备注。
  - 明新/大胡登录后仅看指派给自己的单，可点「回填工厂与交期」录入对接工厂、采购单价、预计交期。
  - 财务/管理员可就地切换「财务开票」状态。
- **验收**：完整跑通「管理员搜品下单给明新 → 明新登录只见本人的单并回填工厂/价/交期 → 财务改开票状态 → 超期单自动标红」；界面与表中均无出厂检验单字段。

### 分包 3：聚水潭国内库存导入 + 历史快照 + 首页变动通知
- **范围**：
  - 安装 `071_domestic_jst_import_alerts.sql`。
  - 在现有「商品库存 → 国内库存（聚水潭）」页内新增「导入聚水潭库存表（Excel/CSV）」入口（入口用 Zod 校验一次列名与数字）；解析货号映射到 `catalog_item`，生成一条不可变的国内库存新快照批次。
  - 自动对比上一批国内快照，将非 0 变动写入 `scm_domestic_inventory_alert`。
  - 在现有「经营总览（首页）」展示「国内库存变动通知」卡片（新增入库 `+N` / 减少归零 `-N`），支持标为已读，新增入库支持「一键核销至采购单」回写 `scm_purchase_order.received_qty`。
  - 在「商品库存 → 历史快照」支持查看与对比国内库存历次导入批次。
- **验收**：连续导入两份不同数量的聚水潭样表，历史快照多出 2 个可回看批次；首页出现对应 `+N / -N` 变动通知；点一键核销后对应采购单 `received_qty` 准确增加。

### 分包 4：国内发货全流程（融合 `order-workbench` + 自动同步物流在途）
- **范围**：
  - 安装 `072_domestic_dispatch_v1.sql`；交互与业务流参考 `D:\try one\order-workbench\static\app.js` 与 [demo.html](./demo.html)。
  - 新增页面 `/dashboard/domestic-dispatch`（左侧一级菜单「国内发货」），5 个子页签：`下单` / `待安排` / `仓库处理中` / `历史订单` / `货代与路线`。
  - **下单**：国家 → 揽收商 / 报关方式（双清/正报）/ 渠道联动；搜索多选 ICEOS 商品库商品，每行填 `箱数 × 每箱件数`（每箱件数默认带出但可当场改），备注简写为「备注」；不展示路线与预计文字箱唛提示框。
  - **待安排（整票全字段可编辑）**：可改路线与地址联动、4 块箱唛与标识（**头程箱唛、海外仓箱唛、产品标签、额外箱唛**，均支持文字说明 + 真实本地文件多传/移除/下载打印）、票内搜索加款/删款、改箱数与每箱件数与贴标/备注（无整票备注、无装袋）；确认后下发给昕兰仓。
  - **仓库处理中**：
    - 运营编辑整票保存自动递增 `current_version` 并写 `scm_dispatch_revision`（含逐字段 diff 与完整快照）；支持「历史版本 / 一键回档」与「退回待安排」。
    - 昕兰仓手机号登录后看到顶部与字段级「修改高亮标注（原值 → 新值）」+「已知悉本次修改」按钮；可下载打印 4 类箱唛与标签；可填尾箱手填实发（自动算差异）、车牌号、板数、上传送货单图片、填采购入库单号/物流单号/实际出库日期。
    - 点「确认出库并同步至物流在途」后，事务内归档进「历史订单」并自动同步生成 ICEOS「物流在途」货票。
- **验收**：跑通「搜品下单 → 待安排改每箱件数并传箱唛 PDF/产品标签/额外箱唛 → 下发仓库 → 运营改单生成 v2 → 仓库端看到修改高亮并确认 → 运营回档测试 → 仓库回填实发与送货单并确认出库 → 历史订单可见且左侧『物流在途』立刻出现该票」。

---

## 五、直接发给 Codex 的启动 Prompt 模板（每包开场粘贴）

```text
请阅读根目录 AGENTS.md 和 docs/proposals/domestic-supply-chain-v1/spec.md，
本次仅执行【分包 X】（不要提前实现其他分包，严格遵守 spec.md 的 Explicit Non-Goals）。

硬约束：
1. 开写代码前，先用 10 行以内列出准备新建/修改的文件、迁移 SQL 和校验点，等我确认后再动手。
2. 禁止自行增加乐观锁、幂等表、自研队列、通用状态机、多层透传 Service/Repository 壳子，禁止逐层重复判空或 try/catch 吞错。
3. 视觉与交互参照 docs/proposals/domestic-supply-chain-v1/demo.html，直接融入现有 ICEOS 左侧导航外壳。
4. 完成后按 spec.md 第六节「4 步轻量验收」汇报结果，不写与本包无关的防御性测试。
```

---

## 六、每包收尾：4 步轻量验收与 3 条复审红线

每完成一个分包，严格按以下 4 步快速收口（不搞反复重型审查）：

1. **自动化底线（执行方完成）**：运行受影响单测、`npm run lint -- --max-warnings 0`、`npm run build`、`git diff --check`；含新 SQL 迁移的包在本地隔离库跑通一次安装并确认未改 `001–068` 旧迁移。
2. **轻量 Diff 复审（只查 3 条硬红线）**：
   - **权限与数据隔离**：外协仓/普通角色直链访问页面或接口时，是否在服务端被拦截且无采购价/成本/货值泄漏；
   - **核心数据口径与旧库安全**：未改动历史迁移、核心数量/差值/核销计算准确、缺失值不写成 `0`；
   - **反过度防御反弹**：未偷偷引入方案外的乐观锁、幂等表、多层抽象壳或吞错 `try/catch`。
   - *铁律*：以上 3 条无硬伤即通过，禁止以“假设并发/代码风格/理论上更稳”打回重做。
3. **浏览器主流程实测（人工 3 分钟）**：按本包「验收」条目用对应手机号角色亲手点一遍主流程，确认 F12 控制台无报错。
4. **独立 Commit 存档**：确认通过后单独 `git commit` 保存本包改动（如 `feat(scm): package 1 phone auth`），再开新会话进入下一分包。
