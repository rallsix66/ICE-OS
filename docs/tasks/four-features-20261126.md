# 四项功能 v1（2026-11-26）执行记录

现役实例 `run-20261026T211500Z-11a22b33`（3011 / PostgreSQL 59345），运行 BUILD **`WgOyBlv2F0bQvJJwsH_ZF`**（源码快照 `f11299c2…`）。本记录是执行方自验，未宣布独立复核 PASS。

## 0. 一句话结果

- **库存快照对比**：`/dashboard/inventory?snap=1 → 两次对比`，龙仔厝 WM0094 在 2026-11-12 15:22 → 16:22：实物 **140,177 → 139,887，−290**；可售 **139,296 → 139,164，−132**。
- **飞书成本价 + 发货时计价**：`/dashboard/sync` 一次读取 128 个货号，124 个匹配商品；WM0094 成本价 **¥2.11**，同时保存 legacy 历史价与首次观察时间；管理员修正生效时间后依据显示「管理员修正」。POKNZX027675 本票在途货值 **¥124,132.80**，与 SQL 按票逐条计算一致；货值汇总 **¥3,105,555.64**、经营总览同为 **¥3,105,555.64**。
- **飞书产品实图**：WM0094 详情显示 402×632 真实 PNG；无图商品（WM0117 / WM10012）显示「暂无图片」。
- **权限与追溯**：角色新增「提交库存 SKU 对应建议」「查看在途货值」；成员提交建议 → 管理员待处理确认 → `inventory_sku_mapping` 正式确认；`操作记录 → 权限设置` 显示「查看在途货值 关 → 开」等具体增减，账号启停等 `access_*` 审计一并展示。

## 1. 库存快照对比

- 入口：`/dashboard/inventory?snap=1` → 「两次对比」。
- 路径：选仓 → 输入 ICE 货号 → 选两个已发布批次 → 对比。结果并排显示观测时间、来源 SKU、实物、可售、差额；可点回任一批次。
- 口径：只用 `inventory_batch_row.item_id/unit` 的历史归属与单位；一侧未见、跨批归属改变、单位不一致、同仓同款多来源 SKU、数量缺失时保留原数并逐条说明；只有同单位且无待核原因时才给差额。
- 数据：`db/catalog/048_inventory_snapshot_compare.sql`（只读 SECURITY DEFINER，成员按授权仓）。
- 页面证据：`.local/catalog/four-features-20261126/feature1-compare.png`；检查 4/4 PASS。

## 2. 飞书成本价格与发货时在途货值

- 数据：
  - `db/catalog/049_item_prices_images.sql`：`item_price`（价格 + 生效时间 + 依据 + 首次观察）、`item_price_source_state`（cutoff / 最近读取）、`item_image_ref`、`item_image`；
  - 首次接入把商品主资料中有依据的历史成本价冻结为 `legacy` 价（1970 起），旧票/旧批次可选中；没有依据不造 0。
  - 物流按票 `shipment.dispatched_text` 解析「发出时间」，在价格历史里取 `effective_at <= 发出时间` 的最新一条；没有发出时间的旧票（`first_seen_at <= cutoff`）用 legacy，新票没有发出时间标成本待核。
- 页面：
  - `/dashboard/sync` → 「成本价格与图片」卡 → 「读取飞书价格与图片」；
  - `/dashboard/catalog/[id]` → 「飞书成本价格」历史，管理员可修正生效时间；
  - `/dashboard/in-transit` → 货票详情「本票在途货值」、逐条「发货单价」；货值汇总逐市场/逐商品；`/dashboard` 经营总览同口径。
- 数据核对（2026-11-19 09:24 当前快照）：
  - 价格导入：128 个货号，124 个已匹配（未匹配 WM0131/WM0132/WM0133 未写入）；legacy 124 条、当前价 124 条；WM0094 legacy 与当前价均 ¥2.11。
  - POKNZX027675：16 条明细，SQL `sum((shipped-received)*legacy_price)` = **124,132.8000**，页面同值；
  - 全市场：SQL 只计「有 legacy 价 + 数量明确 + 非人工冲突」= **3,105,555.6400**，货值汇总与经营总览均为 **¥3,105,555.64**。
  - 验收样例另由单测固定：3.00 / 2.80 调价前后各 100 件 = 300 / 280；旧批到货 40 件后剩余 60 × 3.00 = 180。
- 页面证据：`feature2-sync-card.png`、`feature2-ticket.png`、`feature2-value-summary.png`、`feature2-overview.png`、`feature2-price-edit.png`。

## 3. 飞书产品实图

- 入口：商品详情首屏「飞书商品表 · 产品图片」。
- 读取：同一张飞书商品表 `dISDJF` 的「产品图片」单元格 fileToken；服务端 `/dashboard/catalog/[id]/image` 先读 DB 缓存，没有则用 lark-cli 媒体接口下载并缓存，按 itemId 对应。
- 同号多行图片不一致 → `ambiguous`，不猜选；无图/下载失败 → 404，页面显示「暂无图片」。
- 实测：WM0094 图片 402×632；WM0117 显示「暂无图片」。
- 证据：`feature3-product-detail.png`、`feature3-no-image.png`。

## 4. 权限设置与操作记录

- 数据：`db/catalog/050_permissions_v2.sql`：
  - `access_role.can_suggest_inventory_mapping` / `can_view_shipment_value`；
  - `inventory_mapping_suggestion`（pending/approved/rejected/superseded）；
  - `read_my_inventory_suggestion_targets` / `submit_inventory_mapping_suggestion` / `read_inventory_pending_suggestions` / `decide_inventory_mapping_suggestion`；同意时调用既有 `confirm_inventory_mapping`；
  - `read_access_operation_records`：直接汇合 `inventory_audit` 的 `access_*`，返回角色/账号、仓库名、物流市场、权限前后值。
- 页面：
  - `/dashboard/permissions` 角色勾选两项；
  - 成员 `/dashboard/inventory` 工具栏「提交 SKU 对应建议」→ 授权仓未对应 SKU → 搜索商品 → 填写单位/理由；
  - 管理员 `/dashboard/inventory` 「待处理」顶部「成员 SKU 对应建议」→ 同意并建立对应 / 驳回；
  - `/dashboard/operations?cat=access` 权限设置分类；「全部业务」已把权限记录合并计数。
- 实测：
  - 角色「验收专员」：保存后记录「查看在途货值 关 → 开」「提交库存 SKU 对应建议 关 → 开」；
  - 成员建议 780103214435 → LS101274，管理员确认后 `inventory_sku_mapping` 为 confirmed；
  - 成员获得权限后打开越南 261103572394（`a7060c56…`）显示本票在途货值 **¥246,237.88**、10 条「发货单价」，仍无「修正在途」；
  - 权限设置分类实测 101 条；「全部业务」合计 467 条（商品 152 / 库存 101 / 物流 113 / 权限 101）。
- 证据：`feature4-role-permissions.png`、`feature4-member-suggestion.png`、`feature4-admin-review.png`、`feature4-operation-access.png`、`feature4-member-value.png`、`feature4.json`。

## 5. 数据/迁移与运行

- 迁移：048/049/050 已应用现役库；回滚探针：
  - 048 function PASS；
  - 049 4 表 + 3 函数 PASS；
  - 050 2 列 + 1 表 + 4 函数 PASS；两次安装幂等 PASS。
- 迁移脚本：`node scripts/catalog/apply-feature-migration.mjs --file <sql> --run-id <run>`（默认 rollback；commit 需 `--allow-live-commit`）。
- 新实例准备：`scripts/inventory/prepare-instance.mjs` 与 `scripts/catalog/prepare-local-preview.mjs` 已加入 048-050。
- 手动价格刷新：`node scripts/catalog/read-price-source.mjs --run-id <run>`（与网页共用 reader + SQL 函数）。
- 构建：`WgOyBlv2F0bQvJJwsH_ZF`；`tsc` 仅既有 BEST 5 个错误；改动 eslint 0 errors（1 条 `no-img-element` warning）；`npm test` **991/991 PASS**（含新增 compare 7、pricing 6）；`git diff --check` 0。

## 6. 边界

- 「全部业务」权限记录合并仅在服务端按当前页需要分页拉取两侧；数据量继续增大时可再下推为单 SQL 联合。
- 价格表没有「调价时间」列时按首次发现记录；管理员可在商品详情修正。当前没有自动定时读取价格，需在数据同步页手动读取（或挂 `read-price-source.mjs`）。
- 图片为首次访问时下载并缓存；同号多行图片不一致、无图或飞书下载失败显示「暂无图片」，不猜选。
- 成员建议的 SKU 单位以成员填写为准（来源单位为空时不默认「个」）。
- 未改飞书原表；未改国内/海外库存估值口径；聚水潭持续更新与喜运达轨迹未做。

## 7. 2026-11-27 补修并切换现役

本机 3011 已切换至 BUILD `izUR_f4P1wnTl3IsKwKCi`，PostgreSQL 仍为原实例 59345。切换前已备份数据库与旧构建标记，备份目录为 `.local/repairs-20261127-pre-change/`。用户确认本轮不启动数据同步。切换后库存、物流、商品资料三个后台均未运行，库存和物流仍展示 11 月 19 日的已保存快照。

- 权限设置采用新的角色和账号页面。角色权限分为「功能权限」「数据权限」，账号的仓库和物流市场范围独立编辑。3011 实测角色页签及按角色跳转账号管理。
- 快照对比使用已授权仓库的批次分页，可保留 A/B 选择跨页对比。现役龙仔厝可翻至第 201–212 批。WM0094 实物差额为 −290，可售差额为 −132，点击结果链接可直接看批次明细。
- 价格重复读取保留首次观察时间，补填明确生效日期可生效，管理员已修正的生效时间有优先权。按发货时间计价和关联回执使用同一口径，数量冲突仍列为待核。事务恢复 124 条首次观察时间。样票货值为 ¥124,132.80，汇总和经营总览均为 ¥3,105,555.64。
- 图片和价格分别判定冲突。隔离事务已核对多价多图时清除旧图片缓存，价格历史未新增。3011 的 WM0094 图片仍正常显示。
- 权限审计显示开户初始仓库与实际启停前后值，后续编辑保存变更前的角色。历史缺少的记录字段显示原记录未保存。
- 越南青林湾仓的三条验收 SKU 对应已停用并保留审核记录。原候选 `757577407359 → WM0073` 按 11 月 10 日备份恢复待处理，其他两仓的正式对应回读仍为已确认。隔离库确认停用后可重新提交并批准合法建议，且不会覆盖现有正式对应。

全量测试 999/999。3011 页面复测无页面异常。Windows 准备链的 045 迁移已用旧函数的 CRLF 形式在隔离事务验证。
