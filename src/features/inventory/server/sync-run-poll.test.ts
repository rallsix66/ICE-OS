import { beforeEach, describe, expect, it, vi } from 'vitest';

const reads = vi.hoisted(() => ({ requireInventoryAdmin: vi.fn(), getInventorySyncOverview: vi.fn() }));
vi.mock('./reads', () => reads);

import { pollInventorySyncRun } from './actions';

describe('库存同步页任务状态', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    reads.requireInventoryAdmin.mockResolvedValue({ profileUserId: 'admin' });
  });

  it.each([
    { online: true, status: 'queued', expected: 'current' },
    { online: true, status: 'publishing', expected: 'current' },
    { online: true, status: 'success', expected: null },
    { online: true, status: 'failed', expected: null },
    { online: false, status: 'queued', expected: null },
  ])('后台在线 $online、状态 $status 时返回 $expected', async ({ online, status, expected }) => {
    reads.getInventorySyncOverview.mockResolvedValue({
      worker: { online },
      runs: [{ id: 'past', status: 'success' }, { id: 'current', status }],
    });
    await expect(pollInventorySyncRun()).resolves.toBe(expected);
    expect(reads.getInventorySyncOverview).toHaveBeenCalledExactlyOnceWith({ profileUserId: 'admin' });
  });

  it('会话无权时不读取任务', async () => {
    reads.requireInventoryAdmin.mockRejectedValue(new Error('CATALOG_FORBIDDEN'));
    await expect(pollInventorySyncRun()).rejects.toThrow('CATALOG_FORBIDDEN');
    expect(reads.getInventorySyncOverview).not.toHaveBeenCalled();
  });
});
