/**
 * 部署准备：备份恢复校验入口（独立临时集群，绝不连接/写入现役库）。
 *
 * 用法：
 *   node scripts/deploy/restore-verify.mjs --backup .local/deploy-prep-20261109/backup/<stamp>
 *   node scripts/deploy/restore-verify.mjs --backup <dir> --drill-root <dir>   # 演练目录覆盖，默认 .local/deploy-prep-20261109
 *
 * 行为：
 *   1. 校验备份目录：manifest.json 存在且 kind 正确、SHA256SUMS.txt 里每个文件 sha256 一致、
 *      manifest 里 dump 与 files/ 的 bytes+sha256 一致；
 *   2. 用 dump 同源的 pg 工具在 <drill-root>/restore-drill-<stamp>/ 下 initdb 全新临时集群（127.0.0.1 + 随机空闲端口）；
 *   3. 启动临时 postgres → createdb → pg_restore 恢复 dump（--no-owner --no-privileges，临时集群不需要现役角色）；
 *   4. 逐表核对行数与 manifest.tables 快照（含缺失/多出表），写 restore-verify.json；
 *   5. 停掉临时 postgres；核对通过才删除临时 pgdata，失败保留 pgdata 供排查；日志与 json 始终保留。
 *
 * 退出码：0 = 备份校验 + 恢复 + 行数核对全部通过且清理成功；1 = 任一环节失败（保留现场并写 restore-verify.json）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { REPO_ROOT, safeEnv, writeJson } from '../catalog/prepare.mjs';

const DEFAULT_DRILL_ROOT = path.join(REPO_ROOT, '.local', 'deploy-prep-20261109');
const RESTORE_DATABASE = 'restore_check';

function emit(message) { console.log(`[restore-verify] ${message}`); }
function fail(code, detail) { throw new Error(`${code}: ${detail}`); }
function utcStamp(date = new Date()) { return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z'); }
function sha256File(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function toolExe(binDir, name) { return path.join(binDir, process.platform === 'win32' ? `${name}.exe` : name); }
function safeTempRoot() { return process.env.TEMP || process.env.TMP || REPO_ROOT; }

function parseOptions(argv) {
  const backupIndex = argv.indexOf('--backup');
  const backup = backupIndex < 0 ? undefined : argv[backupIndex + 1];
  if (!backup || backup.startsWith('--')) fail('DEPLOY_RESTORE_BACKUP_REQUIRED', '用法：node scripts/deploy/restore-verify.mjs --backup <备份目录> [--drill-root <目录>]');
  const drillIndex = argv.indexOf('--drill-root');
  if (drillIndex >= 0 && (!argv[drillIndex + 1] || argv[drillIndex + 1].startsWith('--'))) fail('DEPLOY_RESTORE_DRILL_ROOT_REQUIRED', '--drill-root 需要一个目录参数');
  return {
    backupDir: path.resolve(REPO_ROOT, backup),
    drillRoot: drillIndex < 0 ? DEFAULT_DRILL_ROOT : path.resolve(REPO_ROOT, argv[drillIndex + 1]),
  };
}

/** 子进程输出写文件：当前 Windows 沙箱拒绝 Node 管道 stdio（EPERM），文件重定向可用。 */
function runToLog(command, args, { env = safeEnv(), logFile, timeout = 900_000 } = {}) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const startedAt = Date.now();
  const fd = fs.openSync(logFile, 'a');
  try {
    const result = spawnSync(command, args, { cwd: REPO_ROOT, env, stdio: ['ignore', fd, fd], timeout, windowsHide: true });
    const durationMs = Date.now() - startedAt;
    if (result.error) fail('DEPLOY_RESTORE_SPAWN_FAILED', `${path.basename(command)} 无法启动（${result.error.message}），日志 ${logFile}`);
    if (result.status !== 0) fail('DEPLOY_RESTORE_COMMAND_FAILED', `${path.basename(command)} 退出码 ${result.status ?? result.signal}，日志 ${logFile}：${tailText(logFile)}`);
    return { durationMs, logFile };
  } finally {
    fs.closeSync(fd);
  }
}

function runCapture(command, args, timeout = 60_000) {
  const dir = fs.mkdtempSync(path.join(safeTempRoot(), 'iceos-restore-'));
  const out = path.join(dir, 'out.txt');
  const fd = fs.openSync(out, 'w');
  try {
    const result = spawnSync(command, args, { stdio: ['ignore', fd, fd], timeout, windowsHide: true, env: safeEnv() });
    const text = fs.readFileSync(out, 'utf8');
    if (result.error) fail('DEPLOY_RESTORE_SPAWN_FAILED', `${path.basename(command)} 无法启动（${result.error.message}）`);
    if (result.status !== 0) fail('DEPLOY_RESTORE_COMMAND_FAILED', `${path.basename(command)} 退出码 ${result.status}：${text.trim().slice(0, 300)}`);
    return text.trim();
  } finally {
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function tailText(file, lines = 8) {
  try {
    return fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).slice(-lines).join(' | ');
  } catch {
    return '(无日志)';
  }
}

function parseSha256Sums(file) {
  const entries = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = /^([a-f0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!match) fail('DEPLOY_RESTORE_SHA256SUMS_MALFORMED', line);
    entries.push({ sha256: match[1], path: match[2].replace(/\\/g, '/') });
  }
  if (entries.length === 0) fail('DEPLOY_RESTORE_SHA256SUMS_EMPTY', file);
  return entries;
}

function resolveInside(root, relative) {
  const target = path.resolve(root, ...relative.split('/'));
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) fail('DEPLOY_RESTORE_PATH_ESCAPE', relative);
  return target;
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function verifyBackup(backupDir) {
  const manifestPath = path.join(backupDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) fail('DEPLOY_RESTORE_MANIFEST_MISSING', manifestPath);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.kind !== 'iceos-instance-backup' || manifest.schemaVersion !== 2) fail('DEPLOY_RESTORE_MANIFEST_UNSUPPORTED', `${manifest.kind} v${manifest.schemaVersion}`);
  const sumsPath = path.join(backupDir, 'SHA256SUMS.txt');
  if (!fs.existsSync(sumsPath)) fail('DEPLOY_RESTORE_SHA256SUMS_MISSING', sumsPath);

  const sumsMismatched = [];
  const sumsEntries = parseSha256Sums(sumsPath);
  for (const entry of sumsEntries) {
    const file = resolveInside(backupDir, entry.path);
    if (!fs.existsSync(file)) { sumsMismatched.push({ path: entry.path, reason: 'missing' }); continue; }
    if (sha256File(file) !== entry.sha256) sumsMismatched.push({ path: entry.path, reason: 'sha256' });
  }

  const payload = [manifest.database?.dumpFile, ...(manifest.files ?? [])].filter(Boolean);
  const manifestMismatched = [];
  for (const entry of payload) {
    const file = resolveInside(backupDir, entry.path);
    if (!fs.existsSync(file)) { manifestMismatched.push({ path: entry.path, reason: 'missing' }); continue; }
    const bytes = fs.statSync(file).size;
    if (bytes !== entry.bytes) manifestMismatched.push({ path: entry.path, reason: `bytes ${bytes} != ${entry.bytes}` });
    else if (sha256File(file) !== entry.sha256) manifestMismatched.push({ path: entry.path, reason: 'sha256' });
  }

  const dumpEntry = manifest.database?.dumpFile;
  if (!dumpEntry?.path) fail('DEPLOY_RESTORE_MANIFEST_DUMP_MISSING', manifestPath);
  const dumpPath = resolveInside(backupDir, dumpEntry.path);
  if (!fs.existsSync(dumpPath)) fail('DEPLOY_RESTORE_DUMP_MISSING', dumpPath);

  return {
    manifest,
    dumpPath,
    checks: {
      sha256Sums: { files: sumsEntries.length, mismatched: sumsMismatched },
      manifestFiles: { files: payload.length, mismatched: manifestMismatched },
    },
    ok: sumsMismatched.length === 0 && manifestMismatched.length === 0,
  };
}

async function pickFreePort(excludedPorts) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => (excludedPorts.has(port) ? pickFreePort(excludedPorts).then(resolve, reject) : resolve(port)));
    });
  });
}

async function waitForPort(port, { open = true, timeoutMs = 60_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const connected = await new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port });
      const timer = setTimeout(() => { socket.destroy(); resolve(false); }, 1_000);
      socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve(true); });
      socket.once('error', () => { clearTimeout(timer); socket.destroy(); resolve(false); });
    });
    if (connected === open) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

function startTempPostgres({ postgresExe, dataDir, port, logFile }) {
  const fd = fs.openSync(logFile, 'a');
  try {
    const proc = spawn(postgresExe, ['-D', dataDir, '-p', String(port), '-h', '127.0.0.1'], {
      stdio: ['ignore', fd, fd],
      windowsHide: true,
      env: safeEnv(),
    });
    proc.unref();
    return proc.pid;
  } finally {
    fs.closeSync(fd);
  }
}

function stopTempPostgres({ pgCtl, dataDir, logFile }) {
  const fd = fs.openSync(logFile, 'a');
  try {
    const result = spawnSync(pgCtl, ['-D', dataDir, '-m', 'fast', '-w', '-t', '120', 'stop'], { stdio: ['ignore', fd, fd], windowsHide: true, env: safeEnv(), timeout: 180_000 });
    if (result.error) return { ok: false, reason: result.error.message };
    return { ok: result.status === 0, status: result.status, reason: result.status === 0 ? null : tailText(logFile) };
  } finally {
    fs.closeSync(fd);
  }
}

async function tempDbCounts(port) {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: `postgres://postgres@127.0.0.1:${port}/${RESTORE_DATABASE}`, application_name: 'iceos-deploy-restore-verify' });
  await client.connect();
  try {
    const marker = (await client.query('SELECT current_database() AS database, inet_server_port() AS port')).rows[0];
    if (marker.database !== RESTORE_DATABASE || Number(marker.port) !== port) fail('DEPLOY_RESTORE_TARGET_MISMATCH', JSON.stringify(marker));
    const { rows: tables } = await client.query(`
      SELECT n.nspname AS schema, c.relname AS name
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg\\_toast%'
        AND n.nspname NOT LIKE 'pg\\_temp%'
      ORDER BY 1, 2`);
    const counts = {};
    for (const table of tables) {
      const quoted = (name) => `"${name.replace(/"/g, '""')}"`;
      const { rows } = await client.query(`SELECT count(*)::bigint AS rows FROM ${quoted(table.schema)}.${quoted(table.name)}`);
      counts[`${table.schema}.${table.name}`] = Number(rows[0].rows);
    }
    return counts;
  } finally {
    await client.end();
  }
}

function compareTables(expectedCounts, actualCounts) {
  const expected = new Map(expectedCounts.map((table) => [`${table.schema}.${table.name}`, table.rows]));
  const mismatches = [];
  const missing = [];
  for (const [key, rows] of expected) {
    if (!(key in actualCounts)) { missing.push(key); continue; }
    if (actualCounts[key] !== rows) mismatches.push({ table: key, expected: rows, actual: actualCounts[key] });
  }
  const extra = Object.keys(actualCounts).filter((key) => !expected.has(key));
  const compared = expected.size - missing.length;
  return { compared, matched: compared - mismatches.length, mismatches, missing, extra };
}

async function main(state) {
  const { backupDir, drillRoot } = parseOptions(process.argv.slice(2));
  if (!fs.existsSync(backupDir)) fail('DEPLOY_RESTORE_BACKUP_MISSING', backupDir);
  state.backupDir = backupDir;
  emit(`备份目录=${backupDir}`);

  const stamp = utcStamp();
  const drillDir = path.join(drillRoot, `restore-drill-${stamp}`);
  if (fs.existsSync(drillDir)) fail('DEPLOY_RESTORE_DRILL_EXISTS', drillDir);
  const logsDir = path.join(drillDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  state.drillDir = drillDir;
  state.reportFile = path.join(drillDir, 'restore-verify.json');

  const verified = verifyBackup(backupDir);
  state.checks = verified.checks;
  if (!verified.ok) {
    fail('DEPLOY_RESTORE_BACKUP_CHECK_FAILED', `SHA256SUMS 不匹配 ${verified.checks.sha256Sums.mismatched.length} 项，manifest 不匹配 ${verified.checks.manifestFiles.mismatched.length} 项`);
  }
  emit(`备份校验通过：SHA256SUMS ${verified.checks.sha256Sums.files} 项，manifest ${verified.checks.manifestFiles.files} 个文件`);

  const manifest = verified.manifest;
  state.source = {
    runId: manifest.runId,
    database: { host: manifest.database.host, port: manifest.database.port, name: manifest.database.name },
    manifestCreatedAt: manifest.createdAt,
    dump: { path: manifest.database.dumpFile.path, bytes: manifest.database.dumpFile.bytes, sha256: manifest.database.dumpFile.sha256 },
    pgDumpVersion: manifest.database.pgDumpVersion,
  };
  const pgBinDir = manifest.database.pgBinDir;
  for (const name of ['initdb', 'pg_ctl', 'createdb', 'pg_restore']) {
    if (!fs.existsSync(toolExe(pgBinDir, name))) fail('DEPLOY_RESTORE_PG_TOOL_MISSING', toolExe(pgBinDir, name));
  }
  state.tools = { binDir: pgBinDir, initdbVersion: runCapture(toolExe(pgBinDir, 'initdb'), ['--version'], 30_000).split(/\r?\n/)[0] };

  const livePort = Number(manifest.database.port);
  const port = await pickFreePort(new Set([livePort, 3011, 5432]));
  if (port === livePort) fail('DEPLOY_RESTORE_PORT_CONFLICT', String(port));
  const dataDir = path.join(drillDir, 'pgdata');
  state.tempCluster = { port, dataDir, restoreDatabase: RESTORE_DATABASE, host: '127.0.0.1' };
  emit(`演练目录=${drillDir}，临时端口=${port}`);

  try {
    const initdb = runToLog(toolExe(pgBinDir, 'initdb'), ['-D', dataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--locale=C'], { logFile: path.join(logsDir, 'initdb.log') });
    state.steps.push({ step: 'initdb', ok: true, durationMs: initdb.durationMs, log: 'logs/initdb.log' });

    const postgresLog = path.join(logsDir, 'postgres.log');
    const postgresPid = startTempPostgres({ postgresExe: toolExe(pgBinDir, 'postgres'), dataDir, port, logFile: postgresLog });
    state.tempCluster.postgresPid = postgresPid;
    if (!(await waitForPort(port, { open: true, timeoutMs: 60_000 }))) fail('DEPLOY_RESTORE_POSTGRES_START_FAILED', `临时 postgres 未在 60s 内监听 127.0.0.1:${port}：${tailText(postgresLog)}`);
    state.steps.push({ step: 'postgres-start', ok: true, pid: postgresPid, port, log: 'logs/postgres.log' });
    emit(`临时 postgres 已启动 pid=${postgresPid} port=${port}`);

    const pgEnv = { ...safeEnv(), PGCONNECT_TIMEOUT: '15', PGCLIENTENCODING: 'UTF8' };
    const createdb = runToLog(toolExe(pgBinDir, 'createdb'), ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '--no-password', RESTORE_DATABASE], { env: pgEnv, logFile: path.join(logsDir, 'createdb.log') });
    state.steps.push({ step: 'createdb', ok: true, durationMs: createdb.durationMs, log: 'logs/createdb.log' });

    // RLS 策略 TO <role> 不是 ACL：--no-privileges 不会跳过它，临时集群必须先有同名角色。
    // 角色清单来自备份 manifest（与 dump 同一导出快照），不连接现役库。
    const roles = manifest.roles?.names;
    if (!Array.isArray(roles) || roles.length === 0) {
      fail('DEPLOY_RESTORE_ROLES_MISSING', 'manifest.roles.names 缺失（旧备份或 v1 manifest）；请用当前 backup-instance.mjs 重新生成备份');
    }
    const { default: pgRoles } = await import('pg');
    const roleClient = new pgRoles.Client({ connectionString: `postgres://postgres@127.0.0.1:${port}/${RESTORE_DATABASE}`, application_name: 'iceos-deploy-restore-verify' });
    await roleClient.connect();
    state.roles = { total: roles.length, created: [], skipped: [] };
    try {
      for (const role of roles) {
        if (role === 'postgres' || role === 'public') { state.roles.skipped.push(role); continue; }
        await roleClient.query(`CREATE ROLE ${quoteIdent(role)} NOLOGIN`);
        state.roles.created.push(role);
      }
    } finally {
      await roleClient.end();
    }
    state.steps.push({ step: 'roles', ok: true, created: state.roles.created.length, skipped: state.roles.skipped.length });
    emit(`预建角色 ${state.roles.created.length} 个（跳过已存在 ${state.roles.skipped.length} 个）`);

    const restore = runToLog(toolExe(pgBinDir, 'pg_restore'), [
      '--host', '127.0.0.1',
      '--port', String(port),
      '--username', 'postgres',
      '--dbname', RESTORE_DATABASE,
      '--no-owner',
      '--no-privileges',
      '--single-transaction',
      '--exit-on-error',
      '--verbose',
      verified.dumpPath,
    ], { env: pgEnv, logFile: path.join(logsDir, 'pg_restore.log') });
    state.steps.push({ step: 'pg_restore', ok: true, durationMs: restore.durationMs, log: 'logs/pg_restore.log' });
    emit(`pg_restore 完成 ${restore.durationMs}ms`);

    const actualCounts = await tempDbCounts(port);
    const comparison = compareTables(manifest.tables.counts, actualCounts);
    state.tables = {
      schemas: manifest.tables.schemas,
      expectedTables: manifest.tables.counts.length,
      expectedRows: manifest.tables.totalRows,
      actualTables: Object.keys(actualCounts).length,
      actualRows: Object.values(actualCounts).reduce((total, rows) => total + rows, 0),
      consistentWithDump: manifest.tables.consistentWithDump === true,
      ...comparison,
    };
    if (comparison.missing.length > 0 || comparison.mismatches.length > 0 || comparison.extra.length > 0) {
      fail('DEPLOY_RESTORE_TABLE_MISMATCH', `缺失 ${comparison.missing.length} 张、行数不一致 ${comparison.mismatches.length} 张、多出 ${comparison.extra.length} 张`);
    }
    emit(`逐表核对通过：${comparison.matched}/${comparison.compared} 张表，合计 ${state.tables.actualRows} 行`);
  } finally {
    const tablesMatch = state.tables !== null && state.tables.mismatches.length === 0 && state.tables.missing.length === 0 && state.tables.extra.length === 0;
    const stop = stopTempPostgres({ pgCtl: toolExe(pgBinDir, 'pg_ctl'), dataDir, logFile: path.join(logsDir, 'pg_ctl-stop.log') });
    const portClosed = await waitForPort(port, { open: false, timeoutMs: 60_000 });
    let pgdataRemoved = false;
    if (stop.ok && portClosed && tablesMatch) {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
      pgdataRemoved = !fs.existsSync(dataDir);
    }
    state.cleanup = {
      postgresStopped: stop.ok,
      portClosed,
      pgdataRemoved,
      pgdataPath: pgdataRemoved ? null : dataDir,
      preservedBecause: pgdataRemoved ? null : tablesMatch ? '临时 postgres 未能干净停止' : '核对未通过，保留临时集群现场',
      logs: ['logs/initdb.log', 'logs/postgres.log', 'logs/createdb.log', 'logs/pg_restore.log', 'logs/pg_ctl-stop.log'],
    };
    state.steps.push({ step: 'postgres-stop', ok: stop.ok, log: 'logs/pg_ctl-stop.log' });
    if (pgdataRemoved) state.steps.push({ step: 'pgdata-removed', ok: true });
  }
}

async function run() {
  const startedAt = Date.now();
  const state = { startedAt: new Date().toISOString(), steps: [], ok: false, error: null, checks: null, tables: null, roles: null, cleanup: null };
  try {
    await main(state);
    state.ok = true;
  } catch (error) {
    state.ok = false;
    state.error = error.message;
    state.finishedAt = new Date().toISOString();
    state.durationMs = Date.now() - startedAt;
    if (state.reportFile && state.drillDir) writeJson(state.reportFile, state);
    throw error;
  }
  state.finishedAt = new Date().toISOString();
  state.durationMs = Date.now() - startedAt;
  writeJson(state.reportFile, state);
  emit(`恢复演练通过；报告=${state.reportFile}`);
  console.log(JSON.stringify({
    ok: true,
    backupDir: state.backupDir,
    drillDir: state.drillDir,
    durationMs: state.durationMs,
    tables: { expected: state.tables.expectedTables, actual: state.tables.actualTables, matched: state.tables.matched, rows: state.tables.actualRows },
    roles: state.roles ?? null,
    cleanup: state.cleanup,
    report: state.reportFile,
  }, null, 2));
}

run().catch((error) => {
  console.error(`恢复校验失败：${error.message}`);
  process.exitCode = 1;
});
