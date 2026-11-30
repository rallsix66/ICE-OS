import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BIGSELLER_LOGIN_WIDTH, type BigSellerLoginCommand } from '../bigseller-login-contract';

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  readOverview: vi.fn(),
  loginEnabled: vi.fn(),
  startLogin: vi.fn(),
  updateLogin: vi.fn(),
  requestManualSync: vi.fn(),
  saveSyncSettings: vi.fn(),
}));

vi.mock('./reads', () => ({
  requireInventoryAdmin: mocks.requireAdmin,
  getInventorySyncOverview: mocks.readOverview,
}));
vi.mock('./bigseller-login', () => ({
  isBigSellerLoginEnabled: mocks.loginEnabled,
  startBigSellerLogin: mocks.startLogin,
  updateBigSellerLogin: mocks.updateLogin,
}));
vi.mock('./actions', () => ({
  requestManualSyncAction: mocks.requestManualSync,
  saveSyncSettingsAction: mocks.saveSyncSettings,
}));

import { POST } from '@/app/api/inventory/bigseller-login/route';
import { startBigSellerLoginAction } from './bigseller-login-actions';

const ADMIN = { profileUserId: 'admin-profile' };
const SESSION = '11111111-1111-4111-8111-111111111111';

function loginRequest(sessionId: string, command: unknown, headers?: Record<string, string>) {
  return POST(new Request('https://iceos.example.test/api/inventory/bigseller-login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', ...headers },
    body: JSON.stringify({ sessionId, command }),
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.requireAdmin.mockResolvedValue(ADMIN);
  mocks.loginEnabled.mockReturnValue(true);
  mocks.readOverview.mockResolvedValue({
    account: { label: ' operator@example.test ', status: 'needs_login' },
    worker: null,
  });
  mocks.startLogin.mockReturnValue({ ok: true, sessionId: SESSION });
  mocks.updateLogin.mockResolvedValue({ state: 'waiting' });
});

describe('BigSeller 网页登录动作', () => {
  it('非管理员不能启动窗口，也无法操作已知的登录会话', async () => {
    mocks.requireAdmin.mockRejectedValue(new Error('CATALOG_FORBIDDEN'));

    await expect(startBigSellerLoginAction()).resolves.toMatchObject({ ok: false });
    const response = await loginRequest(SESSION, { type: 'frame' });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ state: 'error' });

    expect(mocks.readOverview).not.toHaveBeenCalled();
    expect(mocks.startLogin).not.toHaveBeenCalled();
    expect(mocks.updateLogin).not.toHaveBeenCalled();
  });

  it('部署未开放时，不读账号或操作登录助手', async () => {
    mocks.loginEnabled.mockReturnValue(false);

    await expect(startBigSellerLoginAction()).resolves.toMatchObject({ ok: false });
    const response = await loginRequest(SESSION, { type: 'close' });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ state: 'error' });

    expect(mocks.readOverview).not.toHaveBeenCalled();
    expect(mocks.startLogin).not.toHaveBeenCalled();
    expect(mocks.updateLogin).not.toHaveBeenCalled();
  });

  it.each([
    { label: null, status: 'needs_login' },
    { label: ' ', status: 'active' },
    { label: 'operator@example.test', status: 'disabled' },
  ])('拒绝未绑定或停用的账号：%j', async (account) => {
    mocks.readOverview.mockResolvedValue({ account });

    await expect(startBigSellerLoginAction()).resolves.toMatchObject({ ok: false });
    expect(mocks.startLogin).not.toHaveBeenCalled();
  });

  it('读取服务端绑定账号，后台未运行时也可登录，完成操作不会触发同步', async () => {
    await expect(startBigSellerLoginAction()).resolves.toEqual({ ok: true, sessionId: SESSION });
    expect(mocks.readOverview).toHaveBeenCalledWith(ADMIN);
    expect(mocks.startLogin).toHaveBeenCalledWith(ADMIN.profileUserId, 'operator@example.test');

    mocks.updateLogin.mockResolvedValue({ state: 'success' });
    const response = await loginRequest(SESSION, { type: 'finish' }, { 'Content-Type': 'application/json; charset=utf-8' });
    expect(await response.json()).toEqual({ state: 'success' });
    expect(mocks.updateLogin).toHaveBeenCalledWith(ADMIN.profileUserId, SESSION, { type: 'finish' });
    expect(mocks.requestManualSync).not.toHaveBeenCalled();
    expect(mocks.saveSyncSettings).not.toHaveBeenCalled();
  });

  it.each([
    ['bad-session', { type: 'frame' }],
    [SESSION, { type: 'navigate', url: 'https://example.test/' }],
    [SESSION, { type: 'input', event: { kind: 'pointer', action: 'down', x: BIGSELLER_LOGIN_WIDTH, y: 7 } }],
    [SESSION, { type: 'input', event: { kind: 'key', key: 'Control+L' } }],
    [SESSION, { type: 'input', event: { kind: 'text', text: 'x'.repeat(1_025) } }],
  ])('拒绝无效的会话 ID 和输入 %#', async (sessionId, command) => {
    const response = await loginRequest(sessionId, command);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ state: 'error' });
    expect(mocks.updateLogin).not.toHaveBeenCalled();
  });

  it.each([
    ['Sec-Fetch-Site', 'cross-site', 403],
    ['Sec-Fetch-Site', 'same-site', 403],
    ['Content-Type', 'text/plain', 415],
    ['Content-Type', 'application/jsonp', 415],
  ] as const)('拒绝跨来源和非 JSON 请求：%s=%s', async (header, value, status) => {
    const response = await loginRequest(SESSION, { type: 'frame' }, { [header]: value });
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ state: 'error' });
    expect(mocks.updateLogin).not.toHaveBeenCalled();
  });

  it('登录画面不得缓存', async () => {
    mocks.updateLogin.mockResolvedValue({ state: 'waiting', image: 'frame' });
    const response = await loginRequest(SESSION, { type: 'frame' });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ state: 'waiting', image: 'frame' });
  });

  it('仅把校验后的指针操作交给登录助手，附带的字段不会转发', async () => {
    const command: BigSellerLoginCommand = {
      type: 'input', event: { kind: 'pointer', action: 'move', x: 120, y: 40 },
    };
    const input = { ...command, profileDir: '/arbitrary-path' };

    const response = await loginRequest(SESSION, input);
    expect(await response.json()).toEqual({ state: 'waiting' });
    expect(mocks.updateLogin).toHaveBeenCalledWith(ADMIN.profileUserId, SESSION, command);
  });
});
