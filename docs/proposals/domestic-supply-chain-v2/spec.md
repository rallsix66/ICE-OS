# ICEOS 国内供应链协同升级 v2 · Codex 执行规格书

> **给执行方（Codex）的强制前置指令：**
> 1. 先读仓库根目录 [AGENTS.md](../../../AGENTS.md) 中的「控制复杂度与反过度防御（硬约束）」。
> 2. 本文是 **唯一执行边界**：严格按本文给定的 4 个分包顺序、数据库迁移（`085–087`）与权限口径直出实现；**交互流、列表列序与信息层次以同目录 [demo.html](./demo.html) 为功能参考，但所有前端视觉、组件、主题变量、字体间距与图标必须 100% 对齐 ICEOS 系统现有实现**（见下文「前端视觉与组件对齐铁律」）。
> 3. **每个分包写代码前，先用 ≤10 行列出准备新建/修改的文件、SQL 迁移和校验点**，确认无方案外防御后再动笔。
> 4. 未经本文明确要求，**禁止**自行引入：乐观锁/并发冲突合并、幂等键表、自研队列/重试机制、通用状态机/审批流引擎、多层 `Service/Repository/Adapter` 透传壳。
> 5. 严禁修改任何历史迁移（`00001–00052` 及 `db/catalog/001–084`）；新增迁移从 **`085`** 起递增，并接入 `prepare-instance.mjs` / `prepare-local-preview.mjs`（如项目现有脚本需要登记）。

---

## 一、v2 升级目标总览

本轮基于正式版真实使用反馈，聚焦 **「国内发货」** 与 **「采购下单」** 两大模块的效率、防错与闭环：

1. **国内发货（分包 1–3）**：
   - **提速不打断**：下单提交后、待安排下发仓库后、仓库确认出库后，均**不自动跳页、不自动弹详情**；所有保存/流转/删除操作统一弹明确成功提示（Toast）。
   - **单一保存按钮**：详情底部合并为**唯一「保存」按钮**，按角色权限一次性保存当前用户可编辑的全部内容；仅当订单资料部分在「仓库处理中」发生变化时递增版本并通知仓库。
   - **列表一眼辨状态**：去掉列表中的「商品明细」列与每行下方的折叠商品明细条；列表改为清晰多列（含独立 **合同号**、**物流单号**、**揽收商**、**箱数**、拆开的 **总重** 与 **总方数**）；列表行直接高亮 **「加急」** 与仓库处理中的 **「正常可发 / 异常暂停（如海关查验）」**，点进去前就一目了然。
   - **海外仓固定箱唛 + 路线大弹窗**：在「货代与路线」页新增「海外仓固定箱唛」配置（选定海外仓自动带出如 `BLJ-66584`）；路线地址框与弹窗加宽放大。
   - **角色与闭环补全**：外协国内仓账号可只读查看本仓「待安排」并可执行「确认出库」；新增「出库专员」独立出库登记块（出库单号 + 出库图片）与历史订单「未出库 / 已出库」筛选标记，且支持已出库后修改/退回并写修改记录；管理员可在历史订单修改全部字段（留版本记录 + 同步物流在途）及二次确认删除测试单（同步清理无修订历史的测试在途单）。
   - **附件与文字箱唛体验**：附件接口加 `ETag (sha256)` 校验提速；图片附件显示居中 **小眼睛图标** 点击弹出原图灯箱；PDF 附件点击在当前页弹出 **小窗预览浮层**（顶栏：文件名/放大/打印/下载/关闭）；待安排与仓库处理中的文字箱唛支持 **「预览 / 打印标签」**（默认 `100×100mm`，支持常用热敏尺寸、自定义宽高 mm 与字号，浏览器自动记住上次尺寸）。

2. **采购下单（分包 4）**：
   - **宽敞大弹窗 + 自动带价**：新建采购单弹窗加宽（≥880px），选品自动带出 ICE 商品库已知成本价作为默认采购单价（缺价留空不填 0，可手工改）。
   - **新品 / 待编货号闭环**：弹窗内支持「快速新建新品」直接建进 ICE 商品库（有临时货号直接写 `catalog_item_code`；暂无货号如泰文版/越南文版可留空标「待编货号」，由明清/大鹏接单时一次性补编正式货号，写入后不可静默覆盖，严守 [product-identity-standard-v1.md](../../product-identity-standard-v1.md)）。
   - **采购接单锁交期**：下单人不填交期，新单自然进入「待采购接单」；明清/大鹏对接工厂后填写预计交期并点「确认接单」，**交期立即锁定**（采购不可篡改，仅可写「跟进备注」；管理员可改交期并留修改记录），让「临期（≤3天）」与「已超期」真正起到催货与防忘单作用。
   - **采购页直接完成入库**：支持在采购页直接「登记入库」（分批/全量录入到货数 + 粘贴/上传入库单据图片 + 小眼睛预览），数量到齐自动进「已全部入库」；保留管理员「手动结单 / 修正入库数（留痕）」退路；首页聚水潭库存变动通知继续保留做双保险。

---

## 二、前端视觉与组件对齐铁律（与系统现有 UI 100% 统一）

`demo.html` 仅用于验证**交互流程、字段列序与状态层次**；落代码时**严禁照抄 `demo.html` 的静态 CSS 或另造第二套视觉风格**，所有改动必须与 ICEOS 系统内现有页面完全对齐：

1. **严格复用既有设计体系与 CSS 变量**：沿用 `src/ui/ice-v4/`（`workspace-shell.tsx`、`shell.module.css`、`data-surface.tsx` 的 `PageHeading` / `PageSearch` / `displayFact`、`product-picker.tsx`）以及页面现有 `data-ledger`、`data-segments`、`data-ice-write`、`data-ice-drawer` 属性与系统 CSS Token（确保无缝兼容 `appearance-menu.tsx` 的外观/主题切换，不写死孤立色值）。
2. **严格复用 `src/components/ui/` 既有组件**：
   - 弹窗/抽屉用 `Dialog` / `Sheet`；表单控件用 `Button`、`Input`、`Textarea`、`Select`、`ChoiceField`、`SingleDayPicker`、`Badge`；
   - **保存/操作成功提示（Toast）直接复用项目已有 `sonner`（`src/components/ui/sonner.tsx`）**，不手搓第二套 Toast；
   - 图标统一用项目已有的 `lucide-react`（如小眼睛 `Eye`、打印 `Printer`、锁 `Lock`、告警 `AlertTriangle`、加急 `Flame`），**禁止把 `demo.html` 里的 emoji（🔥/⚠/👁/🖨/🔒）带入正式前端代码**。
3. **严格遵守 `AGENTS.md` 页面小字原则**：不常驻堆砌“操作教程 / 功能说明”类副标题（如 `demo.html` 中用于演示的括号说明文字一律不写进正式 UI）；空值写「未提供」或「未填」，绝不写 `0`。

---

## 三、Explicit Non-Goals（v2 明确不做，禁止顺手实现）

以下内容 **全部不在 v2 范围**，执行与审查均不得擅自补写或作为阻断项：

- **不做路线头程箱唛自动模板/动态拼装引擎**（用户明确：货代路线箱唛后续再说，本期仅做「海外仓固定箱唛」文字带出）。
- **不做手机端专门布局 / 移动端 App**。
- **不做复杂审批流 / 改期申请单**（交期锁定后仅管理员可直接改并记审计/修改记录，不建申请-审批工作流）。
- **不做 PDF 服务端转图片 / OCR / 云端对象存储迁移**（附件继续走现有实例本地私有目录 + HTTP `ETag`/`304` 私有缓存 + 浏览器原生 `<iframe>` 预览）。
- **不做打印驱动插件 / LODOP / 客户端托盘服务**（文字箱唛直接用标准 CSS `@page { size: Wmm Hmm; margin: 0; }` + 隐藏打印 iframe / 独立打印窗口调用浏览器打印）。
- **不做商品库批量导入改造 / 货号自动生成器**（新品快速建品由王总或采购手填正式货号，不发明自动编号规则引擎）。
- **不做并发乐观锁 / 分布式锁 / 幂等键表 / 自研任务队列**（同 `AGENTS.md` 硬约束）。
- **不做批量重构现有「物流在途」「海外库存」「权限设置」无关页面**（仅在权限 v3 新增 1 个国内发货出库登记权限码、放开外协仓 `dispatch.confirm_outbound` 勾选）。

---

## 四、数据库增量设计（从 `085` 起递增，严禁改 `001–084`）

### 迁移 1：`db/catalog/085_dispatch_v2_fields_hold_and_overseas_marks.sql`（分包 1）

1. **`catalog.scm_dispatch_order` 新增 3 列**：
   - `contract_no text`（合同号，非必填，双清与正报均允许填写与修改）
   - `hold_status text NOT NULL DEFAULT 'normal' CHECK (hold_status IN ('normal', 'abnormal'))`（放行状态：`normal` 正常可发、`abnormal` 异常暂停如海关查验）
   - `hold_reason text`（异常原因简注，如「海关查验」，`hold_status='normal'` 时清空或忽略）
2. **新增 1 张配置表 `catalog.scm_overseas_warehouse_mark`**：
   - `country text NOT NULL`
   - `overseas_warehouse text NOT NULL`
   - `mark_text text NOT NULL DEFAULT ''`
   - `updated_by uuid REFERENCES public.profiles(id)`
   - `updated_at timestamptz NOT NULL DEFAULT now()`
   - `PRIMARY KEY (country, overseas_warehouse)`
   - 启用 RLS，回收 `PUBLIC` / `ice_p0_02_app_runner` 表权限，通过 `SECURITY DEFINER` 函数读写：
     - `catalog.read_overseas_warehouse_marks()`（`dispatch.view` 可读；或并入 `read_domestic_dispatch_active()` 返回 `overseasWarehouseMarks`）
     - `catalog.save_overseas_warehouse_mark(p_country text, p_warehouse text, p_mark_text text)`（`dispatch.manage` 可写）
3. **更新 `catalog.save_domestic_dispatch` 与查询函数**：
   - `create` / `save` / `send` 支持写入 `contract_no`、`logistics_no`（待安排阶段即可填写与保存）、`hold_status`、`hold_reason`；
   - **合并保存语义**（`intent = 'save'`）：
     - 若操作者有 `dispatch.manage` 且在 `pending` 或 `warehouse` 阶段：同时保存订单上半部分字段（含 `contract_no`、`hold_status`、`hold_reason`、`logistics_no`）与明细；若操作者同时具备 `dispatch.warehouse_work` 或 `dispatch.confirm_outbound` 且在 `warehouse` 阶段，**在同一个 `save` 调用里一并保存** `plate_no`、`pallets`、`purchase_inbound_no`、`logistics_no` 及每行 `actual_override`；
     - **版本递增规则（重要）**：在 `warehouse` 阶段调用 `save` 时，**仅当订单资料部分**（路线、计划出库、紧急程度、货物类型、入仓地址、海外仓、合同号、放行状态/异常原因、4 块箱唛文字、商品增删/箱数/每箱件数/备注）相对 `v_before` **确实产生 diff**，才调用 `dispatch_record_revision` 递增 `current_version` 并通知仓库；若管理员只改了车牌/板数/实发/单号，则不误触“运营改单”提醒。
   - 新增快捷切换放行状态的 `intent = 'toggle_hold'`（需 `dispatch.manage`，仅限 `warehouse` 阶段）：修改 `hold_status` 与 `hold_reason` 并记录一条版本快照（摘要如 `标记异常暂停：海关查验` 或 `恢复正常可发`），同步通知仓库。
   - **防误出库护栏**：在 `intent = 'archive'` 中检查 `IF o.hold_status = 'abnormal' THEN RAISE EXCEPTION '该单当前为异常暂停状态，请先恢复正常可发后再出库' USING ERRCODE='22023'; END IF;`。
   - `read_domestic_dispatch_archived_page` 的 `p_search` 扩展匹配 `o.contract_no` 与 `o.carrier`（与前端活跃页搜索口径一致）。

### 迁移 2：`db/catalog/086_dispatch_v2_outbound_clerk_and_admin_history.sql`（分包 2）

1. **权限 v3 增量（扩展 `catalog.validate_access_role_v3`）**：
   - 将 `dispatch.confirm_outbound` 的允许角色类型从 `ARRAY['internal']` 扩展为 **`ARRAY['internal', 'domestic_warehouse']`**，并为既有 `preset_key = 'domestic_warehouse'` 角色补授 `dispatch.confirm_outbound`（若尚未拥有）。
   - 新增 1 个独立权限码：**`('dispatch.outbound_register', 'dispatch.view', ARRAY['internal'])`**（中文名：「出库资料登记」，专供「专门做出库的同事」勾选，无须授予管理员或 `dispatch.manage`）。
   - `catalog.scm_dispatch_read_options` 的 `capabilities` 增加 `'canOutboundRegister', catalog.has_permission('dispatch.outbound_register')` 和 `'isAdmin', catalog.is_admin()`。
2. **外协仓查看「待安排」**：
   - 更新 `catalog.read_domestic_dispatch_active()` 与 `catalog.read_domestic_dispatch()`：
     - 移除 `AND (v_can_manage OR o.stage = 'warehouse')` 限制，改为在 `v_warehouses IS NULL OR o.warehouse_code = ANY(v_warehouses)` 范围内，**所有拥有 `dispatch.view` 的账号均可查看本仓的 `pending`（只读）与 `warehouse` 订单**；
     - 同步更新 `catalog.domestic_dispatch_attachment` 的 `read` 分支：允许有 `dispatch.view` 且命中本仓的账号读取 `pending` 阶段附件（以便提前预看箱唛），写/删仍严格校验 `dispatch.manage` / `delivery_slip` / `outbound_doc`。
3. **出库专员独立出库登记字段与附件类型**：
   - `catalog.scm_dispatch_order` 新增 4 列：
     - `outbound_reg_status text NOT NULL DEFAULT 'pending' CHECK (outbound_reg_status IN ('pending', 'done'))`（`pending` 未出库 / `done` 已出库）
     - `outbound_reg_no text`（出库同事填写的出库单号）
     - `outbound_reg_at timestamptz`（标记已出库时间）
     - `outbound_reg_by uuid REFERENCES public.profiles(id)`
   - `catalog.scm_dispatch_attachment` 的 `kind` 约束扩展新增 **`'outbound_doc'`**（出库登记图片，仅允许图片格式 `.jpg/.jpeg/.png/.webp/.gif`）。
   - `catalog.domestic_dispatch_attachment` 允许拥有 `dispatch.outbound_register`（含管理员）的用户在 `warehouse` 或 **`archived`** 阶段上传/移除 `kind = 'outbound_doc'` 附件，**并自动调用 `dispatch_record_revision` 写入修改记录**（摘要：`更新出库登记图片`）。
   - `catalog.save_domestic_dispatch` 新增 `intent = 'outbound_register'`（需 `dispatch.outbound_register`，允许在 `warehouse` 和 `archived` 阶段执行）：
     - 保存 `outbound_reg_no` 与 `outbound_reg_status`（支持设为 `'done'` 已出库，也支持留退路改回 `'pending'` 未出库，或已出库后继续修改 `outbound_reg_no`）；
     - 每次变动自动调用 `dispatch_record_revision` 写版本记录（摘要如 `登记出库资料` / `修改出库资料` / `退回未出库`）；
     - 同步调整 `catalog.dispatch_snapshot` 与 `catalog.dispatch_record_revision`，把 `outbound_reg_status`、`outbound_reg_no` 及 `outbound_doc` 附件纳入快照与 diff。
   - `read_domestic_dispatch_archived_page` 新增可选过滤参数 `p_outbound_status text DEFAULT NULL`（`'all'` / `'pending'` / `'done'`），支持历史订单顶部「全部 / 未出库 / 已出库」筛选，并在返回结果中带回 `pendingOutboundCount` 与 `doneOutboundCount`。
4. **历史订单：仅管理员全字段修改（留痕 + 同步在途）与删除测试单（联动清理在途）**：
   - `catalog.save_domestic_dispatch` 新增 **`intent = 'admin_edit_archived'`**（严格校验 `catalog.is_admin()` 且 `o.stage = 'archived'`）：
     - 允许修改路线/地址/海外仓/合同号/箱唛文字/商品明细（含增删款、箱数、每箱件数、实发件数、备注）/车牌/板数/采购入库单号/物流单号/实际出库日期/出库登记单号与状态；
     - 必须调用 `dispatch_record_revision(p_order, v_actor, v_before, '管理员修改历史单')` 写入历史版本 diff；
     - 同步更新 `catalog.shipment`（`market`, `customs_method`, `waybills_text`, `purchase_order`, `dispatched_text` where `id = o.synced_shipment_id AND source_key = 'domestic_dispatch'`）与 `catalog.shipment_item`（按 `item_key = i.id::text` 更新已有行 `shipped_quantity` / `source_note` / `product_id` / `source_sku` / `product_name_raw`，插入新增行；对已移除且无不可变修订引用的明细行予以删除，若已被人工在途修订引用则保留并把 `shipped_quantity` 拦截提示）。
     - 同步允许管理员在 `archived` 阶段通过 `domestic_dispatch_attachment` 增删 4 类箱唛/标签与送货单附件，同样调用 `dispatch_record_revision` 留痕。
   - `catalog.delete_domestic_dispatch(p_order uuid)`（严格校验 `catalog.is_admin()`，返回被删附件的 `storage_path[]` 供服务端删本地文件）：
     - 支持删除 `pending` / `warehouse` / `archived` 任意阶段测试订单；
     - 若 `o.synced_shipment_id IS NOT NULL`：检查该 `shipment` 是否存在 `shipment_revision`、`shipment_item_revision` 或 `shipment_item_association_revision` 不可变历史记录；
       - 若存在：抛出清晰业务错误（`ERRCODE='22023'`, `'该单已在「物流在途」产生人工修订记录，无法直接删除'`）；
       - 若不存在：事务内先将 `scm_dispatch_order.synced_shipment_id` 置空或删除 `scm_dispatch_order`（连带删除 `scm_dispatch_attachment`、`scm_dispatch_revision`、`scm_dispatch_order_item`），再删除对应的 `catalog.shipment_item` 与 `catalog.shipment`（限定 `source_key = 'domestic_dispatch'`）。

### 迁移 3：`db/catalog/087_procurement_v2_lock_receive_and_new_items.sql`（分包 4）

1. **`catalog.scm_purchase_order` 新增 4 列**：
   - `expected_date_locked boolean NOT NULL DEFAULT false`（采购首次确认交期后立即置 `true`）
   - `progress_note text`（采购跟进备注，如工厂延期原因/包材进度，不覆盖锁定交期）
   - `closed_manually boolean NOT NULL DEFAULT false`（尾数不补时管理员手动结单退路）
   - `closed_at timestamptz`
2. **新增 2 张轻量记录表（均为业务必需，非通用框架）**：
   - `catalog.scm_purchase_receipt`（采购到货入库记录 + 单据图片登记）：
     - `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`
     - `order_id uuid NOT NULL REFERENCES catalog.scm_purchase_order(id) ON DELETE CASCADE`
     - `qty integer NOT NULL CHECK (qty <> 0)`（正数为登记入库，管理员纠错可记负数冲红）
     - `note text`（入库说明/纠错原因）
     - `file_name text`、`storage_path text`、`size_bytes integer`、`sha256 text`（可选随单上传的送货单/入库单图片，单文件 ≤ 20MB，复用本地私有目录）
     - `created_by uuid NOT NULL REFERENCES public.profiles(id)`、`created_at timestamptz NOT NULL DEFAULT now()`
   - `catalog.scm_purchase_log`（交期修改与手动结单的最小修改记录）：
     - `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`
     - `order_id uuid NOT NULL REFERENCES catalog.scm_purchase_order(id) ON DELETE CASCADE`
     - `action text NOT NULL`（`accept_date` / `admin_change_date` / `assign_code` / `receive` / `admin_adjust_receive` / `manual_close`）
     - `detail jsonb NOT NULL`（记录 `old` → `new`、`reason`）
     - `actor_id uuid NOT NULL REFERENCES public.profiles(id)`、`created_at timestamptz NOT NULL DEFAULT now()`
   - 两张表均启用 RLS，回收直连权限，通过 `SECURITY DEFINER` 函数读写。
3. **核心 SQL 函数更新与新增**：
   - **默认采购单价带出**：
     - 更新 `catalog.create_procurement_orders`：插入时自动关联 `catalog.item_current` → `catalog_private.item_financial_revision`，若 `payload->'cost'->>'state' = 'observed' AND payload->'cost'->>'meaning' = 'value'` 且 `raw` 为合法正数/非负数，则将其作为默认 `unit_price` 写入（也可接收下单表单里已预填/修改的 `unit_price[]`；无已知价时存 `NULL`，绝不填 `0`）；
     - 更新 `catalog.search_procurement_products`：若操作者具备 `procurement.view_price`，一并返回 `defaultUnitPrice`（来自 `item_financial_revision`），供新建弹窗选中商品后即时回显。
   - **新品快速建品与补编货号**（严格遵守 `catalog_item_origin_xor` 与 `product-identity-standard-v1.md`）：
     - 新增 `catalog.create_procurement_new_product(p_name_cn text, p_ice_code text, p_spec text, p_factory text)`（需 `procurement.create`）：
       - 取最新已发布 `baseline_release.id`；
       - 插入 `catalog.catalog_item(first_release_id, new_product_confirmed, confirmation_ref)`（`new_product_confirmed = true`）；
       - 若 `nullif(btrim(p_ice_code), '') IS NOT NULL`：插入 `catalog.catalog_item_code`（重码由唯一约束报 `23505`）；若为空则暂不插 `catalog_item_code`（前台标「待编货号」）；
       - 插入 `catalog.item_revision(revision=1, ...)` 与 `catalog.item_current(revision=1, financial_revision=NULL)`；
       - 返回新商品信息（与 `ProcurementProduct` 同结构），弹窗直接选中加入下单清单。
     - 新增 `catalog.assign_procurement_product_code(p_order uuid, p_ice_code text)`（需 `procurement.fill_date` 且订单在本人范围内，或管理员）：
       - 检查该商品当前**尚无** `catalog.catalog_item_code`（已有货号禁止覆盖，抛出 `CATALOG_CODE_IMMUTABLE`）；
       - 插入 `catalog.catalog_item_code`，追加 `catalog.item_revision`（`revision + 1`, `reason = 'PROCUREMENT_CODE_ASSIGNED'`），更新 `item_current.revision`，写入 `scm_purchase_log`。
   - **预计交期锁定与跟进备注**：
     - 更新 `catalog.set_procurement_expected_date(p_order uuid, p_date date, p_reason text DEFAULT NULL)`：
       - 当 `expected_date_locked = false`：拥有 `procurement.fill_date`（且在范围内）的用户可填预计交期，**同时置 `expected_date_locked = true`、`status = 'producing'`**，记入 `scm_purchase_log(action='accept_date')`；
       - 当 `expected_date_locked = true`：**仅 `catalog.is_admin()` 可修改**（非管理员抛出 `22023`「预计交期已锁定，如需修改请联系管理员」），修改后记入 `scm_purchase_log(action='admin_change_date', detail={old, new, reason})`。
     - 新增 `catalog.set_procurement_progress_note(p_order uuid, p_note text)`（需 `procurement.fill_date` 且在范围内，或管理员）：随时更新采购跟进备注，不影响锁定交期。
   - **采购页登记入库、传单据图片与退路结单**：
     - 新增 `catalog.record_procurement_receipt(p_order uuid, p_qty integer, p_note text, p_file jsonb DEFAULT NULL)`：
       - `p_qty > 0`：需 `procurement.fill_date`（在范围内）或管理员；累加 `received_qty`，若 `received_qty >= qty` 自动置 `status = 'done'`；
       - `p_qty < 0`（冲红纠错）：**仅 `catalog.is_admin()`**，确保 `received_qty + p_qty >= 0`，若回落后 `< qty` 且未手动结单则恢复 `status = 'producing'`；
       - 写 `scm_purchase_receipt` 与 `scm_purchase_log`。
     - 新增 `catalog.close_procurement_order(p_order uuid, p_close boolean, p_reason text)`（仅 `catalog.is_admin()`）：手动结单（尾数不补）或取消结单重开，写 `scm_purchase_log`。
   - 更新 `catalog.read_procurement_orders_page`：返回 `expectedDateLocked`、`progressNote`、`closedManually`、`receipts`（含单据图片元数据）、`logs`（修改记录），以及 `status = 'done' OR closed_manually OR received_qty >= qty` 作为归档「已全部入库/已结单」条件。

---

## 五、4 个分包任务单（按顺序交给 Codex 执行）

### 分包 1：国内发货列表改造、合同号/异常状态、合并保存与海外仓箱唛

- **数据库**：新增 `db/catalog/085_dispatch_v2_fields_hold_and_overseas_marks.sql`（按第四节迁移 1）。
- **页面与交互**（`src/features/domestic-dispatch/`）：
  1. **不自动跳页/弹窗 + 统一 Toast**：
     - `下单` 提交后留在「下单」页，清空已填商品与表单，弹顶部 Toast「已提交发货单 DD-xxx」；
     - `待安排` 点「确认并下发仓库」后留在「待安排」页，关闭当前弹窗，弹 Toast「已下发仓库」；
     - `仓库处理中` 点「确认出库并同步在途」后留在当前页，关闭弹窗，弹 Toast「已确认出库并同步至物流在途」；
     - 任何「保存」成功后弹明确 Toast（如「已保存」或「已保存并通知仓库 v2」）。
  2. **列表极简化与显眼标记**：
     - 去掉列表中的「商品明细」列，**彻底移除每行下方的 `<details>▸ 商品明细 N 款</details>`**；
     - `待安排` 列表列：`标记 | 票号 | 国家 | 合同号 | 物流单号 | 揽收商 | 箱数 | 总重 | 总方数 | 计划出库 | 操作`；
     - `仓库处理中` 列表列：`放行状态 | 票号 | 国家 | 合同号 | 物流单号 | 揽收商 | 箱数 | 总重 | 总方数 | 计划出库 | 操作`；
     - **显眼标记（不点进详情就能一眼看出）**：
       - **加急**：行左侧红色竖条 + 显眼红标 `加急`；
       - **异常暂停（海关查验等）**：行左侧琥珀色竖条 + 柔和浅琥珀背景 + 显眼徽标 `异常暂停` + 原因短字（如 `海关查验`）；正常单显眼绿标 `正常可发`；
       - **仓库端有修改**：票号旁醒目橙色小标 `运营改单 vN`；
     - `仓库处理中` 顶部加快捷筛选胶囊：`全部 | 正常可发 | 异常暂停 | 加急`；`待安排` 加 `全部 | 加急`；
     - 管理员/运营可在 `仓库处理中` 列表行或详情内一键切换「标记异常暂停（可选预设：海关查验 / 资料待补 / 自定义）」或「恢复正常可发」；异常暂停状态下禁止点击「确认出库」并给出明确提示。
     - 顶部搜索框支持匹配：**票号、合同号、物流单号、国家、揽收商、商品货号/品名**。
  3. **详情字段 & 合并保存按钮**：
     - **「下单」页不显示合同号、物流单号与箱唛**（保持下单最轻量）；`合同号`（非必填，placeholder「正报填写，双清亦可回补」）和 `物流单号`（非必填，可提前填）在**待安排、仓库处理中、历史订单**详情内全部展示且可编辑；
     - 详情底部**合并为唯一一个「保存」按钮**（不再分「保存订单资料」和「保存出库资料」）；
     - 选定「海外仓」时，若当前单的「海外仓箱唛」为空（或刚切换海外仓），自动带出该海外仓配置的固定箱唛文字（仍可手工改）。
  4. **货代与路线升级**：
     - 页签顶部新增 **可伸缩折叠的「海外仓固定箱唛」** 配置区块（**默认收起**，仅展示紧凑标题栏与已配置仓数，不挤占货代路线表空间；点击「展开设置 / 收起」展开展示 `国家 | 海外仓 | 固定箱唛文字 | 操作`，支持就地保存）；
     - 货代路线表格完整展示多行入仓地址（不截断成一行）；新增/编辑路线弹窗加宽（≥860px），「入仓地址」改为大号多行 `<textarea rows={4}>`。
- **验收**：下单/下发不跳页且有 Toast；列表拆开总重与总方数、无商品明细列与折叠条、物流单号与合同号独立成列且可搜；加急与异常暂停在列表一眼区分、异常单不能误出库；底部只有一个保存按钮；配好海外仓固定箱唛后新单自动带出。

---

### 分包 2：国内发货角色闭环（仓库看待安排+出库、出库专员登记区、管理员历史修改与删除）

- **数据库**：新增 `db/catalog/086_dispatch_v2_outbound_clerk_and_admin_history.sql`（按第四节迁移 2）。
- **权限配置界面**（`src/features/access/`）：
  - 在角色权限配置中暴露 `dispatch.outbound_register`（「出库资料登记」），并允许 `domestic_warehouse` 类型角色勾选 `dispatch.confirm_outbound`（「确认出库」）。
- **页面与交互**（`src/features/domestic-dispatch/`）：
  1. **外协国内仓账号**：
     - 顶部页签可见 `待安排`（只读查看本仓即将发出的票，知道后续货量）、`仓库处理中`（可保存出库信息 + **可执行「确认出库并同步在途」**）、`历史订单`；
     - 在 `待安排` 详情中所有编辑控件只读，无保存/下发按钮，但可预览/打印箱唛。
  2. **出库专员独立「出库登记」区 + 历史订单状态标记**：
     - 在 `仓库处理中` 与 `历史订单` 详情内新增独立卡片 **「出库登记（出库专员）」**：包含 `出库单号` 输入框、`出库图片` 粘贴/上传区（`kind='outbound_doc'`，仅图片）、`出库状态` 切换/确认按钮（`标记已出库` / 已出库后支持继续改单号、补图/删图，或点 `改回未出库` 留退路）；
     - 每一次修改出库单号、图片或状态，自动写进该单「历史版本」记录；
     - `历史订单` 列表新增首列 **「出库状态」**：直观绿标 `已出库` / 琥珀标 `未出库`；顶部加快捷筛选胶囊：`全部 | 未出库 | 已出库`（带计数）。
  3. **历史订单仅管理员修改与删除**：
     - 管理员点开 `历史订单` 详情，所有业务字段（路线、合同号、箱唛、商品、实发、物流单号、出库登记等）均放开可改，点底部「保存」自动写入「历史版本」diff，并同步更新关联的「物流在途」记录；
     - 仅管理员在 `待安排` / `仓库处理中` / `历史订单` 详情顶栏看到红色「删除订单」按钮，点击弹出**二次确认弹窗**（说明若已同步物流在途将一并清理测试记录），确认后事务内删除并清理磁盘附件文件，弹 Toast「已删除订单」。
- **验收**：仓库账号可看本仓待安排（不可改）并可把正常单确认出库；出库专员账号仅勾「出库资料登记」权限即可填出库单号/传图并切换已出库/未出库，历史列表一眼区分且有修改记录；管理员修改历史单自动留版本记录且「物流在途」同步更新；管理员可删除测试单且「物流在途」测试记录一并清理。

---

### 分包 3：附件提速缓存、图片小眼睛灯箱、PDF 小窗预览与文字箱唛标签打印

- **后端提速**（`src/app/api/domestic-dispatch/attachments/route.ts` & `src/features/domestic-dispatch/server/attachments.ts`）：
  - `GET /api/domestic-dispatch/attachments?id=...` 先读 DB 元数据（切换 `withReadOnlyAppDb`）拿到 `sha256`；
  - 比对请求头 `If-None-Match` 与 `"<sha256>"`：命中直接返回 `304 Not Modified`（**跳过磁盘 `readFile` 和文件传输**）；
  - 未命中再读磁盘文件，响应头改为 `ETag: "<sha256>"`、`Cache-Control: private, max-age=300, must-revalidate`（既保权限安全又让重复预览/打印秒开）。
- **前端组件**（`src/features/domestic-dispatch/`，可抽 1 个轻量附件预览与打印组件供 4 类箱唛、送货单、出库图片复用，后续分包 4 采购单据图片亦可复用）：
  1. **图片附件（含粘贴上传的图片）**：
     - 以紧凑缩略图卡片展示，图片正中显示清晰的 **小眼睛图标（Eye）** 提示可放大；
     - 点击缩略图弹出原图灯箱（支持查看原图、打印、下载、关闭）；保留删除按钮（有权限时）。
  2. **PDF 附件（箱唛/产品标签）**：
     - 点击文件名或「预览」，在当前页面弹出 **小窗预览浮层**（参考飞书表格交互：紧凑顶栏含 `📎 文件名`、`放大/新标签打开`、`打印`、`下载`、`关闭 ×`，主体内嵌 `<iframe>` 直接展示 PDF 内容），不用为了看内容每次跳新窗口打印。
  3. **文字箱唛标签预览与打印**（仅在待安排、仓库处理中、历史详情的 4 块箱唛区生效）：
     - 只要文字框有内容，右侧/下方出现 **「预览 / 打印标签」** 按钮（仓库与运营均可点）；
     - 弹窗内左侧/上方为打印参数：
       - 常用热敏尺寸一键切换：`100×100mm`（默认）、`100×150mm`、`70×50mm`、`A4`；
       - 自定义 `宽 (mm)` × `高 (mm)`、`字号 (pt)`、`显示边框` 开关；
       - 浏览器 `localStorage` 自动记住上次使用的尺寸与字号，仓库电脑调好一次后以后每次自动沿用；
     - 弹窗主体为**等比例实时预览画布**（居中粗体清晰呈现文字，支持多行换行）；
     - 点「打印标签」时生成干净打印文档注入 `@page { size: Wmm Hmm; margin: 0; }` 并触发打印，仅打印标签本身不带页面杂项。
- **验收**：同一份 5MB 箱唛 PDF 第二次点击预览网络返回 304 秒开；粘贴图片后立刻出现带小眼睛的缩略图，点开看原图；点 PDF 直接小窗预览；输入文字箱唛（如 `BLJ-66584`），点「预览 / 打印标签」可调尺寸、刷新页面记住上次尺寸并可正确呼出打印预览。

---

### 分包 4：采购下单闭环重做（大弹窗、默认单价、新品待编货号、交期锁定、采购页入库传图）

- **数据库**：新增 `db/catalog/087_procurement_v2_lock_receive_and_new_items.sql`（按第四节迁移 3）。
- **附件接口**：新增 `src/app/api/procurement/receipts/route.ts`（参照 `domestic-dispatch/attachments/route.ts`，校验 `procurement.view` + 订单范围权限，支持图片 `ETag` 预览与下载，单文件 ≤ 20MB，仅允许图片）。
- **页面与交互**（`src/features/procurement/`）：
  1. **新建采购单大弹窗（≥880px）**：
     - 宽度放大、间距舒展；选中 ICE 商品库商品后，若有已知进货价自动带出到该行「采购单价」输入框（无价留空不填 0，下单人可改）；
     - 选品区旁新增 **「＋ 快速新建新品」** 折叠/子表单：填 `品名（必填）`、`货号（选填，留空则标「待编货号」）`、`规格（选填）`、`工厂（选填）`，提交后直接建进 ICE 商品库并加入本次已选商品清单；
     - 弹窗不放预计交期，下达后单子明确进入「待采购接单」。
  2. **列表筛选与「待编货号」补编**：
     - 顶部筛选：`未到齐 | 待采购接单 | 工厂生产中 | 已超期 | 临期（≤3天） | 待财务定开票 | 已全部入库`；
     - 货号为空的商品在列表醒目标注 **`待编货号`**；明清/大鹏或管理员可就地点 **「补编货号」** 录入正式货号（一次写入商品库，不可重复覆盖，写操作日志）。
  3. **采购接单 & 交期锁死 + 跟进备注**：
     - 「待采购接单」行的预计交期列显示日期选择 + 显眼主按钮 **「确认接单」**；采购填完日期点确认后，状态变为「工厂生产中」且交期显示 **🔒 已锁定**，采购不可再改日期；
     - 交期下方/详情提供 **「跟进备注」**，采购可随时记录工厂延期或生产进度；
     - 仅管理员在锁定交期旁看到「修改交期」按钮（须填修改原因，写入修改记录，弹窗/抽屉可查全部变更日志）。
  4. **采购页直接「登记入库」+ 单据图片 + 退路**：
     - 未到齐的订单行提供 **「登记入库」** 按钮，弹窗内填 `本次到货数量`、`备注`、粘贴/上传 `送货单/入库单图片`；提交后累加 `已入库`，列表可点开查看历次入库记录与单据图片（带小眼睛放大预览）；
     - 到齐后自动归入「已全部入库」；管理员可点「修正入库数（冲红）」或「手动结单（尾数不补）」并在日志中留痕；
     - 首页聚水潭库存变动通知「一键核销至采购单」继续兼容保留。
- **验收**：大弹窗选老品自动带出商品库已知成本价；新建新品留空货号下单后，明清登录看到「待采购接单」和「待编货号」，补编正式货号后商品库同步可见且不可覆盖；明清填交期点「确认接单」后交期锁定不能再改，但可写跟进备注；明清直接在采购页登记入库并粘贴送货单图片（小眼睛可放大），到齐自动进「已全部入库」；管理员可改锁定交期/冲红/结单且全部有修改记录。

---

## 六、直接发给 Codex 的启动 Prompt 模板（每包开场粘贴）

```text
请阅读根目录 AGENTS.md 和 docs/proposals/domestic-supply-chain-v2/spec.md，
本次仅执行【分包 X】（不要提前实现其他分包，严格遵守 spec.md 的前端视觉对齐铁律与 Explicit Non-Goals）。

硬约束：
1. 开写代码前，先用 10 行以内列出准备新建/修改的文件、SQL 迁移（严禁改动 001–084 历史迁移）和校验点，等我确认后再动手。
2. 禁止自行增加乐观锁、幂等表、自研队列、通用审批/状态机引擎、多层透传 Service/Repository 壳子，禁止逐层重复判空或 try/catch 吞错。
3. 交互流与字段列序参照 docs/proposals/domestic-supply-chain-v2/demo.html，但所有前端样式、主题变量、组件（src/ui/ice-v4/ 与 src/components/ui/ 含 sonner Toast）和图标（lucide-react）必须 100% 与 ICEOS 系统现有前端对齐，不得照抄 demo 的静态样式、emoji 或演示说明文案。
4. 完成后按 spec.md 第七节「4 步轻量验收」汇报结果，不写与本包无关的防御性测试。
```

---

## 七、每包收尾：4 步轻量验收与 3 条复审红线

1. **自动化底线（执行方完成）**：运行受影响单测、`npm run lint -- --max-warnings 0`、`npm run build`、`git diff --check`；含新 SQL 迁移的包（分包 1、2、4）在本地隔离库跑通一次安装并确认未改 `001–084`。
2. **轻量 Diff 复审（只查 3 条硬红线）**：
   - **权限与数据隔离**：外协仓不能改「待安排」也不能跨仓读单；出库专员仅可操作出库登记区；非管理员不能删单、不能改历史单主体、不能改已锁定采购交期；无采购价/成本泄漏；
   - **核心数据口径与旧库安全**：未改 `001–084`；历史单修改/删除与「物流在途」联动准确；新品补编货号严守不可覆写；缺失单价/重方不写 `0`；
   - **反过度防御反弹**：未偷偷引入方案外乐观锁、幂等表、审批流引擎、多层抽象壳或吞错 `try/catch`。
3. **浏览器主流程实测（人工 3 分钟）**：用管理员、外协仓、出库专员、采购（明清）账号实测本包核心路径，确认 Toast 反馈清晰、F12 无报错。
4. **独立 Commit 存档**：确认通过后单独 `git commit`（如 `feat(scm-v2): package 1 dispatch list hold and unified save`），再开新会话进入下一分包。
