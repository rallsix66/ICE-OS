/**
 * 部署准备：现役实例可重复备份入口（只读现役库与实例目录）。
 *
 * 用法：
 *   node scripts/deploy/backup-instance.mjs --run-id run-20261026T211500Z-11a22b33
 *   node scripts/deploy/backup-instance.mjs --run-id <run> --out "D:\backups\<name>"
 *
 * 行为：
 *   1. 用 scripts/catalog/prepare.mjs 的 readArgs/openRun 校验实例身份（runId/host/port/dbName/数据目录）；
 *   2. pg_dump -Fc 逻辑 dump 现役库（只读，不写库，不启动/停止任何现役进程）；
 *   3. 复制实例配置与口令文件（标记 secrets）、冻结的 inventory worker 源码、
 *      inventory-work/{exports,logs}、shipment-auto-reader/logs；
 *   4. 生成 manifest.json（每文件 sha256+bytes、库内全部用户表行数快照、排除项与原因）与 SHA256SUMS.txt；
 *   5. 写完自检 sha256，任一不匹配即非零退出。
 *
 * 退出码：0 = 备份完成且自检通过；1 = 失败（已写出的部分保留原位，便于排查）。
 * 平台：Windows 已实测；其他平台按 bin 目录内无 .exe 后缀解析工具名（未实测，Mac 上须另行验收）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT, openRun, readArgs, safeEnv } from '../catalog/prepare.mjs';

const DEFAULT_OUT_ROOT = path.join(REPO_ROOT, '.local', 'deploy-prep-20261109', 'backup');
const DUMP_FILE = 'iceos-instance.dump';

const INSTANCE_CONFIG_FILES = [
  { name: 'catalog-instance.json', secrets: true },
  { name: 'env.catalog.json', secrets: true },
  { name: 'env.inventory.json', secrets: true },
  { name: 'inventory-instance.json', secrets: false },
  { name: 'inventory-worker.json', secrets: true },
  { name: 'inventory-worker-source.json', secrets: false },
  { name: 'shipment-auto-reader.json', secrets: true },
  { name: 'password.local.txt', secrets: true },
  { name: 'login.local-preview.txt', secrets: true },
];

const COPY_TREES = [
  { segments: ['instance', 'inventory-worker-src'], target: 'instance/inventory-worker-src', category: 'runtime-source', skipPythonCache: true },
  { segments: ['inventory-work', 'exports'], target: 'inventory-work/exports', category: 'inventory-exports' },
  { segments: ['inventory-work', 'logs'], target: 'inventory-work/logs', category: 'inventory-logs' },
  { segments: ['instance', 'shipment-auto-reader', 'logs'], target: 'instance/shipment-auto-reader/logs', category: 'shipment-logs' },
];

const RUNTIME_ONLY_FILES = [
  'postgres-server.json', 'preview-server.json', 'inventory-worker.pid.json', 'shipment-auto-reader.pid.json',
  'start-postgres.cmd', 'start-postgres-hidden.vbs', 'catalog-bootstrap-pending.json',
];

function emit(message) { console.log(`[backup] ${message}`); }
function fail(code, detail) { throw new Error(`${code}: ${detail}`); }
function utcStamp(date = new Date()) { return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z'); }
function sha256File(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function toolExe(binDir, name) { return path.join(binDir, process.platform === 'win32' ? `${name}.exe` : name); }
function posixRelative(relative) { return relative.split(path.sep).join('/'); }

/**
 * 子进程输出直接写文件：当前 Windows 沙箱里 Node 的管道 stdio 会被拒绝（EPERM），
 * 文件重定向与 inherit 不受影响；Mac 上同样可用，不需要第二套实现。
 */
function runToLog(command, args, { env = safeEnv(), logFile, timeout = 900_000 } = {}) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const startedAt = Date.now();
  const fd = fs.openSync(logFile, 'a');
  try {
    const result = spawnSync(command, args, { cwd: REPO_ROOT, env, stdio: ['ignore', fd, fd], timeout, windowsHide: true });
    const durationMs = Date.now() - startedAt;
    if (result.error) fail('DEPLOY_BACKUP_SPAWN_FAILED', `${path.basename(command)} 无法启动（${result.error.message}），日志 ${logFile}`);
    if (result.status !== 0) fail('DEPLOY_BACKUP_COMMAND_FAILED', `${path.basename(command)} 退出码 ${result.status ?? result.signal}，日志 ${logFile}`);
    return { durationMs, logFile };
  } finally {
    fs.closeSync(fd);
  }
}

/** 捕获 stdout/stderr 到临时文件再读回（用于 --version 这类小输出）。 */
function runCapture(command, args, timeout = 60_000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iceos-deploy-'));
  const out = path.join(dir, 'out.txt');
  const fd = fs.openSync(out, 'w');
  try {
    const result = spawnSync(command, args, { stdio: ['ignore', fd, fd], timeout, windowsHide: true, env: safeEnv() });
    const text = fs.readFileSync(out, 'utf8');
    if (result.error) fail('DEPLOY_BACKUP_SPAWN_FAILED', `${path.basename(command)} 无法启动（${result.error.message}）`);
    if (result.status !== 0) fail('DEPLOY_BACKUP_COMMAND_FAILED', `${path.basename(command)} 退出码 ${result.status}：${text.trim().slice(0, 300)}`);
    return text.trim();
  } finally {
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function measurePath(target) {
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) return null;
    if (stat.isFile()) return { bytes: stat.size, files: 1 };
    const result = { bytes: 0, files: 0 };
    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        const inner = measurePath(path.join(target, entry.name));
        if (inner) { result.bytes += inner.bytes; result.files += inner.files; }
      } else {
        result.bytes += fs.statSync(path.join(target, entry.name)).size;
        result.files += 1;
      }
    }
    return result;
  } catch {
    return null;
  }
}

function createOutDir(outDir) {
  if (fs.existsSync(outDir)) {
    if (!fs.statSync(outDir).isDirectory()) fail('DEPLOY_BACKUP_TARGET_NOT_DIRECTORY', outDir);
    if (fs.readdirSync(outDir).length > 0) fail('DEPLOY_BACKUP_TARGET_NOT_EMPTY', `${outDir}（为了不覆盖已有备份，请换一个 --out 或删除该目录）`);
  }
  fs.mkdirSync(path.join(outDir, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(outDir, 'files'), { recursive: true });
}

/** 只读连接：优先用 env.inventory.json 的 ownerDbUrl，并核对它确实指向当前实例。 */
function ownerConnectionString(run) {
  const inventoryEnvFile = path.join(run.instanceRoot, 'env.inventory.json');
  if (fs.existsSync(inventoryEnvFile)) {
    const inventoryEnv = JSON.parse(fs.readFileSync(inventoryEnvFile, 'utf8'));
    const url = new URL(inventoryEnv.ownerDbUrl);
    if (url.hostname !== run.instance.host || Number(url.port) !== run.instance.port || decodeURIComponent(url.pathname.slice(1)) !== run.instance.dbName) {
      fail('DEPLOY_BACKUP_OWNER_TARGET_MISMATCH', 'env.inventory.json 的 ownerDbUrl 与 catalog-instance.json 不一致');
    }
    return inventoryEnv.ownerDbUrl;
  }
  return `postgres://${encodeURIComponent(run.instance.bootstrapUser)}:${encodeURIComponent(run.instance.bootstrapPassword)}@${run.instance.host}:${run.instance.port}/${run.instance.dbName}`;
}

/** 备份前后各跑一次：确认真实连到的是本实例，而不是别的库。 */
async function assertLiveTarget(run, connectionString) {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString, application_name: 'iceos-deploy-backup' });
  await client.connect();
  try {
    const { rows } = await client.query('SELECT current_database() AS database, inet_server_port() AS port, current_user AS runtime');
    const row = rows[0];
    if (row.database !== run.instance.dbName || Number(row.port) !== run.instance.port) fail('DEPLOY_BACKUP_LIVE_TARGET_MISMATCH', JSON.stringify(row));
    return { database: row.database, port: Number(row.port), runtime: row.runtime };
  } finally {
    await client.end();
  }
}

async function snapshotTableRows(client) {
  const { rows: tables } = await client.query(`
    SELECT n.nspname AS schema, c.relname AS name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p')
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg\\_toast%'
      AND n.nspname NOT LIKE 'pg\\_temp%'
    ORDER BY 1, 2`);
  const counts = [];
  let totalRows = 0;
  for (const table of tables) {
    const quoted = (name) => `"${name.replace(/"/g, '""')}"`;
    const { rows } = await client.query(`SELECT count(*)::bigint AS rows FROM ${quoted(table.schema)}.${quoted(table.name)}`);
    const rowCount = Number(rows[0].rows);
    totalRows += rowCount;
    counts.push({ schema: table.schema, name: table.name, rows: rowCount });
  }
  return { counts, totalRows };
}

/**
 * 行数快照必须和 dump 是同一个数据库快照，否则 worker 在备份窗口内写入会造成假差异。
 * 做法：REPEATABLE READ 事务内 pg_export_snapshot()，把 snapshot id 交给 pg_dump --snapshot，
 * 行数在同一事务里查——两边看到的是同一时刻的数据。
 */
async function dumpWithConsistentCounts({ connectionString, pgBinDir, instance, outDir, pgEnv }) {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString, application_name: 'iceos-deploy-backup' });
  await client.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const { rows } = await client.query('SELECT pg_export_snapshot() AS snapshot');
    const snapshot = rows[0].snapshot;
    const tables = await snapshotTableRows(client);
    // RLS 策略里的 TO <role> 不是 ACL（--no-privileges 不会跳过），恢复集群必须先有同名角色；
    // 与行数一样在同一个导出快照里取角色清单，写入 manifest 供 restore-verify 预建。
    const { rows: roleRows } = await client.query(`
      SELECT rolname FROM pg_roles
      WHERE rolname NOT LIKE 'pg\\_%'
      ORDER BY 1`);
    const roles = roleRows.map((row) => row.rolname);
    const dumpFile = path.join(outDir, DUMP_FILE);
    const dump = runToLog(toolExe(pgBinDir, 'pg_dump'), [
      '--host', instance.host,
      '--port', String(instance.port),
      '--username', instance.bootstrapUser,
      '--dbname', instance.dbName,
      '--format=custom',
      '--no-password',
      '--snapshot', snapshot,
      '--verbose',
      '--file', dumpFile,
    ], { env: pgEnv, logFile: path.join(outDir, 'logs', 'pg_dump.log') });
    await client.query('COMMIT');
    return { snapshot, tables, roles, dump, dumpFile };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

function copyInstanceFile(run, outDir, name, secrets) {
  const source = path.join(run.instanceRoot, name);
  if (!fs.existsSync(source)) fail('DEPLOY_BACKUP_SOURCE_MISSING', source);
  const target = path.join(outDir, 'files', 'instance', name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
  return { path: `files/instance/${name}`, bytes: fs.statSync(target).size, sha256: sha256File(target), category: secrets ? 'secrets' : 'instance-config', secrets };
}

function copyTree(run, outDir, options) {
  const sourceRoot = path.join(run.root, ...options.segments);
  if (!fs.existsSync(sourceRoot)) fail('DEPLOY_BACKUP_SOURCE_MISSING', sourceRoot);
  const files = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) fail('DEPLOY_BACKUP_SYMLINK_DENIED', path.join(dir, entry.name));
      if (options.skipPythonCache && (entry.name === '__pycache__' || entry.name.endsWith('.pyc'))) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      const relative = posixRelative(path.relative(sourceRoot, full));
      const target = path.join(outDir, 'files', options.target, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(full, target);
      files.push({ path: `files/${options.target}/${relative}`, bytes: fs.statSync(target).size, sha256: sha256File(target), category: options.category, secrets: false });
    }
  })(sourceRoot);
  if (files.length === 0) fail('DEPLOY_BACKUP_SOURCE_EMPTY', sourceRoot);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

function excludedEntries(run) {
  const nextBuildDirs = fs.readdirSync(run.instanceRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('next-build-'))
    .map((entry) => path.join(run.instanceRoot, entry.name));
  const nextBuildBytes = nextBuildDirs.reduce((total, dir) => total + (measurePath(dir)?.bytes ?? 0), 0);
  const entries = [
    { path: 'instance/pgdata', reason: '物理数据目录（跨平台不可移植，由逻辑 dump 完整覆盖），不复制', target: run.instance.dataDir },
    { path: 'instance/next-build-*', reason: `Next 构建产物（${nextBuildDirs.length} 个快照目录），由源码 + npm ci/next build 重建`, measure: nextBuildBytes ? { bytes: nextBuildBytes, files: null } : null },
    { path: 'instance/next-workspace', reason: 'Next 构建工作区，由源码重建', target: path.join(run.instanceRoot, 'next-workspace') },
    { path: 'instance/next-workspace-manifest.json', reason: '构建产物清单，由源码重建', target: path.join(run.instanceRoot, 'next-workspace-manifest.json') },
    { path: 'instance/next-preview.log', reason: 'Next 预览运行日志，与迁移无关', target: path.join(run.instanceRoot, 'next-preview.log') },
    { path: 'instance/build-webpack.log', reason: '构建日志，与迁移无关', target: path.join(run.instanceRoot, 'build-webpack.log') },
    { path: 'instance/postgres.log', reason: 'PostgreSQL 运行日志，与迁移无关', target: path.join(run.instanceRoot, 'postgres.log') },
    { path: 'instance/shipment-auto-reader/tmp', reason: '读取进程临时目录（ts-out 编译产物 + 飞书导出临时文件），可重新生成', target: path.join(run.instanceRoot, 'shipment-auto-reader', 'tmp') },
    { path: 'instance/inventory-worker-src/__pycache__', reason: 'Python 字节码缓存，可重新生成', target: path.join(run.instanceRoot, 'inventory-worker-src', '__pycache__') },
    { path: 'instance/{postgres,preview}-server.json 等运行时记录', reason: `运行时 pid/启动记录（${RUNTIME_ONLY_FILES.length} 个文件），迁移后重新生成`, targets: RUNTIME_ONLY_FILES.map((name) => path.join(run.instanceRoot, name)) },
    { path: '.local/p0-02/run-20261014-r2/pg', reason: 'Windows 版 PostgreSQL 17.11 二进制，不可跨平台复制；Mac 上须安装同版本工具链', target: path.join(REPO_ROOT, '.local', 'p0-02', 'run-20261014-r2', 'pg') },
    { path: 'tools/bigseller-scraper/runtime/profile', reason: 'Windows Chrome 登录 profile（含 BigSeller cookie），不可跨平台复用；迁移后须在 Mac 重新登录', target: path.join(REPO_ROOT, 'tools', 'bigseller-scraper', 'runtime', 'profile') },
  ];
  return entries.map((entry) => {
    const measured = entry.measure ?? (entry.target ? measurePath(entry.target) : null) ?? (entry.targets ? entry.targets.reduce((total, file) => { const inner = measurePath(file); return { bytes: (total?.bytes ?? 0) + (inner?.bytes ?? 0), files: (total?.files ?? 0) + (inner?.files ?? 0) }; }, { bytes: 0, files: 0 }) : null);
    return { path: entry.path, reason: entry.reason, bytes: measured?.bytes ?? null, files: measured?.files ?? null };
  });
}

function writeSha256Sums(outDir, entries) {
  const lines = entries.map((entry) => `${entry.sha256}  ${entry.path}`).join('\n');
  fs.writeFileSync(path.join(outDir, 'SHA256SUMS.txt'), `${lines}\n`);
  return { lines: entries.length, sha256: sha256File(path.join(outDir, 'SHA256SUMS.txt')) };
}

function verifyWrittenFiles(outDir, entries) {
  const mismatched = [];
  for (const entry of entries) {
    const file = path.join(outDir, ...entry.path.split('/'));
    if (!fs.existsSync(file)) { mismatched.push({ path: entry.path, reason: 'missing' }); continue; }
    const bytes = fs.statSync(file).size;
    if (bytes !== entry.bytes) mismatched.push({ path: entry.path, reason: `bytes ${bytes} != ${entry.bytes}` });
    else if (sha256File(file) !== entry.sha256) mismatched.push({ path: entry.path, reason: 'sha256' });
  }
  return mismatched;
}

async function main() {
  const argv = process.argv.slice(2);
  const args = readArgs(argv);
  const outIndex = argv.indexOf('--out');
  const outValue = outIndex < 0 ? undefined : argv[outIndex + 1];
  if (outIndex >= 0 && (!outValue || outValue.startsWith('--'))) fail('DEPLOY_BACKUP_OUT_REQUIRED', '--out 需要一个目录参数');
  const run = openRun(args);
  const instance = run.instance;
  const startedAt = new Date();
  const outDir = outValue ? path.resolve(REPO_ROOT, outValue) : path.join(DEFAULT_OUT_ROOT, utcStamp(startedAt));
  emit(`runId=${run.runId} db=${instance.host}:${instance.port}/${instance.dbName}`);
  emit(`输出目录=${outDir}`);
  createOutDir(outDir);

  const pgBinDir = instance.pgBinDir;
  for (const name of ['pg_dump', 'pg_restore']) {
    if (!fs.existsSync(toolExe(pgBinDir, name))) fail('DEPLOY_BACKUP_PG_TOOL_MISSING', toolExe(pgBinDir, name));
  }
  const pgDumpVersion = runCapture(toolExe(pgBinDir, 'pg_dump'), ['--version'], 30_000).split(/\r?\n/)[0];
  emit(pgDumpVersion);

  const connectionString = ownerConnectionString(run);
  const liveBefore = await assertLiveTarget(run, connectionString);
  emit('现役库连接核对通过（只读）');

  const pgEnv = {
    ...safeEnv(),
    PGPASSWORD: instance.bootstrapPassword,
    PGCONNECT_TIMEOUT: '15',
    PGCLIENTENCODING: 'UTF8',
  };
  const { snapshot, tables, roles, dump, dumpFile } = await dumpWithConsistentCounts({ connectionString, pgBinDir, instance, outDir, pgEnv });
  if (!fs.existsSync(dumpFile) || fs.statSync(dumpFile).size === 0) fail('DEPLOY_BACKUP_DUMP_EMPTY', dumpFile);
  const dumpEntry = { path: DUMP_FILE, bytes: fs.statSync(dumpFile).size, sha256: sha256File(dumpFile), category: 'database', secrets: false };
  emit(`dump 完成：${dumpEntry.bytes} bytes, sha256=${dumpEntry.sha256}, ${dump.durationMs}ms`);
  emit(`同一快照 ${snapshot} 行数：${tables.counts.length} 张表 / ${tables.totalRows} 行`);

  const files = [];
  for (const config of INSTANCE_CONFIG_FILES) files.push(copyInstanceFile(run, outDir, config.name, config.secrets));
  for (const tree of COPY_TREES) files.push(...copyTree(run, outDir, tree));
  files.sort((a, b) => a.path.localeCompare(b.path));
  emit(`复制完成：${files.length} 个文件（其中 secret ${files.filter((file) => file.secrets).length} 个）`);

  const liveAfter = await assertLiveTarget(run, connectionString);

  const manifest = {
    schemaVersion: 2,
    kind: 'iceos-instance-backup',
    runId: run.runId,
    createdAt: new Date().toISOString(),
    platform: process.platform,
    repoRoot: REPO_ROOT,
    backupDir: outDir,
    database: {
      host: instance.host,
      port: instance.port,
      name: instance.dbName,
      user: instance.bootstrapUser,
      format: 'custom',
      pgDumpVersion,
      pgBinDir,
      dumpFile: dumpEntry,
      dumpDurationMs: dump.durationMs,
      liveBefore,
      liveAfter,
    },
    tables: {
      snapshotAt: new Date().toISOString(),
      snapshotId: snapshot,
      consistentWithDump: true,
      schemas: [...new Set(tables.counts.map((table) => table.schema))].sort(),
      totalRows: tables.totalRows,
      counts: tables.counts,
    },
    roles: {
      snapshotId: snapshot,
      names: roles,
      note: 'RLS 策略 TO <role> 需要这些角色存在；restore-verify 在临时集群预建同名 NOLOGIN 角色后再 pg_restore。',
    },
    files,
    excluded: excludedEntries(run),
    notes: [
      'files/ 下带 secret 标记的文件含数据库口令/Better Auth secret/登录预览密码，按机密材料保管，不要提交或外发。',
      '恢复只依赖 iceos-instance.dump + files/：数据库内容全部在 dump 内，instance/pgdata 未被复制。',
      'BigSeller 登录 profile 未复制，迁移后必须在 Mac 上重新登录；tools/bigseller-scraper 源码由 Git 提供。',
      '行数快照与 dump 使用同一个导出快照（pg_export_snapshot + pg_dump --snapshot），恢复后逐表行数应完全一致。',
    ],
    restore: {
      verifyCommand: `node scripts/deploy/restore-verify.mjs --backup "${outDir}"`,
      note: 'restore-verify 只使用独立临时集群（127.0.0.1 + 随机空闲端口），不连接现役库。',
    },
  };
  fs.writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  const sumsEntries = [dumpEntry, ...files, { path: 'manifest.json', bytes: fs.statSync(path.join(outDir, 'manifest.json')).size, sha256: sha256File(path.join(outDir, 'manifest.json')), category: 'manifest' }];
  const sums = writeSha256Sums(outDir, sumsEntries);

  const mismatched = verifyWrittenFiles(outDir, sumsEntries);
  if (mismatched.length > 0) fail('DEPLOY_BACKUP_SELF_CHECK_FAILED', JSON.stringify(mismatched.slice(0, 5)));

  const summary = {
    ok: true,
    runId: run.runId,
    backupDir: outDir,
    createdAt: manifest.createdAt,
    durationMs: Date.now() - startedAt.getTime(),
    database: { host: instance.host, port: instance.port, name: instance.dbName, pgDumpVersion },
    dump: { bytes: dumpEntry.bytes, sha256: dumpEntry.sha256 },
    tables: { tables: tables.counts.length, rows: tables.totalRows },
    roles: roles.length,
    files: files.length,
    secrets: files.filter((file) => file.secrets).length,
    sha256Sums: sums,
    excluded: manifest.excluded.length,
    selfCheck: 'ok',
  };
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((error) => {
  console.error(`备份失败：${error.message}`);
  process.exitCode = 1;
});
