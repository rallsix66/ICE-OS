# 部署准备：Mac mini + Cloudflare + NAS（v1，2026-11-09）

状态：**准备包，未切换环境、未正式部署**。当前唯一写入方仍是 Windows 本机实例
`run-20261026T211500Z-11a22b33`（Web 3011 / PostgreSQL 59345）。本文给出目标环境的分工、依赖、
持久数据、搬迁步骤、必须在 Mac 实机验证的清单，以及备份/恢复入口。

> 证据与限制：
> - Windows 侧逐条代码审计（75 条，含文件:行号）：`.local/deploy-prep-20261109/audit/bindings-audit.md`
>   （本机证据，不入 Git；本文附录摘录结论）。
> - 备份/恢复实测：`docs/deploy/backup-restore.md` 与 `.local/deploy-prep-20261109/backup/`。
> - 任何“Mac 上可以直接用”的结论都必须先在实机按 §7 清单验过；本文不把候选路径当成已验证。

## 1. 目标环境与组件分工

```text
                         Internet
                            │  HTTPS（固定域名，无需开放入站端口）
                    ┌───────▼────────┐
                    │  Cloudflare     │  DNS + Tunnel（+ 可选 Access 外围）
                    └───────┬────────┘
                            │ cloudflared 出站隧道 → http://127.0.0.1:3011
┌───────────────────────────▼─────────────────────────────────────────┐
│ Mac mini（常开，Asia/Shanghai）                                     │
│  Next.js Web（Node 24，next start，127.0.0.1:3011）                  │
│  PostgreSQL 17.x 本地集群（数据目录在本机磁盘）                      │
│  库存 worker（Python 3.13 + Playwright + 真实 Chrome → BigSeller）   │
│  物流读取 worker（Node + lark-cli → 飞书）                          │
│  launchd：开机自启/失败拉起（待实现，见 §7）                         │
└───────────────────────────┬─────────────────────────────────────────┘
                            │ 备份（定时、加密、可校验）
                    ┌───────▼────────┐
                    │      NAS        │  备份副本 + 历史归档；不参与运行
                    └────────────────┘
```

| 组件 | 运行位置 | 关键依赖 | 持久数据 | 对外入口 |
|---|---|---|---|---|
| Next.js Web | Mac mini | Node 24、实例 `next-workspace` 构建产物 | 实例配置、构建标记 | Cloudflare 域名 → Tunnel → 3011 |
| PostgreSQL | Mac mini | PostgreSQL **17 大版本**（与 dump 同 major） | `<run>/instance/pgdata` | 仅 127.0.0.1:59345（不暴露） |
| 库存同步 worker | Mac mini | Python 3.13、playwright(Python)、真实 Chrome、BigSeller 登录 | Chrome profile、导出文件、日志 | 无（只读来源 + 写本库） |
| 物流在途读取 | Mac mini | Node、lark-cli（bot 授权） | 读取日志；业务数据在库内 | 无（读飞书 + 写本库） |
| Cloudflare | 云 | 账号、域名、Tunnel token | Tunnel 凭据（Mac 侧） | 固定 HTTPS 域名 |
| NAS | 局域网 | SMB/NFS 挂载、备份保留策略 | 备份目录、历史归档 | 不对外 |

约束：

- NAS 只放备份与归档，**不把 pgdata 或工作目录放到网络盘**：数据库/进程对延迟和断连敏感。
- Cloudflare Tunnel 是访问方式，不是应用认证；Better Auth 登录、服务端权限与 RLS 仍必须保留。
- 同一时刻只允许一个写入方。切换完成前 Windows 实例继续写入；切换时先停写、再最终备份、再在 Mac 恢复。

## 2. 运行依赖（当前 Windows 实测值）

| 依赖 | 当前值 | Mac 上的要求 | 状态 |
|---|---|---|---|
| Node | v24.15.0（`.nvmrc` = 24） | Node 24 LTS（nvm 或官方包） | **Mac 未验证** |
| Python | 3.13.13（本机只有 `python`，没有 `python3` 命令） | 3.13.x + playwright(Python)、psycopg、openpyxl；Mac 上用 `python3` 或 venv | **Mac 未验证** |
| playwright(Python) | 1.60.0 | 同版本或兼容版本；`playwright install chromium` 只供测试，现役导出用真实 Chrome | **Mac 未验证** |
| PostgreSQL | 17.11（`.local/p0-02/run-20261014-r2/pg/pgsql/bin`，含 pg_dump/pg_restore/pg_ctl） | **必须 17.x**（Homebrew `postgresql@17` 或官方包）；dump 同 major | **Mac 未验证** |
| Chrome | 157.0.8103.38，`C:\Program Files\Google\Chrome\Application\chrome.exe` | `/Applications/Google Chrome.app/...`；BigSeller 必须用真实 Chrome | 候选路径已加入；**Mac 未验证** |
| lark-cli | `@larksuite/cli` 1.0.36，`%APPDATA%\npm\node_modules\@larksuite\cli\scripts\run.js`；授权配置在 `~/.lark-cli`（Windows 实测 `C:\Users\<用户>\.lark-cli`，74 KB） | `npm i -g @larksuite/cli` 后重新授权；显式指定 run.js | **授权必须重建；Mac 未验证** |
| 网络监听 | 127.0.0.1:3011、127.0.0.1:59345 | 同样只绑 loopback；Cloudflare Tunnel 从本机出站 | 设计不变 |
| 时区 | Asia/Shanghai（时间戳仍 ISO/UTC） | 同一时区，避免计划锚点/日切口径漂移 | 文档要求 |

本轮已完成的“配置化”（Windows 行为不变，可用 `node scripts/runtime/check-runtime.mjs --run-id …` 复核）：

- `ICEOS_PG_BIN_DIR`：PostgreSQL 工具目录（默认仍取实例 `pgBinDir` / 历史 `.local/p0-02` 目录）。
- `ICEOS_PYTHON_BIN`：库存 worker 的 Python（Windows 默认 `python`，非 Windows 默认 `python3`）。
- `SHIPMENT_LARK_CLI_RUNNER`：lark-cli `run.js` 绝对路径（显式指错会直接失败，不回退）。
- `BIGSELLER_CHROME_PATH`：真实 Chrome 可执行文件（显式指错会直接失败）。
- 启动链的 `safeEnv()` 白名单已放行上述变量、`HOME/TMPDIR/LANG` 与 `INVENTORY_BS_*`，经
  `start-instance.mjs` 嵌套启动不再丢配置。
- 运行期入口读取器：`scripts/runtime/check-runtime.mjs`；解析模块：`scripts/runtime/platform.mjs`。

注意：Web 进程的 env 来自实例 `env.catalog.json`（经 `safeEnv(envJson)`），不是 shell 环境。迁移到 Mac 时，
若页面「刷新来源」也要用 lark-cli，必须把 `SHIPMENT_LARK_CLI_RUNNER` **写进 `env.catalog.json`**
（`source-core.ts` 的页面入口只认该变量或 `%APPDATA%` 路径，没有 Homebrew/HOME 候选）。

仓库 `.env.local` 只有 `WEBSYNC_REAL_WRITE_ENABLED=false` 和 2 个历史 `GOLUCKY_*` 变量（不入 Git），
不含 Supabase/Vercel 变量；实例的数据库连接与 Better Auth secret 在
`<run>/instance/env.catalog.json`、`env.inventory.json` 中。

## 3. 持久数据位置（迁移必须逐项处理）

| 位置（相对仓库根） | 内容 | 大小（实测） | 迁移方式 | 是否必须 |
|---|---|---|---|---|
| `.local/catalog/<run>/instance/pgdata` | PostgreSQL 数据目录 | 2.6 GB | **不跨平台物理拷贝**；用逻辑 dump/恢复（§5） | 是（由 dump 替代） |
| `.local/catalog/<run>/instance/*.json` | 实例身份、DB 连接、Better Auth secret、worker/读取配置 | < 100 KB | 复制并修改 `dataDir`/`pgBinDir`/端口/路径 | 是 |
| `.local/catalog/<run>/instance/inventory-worker-src` | 冻结的库存 worker 源码 | 0.3 MB | 现役副本是 2026-10-27 冻结版（9 个 .py 与仓库全不同，且**没有** Mac Chrome 候选/`BIGSELLER_CHROME_PATH`）。迁移前必须二选一：原样复制（保持当时行为）或先停 worker 再 `freeze-worker-source.mjs --refresh-worker-source`（带上 Mac 支持） | 是 |
| `.local/catalog/<run>/inventory-work/exports` | BigSeller 导出源文件（登记在库内） | 12 MB | 复制，manifest 记录 sha256 | 是 |
| `.local/catalog/<run>/inventory-work/logs`、`instance/shipment-auto-reader/` | 运行日志、临时目录 | 小 | 可只迁最近日志 | 否（建议保留） |
| `.local/catalog/<run>/instance/next-workspace`、`next-build-*` | Next 构建产物 | 893 MB + 数十份历史构建 | **不迁移**：`.next` 内嵌 `D:\try one\...` 绝对路径，`node_modules` 是 560 MB 实体目录；在 Mac 上重新 build/promote | 否 |
| `node_modules` | 依赖 | 大 | **不迁移**；Mac 上 `npm ci` | 否 |
| `tools/bigseller-scraper/runtime/profile` | Chrome 持久化 profile（BigSeller cookie） | 589 MB / 4897 文件 | **不复制**：Chrome cookie 由 OS 级加密（Windows DPAPI / macOS Keychain），跨 OS 不可靠；Mac 上人工重新登录（§4） | 否（必须重建登录） |
| `~/.lark-cli` | lark-cli 授权配置与缓存 | 74 KB | **不复制**；在 Mac 重新安装并授权 | 否（必须重建授权） |
| `.local/platform-retirement-20261108/archive/` | 旧 Vercel/Supabase 归档 dump | 1.4 MB | 复制到 NAS 归档 | 否（合规归档） |
| `.local/` 其他证据目录 | 历史验收证据 | 大 | 按需归档到 NAS，不作为运行数据 | 否 |
| `.env.local` | 非敏感本地开关（含历史第三方 key，不入 Git） | < 1 KB | 人工确认后重建；不要从备份包自动信任 | 否 |

注意：`.local/` 整个目录被 `.gitignore` 忽略，不在 Git 里。迁移时**不能只 clone 仓库**：实例配置与
数据库必须走备份包；否则用户、密码、商品绑定、库存与在途历史都会丢。

## 4. 登录/凭据：哪些不能“复制数据库就完成”

| 登录/凭据 | 当前存放 | 能否复制 | Mac 上的做法 |
|---|---|---|---|
| 应用用户（Better Auth） | Better Auth 表在数据库 `p0_02_auth`；secret 在 `env.catalog.json` | **表能复制**；secret 必须一起复制，否则已登录会话失效 | 恢复库后复制同一 secret，用原账号密码登录 `/auth/login`；失败再走重置流程（未验证） |
| BigSeller 网页会话 | `tools/bigseller-scraper/runtime/profile`（Chrome profile，OS 级加密） | **不可移植**（跨 OS 复制 cookie 不可靠） | 运行 `python3 tools/inventory-sync/bigseller_session.py --login --wait-seconds 1800`，由本人在弹出的 Chrome 里完成登录（含滑块）；程序不保存密码 |
| 飞书 lark-cli（bot） | 本机 `~/.lark-cli`（config/apps + cache），不是仓库或数据库 | **不能复制** | Mac 重新安装 `@larksuite/cli` 并授权；页面「刷新来源」与后台读取两条入口都要验 |
| Cloudflare Tunnel | 该 Mac 上生成的 tunnel 凭据 | 不沿用旧机器凭据 | 在 Cloudflare 新建/绑定 Tunnel，`cloudflared` 作为服务安装 |
| Cloudflare Access（可选） | Cloudflare 账号 | — | 配置邮箱/OTP 或 IdP 策略；不要误以为它替代应用登录 |
| NAS | 挂载凭据 | — | 在 Mac 重新挂载（SMB/NFS），备份目录权限只给服务账号 |

## 5. 从当前 Windows 搬迁的步骤

### 阶段 0：Windows 侧准备（现在可做，不切环境）

1. 记录基线：`node scripts/runtime/check-runtime.mjs --run-id run-20261026T211500Z-11a22b33`。
2. 生成备份：`node scripts/deploy/backup-instance.mjs --run-id run-20261026T211500Z-11a22b33`
   （数据库 custom dump + 配置 + 导出文件 + manifest/SHA256SUMS；实测见
   [备份恢复入口](backup-restore.md)）。
3. 恢复校验：`node scripts/deploy/restore-verify.mjs --backup <备份目录>`，在独立临时集群验证 dump 可恢复。
4. 把备份目录复制到 NAS，记录 sha256；确认 NAS 上保留至少 2 份不同日期。
5. 确认 Windows 实例继续运行；**不在这台机器上做任何 Mac 适配改动后重启**（先完成 Mac 验证）。

### 阶段 1：Mac 基础环境（实机）

1. 固定服务账号（例如 `iceos`），关闭自动休眠/自动重启更新，时区 Asia/Shanghai。
2. 安装 Node 24、Python 3.13（命令名 `python3`）、PostgreSQL **17.x**、Chrome、`cloudflared`。
3. `git clone` 同一提交并 `npm ci`；`python3 -m playwright install chromium`（仅测试用）。
4. 安装 lark-cli（npm 全局）并完成授权；记录 `run.js` 路径。
5. 仓库放到固定路径（避免路径变化影响实例配置），例如 `/Users/iceos/ICEOS`。

### 阶段 2：数据与配置（实机）

1. 在 Mac 初始化 PostgreSQL 17 集群（Homebrew 或官方包），创建空数据库（库名沿用或按新实例命名）。
2. 从备份包恢复：`pg_restore -d <db> <dump>`；核对关键表行数与 manifest 一致。
3. 复制实例目录（除 `pgdata`、`next-build-*`、`next-workspace`），修改：
   - `catalog-instance.json` 的 `dataDir`/`pgBinDir`/`port`；
   - `env.catalog.json`、`env.inventory.json`、`inventory-worker.json`、`shipment-auto-reader.json` 中的路径/端口/URL；
   - `env.inventory.json` 的 `previewUrl`/`webPort`；
   - `env.catalog.json` 写入 `SHIPMENT_LARK_CLI_RUNNER`（页面刷新入口需要）。
4. 复制 `inventory-work/exports`；决定并执行冻结 worker 源：原样复制或先停 worker 再
   `refresh-worker-source`（提示：现役冻结版没有 Mac Chrome 支持）。
5. 在 Mac 上执行 `build-preview-workspace.mjs` → `promote-preview-build.mjs` 生成新的
   `next-workspace`/`preview-build-ready.json`（**不要复用 Windows 的 .next**）。

### 阶段 3：重建登录（实机，见 §4）

1. BigSeller：headed Chrome 人工登录，确认 `bigseller_session.py --check` 返回 `loggedIn=true`。
2. 飞书 lark-cli：完成授权，用只读命令确认可读目标表。
3. 应用登录：用原管理员账号登录 3011；确认 Dashboard 各页可读。
4. Cloudflare Tunnel：域名 → `http://127.0.0.1:3011`，从外部网络验证登录页与页面数据。

### 阶段 4：启动与验收（实机）

1. 启动顺序：PostgreSQL → Web → 库存 worker → 物流读取（详见
   [库存运行交接](../tasks/inventory-sync-v1-runbook.md)、[物流运行交接](../tasks/shipment-in-transit-v1-runbook.md)）。
2. `node scripts/runtime/check-runtime.mjs --run-id <run>` 在 Mac 上应全部通过。
3. 业务验收沿用既有页面验收：登录、经营总览、商品库存、商品库详情、物流在途、数据同步；
   再做一次真实手动库存同步与一次飞书读取，检查任务历史与页面时间戳。
4. 检查换行/哈希：仓库文件在 Windows 是 CRLF（`core.autocrlf=true`，无 `.gitattributes`），Mac checkout 为 LF，
   首次启动若报 `CATALOG_SQL_INCREMENT_HASH_MISMATCH`，先核对实例 `catalog-sql-increments.json` 与文件字节哈希。
5. 重建备份：在 Mac 上重新执行备份 + restore-verify，确认新环境自己的备份可用。

### 阶段 5：切换与回滚（需明确授权）

1. 停 Windows 侧两个 worker 与 Web（按各自 runbook），确认无进行中任务。
2. 做最后一次 Windows 备份并校验，复制到 NAS。
3. Mac 恢复最新备份 → 启动 → 页面与数据库对账（行数、最近同步时间、在途快照）。
4. 切换 Cloudflare Tunnel/DNS 到 Mac；观察一个完整同步周期（库存 60 分钟、物流 10 分钟）。
5. 回滚：Mac 停写 → 用切换前 Windows 备份恢复到 Windows → 反向对账增量；Cloudflare 指回旧入口。
6. 切换后 Windows 只保留只读/停机状态，直到确认不再需要回滚。

## 6. 明确不做的与本轮范围外

- 本轮不切换环境、不改 Windows 现役写入、不创建 Cloudflare Tunnel、不写 launchd、不补 macOS 进程身份实现。
- 不改 `db/catalog/` 历史 SQL、不改商品身份/绑定/同步机制；不重跑与本次改动无关的业务验收。
- 备份可重复执行与恢复校验只在 Windows 实测；Mac 上必须重跑（§7 #6）。

## 7. Mac 实机必须验证的清单（按风险排序）

| # | 项目 | 现状 | 验证方法 | 阻断级别 |
|---|---|---|---|---|
| 1 | 进程身份/停止/状态 | `scripts/p0-02/process-identity.mjs` 只在 win32 用 PowerShell `Get-CimInstance`；非 Windows 返回空。Web/两个 worker 启动前都要绑定进程创建时间 | Mac 上依次跑 `start-catalog-postgres` → `start-web` → 两个 `start-worker`，看 marker 能否写入；`status.mjs` 应 `owned:true`；`stop-local-preview` 后端口释放 | **阻断（需补 macOS `ps` 实现，本轮未写）** |
| 2 | 后台进程托管 | 依赖 `detached` + Windows 隐藏窗口；无服务守护 | 写 Web/两个 worker 的 launchd plist（RunAtLoad+KeepAlive），重启 Mac 后 `status.mjs` 仍在线；kill 进程验证自动拉起 | **阻断（需新写 plist，未验证）** |
| 3 | 冻结 worker 源决策 | 现役副本 2026-10-27 冻结，9/9 .py 与仓库不同；无 Mac Chrome 支持 | 二选一后启动，`status.mjs.workerFrozenSource.verified=true`；真实导出一轮 | **阻断（本轮不替用户决定）** |
| 4 | Next 构建/提升链 | `.next` 内嵌 Windows 绝对路径；`node_modules` 实体 560 MB | Mac 上 `npm ci` → build → promote → start；`/auth/login` 200；`grep -r 'D:' next-workspace/.next` 无输出 | **阻断** |
| 5 | Chrome + BigSeller 会话重建 | profile 589 MB 不可移植；冻结版无 Mac 候选 | `python3 .../bigseller_session.py --login --wait-seconds 1800` 人工登录（滑块）→ 再 check 返回 `loggedIn:true`；做一次真实导出 | **阻断** |
| 6 | 备份/恢复在 Mac 自证 | Windows 已实测（见 backup-restore.md） | Mac 上重跑 `backup-instance.mjs` + `restore-verify.mjs`，产物复制到 NAS 并校验 SHA-256 | 高 |
| 7 | PostgreSQL 17 兼容 | dump 来自 17.11 | Mac 用同 major 的 `pg_restore` 恢复并跑 restore-verify | 高 |
| 8 | lark-cli 两条入口 | 后台入口可随 env 工作；页面入口只认 env/APPDATA | 后台等 1 个周期看 `last_result`；页面「刷新来源」不报 `SOURCE_CLI_MISSING`（`SHIPMENT_LARK_CLI_RUNNER` 写进 `env.catalog.json`） | 高 |
| 9 | 端口/隧道只暴露 Web | 只绑 loopback | `lsof -nP -iTCP -sTCP:LISTEN` 只有 127.0.0.1:3011/59345；外网走 cloudflared；LAN 访问 59345 失败 | 高 |
| 10 | 目录权限/服务账号 | 未验证 | 实例目录属主=服务账号；`pgdata` 0700；profile/`~/.lark-cli` 仅服务账号可读写 | 中 |
| 11 | 增量清单/换行哈希 | CRLF/LF 差异可能触发字节哈希不一致 | 首次 start-web 不报 `CATALOG_SQL_INCREMENT_HASH_MISMATCH`；若报，核对 `catalog-sql-increments.json` 与文件字节 | 中 |
| 12 | 时区/计划锚点 | 计划锚点每点 `:22`（Asia/Shanghai） | 对比 `inventory_sync_settings.next_run_at` 与页面「下次同步」；跨日观察一次 | 中 |
| 13 | 应用会话/secret | Better Auth 表在库、secret 在 `env.catalog.json` | 恢复后旧会话/新登录均验证；secret 不一致时接受重新登录 | 中 |
| 14 | 无头导出仍被接受 | 导出默认无头 | Mac 上 `INVENTORY_BS_HEADLESS=1` 跑一轮真实导出；失败再用 `INVENTORY_BS_HEADLESS=0` 对比 | 中 |
| 15 | 磁盘/休眠/NAS 断连 | 未验证 | 关闭休眠；拔掉 NAS 后跑一轮同步，确认库与 worker 不崩、日志有明确失败 | 低 |
| 16 | 文件系统大小写 | 代码里路径比较 `toLowerCase()`（Windows 假设） | `diskutil info /` 看 case-sensitive；若区分大小写，复核归属比较不会误判 | 低 |
| 17 | 外部域名/回调 | 未配置 | `P0_02_BETTER_AUTH_URL` 与外部域名一致；登录回调、cookie `Secure/SameSite` 正确 | 低 |
| 18 | Cloudflare Access（可选） | 未配置 | 开启后确认不影响 Better Auth 登录、`/api/*`、页面内 fetch | 低 |

## 8. 备份与恢复入口

- 入口与实测记录：[backup-restore.md](backup-restore.md)（脚本 `scripts/deploy/backup-instance.mjs`、
  `scripts/deploy/restore-verify.mjs`）。
- 覆盖：数据库全库逻辑 dump、实例配置/secret、必要导出源文件与冻结 worker 源；不覆盖 pgdata 原样、
  BigSeller profile、lark 授权、Cloudflare/NAS 凭据。
- `restore-verify` 只证明“这份 dump 能在同大版本 PostgreSQL 上恢复且关键表行数一致”，
  **不等于整实例恢复演练**；整实例恢复按 §5 阶段 4/5 执行。
- 保留建议：NAS 上每日一份、至少保留 14 天；重要切换前单独留一份长期归档；备份含凭据文件，需加密存放。

## 9. 待确认

- Mac 型号与 macOS 版本、服务账号、固定域名、Cloudflare 账号与 Access 策略、NAS 型号/协议/容量、
  备份保留期、谁在 Mac 上执行 BigSeller/飞书人工登录、切换窗口与授权。
- 未做：Mac 实机任何验证、整实例恢复演练、长期稳定性、完整权限矩阵；Windows 侧未做全仓测试重跑
  （本次只改启动链脚本与文档，见最终交付说明）。

## 附录：Windows 绑定审计摘要（2026-11-09，完整版见 `.local/deploy-prep-20261109/audit/bindings-audit.md`）

| 类别 | 关键发现 | 处置 |
|---|---|---|
| 进程管理 | `process-identity.mjs` 非 win32 直接返回空；三条启动路径都要求进程创建时间 | 必须 Mac 实机补 `ps` 实现（§7 #1） |
| 配置传播 | `safeEnv()` 白名单曾过滤 `HOME/ICEOS_*/BIGSELLER_CHROME_PATH/SHIPMENT_LARK_CLI_RUNNER` | 已放行（本轮改动）；Web 另需把 lark 路径写进 `env.catalog.json` |
| 冻结 worker | 现役副本与仓库 9/9 .py 不同，且无 Mac Chrome 支持 | 迁移前决定原样复制或 refresh（§7 #3） |
| 构建产物 | `.next` 内嵌 `D:\try one\...`；`next-workspace` 893 MB（node_modules 实体） | Mac 重新 build/promote（§7 #4） |
| lark 两入口 | 后台读取可随 env；页面入口只认 env/APPDATA | 写进 `env.catalog.json`（§7 #8） |
| PostgreSQL | `start/stop` 已用 `pgTool`；新建实例链仍写死 Windows zip/.exe；`-k ""` 在 mac 未验证 | 迁移走“恢复”而非“新建”；§7 #7 |
| 其他 | `stop-catalog-postgres`/`login-bigseller` 的 `.exe`/`python` 硬编码已平台化；CRLF/字节哈希、dev 模式 env 差异、launcher/监听子进程 pid 不同 | 已修前两项；其余列入 §7 |
