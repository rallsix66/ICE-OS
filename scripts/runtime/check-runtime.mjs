/**
 * 运行依赖自检（只读）：把现役启动/采集链需要的解释器、PostgreSQL 工具、Chrome、
 * lark-cli 和实例目录解析成实际路径并检查可执行/存在性。
 *
 * 用途：
 *   1. 改动启动链前后，在 Windows 上确认解析结果没变；
 *   2. 迁移到 Mac mini 后，作为实机验收的第一条命令（先跑它，再谈启动）。
 *
 * 用法：node scripts/runtime/check-runtime.mjs --run-id <run-2026...>
 * 退出码：0 = 现役链路所需项全部解析成功；1 = 有必需项缺失或实例配置不一致。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readArgs, openRun } from '../catalog/prepare.mjs';
import { REPO_ROOT, describeRuntime, resolveChrome } from './platform.mjs';

/**
 * 运行子进程并把 stdout/stderr 落到临时文件。
 * 不直接用 pipe：在当前 Windows 沙箱里 Node 的管道 stdio 会被拒绝（EPERM），
 * 而文件重定向与 inherit 不受影响；Mac 上同样可用，不需要两套实现。
 */
function runToFile(command, args, timeout = 20_000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iceos-runtime-'));
  const out = path.join(dir, 'out.txt');
  let fd;
  try {
    fd = fs.openSync(out, 'w');
    const result = spawnSync(command, args, { stdio: ['ignore', fd, fd], timeout, windowsHide: true });
    const output = fs.readFileSync(out, 'utf8');
    if (result.error) return { ok: false, error: result.error.message, output };
    return { ok: result.status === 0, status: result.status, output };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function versionOf(command, args = ['--version']) {
  const result = runToFile(command, args);
  const output = `${result.output ?? ''}`.trim().split(/\r?\n/)[0] ?? '';
  return result.ok
    ? { ok: true, version: output.slice(0, 120) }
    : { ok: false, status: result.status, error: result.error, output: output.slice(0, 300) };
}

/** 直接问 Python 自己的解析器，避免 Node 与采集链各猜一套 Chrome 路径。 */
function pythonChromeBinding(python) {
  const script = [
    'import json, sys',
    `sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, 'tools', 'inventory-sync'))})`,
    'import bigseller_session as s',
    'print(json.dumps({"chrome": s.chrome_path(), "profile": str(s.PROFILE_DIR)}))',
  ].join('; ');
  const result = runToFile(python, ['-c', script]);
  if (!result.ok) {
    return { ok: false, status: result.status, error: result.error, output: `${result.output}`.trim().slice(0, 400) };
  }
  try {
    return { ok: true, ...JSON.parse(`${result.output}`.trim()) };
  } catch {
    return { ok: false, error: `unexpected output: ${`${result.output}`.trim().slice(0, 200)}` };
  }
}

const args = readArgs(process.argv.slice(2));
const run = openRun(args);
const instance = run.instance;
const inventoryEnvPath = path.join(run.instanceRoot, 'env.inventory.json');
const runtime = describeRuntime({ instance });

const checks = {};
checks.instance = {
  runId: args.runId,
  instanceRoot: run.instanceRoot,
  database: { host: instance.host, port: instance.port, name: instance.dbName },
  files: Object.fromEntries(
    ['catalog-instance.json', 'env.catalog.json', 'env.inventory.json', 'inventory-worker.json', 'shipment-auto-reader.json']
      .map((name) => [name, fs.existsSync(path.join(run.instanceRoot, name))]),
  ),
  dataDir: fs.existsSync(instance.dataDir),
};
checks.postgres = {
  binDir: runtime.pgBinDir,
  tools: Object.fromEntries(Object.entries(runtime.pgTools).map(([name, file]) => [name, {
    path: file,
    present: fs.existsSync(file),
  }])),
  version: fs.existsSync(runtime.pgTools.pg_dump) ? versionOf(runtime.pgTools.pg_dump) : { ok: false, error: 'pg_dump missing' },
};
checks.python = {
  executable: runtime.python,
  version: versionOf(runtime.python),
  browserBinding: pythonChromeBinding(runtime.python),
};
checks.chrome = {
  resolved: (() => {
    try { return resolveChrome(); } catch (error) { return { error: error.message }; }
  })(),
  candidatesReadOnly: true,
};
checks.larkCli = {
  resolved: (() => {
    try { return runtime.larkCli; } catch (error) { return { error: error.message }; }
  })(),
};
checks.inventoryEnv = fs.existsSync(inventoryEnvPath)
  ? { present: true }
  : { present: false, note: 'inventory instance not prepared (optional for web-only checks)' };

const required = [
  ['postgres.pg_dump', checks.postgres.tools.pg_dump.present && checks.postgres.version.ok === true],
  ['python', checks.python.version.ok === true],
  ['chrome', typeof checks.chrome.resolved === 'string' && checks.chrome.resolved.length > 0],
  ['lark-cli', typeof checks.larkCli.resolved === 'string' && checks.larkCli.resolved.length > 0],
  ['instance.dataDir', checks.instance.dataDir === true],
  ['instance.catalog-instance.json', checks.instance.files['catalog-instance.json'] === true],
  ['instance.env.catalog.json', checks.instance.files['env.catalog.json'] === true],
];
const failed = required.filter(([, ok]) => !ok).map(([name]) => name);

const report = {
  ok: failed.length === 0,
  platform: process.platform,
  platformNote: process.platform === 'win32'
    ? 'Windows 为当前已验收平台'
    : '非 Windows：解析结果只作迁移候选，必须按 docs/deploy 清单在实机逐项确认',
  runId: args.runId,
  checks,
  requiredFailed: failed,
  checkedAt: new Date().toISOString(),
};
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.ok ? 0 : 1;
