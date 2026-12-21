'use server';

import { z } from 'zod';
import { getCurrentActiveUser } from '@/lib/auth';
import { withAppDb, withReadOnlyAppDb } from '@/lib/database/app-db';
import { queryProcurement, type ProcurementPageData, type ProcurementProduct } from './reads';

const historySchema = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000),
  q: z.string().trim().max(120),
});

const invoiceStatus = z.enum(['pending', 'need_invoice', 'invoiced', 'no_invoice']);
const saveSchema = z.discriminatedUnion('intent', [
  z.object({
    intent: z.literal('create'),
    assigneeId: z.uuid(),
    batchNo: z.string()
      .transform((value) => value.replace(/\r\n?/g, '\n'))
      .pipe(z.string().trim().min(1).max(120)),
    items: z.array(z.object({
      productId: z.uuid(),
      qty: z.coerce.number().int().min(1).max(2147483647),
    })).min(1),
    invoiceStatus,
    remark: z.string().trim().max(1000),
  }),
  z.object({
    intent: z.literal('date'),
    orderId: z.uuid(),
    expectedDate: z.iso.date(),
  }),
  z.object({ intent: z.literal('invoice'), orderId: z.uuid(), invoiceStatus }),
  z.object({
    intent: z.literal('price'),
    orderId: z.uuid(),
    unitPrice: z.union([
      z.literal('').transform(() => null),
      z.string().regex(/^\d{1,8}(?:\.\d{1,4})?$/).transform(Number),
    ]),
  }),
]);

export async function searchProcurementProducts(query: string): Promise<
  { products: ProcurementProduct[] } | { error: string }
> {
  const actor = await getCurrentActiveUser();
  if (!actor) return { error: '请重新登录。' };
  const input = z.string().trim().max(120).safeParse(query);
  if (!input.success) return { error: '请输入有效的搜索词。' };

  try {
    return await withReadOnlyAppDb({ profileUserId: actor.id }, async (client) => {
      const { rows } = await client.query<{ result: ProcurementProduct[] }>(
        'SELECT catalog.search_procurement_products($1) AS result', [input.data],
      );
      return { products: rows[0].result };
    });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === '42501') {
      return { error: '无权搜索采购商品。' };
    }
    throw error;
  }
}

export async function saveProcurement(form: FormData): Promise<{ error: string } | { data: ProcurementPageData }> {
  const actor = await getCurrentActiveUser();
  if (!actor) return { error: '请重新登录。' };
  const quantities = form.getAll('qty');
  const parsed = saveSchema.safeParse({
    ...Object.fromEntries(form),
    items: form.getAll('productId').map((productId, index) => ({ productId, qty: quantities[index] })),
  });
  const history = historySchema.safeParse({ page: form.get('historyPage') ?? 1, q: form.get('historyQuery') ?? '' });
  if (!parsed.success || !history.success) return { error: '请检查必填项、需求数量、预计交期和采购单价。' };

  const identity = { profileUserId: actor.id };
  const input = parsed.data;
  try {
    const data = await withAppDb(identity, async (client) => {
      switch (input.intent) {
        case 'create':
          await client.query('SELECT catalog.create_procurement_orders($1,$2,$3,$4,$5,$6)', [
            input.assigneeId, input.batchNo, input.items.map((item) => item.productId),
            input.items.map((item) => item.qty), input.invoiceStatus, input.remark || null,
          ]);
          break;
        case 'date':
          await client.query('SELECT catalog.set_procurement_expected_date($1,$2)', [
            input.orderId, input.expectedDate,
          ]);
          break;
        case 'price':
          await client.query('SELECT catalog.set_procurement_unit_price($1,$2)', [input.orderId, input.unitPrice]);
          break;
        case 'invoice':
          await client.query('SELECT catalog.set_procurement_invoice($1,$2)', [input.orderId, input.invoiceStatus]);
          break;
      }
      return queryProcurement(client, history.data.page, history.data.q);
    });
    return { data };
  } catch (error) {
    if (error instanceof Error) {
      if ('code' in error && error.code === '42501') return { error: '无权操作此采购单。' };
      if (error.message === 'PROCUREMENT_BUYER_UNAVAILABLE') return { error: '该采购负责人已不可用。' };
      if (error.message === 'PROCUREMENT_PRODUCT_UNAVAILABLE') return { error: '该商品已不可用。' };
    }
    throw error;
  }
}


export async function loadProcurementHistory(value: unknown) {
  const actor = await getCurrentActiveUser();
  if (!actor) return { error: '请重新登录。' };
  const input = historySchema.safeParse(value);
  if (!input.success) return { error: '请检查搜索词与页码。' };
  try {
    const data = await withReadOnlyAppDb({ profileUserId: actor.id }, (client) =>
      queryProcurement(client, input.data.page, input.data.q));
    return { data };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === '42501') {
      return { error: '无权查看采购历史单。' };
    }
    throw error;
  }
}
