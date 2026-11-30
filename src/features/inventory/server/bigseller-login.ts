import 'server-only';

import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { z } from 'zod';
import { callAppRpc } from '@/lib/database/app-db';
import type { BigSellerLoginCommand, BigSellerLoginReply } from '../bigseller-login-contract';

const SESSION_MS = 10 * 60_000;
const BROKEN: BigSellerLoginReply = { state: 'error', message: '登录窗口连接中断，请重新打开。' };
const EXPIRED: BigSellerLoginReply = { state: 'expired', message: '本次登录窗口已关闭或超时。' };
const ENV_KEYS = [
  'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'LANG', 'LC_ALL',
  'DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
  'BIGSELLER_CHROME_PATH', 'INVENTORY_BS_PROFILE_DIR', 'INVENTORY_BS_EVIDENCE_ROOT',
];

type Child = ChildProcessByStdio<Writable, Readable, null>;
type Pending = { number: number; resolve: (reply: BigSellerLoginReply) => void; timer: NodeJS.Timeout };
type LoginSession = {
  id: string;
  actorId: string;
  expectedLabel: string;
  child: Child;
  sequence: number;
  pending?: Pending;
  deadline: NodeJS.Timeout;
  terminal?: BigSellerLoginReply;
  accountConfirmation?: Promise<BigSellerLoginReply>;
  exited: boolean;
};

const processState = globalThis as typeof globalThis & { iceosBigSellerLogin?: LoginSession };
const replySchema = z.object({
  id: z.number().int().nonnegative(),
  state: z.enum(['waiting', 'success', 'mismatch', 'busy', 'expired', 'error', 'closed']),
  image: z.string().max(1_000_000).optional(),
  message: z.string().max(180).optional(),
  ready: z.boolean().optional(),
});

export function isBigSellerLoginEnabled(): boolean {
  return process.env.BIGSELLER_WEB_LOGIN_ENABLED === '1';
}

function deliver(session: LoginSession, reply: BigSellerLoginReply) {
  const pending = session.pending;
  if (pending) {
    session.pending = undefined;
    clearTimeout(pending.timer);
    pending.resolve(reply);
  }
}

function terminate(session: LoginSession, reply: BigSellerLoginReply) {
  if (session.terminal) return;
  session.terminal = reply;
  clearTimeout(session.deadline);
  deliver(session, reply);
  session.child.stdin.end();
  setTimeout(() => {
    if (!session.exited) session.child.kill('SIGKILL');
  }, 15_000).unref();
}

function confirmLogin(session: LoginSession, reply: BigSellerLoginReply): BigSellerLoginReply | Promise<BigSellerLoginReply> {
  if (reply.state !== 'success') return reply;
  session.accountConfirmation ??= callAppRpc<void>(
    { profileUserId: session.actorId }, 'catalog.confirm_inventory_web_login', [session.expectedLabel],
  ).then(() => reply, (): BigSellerLoginReply => ({
    state: 'error', message: 'BigSeller 会话已保存，但 ICEOS 暂未能更新登录状态。请重试登录。',
  }));
  return session.accountConfirmation;
}

export function startBigSellerLogin(actorId: string, expectedLabel: string):
  { ok: true; sessionId: string } | { ok: false; message: string } {
  if (processState.iceosBigSellerLogin && !processState.iceosBigSellerLogin.exited) {
    return { ok: false, message: '已有一个 BigSeller 登录窗口正在使用，请关闭后重试。' };
  }

  const root = process.env.CATALOG_SOURCE_ROOT?.trim() || process.cwd();
  const script = path.join(root, 'tools', 'inventory-sync', 'bigseller_web_login.py');
  const executable = process.env.ICEOS_PYTHON_BIN?.trim() || (process.platform === 'win32' ? 'python' : 'python3');
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: process.env.NODE_ENV,
    PYTHONUTF8: '1',
    INVENTORY_BS_REPO_ROOT: root,
    ICEOS_BIGSELLER_LOGIN_LABEL: expectedLabel,
  };
  for (const key of ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const child = spawn(executable, ['-u', script], {
    cwd: root, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const session: LoginSession = {
    id: randomUUID(),
    actorId,
    expectedLabel,
    child,
    sequence: 0,
    exited: false,
    deadline: setTimeout(() => terminate(session, EXPIRED), SESSION_MS).unref(),
  };
  processState.iceosBigSellerLogin = session;

  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  output.on('line', (line) => {
    if (session.terminal) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      terminate(session, BROKEN);
      return;
    }
    const parsed = replySchema.safeParse(value);
    if (!parsed.success) {
      terminate(session, BROKEN);
      return;
    }
    const { id, ...reply } = parsed.data;
    if (reply.state !== 'waiting' && (id === 0 || id === session.pending?.number)) {
      terminate(session, reply);
    } else if (id === session.pending?.number) {
      deliver(session, reply);
    }
  });
  child.stdin.on('error', () => terminate(session, BROKEN));
  child.stdout.on('error', () => terminate(session, BROKEN));
  child.on('error', () => terminate(session, BROKEN));
  child.on('close', () => {
    session.exited = true;
    output.close();
    terminate(session, BROKEN);
  });
  return { ok: true, sessionId: session.id };
}

export function updateBigSellerLogin(actorId: string, sessionId: string, command: BigSellerLoginCommand):
  BigSellerLoginReply | Promise<BigSellerLoginReply> {
  const session = processState.iceosBigSellerLogin;
  if (!session || session.id !== sessionId || session.actorId !== actorId) return EXPIRED;
  if (session.terminal) return confirmLogin(session, session.terminal);
  if (command.type === 'close') {
    const reply: BigSellerLoginReply = { state: 'closed' };
    terminate(session, reply);
    return reply;
  }
  if (session.pending) return { state: 'waiting' };

  return new Promise<BigSellerLoginReply>((resolve) => {
    const number = ++session.sequence;
    const waitMs = command.type === 'finish' ? 65_000 : number === 1 ? 35_000 : 10_000;
    const timer = setTimeout(() => terminate(session, BROKEN), waitMs).unref();
    session.pending = { number, resolve, timer };
    session.child.stdin.write(JSON.stringify({ id: number, ...command }) + '\n', (error) => {
      if (error) terminate(session, BROKEN);
    });
  }).then((reply) => confirmLogin(session, reply));
}
