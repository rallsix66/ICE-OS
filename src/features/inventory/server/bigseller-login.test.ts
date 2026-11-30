import { EventEmitter } from 'node:events';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { spawnMock, callAppRpcMock } = vi.hoisted(() => ({ spawnMock: vi.fn(), callAppRpcMock: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('node:child_process', () => ({ spawn: spawnMock }));
vi.mock('@/lib/database/app-db', () => ({ callAppRpc: callAppRpcMock }));

import { startBigSellerLogin, updateBigSellerLogin } from './bigseller-login';

class FakeLoginChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly kill = vi.fn();
  readonly commands: unknown[] = [];

  constructor() {
    super();
    this.stdin.on('data', (chunk: Buffer) => {
      this.commands.push(JSON.parse(chunk.toString()));
    });
  }

  reply(value: unknown) {
    this.stdout.write(JSON.stringify(value) + '\n');
  }
}

let browser: FakeLoginChild;
const repoRoot = path.resolve('fixture-repo');

beforeEach(() => {
  spawnMock.mockReset();
  callAppRpcMock.mockReset();
  callAppRpcMock.mockResolvedValue(undefined);
  browser = new FakeLoginChild();
  spawnMock.mockReturnValue(browser);
  vi.stubEnv('CATALOG_SOURCE_ROOT', repoRoot);
  vi.stubEnv('INVENTORY_BS_PROFILE_DIR', path.resolve('fixture-profile'));
  vi.stubEnv('P0_02_APP_DATABASE_URL', 'fixture-private-db-value');
});

afterEach(() => {
  browser.emit('close');
  browser.stdout.end();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function startSession() {
  const result = startBigSellerLogin('admin-owner', 'operator@example.test');
  if (!result.ok) throw new Error(result.message);
  return result.sessionId;
}

describe('BigSeller 登录助手进程', () => {
  it('只启动固定登录脚本，使用库存浏览器配置，应用数据库连接信息不进入子进程', () => {
    const sessionId = startSession();
    const [, args, options] = spawnMock.mock.calls[0];
    expect(args).toEqual(['-u', path.join(repoRoot, 'tools', 'inventory-sync', 'bigseller_web_login.py')]);
    expect(options.cwd).toBe(repoRoot);
    expect(options.env).toMatchObject({
      INVENTORY_BS_REPO_ROOT: repoRoot,
      INVENTORY_BS_PROFILE_DIR: path.resolve('fixture-profile'),
      ICEOS_BIGSELLER_LOGIN_LABEL: 'operator@example.test',
    });
    expect(options.env).not.toHaveProperty('P0_02_APP_DATABASE_URL');

    expect(startBigSellerLogin('admin-other', 'operator@example.test')).toMatchObject({ ok: false });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(updateBigSellerLogin('admin-other', sessionId, { type: 'frame' }))
      .toMatchObject({ state: 'expired' });
    expect(browser.commands).toEqual([]);
  });

  it('登录页就绪不写入，核验成功后只为本人提交一次绑定账号并等待写入完成', async () => {
    const confirmation = Promise.withResolvers<void>();
    callAppRpcMock.mockReturnValue(confirmation.promise);
    const sessionId = startSession();
    const frame = updateBigSellerLogin('admin-owner', sessionId, { type: 'frame' });
    expect(browser.commands).toEqual([{ id: 1, type: 'frame' }]);
    browser.reply({ id: 2, state: 'waiting', image: 'stale' });
    browser.reply({ id: 1, state: 'waiting', ready: true });
    await expect(frame).resolves.toEqual({ state: 'waiting', ready: true });
    expect(callAppRpcMock).not.toHaveBeenCalled();

    const returned = vi.fn();
    const finish = Promise.resolve(updateBigSellerLogin('admin-owner', sessionId, { type: 'finish' })).then(returned);
    browser.reply({ id: 2, state: 'success', accountLabel: 'ignored@example.test' });
    await Promise.resolve();
    expect(browser.stdin.writableEnded).toBe(true);
    expect(callAppRpcMock).toHaveBeenCalledExactlyOnceWith(
      { profileUserId: 'admin-owner' }, 'catalog.confirm_inventory_web_login', ['operator@example.test'],
    );
    expect(returned).not.toHaveBeenCalled();
    expect(updateBigSellerLogin('admin-other', sessionId, { type: 'frame' }))
      .toMatchObject({ state: 'expired' });

    const repeated = updateBigSellerLogin('admin-owner', sessionId, { type: 'frame' });
    confirmation.resolve();
    await finish;
    expect(returned).toHaveBeenCalledExactlyOnceWith({ state: 'success' });
    await expect(repeated).resolves.toEqual({ state: 'success' });
    expect(callAppRpcMock).toHaveBeenCalledTimes(1);
  });

  it('会话已保存但数据库写入失败时返回明确错误', async () => {
    callAppRpcMock.mockRejectedValue(new Error('INVENTORY_WEB_LOGIN_ACCOUNT_CHANGED'));
    const sessionId = startSession();
    const finish = updateBigSellerLogin('admin-owner', sessionId, { type: 'finish' });
    browser.reply({ id: 1, state: 'success' });

    await expect(finish).resolves.toEqual({
      state: 'error', message: 'BigSeller 会话已保存，但 ICEOS 暂未能更新登录状态。请重试登录。',
    });
  });

  it('关闭会话时结束等待中的请求并关闭助手的输入', async () => {
    const sessionId = startSession();
    const frame = updateBigSellerLogin('admin-owner', sessionId, { type: 'frame' });

    expect(updateBigSellerLogin('admin-owner', sessionId, { type: 'close' })).toEqual({ state: 'closed' });
    await expect(frame).resolves.toEqual({ state: 'closed' });
    expect(browser.stdin.writableEnded).toBe(true);
  });

  it('助手停止回应时结束请求，并回收还未退出的进程', async () => {
    vi.useFakeTimers();
    const sessionId = startSession();
    const frame = updateBigSellerLogin('admin-owner', sessionId, { type: 'frame' });

    vi.advanceTimersByTime(35_000);
    await expect(frame).resolves.toMatchObject({ state: 'error' });
    expect(browser.stdin.writableEnded).toBe(true);
    vi.advanceTimersByTime(15_000);
    expect(browser.kill).toHaveBeenCalledWith('SIGKILL');
  });
});
