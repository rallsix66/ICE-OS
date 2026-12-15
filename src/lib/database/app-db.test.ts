import { expect, it, vi } from 'vitest';
import { withReadOnlyAppDb } from './app-db';

const query = vi.fn(async (sql: string) => ({
  rows: sql.includes('pg_backend_pid') ? [{ backend_pid: 42, current_user: 'app', transaction_read_only: 'on' }] : [],
}));
vi.mock('@/lib/independent-platform/p0-02-pools', () => ({
  getP002AppPool: () => ({ connect: async () => ({ query, release: vi.fn() }) }),
}));

it('runs ordinary reads without session diagnostics', async () => {
  query.mockClear();
  await withReadOnlyAppDb({ profileUserId: 'user' }, client => client.query('SELECT 1'));
  expect(query.mock.calls).toEqual([
    ['BEGIN READ ONLY'],
    ["SELECT set_config('request.jwt.claim.sub', $1, true)", ['user']],
    ['SELECT 1'],
    ['ROLLBACK'],
  ]);
});

it('returns session evidence when requested', async () => {
  const result = await withReadOnlyAppDb(null, async (_, evidence) => evidence);
  expect(result).toEqual({ backendPid: 42, currentUser: 'app', transactionReadOnly: 'on' });
});
