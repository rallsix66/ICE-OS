# ICEOS 精细化权限与多方协作升级 v3 · Codex 执行规格书

> **给执行方（Codex）的强制前置指令：**
> 1. 先读仓库根目录 [AGENTS.md](../../../AGENTS.md) 中的「审查与执行：控制复杂度与反过度防御（硬约束）」。写 Next.js 代码前，先读 `node_modules/next/dist/docs/` 中对应版本文档。
> 2. 本文是 **唯一执行边界**：严格按本文给定的 4 个分包顺序、数据库迁移（`082`–`084`）、权限码清单与安全红线直出实现；**交互结构与弹窗样式以同目录 [demo.html](./demo.html) 为参考**，严格长在现有 ICEOS `ice-v4` 视觉体系与左侧导航壳（`src/ui/ice-v4/workspace-shell.tsx`）内。
> 3. **每个分包动笔写代码前，先用 ≤10 行列出准备新建/修改的文件、SQL 迁移和校验点**，经用户确认无方案外防御后再实现。
> 4. 严格执行「页面 / Server Action / Route → 业务函数 → SQL」直达路径。未经本文明确点名，**禁止**引入 ABAC/规则表达式引擎、一人多角色叠加合并、审批流或临时授权、乐观锁、分布式锁、跨请求权限缓存、Better Auth `cookieCache`、多层透传 `Service/Repository/Adapter/PolicyEngine` 壳、内部函数逐层判空、或吞错 `try/catch`。
> 5. **前端弹窗硬规范**：权限设置与修改密码全页面**严禁调用浏览器原生 `window.confirm` / `window.alert`**，所有未保存离开确认、删除角色确认、删除账号确认、修改密码一律使用项目既有 `@/components/ui/dialog` 组件。
> 6. 保留当前工作区所有未提交业务改动作为起点基线；**严禁修改任何历史迁移（`00001–00052`、`db/catalog/001–080`）**，严禁触碰正式库、60650 验收库或清理 `.local/`、`.agents/`、`.codex/`、`out/`。

---

## 一、本轮目标与核心模型

解决 ICEOS 现有权限设置（`043`/`050`/`060`/`069`）中「菜单权限粗粒度」「写操作硬编码在 `preset_key` 与 `is_admin()`」「国内仓硬编码 `xinlan`」「数据范围分散难管」「无法安全接入外协仓与源头工厂」五类瓶颈，建成一套**“角色统一收口功能权限 + 具体数据范围、内外双层硬隔离、账号管理极简只绑角色”**的权限体系：

1. **三类普通角色主体（`role_type`，创建后不可跨类修改）+ 独立「系统管理员」开户选项**：
   - `系统管理员`（`public.role.name = 'admin'`）：在「账号管理 → 新增账号」分配角色下拉首位提供（替代原含糊的「管理员 / 运营」），天然拥有全站全部权限（含接口管理、权限设置、全量数据范围），已有系统管理员不可在此降权或删除。
   - `internal`（公司内部角色）：面向负责人、运营、采购、财务等内部成员，可在全站 24 项业务权限树中自由组合（系统管理页仍仅归系统管理员）。
   - `domestic_warehouse`（外部·国内仓角色）：面向广州昕兰仓及后续多国内仓。**库存数据属于敏感流转数据，严格不对外部开放**；服务端与界面双层白名单锁定仅可勾选「国内发货（查看 + 仓库作业）」与「ICE 商品库（基础资料，绝无成本价）」，角色强制绑定具体国内仓，未绑返回 0 条。
   - `factory`（外部·源头工厂角色）：面向后续接入的源头合作工厂。**库存数据严格不对外部开放**；服务端与界面双层白名单锁定仅可勾选「采购下单（查看本厂单 + 填写交期 + 独立开关查看采购单价）」与「ICE 商品库（仅本厂供货商品的基础资料，绝无成本价）」，角色强制绑定具体工厂，未绑返回 0 条。
2. **「角色管理」统一收口功能权限 + 具体数据范围（单一事实源，类似喜运达）**：
   - **「功能权限」页签**：24 项固定权限码的 3 列可折叠树形勾选，支持父子联动，对 5 项金额权限标 **`金额`** 敏感徽标、对 2 项库存查看权限标 **`库存`** 敏感徽标。
   - **「数据范围」页签（按已勾选的功能权限动态渲染，未勾版块不出现）**：
     - 勾了海外库存 → 配置「海外仓库」（`全部海外仓` / `指定海外仓`，直接按市场勾选具体海外仓）；
     - 勾了物流在途 → 配置「物流市场」（`全部物流市场` / `指定物流市场`，直接勾选具体国家物流）；
     - 勾了采购下单 → 配置「采购单范围」（内部：`全部采购单` / `仅指派给本人`；外部工厂锁定 `指定生产工厂` 并直接勾选/添加具体工厂）；
     - 勾了国内发货 → 配置「国内发货范围」（内部：`全部国内发货单` / `指定国内仓`；外部国内仓锁定 `指定国内仓` 并直接勾选/添加具体国内仓）。
   - **「复制角色」快捷操作**：支持一键复制现有角色的全部功能权限与数据范围生成新角色草稿，新增一家合作工厂或一个国家运营角色只需改名称与对应工厂/仓库即可。
3. **「账号管理」彻底瘦身 + 账号删除（替代停用）+ 完整密码链路**：
   - **彻底移除账号管理中的「数据范围」页签与表格操作列「数据范围」按钮**；账号只管姓名、手机号、初始密码、分配角色、重置密码和删除，彻底消除“角色和账号两头配范围”的割裂感。
   - 账号弹窗内提供**默认收缩的树状权限与数据范围预览条**（单行摘要，点开才看按版块分组的完整树状权限与生效范围）。
   - 账号列表取消「停用」与状态筛选，改为 **「删除」**（带系统弹窗二次确认）：无历史引用账号物理删除；已有采购单/发货单/操作记录的账号执行**销户归档**（销毁 Better Auth 登录凭据与会话、释放手机号可重新开户、解绑角色不占角色人数、从列表彻底隐藏，同时保留历史单据与审计姓名不断链）。
   - **密码三处入口**：
     - 开户：新增账号弹窗填「初始密码（至少 8 位）」+「随机生成」；
     - 管理员重置：编辑账号弹窗第 2 页签「重置密码」（立即生效并留审计）；
     - 本人自助改密：收进**右上角账号名下拉菜单**（点 `姓名 · 角色 ▾` 展开「修改密码」「退出登录」），不占用左侧边栏空间。
4. **4 项原管理员独占操作正式下放 + 采购单价独立开关**：
   - **海外库存确认 SKU 对应**（`inventory.overseas.confirm_mapping`，限定在角色授权海外仓内）；
   - **国内发货确认出库**（`dispatch.confirm_outbound`，含确认出库同步物流在途 & 历史单补录运单号）；
   - **编辑物流货票**（`shipment.edit`，限定在角色授权物流市场内，含资料编辑、商品关联、手工修正、合票决定）；
   - **维护商品资料（编辑与采用新品）**（`catalog.edit`，含非价格资料修订、首次补录货号、采用飞书商品来源新增与更新；不含成本价修改）；
   - **查看采购单价**（`procurement.view_price`，独立默认关闭开关；无权限时服务端不下发 `unitPrice`；对内部和源头工厂均独立可控）。

---

## 二、Explicit Non-Goals（本轮明确不做，禁止顺手实现）

以下事项**全部不在本轮范围**，执行与审查均不得擅自补写或作为验收阻断项：

- **不做一人多角色叠加**：每个普通账号仍只绑定 1 个角色；不在账号侧再叠加额外的数据范围覆盖层。
- **不做重型权限引擎 / 临时授权 / 审批流 / 字段自定义后台**：权限码严格限于本文第四节的 24 个固定码。
- **本轮不顺手开发源头工厂新业务页面**：不新增出厂检验单上传、工厂生产报工、工厂对账单等新表或新页面。
- **不下放以下管理员专属操作**：导入聚水潭/BigSeller 库存表、首页国内入库核销、手动触发飞书/BigSeller 同步、修改商品成本价生效时间或导入飞书成本表、查看全站操作记录、接口管理（CRM/MCP）、权限设置本身。
- **不在商品库新增绕过飞书来源的手工空白建品表单**：`catalog.edit` 复用既有非价格编辑、首次补号与飞书来源采用链。
- **不引入短信验证码网关**：开户设初始密码、管理员重置密码、本人凭原密码自助改密均复用 Better Auth 现有密码哈希机制。
- **不放宽撤权与删号即时性**：不开启 Better Auth `session.cookieCache`，不在 Node 进程缓存跨请求权限，不修改 `src/proxy.ts` 既有 `matcher` 契约。
- **不修改既有业务计算口径**：不改库存汇总、估算货值、在途选价与合票、采购超期判定、发货票号规则，不破坏 `080` 分页查询与 CRM REST / MCP 鉴权。

---

## 三、安全与防回归硬约束（逐条强制验收）

1. **内外隔离双层硬拦截（含库存保密红线）**：
   - 数据库 `catalog.save_access_role_v3` 必须按 `role_type` 白名单校验 `permissions` 与数据范围字段，任何外部角色尝试保存 `inventory.*`、`overview.*`、`shipment.*`、`catalog.view_cost`、`catalog.edit` 或越界范围模式一律抛 `ACCESS_ROLE_PERMISSION_FORBIDDEN`（SQLSTATE `22023`）。
   - 所有业务 RPC 均校验 `catalog.has_permission(...)` + 角色数据范围，严禁仅靠页面隐藏按钮控制权限。
2. **未绑范围 = 零数据（Fail-Closed）**：
   - `overseas_scope = 'assigned'` 且角色未勾选任何海外仓时，海外库存返回空；
   - `logistics_scope = 'assigned'` 且角色未勾选任何物流市场时，物流在途返回空；
   - `dispatch_scope = 'warehouse'`（含所有 `domestic_warehouse` 角色）且角色未勾选任何国内仓时，国内发货返回空列表、写操作抛 `42501`；
   - `procurement_scope = 'factory'`（所有 `factory` 角色）且角色未勾选任何工厂时，采购单与商品库一律返回空列表、写操作抛 `42501`。
3. **敏感金额字段服务端零下发**：
   - 以下 5 个敏感金额点无对应权限码时，SQL/服务端**不得计算、不得携带该键名或数值下发到响应体**：
     1. `catalog.view_cost` → 商品成本价与成本历史
     2. `procurement.view_price` → 采购单 `unitPrice`
     3. `inventory.domestic.value` → 国内库存估算货值
     4. `inventory.overseas.value` → 海外库存估算货值
     5. `shipment.view_value` → 物流在途单价与在途货值
4. **后台同步 Worker 绝不受成员范围收窄影响**：
   - 沿用 `044` 修复原则：所有成员范围过滤仅在 `catalog.access_profile_id() IS NOT NULL AND NOT catalog.is_admin()` 时生效。
5. **系统管理员与删号安全底线**：
   - 系统管理员账号（`public.role.name = 'admin'`）不可被降权或删除；普通角色名禁用 `admin` / `管理员`。
   - 账号删除必须同步销毁 Better Auth 登录凭据与活跃 session，并立即释放手机号可供新开户使用。
6. **审计不断链**：
   - 角色增删改（含权限码与角色级数据范围前后差异）、账号开户/编辑/删除、密码重置与本人改密（不记录密码与哈希）全部写入 `catalog.inventory_audit`，在「操作记录 → 权限设置」清晰可见。

---

## 四、24 项固定权限码与内外白名单契约

全系统前后端及 SQL 共用以下唯一清单（代码常量文件：`src/features/access/permissions-catalog.ts`）：

| 分组 | 权限码 | 界面名称 | 必需前置码 | 敏感标注 | 允许的 `role_type` |
| --- | --- | --- | --- | --- | --- |
| **经营总览** | `overview.view` | 查看经营总览 | — | — | `internal` |
| **ICE 商品库** | `catalog.view` | 查看商品基础资料 | — | — | `internal`, `domestic_warehouse`, `factory` |
| | `catalog.view_cost` | 查看商品成本价 | `catalog.view` | `金额` | `internal` |
| | `catalog.edit` | 维护商品资料（编辑与采用新品） | `catalog.view` | — | `internal` |
| **采购下单** | `procurement.view` | 查看采购单 | — | — | `internal`, `factory` |
| | `procurement.create` | 新建采购单 | `procurement.view` | — | `internal` |
| | `procurement.fill_date` | 填写预计交期 | `procurement.view` | — | `internal`, `factory` |
| | `procurement.invoice` | 维护开票状态 | `procurement.view` | — | `internal` |
| | `procurement.view_price` | 查看采购单价 | `procurement.view` | `金额`（独立开关） | `internal`, `factory` |
| **商品库存** | `inventory.domestic.view` | 国内库存·查看与历史快照 | — | `库存` | `internal` |
| | `inventory.domestic.value` | 国内库存·查看货值 | `inventory.domestic.view` | `金额` | `internal` |
| | `inventory.overseas.view` | 海外库存·查看与历史快照 | — | `库存` | `internal` |
| | `inventory.overseas.value` | 海外库存·查看货值 | `inventory.overseas.view` | `金额` | `internal` |
| | `inventory.overseas.suggest_mapping` | 海外库存·提交 SKU 对应建议 | `inventory.overseas.view` | — | `internal` |
| | `inventory.overseas.confirm_mapping` | 海外库存·确认 SKU 对应 | `inventory.overseas.view` | — | `internal` |
| **国内发货** | `dispatch.view` | 查看发货单与历史 | — | — | `internal`, `domestic_warehouse` |
| | `dispatch.manage` | 建单、修改、下发与维护路线 | `dispatch.view` | — | `internal` |
| | `dispatch.warehouse_work` | 仓库作业（确认版本/填出库/传送货单） | `dispatch.view` | — | `internal`, `domestic_warehouse` |
| | `dispatch.confirm_outbound` | 确认出库同步在途与补录运单号 | `dispatch.view` | — | `internal` |
| **物流在途** | `shipment.view` | 查看在途货票 | — | — | `internal` |
| | `shipment.view_value` | 查看在途单价与货值 | `shipment.view` | `金额` | `internal` |
| | `shipment.edit` | 编辑货票资料、关联商品与合票 | `shipment.view` | — | `internal` |
| **记录与同步** | `operations.view_self` | 查看本人操作记录 | — | — | `internal` |
| | `sync.view` | 查看数据同步状态 | — | — | `internal` |

### 权限联动规则（前后端一致）
- 勾选任意子权限时，前端自动补勾其必需前置码；取消前置码时，自动取消其所有子权限。
- 服务端保存时若收到“子权限存在但前置码缺失”或“不在允许的 `role_type` 白名单内”，直接拒绝报错。

### 现有角色与老账号范围的无损迁移规则（`082` 幂等回填）
- `082` 仅对 `migrated_v3 = false` 的既有角色执行一次性回填（保证重复执行幂等、不覆盖后续手工修改）：
  1. 将既有 12 个 `can_view_*` 列及 `preset_key` 映射为等价权限码与 `role_type`（`domestic_warehouse` 转为 `role_type='domestic_warehouse'` 且 `dispatch_scope='warehouse'` 并绑定 `'xinlan'`；`buyer` 补 `procurement.fill_date` 与 `procurement_scope='assigned'`；`finance` 补 `procurement.invoice`、`procurement.view_price` 与 `procurement_scope='all'`）；
  2. **老账号原有海外仓与物流市场无损迁入角色层**：
     - 若同一既有角色下所有未删除账号拥有相同的海外仓与物流市场集合 → 直接将该集合写入该角色的 `access_role_warehouse` 与 `access_role_market`；
     - 若同一既有角色下多个未删除账号分别拥有**不同**的海外仓或物流市场集合 → 为每个差异集合自动克隆出独立角色（如 `原角色名（范围1）`、`原角色名（范围2）`）并写入各自范围，再将对应账号改绑到对应角色，确保升级后**没有任何账号多看或少看任何一个仓库/市场**；
  3. 幂等插入 `'factory'` 预置角色（`name = '源头工厂'`，`role_type = 'factory'`，`procurement_scope = 'factory'`，`permissions = ARRAY['procurement.view','procurement.fill_date','catalog.view']`，`procurement.view_price` 默认关闭，初始未绑工厂）。

---

## 五、数据库增量规划（仅 3 个幂等文件：`082`–`084`）

通用硬要求：全文件包裹 `SET ROLE ice_p0_02_owner; ... RESET ROLE;`；100% 幂等可重放；所有 RPC 设 `SECURITY DEFINER SET search_path = ''`，末尾 `REVOKE ALL ... FROM PUBLIC; GRANT EXECUTE ... TO ice_p0_02_app_runner;`；同步登记到 `scripts/inventory/prepare-instance.mjs` 与 `scripts/catalog/prepare-local-preview.mjs`。

### 1. `db/catalog/081_permissions_v3_core.sql`（分包 1）
- **扩展 `catalog.access_role`**：
  - 新增列：
    - `role_type text NOT NULL DEFAULT 'internal' CHECK (role_type IN ('internal','domestic_warehouse','factory'))`
    - `permissions text[] NOT NULL DEFAULT '{}'`
    - `overseas_scope text NOT NULL DEFAULT 'assigned' CHECK (overseas_scope IN ('all','assigned'))`
    - `logistics_scope text NOT NULL DEFAULT 'assigned' CHECK (logistics_scope IN ('all','assigned'))`
    - `procurement_scope text NOT NULL DEFAULT 'assigned' CHECK (procurement_scope IN ('all','assigned','factory'))`
    - `dispatch_scope text NOT NULL DEFAULT 'all' CHECK (dispatch_scope IN ('all','warehouse'))`
    - `migrated_v3 boolean NOT NULL DEFAULT false`
  - 更新 `access_role_preset_key_check` 允许 `'factory'`；移除旧 `access_role_domestic_warehouse_menus` 约束，改由 `catalog.validate_access_role_v3(...)` 强校验内外白名单。
- **扩展 `public.profiles`**：`ADD COLUMN IF NOT EXISTS deleted_at timestamptz;`
- **新增 5 张轻表（均开启 RLS、仅属主访问，由 RPC 读写；不删除历史 `account_access_warehouse` / `account_access_market` 表）**：
  1. `catalog.scm_domestic_warehouse(code text PRIMARY KEY, name text NOT NULL, is_active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now())`，预置 `('xinlan', '广州昕兰仓', true)`。
  2. `catalog.access_role_warehouse(access_role_id uuid NOT NULL REFERENCES catalog.access_role(id) ON DELETE CASCADE, warehouse_id uuid NOT NULL REFERENCES catalog.inventory_warehouse(id) ON DELETE CASCADE, PRIMARY KEY (access_role_id, warehouse_id))`。
  3. `catalog.access_role_market(access_role_id uuid NOT NULL REFERENCES catalog.access_role(id) ON DELETE CASCADE, market text NOT NULL CHECK (btrim(market) <> ''), PRIMARY KEY (access_role_id, market))`。
  4. `catalog.access_role_domestic_warehouse(access_role_id uuid NOT NULL REFERENCES catalog.access_role(id) ON DELETE CASCADE, warehouse_code text NOT NULL REFERENCES catalog.scm_domestic_warehouse(code), PRIMARY KEY (access_role_id, warehouse_code))`。
  5. `catalog.access_role_factory(access_role_id uuid NOT NULL REFERENCES catalog.access_role(id) ON DELETE CASCADE, factory_name text NOT NULL CHECK (btrim(factory_name) <> ''), PRIMARY KEY (access_role_id, factory_name))`。
- **统一权限与角色级范围助手（单一事实源）**：
  - `catalog.has_permission(p_code text) RETURNS boolean`、`catalog.require_permission(p_code text) RETURNS uuid`；
  - 升级 `catalog.access_member_warehouse_ids()`：从当前账号所绑角色读取（`role_type = 'internal'` 且 `overseas_scope = 'all'` → 全部 `confirmed` 海外仓；`assigned` → `access_role_warehouse`；外部角色恒返回空数组）；
  - 升级 `catalog.access_member_markets()`：从当前账号所绑角色读取（`role_type = 'internal'` 且 `logistics_scope = 'all'` → 全部物流市场；`assigned` → `access_role_market`；外部角色恒返回空数组）；
  - 新增 `catalog.access_member_domestic_warehouses() RETURNS text[]`（从 `access_role_domestic_warehouse` 读取）与 `catalog.access_member_factories() RETURNS text[]`（从 `access_role_factory` 读取）；
  - 升级 `catalog.read_my_inventory_access()`：保留既有字段兼容，追加 `roleType`, `permissions`, `overseasScope`, `logisticsScope`, `procurementScope`, `dispatchScope`, `domesticWarehouses`, `factories`。
- **角色 / 账号 / 删号 / 改密审计 RPC**：
  - `catalog.read_access_roles()`：返回每个角色的完整权限码与角色级具体数据范围（`warehouseIds`, `logisticsMarkets`, `domesticWarehouses`, `factories`, `accountCount` — 仅计 `deleted_at IS NULL` 账号）。
  - `catalog.save_access_role_v3(p_role uuid, p_name text, p_description text, p_role_type text, p_permissions text[], p_overseas_scope text, p_logistics_scope text, p_procurement_scope text, p_dispatch_scope text, p_warehouse_ids uuid[], p_markets text[], p_domestic_warehouses text[], p_factories text[]) RETURNS jsonb`：
    - 编辑已有角色禁止改 `role_type`；
    - 校验内外白名单、权限前置依赖、范围模式；按 `role_type` 与已选功能自动清理不适用范围表；
    - 同步回填旧 12 个 `can_view_*` 列并同步该角色下账号的兼容列 `profiles.domestic_warehouse_code`；写完整 `before/after` 审计。
  - `catalog.create_access_account_v3(p_auth_user_id text, p_email text, p_display_name text, p_role uuid, p_phone text)` 与 `catalog.update_access_account_v3(p_profile uuid, p_display_name text, p_role uuid, p_phone text)`：账号不再接收独立数据范围参数，支持 `p_role = NULL` 创建系统管理员账号。
  - `catalog.access_account_rows(...)`：仅返回 `p.deleted_at IS NULL` 账号，并附带所属角色的类型、权限摘要与数据范围摘要。
  - `catalog.delete_access_account(p_profile uuid) RETURNS jsonb`：
    - 禁止删除系统管理员与当前操作者本人；
    - 解绑 `account_access` 及旧账号范围行，释放手机号并返回 `authUserId` 供 Better Auth 销毁认证账号与全部会话；
    - 无历史引用则直接物理删除 `profiles` + `auth.users`（`mode: 'hard'`）；有历史外键引用则销户归档（`is_active = false, phone = NULL, domestic_warehouse_code = NULL, deleted_at = now()`，`mode: 'archived'`）；记 `access_account_deleted` 审计。
  - `catalog.record_self_password_changed() RETURNS jsonb`：记录启用账号本人改密审计（`access_account_self_password_changed`）。
  - `catalog.read_access_domestic_warehouse_options()`、`catalog.save_domestic_warehouse_option(p_code text, p_name text, p_is_active boolean)`、`catalog.read_access_factory_options()`。
  - 升级 `catalog.read_access_operation_records(...)` 展示角色级数据范围增减、权限码增减、账号删除与本人改密审计。

### 2. `db/catalog/082_permissions_v3_scm_and_factory.sql`（分包 3）
- **采购下单（解耦 `preset_key` + 采购单价独立开关 + 工厂隔离）**：
  - 改造 `read_procurement_orders_page(...)`（及兼容 `read_procurement_orders()`）：校验 `procurement.view`，按角色 `procurement_scope` 过滤（`all` / `assigned` / `factory` 按角色绑定工厂 `access_member_factories()`，未绑返回 0 条）；返回 `capabilities: { canCreate, canFillDate, canInvoice, canViewPrice }`；**仅当 `has_permission('procurement.view_price')` 为真时返回 `unitPrice`，无权限时 JSON 中严禁出现 `unitPrice` 键**；下单「采购负责人」下拉改为所有未删除、具备 `procurement.fill_date` 的内部账号。
  - 改造 `search_procurement_products` / `create_procurement_orders`（校验 `procurement.create`，新增 `set_procurement_unit_price` 供具备 `procurement.create` 且 `procurement.view_price` 或管理员维护采购单价）、`set_procurement_expected_date`（校验 `procurement.fill_date` + 范围）、`set_procurement_invoice`（校验 `procurement.invoice` + 范围）。
- **国内发货（确认出库下放 + 多国内仓隔离）**：
  - 改造 `read_domestic_dispatch_active()`、`read_domestic_dispatch_archived_page(...)`、`read_domestic_dispatch()`：校验 `dispatch.view`，按角色 `dispatch_scope` 过滤（`all` 查全部、`warehouse` 按 `access_member_domestic_warehouses()` 仅看 `warehouse`/`archived`，未绑返回 0 条）；返回 `capabilities: { canManage, canWarehouseWork, canConfirmOutbound }` 和可用国内仓清单 `domesticWarehouses`。
  - 改造 `search_domestic_dispatch_products`、`save_domestic_dispatch_route`、`set_dispatch_route_option` → 校验 `dispatch.manage`。
  - 改造 `save_domestic_dispatch`：`create/save/send/return/restore` → `dispatch.manage`（支持指定目标国内仓，默认 `'xinlan'`）；`ack` → `dispatch.warehouse_work` + 范围；`warehouse` → `dispatch.warehouse_work` 或 `dispatch.confirm_outbound` + 范围；**`archive`（确认出库同步在途）与 `waybill`（补录运单号）→ `dispatch.confirm_outbound` + 范围**。
  - 附件读写同步改按对应权限码 + 订单范围鉴权。
- **外部查看商品基础资料（行级工厂隔离，绝无成本价）**：
  - 升级 `catalog.read_member_catalog_items(...)`：校验 `catalog.view`，补充箱规/包装/工厂字段；`role_type = 'factory'` 时按角色绑定工厂过滤（未绑返回 0 条）；绝不返回成本价。
  - 国内库存 RPC 校验 `inventory.domestic.view`（外部角色白名单外，一律 `42501` 拒绝）。

### 3. `db/catalog/083_permissions_v3_delegated_writes.sql`（分包 4）
- **1) 海外库存确认 SKU 对应（`inventory.overseas.confirm_mapping`）**：
  - 新增 `catalog.require_inventory_mapping_confirm(p_warehouse_id uuid DEFAULT NULL) RETURNS uuid`：管理员或具备 `inventory.overseas.view` + `inventory.overseas.confirm_mapping` 且目标仓在 `access_member_warehouse_ids()` 内；升级待处理 SKU 绑定、已确认映射、成员建议审核与 `confirm/replace/disable/recheck_inventory_mapping` 及 `begin/complete_inventory_pending_action`；全程零成本/货值依赖与下发。
- **2) 编辑物流货票（`shipment.edit`）**：
  - 新增 `catalog.require_shipment_edit(p_shipment_id uuid DEFAULT NULL) RETURNS uuid`：管理员或具备 `shipment.view` + `shipment.edit` 且目标货票市场在 `access_member_markets()` 内；升级 `save_domestic_shipment_details`、`save_shipment_item_association`、关联规则预告、商品搜索、`save_shipment_manual_correction`、重复单号与分组复核；无 `shipment.view_value` 时零单价与货值下发。
- **3) 维护商品资料（`catalog.edit`）与 查看商品成本价（`catalog.view_cost`）**：
  - 升级 `existing_request`、`assign_initial_code`、`append_nonprice_revision` 与 `product-source` 面板/采用/补号/来源处理 RPC 为 `catalog.require_permission('catalog.edit')`（通过 `SECURITY DEFINER` RPC 执行，必要的目录表策略仅允许属主在具备 `catalog.edit` 时访问，运行角色不增加表级权限，`catalog_private` 成本写入仍为管理员专属）。
  - 升级 `read_item_amounts` 与商品价格历史只读 RPC 为 `catalog.require_permission('catalog.view_cost')`（仅内部可选，成本写入/导表仍限管理员）。
  - 商品图片查看接口放行所有具备 `catalog.view` 且目标商品在其可见范围内的启用账号（`factory` 仅可看绑定工厂名下商品的图片）。

---

## 六、4 个分包执行任务单（按顺序交付，每包独立验收）

### 分包 1：权限模型底座 + 数据库 `082` + 删号与本人改密服务端
- **核心改动**：
  - 新增 `db/catalog/081_permissions_v3_core.sql` 并登记到 `scripts/inventory/prepare-instance.mjs`、`scripts/catalog/prepare-local-preview.mjs`、`scripts/ci/database.mjs`。
  - 新增 `src/features/access/permissions-catalog.ts`（24 项权限码、父子依赖、内外白名单、`金额`/`库存`敏感标注）。
  - 更新 `src/features/access/types.ts`、`src/features/access/server/reads.ts`、`src/features/access/server/actions.ts`（Zod 校验、`_v3` 角色与账号 RPC、`saveDomesticWarehouseOptionAction`、`deleteAccessAccountAction`、本人自助改密 `changeMyPasswordAction`）。
  - 更新 `src/app/dashboard/layout.tsx`、`src/app/dashboard/page.tsx`、`src/lib/auth-middleware.ts` 与 `src/ui/ice-v4/workspace-read-scope.ts`：
    - 移除 `auth-middleware.ts` 中写死拦截外协国内仓只能进 `/dashboard/domestic-dispatch` 的特判，改为登录后按账号已授权权限跳转到首个有权限入口（顺序：`overview.view` → `/dashboard`、`dispatch.view` → `/dashboard/domestic-dispatch`、`procurement.view` → `/dashboard/procurement`、`inventory.*` → `/dashboard/inventory`、`shipment.view` → `/dashboard/in-transit`、`catalog.view` → `/dashboard/catalog`、`operations.view_self` → `/dashboard/operations`、`sync.view` → `/dashboard/sync`）；
    - `src/app/dashboard/page.tsx` 改按 `isAdmin || access.permissions.includes('overview.view')` 放行，未勾 `overview.view` 时直链 `/dashboard` 一律 `notFound()` 拦截。
- **验收**：
  - 隔离 PostgreSQL 空库首装 + 旧库（含同角色不同范围老账号自动拆分迁移）升级 + 重复重放 `082` 全通过；
  - 外部角色保存任何库存/金额/内部权限码被 `22023` 拒绝；账号物理删除与历史账号销户归档（释放手机号 + 销毁会话 + 历史单据不断链）验证通过；本人改密校验原密码正确；CRM 接口与后台同步不回归。

### 分包 2：权限设置前端重做 + 统一系统弹窗 + 右上角账号下拉改密
- **核心改动**：
  - 重做 `src/features/access/components/role-manager.tsx` 及样式（严格对齐 [demo.html](./demo.html)）：
    - 左侧角色列表分「公司内部」「外部合作方」两组，带角色快速搜索；
    - 右侧支持 **「复制角色」**、主体类型三选一（创建后锁定）、3 列可折叠权限树（父子联动 + `金额`/`库存`敏感徽标 + 外部白名单自动收敛）；
    - **「数据范围」页签按当前已勾选的功能权限动态渲染具体实体选择器**（海外仓库按市场多选/全部、物流市场多选/全部、国内仓库多选与行内新增、生产工厂多选与行内补充；未勾选对应模块时不渲染）；
    - **全页面禁止 `window.confirm` / `window.alert`**，全部换为 `@/components/ui/dialog`。
  - 简化重做 `src/features/access/components/account-manager.tsx` 及样式：
    - **彻底移除「数据范围」页签与表格中的「数据范围」按钮、移除「停用」按钮与状态筛选**；
    - 新增账号弹窗为简洁单页表单（姓名、手机号、初始密码 ≥8 位 + 随机生成、分配角色首位「系统管理员」+ 默认收缩的树状权限与范围预览条）；
    - 编辑账号弹窗仅 2 个页签（「账号与角色」「重置密码」）；操作列为「编辑」「重置密码」「删除」（删除走系统弹窗二次确认）。
  - 升级 `src/ui/ice-v4/workspace-shell.tsx`：将顶栏右上角 `姓名 · 角色` 与退出按钮收口为统一的 **右上角账号下拉菜单**（含「修改密码」系统弹窗与「退出登录」），左下角侧栏保持原样整洁。
  - 更新 `src/features/operations/` 权限设置审计展示。
- **验收**：
  - Chrome 1440px / 1185px / 390px 浅深色核对：角色管理内配齐功能+具体范围、复制角色、未开模块不出现多余范围块、账号弹窗无多余数据范围页签、默认折叠树状预览、右上角账号菜单改密、删除账号从列表消失且手机号可重新开户、全程零原生弹窗。

### 分包 3：供应链权限解耦（采购单价独立开关 + 确认出库下放 + 多国内仓 + 工厂隔离）
- **核心改动**：
  - 新增 `db/catalog/082_permissions_v3_scm_and_factory.sql` 并登记初始化脚本。
  - 改造 `src/features/procurement/`（按 `capabilities` 渲染新建/填交期/开票与独立**采购单价**；无 `procurement.view_price` 时响应零 `unitPrice`；按角色 `procurement_scope` 与绑定工厂隔离）。
  - 改造 `src/features/domestic-dispatch/`（按 `capabilities` 渲染建单/路线/仓库作业/**确认出库与补录运单号**；建单可选目标国内仓；按角色绑定国内仓隔离）。
  - 改造外部只读商品库（按工厂角色绑定工厂过滤基础规格，无成本价），验证外部角色直链 `/dashboard/inventory` 一律 `42501`。
- **验收**：
  - 实测非管理员持 `dispatch.confirm_outbound` 确认出库并同步在途；多国内仓角色互不可见；有/无 `procurement.view_price` 的工厂角色对比响应体；未绑工厂角色返回 0 条；外部角色访问国内/海外库存全部被拒。

### 分包 4：4 项核心管理能力下放（确认 SKU 对应 + 编辑物流货票 + 商品库维护与成本查看）
- **核心改动**：
  - 新增 `db/catalog/083_permissions_v3_delegated_writes.sql` 并登记初始化脚本。
  - **海外库存确认 SKU 对应**、**编辑物流货票**、**商品库维护与只读成本查看**分别按 `inventory.overseas.confirm_mapping`、`shipment.edit`、`catalog.edit` / `catalog.view_cost` 与角色范围放行与隔离。
- **验收**：
  - 三项下放能力各建普通内部角色实测：授权范围内写入成功并入审计、跨仓/跨市场直调被拒、无金额权限时响应零 `¥`；
  - 受影响单测、`npm run lint -- --max-warnings 0`、生产构建、`git diff --check` 通过，同步更新 `docs/current-state.md` 与 `docs/tasks/current-task.md`。
