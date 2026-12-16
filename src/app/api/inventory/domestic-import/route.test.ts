import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from './route';

const { query, revalidatePath } = vi.hoisted(() => ({
  query: vi.fn(),
  revalidatePath: vi.fn(),
}));
vi.mock('next/cache', () => ({ revalidatePath }));
vi.mock('@/lib/auth', () => ({
  getCurrentActiveUser: async () => ({ id: 'tester', roleName: 'admin' }),
}));
vi.mock('@/lib/database/app-db', () => ({
  withAppDb: (_identity: unknown, run: (client: { query: typeof query }) => unknown) => run({ query }),
}));

function upload(...skus: string[]) {
  const form = new FormData();
  skus.forEach((sku, index) => {
    form.append('file', new File([`货号,实际库存数,可用数\n${sku},10,-2`], `stock-${index}.csv`));
  });
  return POST(new Request('http://localhost/api/inventory/domestic-import', {
    method: 'POST',
    headers: { 'x-domestic-import': '1' },
    body: form,
  }));
}

describe('聚水潭上传', () => {
  beforeEach(() => vi.clearAllMocks());

  it('合并多个文件写入一次并返回数据库导入结果', async () => {
    const result = { imported: 1, skipped: 1, alerts: 0, missingCodes: ['ICE-C'] };
    query.mockResolvedValueOnce({ rows: [{ result }] });
    const response = await upload('ICE-A', 'ICE-B');
    expect(await response.json()).toEqual(result);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('catalog.import_scm_domestic_snapshot'), [
      'stock-0.csv、stock-1.csv', expect.stringMatching(/^[0-9a-f]{64}$/),
      JSON.stringify([
        { sku: 'ICE-A', actual: 10, available: -2, line: 2 },
        { sku: 'ICE-B', actual: 10, available: -2, line: 2 },
      ]),
    ]);
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard/sync');
  });

  it('以不区分大小写的方式拦截跨文件重复货号', async () => {
    const response = await upload('ICE-A', 'ice-a');
    expect(response.status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });

  it('单文件保留原文件名和 SHA-256，并返回零命中错误', async () => {
    query.mockRejectedValueOnce(new Error('DOMESTIC_NO_MATCHED_ROWS'));
    const response = await upload('ICE-A');
    expect(response.status).toBe(400);
    expect(query.mock.calls[0][1].slice(0, 2)).toEqual([
      'stock-0.csv',
      createHash('sha256').update('货号,实际库存数,可用数\nICE-A,10,-2').digest('hex'),
    ]);
  });
});
