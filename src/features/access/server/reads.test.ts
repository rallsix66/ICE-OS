import { expect, it, vi } from 'vitest';
import { getInventoryAccessForIdentity, getMyInventoryAccess } from './reads';

const request = new Map<string, Promise<unknown>>();
vi.mock('react', () => ({
  cache: (read: (id: string) => Promise<unknown>) => (id: string) => {
    if (!request.has(id)) request.set(id, read(id));
    return request.get(id);
  },
}));
vi.mock('@/lib/auth', () => ({ requireActiveAuth: async () => ({ id: 'a' }) }));
vi.mock('next/navigation', () => ({}));
const query = vi.fn(async () => ({ rows: [{ result: { signedIn: true } }] }));
vi.mock('@/lib/database/app-db', () => ({
  withReadOnlyAppDb: (_: unknown, read: (client: { query: typeof query }) => Promise<unknown>) => read({ query }),
}));

it('shares access by profile only within one request', async () => {
  await Promise.all([getMyInventoryAccess(), getMyInventoryAccess(), getInventoryAccessForIdentity({ profileUserId: 'a' })]);
  expect(query).toHaveBeenCalledTimes(1);
  await getInventoryAccessForIdentity({ profileUserId: 'b' });
  expect(query).toHaveBeenCalledTimes(2);
  request.clear();
  await getMyInventoryAccess();
  expect(query).toHaveBeenCalledTimes(3);
});
