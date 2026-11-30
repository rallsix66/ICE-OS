# 备份与恢复入口（v2，2026-11-09）

状态：**Windows 本机实测通过**（备份 + 独立临时集群恢复校验）；**Mac 实机未验证**。
本入口只做逻辑备份与恢复校验，不负责整实例切换（切换步骤见
[部署准备](mac-mini-cloudflare-nas-v1.md) §5）。

## 1. 命令

在仓库根执行：

```powershell
# 备份现役实例（只读现役库，不启动/停止任何现役进程）
node scripts/deploy/backup-instance.mjs --run-id run-20261026T211500Z-11a22b33
# 可指定输出目录（默认 .local/deploy-prep-20261109/backup/<UTC stamp>）
node scripts/deploy/backup-instance.mjs --run-id <run> --out "<目录>"

# 恢复校验（独立临时集群；不连接/不写入现役库）
node scripts/deploy/restore-verify.mjs --backup .local/deploy-prep-20261109/backup/<stamp>
```

退出码：0 = 成功；1 = 失败（失败时保留现场与日志，见命令输出）。

## 2. 产物结构

```text
<备份目录>/
├─ iceos-instance.dump        # pg_dump --format=custom（含 schema/数据/策略/权限）
├─ manifest.json              # 实例身份、pg 版本、同一快照的行数与角色清单、文件 sha256、排除项
├─ SHA256SUMS.txt             # dump + 全部复制文件 + manifest 的 sha256
├─ logs/pg_dump.log
└─ files/
   ├─ instance/*.json         # 实例配置；其中 secret 标记的含 DB 口令/Better Auth secret/登录密码
   ├─ instance/inventory-worker-src/   # 冻结的库存 worker 源码
   ├─ inventory-work/{exports,logs}/   # BigSeller 导出源文件与运行日志
   └─ instance/shipment-auto-reader/logs/
```

`manifest.json` 关键字段：`schemaVersion: 2`、`database`（host/port/name/pgDumpVersion/pgBinDir）、
`tables.counts`（与 dump 同一 `pg_export_snapshot` 的行数）、`roles.names`（RLS 策略引用的角色）、
`files[]`（每个文件 bytes+sha256+是否 secret）、`excluded[]`、`restore.verifyCommand`。

## 3. 覆盖与不覆盖

| 覆盖 | 不覆盖（按设计或凭据不可移植） |
|---|---|
| PostgreSQL 全库逻辑 dump（schema、数据、RLS、策略、函数、序列） | `instance/pgdata` 物理数据目录（跨平台不可移植） |
| 实例配置与 secret（4 个 JSON + 密码/登录文件） | `instance/next-build-*`、`next-workspace`（Mac 重新 build） |
| 冻结库存 worker 源码 | `node_modules`（Mac `npm ci`） |
| BigSeller 导出源文件与最近日志 | `tools/bigseller-scraper/runtime/profile`（Chrome cookie，需重新登录） |
| 物流读取日志 | `~/.lark-cli` 授权（需重新授权） |
| — | Windows 版 PostgreSQL 二进制（Mac 安装同 major） |

## 4. Windows 实测结果（2026-11-09）

### 4.1 备份

- 实例 `run-20261026T211500Z-11a22b33`（`127.0.0.1:59345`），只读连接核对通过。
- 目录：`.local/deploy-prep-20261109/backup/20261109T041035Z`
- dump：**20,425,988 bytes**，sha256 `448858321727f12d5da5c53ce70bab884672278e165cc30fe0bcc45083fc7fc2`
- 同一快照：**76 张表 / 259,718 行**；角色清单 **8 个**（`postgres`、`anon`、`authenticated`、
  `ice_p0_02_*`、`service_role`）
- 复制文件 **142 个**（其中 secret **7** 个）；`SHA256SUMS.txt` 144 行；自检通过；耗时约 16 s。
- 备份期间现役 3011、59345、库存 worker、物流读取均未重启。

### 4.2 恢复校验

- 演练目录：`.local/deploy-prep-20261109/restore-drill-20261109T041056Z`
- 备份校验：SHA256SUMS 144 项、manifest 143 个文件全部匹配。
- 临时集群：`initdb` 新建、`127.0.0.1:51691`（随机空闲端口），与现役库隔离。
- 预建角色 7 个（跳过已存在的 `postgres`），`pg_restore` 4,130 ms。
- 逐表核对：**76/76 张表行数一致，合计 259,718 行**。
- 清理：临时 postgres 已停止、端口已释放、临时 `pgdata` 已删除；日志与 `restore-verify.json` 保留。
- 总耗时约 7 s，退出码 0。报告：`restore-drill-20261109T041056Z/restore-verify.json`。

### 4.3 已知失败与修正（保留记录）

第一次恢复校验对 v1 备份失败：`pg_restore` 在 `CREATE POLICY ... TO service_role` 处报
`role "service_role" does not exist`。原因是 `--no-privileges` 只跳过 ACL，不跳过 RLS 策略中的角色引用。
修正：备份 manifest 增加与 dump 同一快照的 `roles.names`（schemaVersion 2），恢复校验先 `CREATE ROLE ... NOLOGIN`
再 `pg_restore`。v1 备份（`20261109T040615Z`）**已被 v2 取代**，不要用它下结论。

## 5. 整实例恢复（在 Mac 上执行，未验证）

`restore-verify` 只证明“dump 可在同大版本 PostgreSQL 上恢复且行数一致”，**不等于整实例恢复**。完整恢复：

1. 安装 PostgreSQL **17.x**，初始化集群；把实例 `catalog-instance.json` 的 `pgBinDir`（或环境变量
   `ICEOS_PG_BIN_DIR`）指向 Mac 的 PostgreSQL bin。
2. 建角色：按 `manifest.roles.names` 执行 `CREATE ROLE "<name>" NOLOGIN`（跳过 `postgres`）。
3. 创建空库，`pg_restore --exit-on-error -d <db> iceos-instance.dump`。**不要**加 `--no-owner --no-privileges`：
   整实例恢复需要保留 owner 与授权（`restore-verify` 用它们是只为行数核对）。
4. 复制 `files/instance/*` 与 `inventory-work/exports` 到实例目录；修改路径/端口/URL；保留同一个
   Better Auth secret；在 `env.catalog.json` 写入 `SHIPMENT_LARK_CLI_RUNNER`。
5. 按部署文档 §5 阶段 4/5 启动并验收；然后在 Mac 上重跑本备份 + 恢复校验，作为新环境自证。
6. 登录重建：BigSeller（Chrome 人工登录）、飞书 lark-cli（重新授权）、Cloudflare Tunnel/NAS 凭据；
   **复制数据库不等于搬迁完成**。

## 6. 保留与保管

- 备份含 7 个 secret 文件（DB 口令、Better Auth secret、登录预览密码），按机密材料保管；
  放 NAS/外部存储前先加密，不要提交 Git、不要放进共享目录。
- 建议 NAS 上每日一份、至少保留 14 天；切换前单独留一份长期归档；每次复制后用 `SHA256SUMS.txt` 校验。

## 7. Mac 实机待验证

| 项 | 验证方法 |
|---|---|
| PostgreSQL 17 同 major | Mac 上 `pg_restore --version` 与 dump 的 17.11 同 major；重跑 restore-verify 通过 |
| 工具路径 | 修改实例 `pgBinDir` 或设 `ICEOS_PG_BIN_DIR`；`backup-instance.mjs` 直接从实例配置取 bin 目录，不读环境变量 |
| 角色预建 | 恢复前按 manifest 建角色；`service_role` 等策略角色存在后 `pg_restore` 不再报错 |
| secret 文件权限 | `files/instance/*.json`、密码文件在 Mac 上 `chmod 600`，属主=服务账号 |
| 磁盘与 I/O | 演练需要可写临时目录；本机 Windows 实测约 7 s，Mac 预计更快但须实测 |
| 整实例恢复 | 按 §5 做一次真实恢复（不是仅 restore-verify），并对账行数/最近同步时间 |
