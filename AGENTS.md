<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know
Read the relevant guide in `node_modules/next/dist/docs/` before writing Next.js code; this version may differ from training data.
<!-- END:nextjs-agent-rules -->

# ICEOS / ICE v4 项目指令

## 审查与执行：控制复杂度与反过度防御（硬约束）

以下规则同时适用于规划、执行（含 Codex）和审查；只约束当前授权范围内的改动，不据此批量重构已有代码。

1. **推测风险先说明、后批准。** 为推测出来、几乎不会发生的并发或安全边界增加复杂度前，先用大白话说明：具体触发条件和后果、发生概率及依据、预计多写多少代码/涉及多少文件或状态，以及维护成本和更简单的选择。概率无数据就写“无法估计”，不得编造百分比；测试能复现不等于实际发生频率高。用户明确同意后再增加，不得以“理论上更稳”为由悄悄扩范围，审查方也不得把未获批准的增强变成验收阻断项。已确认且属于批准范围的实际缺陷按最小修复处理，不借机搭新机制。
2. **外部数据在入口校验一次。** 外部输入在真正进入系统的入口（HTTP Route / Server Action / 文件导入入口）用 Zod 完成解析和格式校验，转换为明确类型后，内部各层直接使用，不重复检查同一份数据，也不以 `any` 或强制类型转换冒充校验。服务端权限检查、业务状态检查和数据库约束放在各自负责的位置，不以此为借口逐层重复格式校验。
3. **一次逻辑优先原地写。** 只用一次的简单逻辑直接写在调用处；只有存在实际复用，或确实封装了一块复杂逻辑、能让调用处更好理解时才抽函数。不为“以后可能复用”提前抽象。
4. **少包异常，少拆函数。** 能不用 `try/catch` 就不用；只在能够实际恢复、回滚、释放资源或统一转成用户可理解错误的边界捕获，不逐层捕获后原样抛出，不吞错、不把失败写成成功或零值。一个清楚的函数能表达完整流程就不拆，不为缩短行数机械拆分。
5. **明确禁止清单（防过度防御，必守）。** 未经当前任务方案明确点名，**禁止**自行引入以下机制：
   - 禁止添加乐观锁 / 版本号并发冲突合并 / 分布式锁 / 幂等键表 / 自研队列或重试框架 / 熔断降级 / 通用状态机或审批流引擎；
   - 禁止在内部函数逐层重复写 `if (!x || typeof x !== 'string')` 判空防呆，或用 `try/catch` 把查询失败静默吞成 `[]`、`0`、`null`；
   - 禁止新建只做一层透传的 `Service / Repository / Adapter / Strategy` 抽象壳，新模块按「页面 / Action / Route → 业务函数 → SQL」直达；
   - 禁止为了测试“假设出来的极端并发或边界”反向给业务代码塞防御分支，或写远超业务本身复杂度的防御性测试。
6. **动手前先报改动清单。** 每个功能包开写代码前，先用 10 行以内列出准备新建/修改的文件、数据库迁移/表和校验点，确认无多余防御后再实现。

## 当前入口与状态（精简索引）

> 2026-10 至 2026-12-07 的详细历史交付流水账已归档至 [agents-history-through-20261207.md](docs/archive/agents-history-through-20261207.md)，日常最新事实见 [current-state.md](docs/current-state.md) 与 [current-task.md](docs/tasks/current-task.md)。

- **国内供应链协同升级 v1（分包 1–4 已在本地完成，2026-12-13）**：手机号登录、采购下单（指派明新/大胡）、聚水潭国内库存导入（首页通知 + 历史快照）、国内发货（融合 `order-workbench` + 箱唛/标签上传 + 修改标注回档 + 出库同步物流在途）。执行规格见 [spec.md](docs/proposals/domestic-supply-chain-v1/spec.md)，交互原型见 [demo.html](docs/proposals/domestic-supply-chain-v1/demo.html)。
- **最新数据库增量**：`db/catalog/073_bigseller_manual_excel_import.sql`（`065`、`069–073` 已提交，`067–068` 预留给页面加载提速；新迁移从 `074` 起递增，不改历史迁移）。
- **已上线核心模块**：经营总览、ICE 商品库（标准货号 `ice_code` / 成本价 / 图片）、商品库存（BigSeller 7 仓 + 聚水潭国内快照 + 历史对比）、物流在途（重复单号合票）、操作记录、数据同步、接口管理（CRM REST & MCP）、权限设置。

## 架构与数据边界

- 技术栈为标准 PostgreSQL + Next.js（App Router）+ Zod + Better Auth；不推倒重写，不引入 Supabase 新依赖。
- 保留 UUID、标准货号 `ice_code`、外部 SKU 映射，69 条码按字符串保存；商品身份规则以 [product-identity-standard-v1.md](docs/product-identity-standard-v1.md) 为准。
- 数据源边界：BigSeller 决定海外仓售卖库存，聚水潭决定国内仓生产库存；缺失/失败不转 0，缺成本不按 0 算。
- 历史快照不可变，修订追加版本；不伪造未观测的历史数据。
- 权限由服务端认证、角色/菜单/范围授权及 PostgreSQL 约束保障；客户端不直连数据库、不持有高权限凭据；金额字段按角色权限决定是否下发。
- Demo 保持虚构数据隔离，不接真实服务或密钥。

## 高风险操作与兼容

- 不修改历史 Migration（`00001–00052` 及已应用的 `db/catalog/001–073`）；新改动一律走新编号增量脚本。
- 真实环境访问、账号/数据迁移、生产切换、删除旧数据、合并与发布须先获得明确授权；生产只保留单一写入方。
- 保留用户未提交修改；只暂存当前任务文件，不顺手清理无关文件、报告或代码。

## 前端文案（页面小字原则）

- 页面只保留会影响判断或操作的信息：单号、数量、金额与短状态（如「未关联」「待核」「读取失败」）。
- 不常驻展示公式说明、工程解释（列字母/内部字段）、点击教程或每行重复的计算原因；必要时收进折叠「说明」。
- 空态区分「读取中 / 读取失败 / 无记录」；未知值写「未提供」「待核」，不写 0。

## 文档收尾（neat-freak）

- 正式功能交付前，对齐 `docs/current-state.md`、`docs/tasks/current-task.md` 与实际验证结果，明确区分**已实现 / 已验证 / 待确认 / 既有失败**。

## 验证

- 开发：`npm run dev`
- 单元：`npm run test`（Windows 等价：`node node_modules/vitest/vitest.mjs run --exclude '**/concurrency.test.ts' --exclude '**/*.postgres.test.ts' --exclude '**/*.live.test.ts'`）
- 改动检查：`npm run lint -- --max-warnings 0`、`npm run build`、`git diff --check`。
- **验证边界**：只针对当前方案明确要求的主流程、数据口径和权限隔离写测试与验证；**不以“并发/幂等/乱序/极端降级”等未列入方案的假设场景强行扩测或倒逼业务代码加防御**。
