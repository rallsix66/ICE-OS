'use server';

import { z } from 'zod';
import { getCurrentActiveUser } from '@/lib/auth';
import { withAppDb, withReadOnlyAppDb } from '@/lib/database/app-db';
import { queryProcurement, type ProcurementPageData, type ProcurementProduct } from './reads';
import { removeReceiptFiles } from './receipts';

const historySchema = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000),
  q: z.string().trim().max(120),
});

const invoiceStatus = z.enum(['pending', 'need_invoice', 'invoiced', 'no_invoice']);
const unitPrice = z.union([
  z.literal('').transform(() => null),
  z.string().regex(/^\d{1,8}(?:\.\d{1,4})?$/).transform(Number),
]);
const reason = z.string().trim().min(1).max(1000);
const saveSchema = z.discriminatedUnion('intent', [
  z.object({
    intent: z.literal('create'),
    assigneeId: z.uuid(),
    batchNo: z.string()
      .transform((value) => value.replace(/\r\n?/g, '\n'))
      .pipe(z.string().trim().min(1).max(120)),
    items: z.array(z.object({
      productId: z.uuid(),
      unitPrice: unitPrice.optional(),
      qty: z.coerce.number().int().min(1).max(2147483647),
    })).min(1),
    invoiceStatus,
    remark: z.string().trim().max(1000),
  }),
  z.object({
    intent: z.literal('date'),
    orderId: z.uuid(),
    expectedDate: z.iso.date(),
    reason: reason.optional(),
  }),
  z.object({ intent: z.literal('code'), orderId: z.uuid(), iceCode: z.string().trim().min(1).max(50) }),
  z.object({ intent: z.literal('progress'), orderId: z.uuid(), note: z.string().trim().max(1000) }),
  z.object({ intent: z.literal('adjust'), orderId: z.uuid(), qty: z.coerce.number().int().min(-2147483647).max(-1), reason }),
  z.object({ intent: z.enum(['close', 'reopen']), orderId: z.uuid(), reason }),
  z.object({ intent: z.literal('invoice'), orderId: z.uuid(), invoiceStatus }),
  z.object({ intent: z.literal('delete'), orderId: z.uuid() }),
  z.object({
    intent: z.literal('price'),
    orderId: z.uuid(),
    unitPrice,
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
  const prices = form.getAll('unitPrice');
  const parsed = saveSchema.safeParse({
    ...Object.fromEntries(form),
    items: form.getAll('productId').map((productId, index) => ({ productId, qty: quantities[index], unitPrice: prices[index] })),
  });
  const history = historySchema.safeParse({ page: form.get('historyPage') ?? 1, q: form.get('historyQuery') ?? '' });
  if (!parsed.success || !history.success) return { error: '请检查必填项、需求数量、预计交期和采购单价。' };

  const identity = { profileUserId: actor.id };
  const input = parsed.data;
  try {
    let removedPaths: string[] = [];
    const data = await withAppDb(identity, async (client) => {
      switch (input.intent) {
        case 'create':
          await client.query('SELECT catalog.create_procurement_orders($1,$2,$3,$4,$5,$6,$7)', [
            input.assigneeId, input.batchNo, input.items.map((item) => item.productId),
            input.items.map((item) => item.qty), input.invoiceStatus, input.remark || null,
            prices.length ? input.items.map((item) => item.unitPrice ?? null) : null,
          ]);
          break;
        case 'date':
          await client.query('SELECT catalog.set_procurement_expected_date($1,$2,$3)', [
            input.orderId, input.expectedDate, input.reason ?? null,
          ]);
          break;
        case 'code':
          await client.query('SELECT catalog.assign_procurement_product_code($1,$2)', [input.orderId, input.iceCode]);
          break;
        case 'progress':
          await client.query('SELECT catalog.set_procurement_progress_note($1,$2)', [input.orderId, input.note || null]);
          break;
        case 'adjust':
          await client.query('SELECT catalog.record_procurement_receipt($1,$2,$3)', [input.orderId, input.qty, input.reason]);
          break;
        case 'close':
        case 'reopen':
          await client.query('SELECT catalog.close_procurement_order($1,$2,$3)', [input.orderId, input.intent === 'close', input.reason]);
          break;
        case 'price':
          await client.query('SELECT catalog.set_procurement_unit_price($1,$2)', [input.orderId, input.unitPrice]);
          break;
        case 'invoice':
          await client.query('SELECT catalog.set_procurement_invoice($1,$2)', [input.orderId, input.invoiceStatus]);
          break;
        case 'delete': {
          const { rows } = await client.query<{ paths: string[] }>(
            'SELECT catalog.delete_procurement_order($1) AS paths', [input.orderId],
          );
          removedPaths = rows[0].paths;
          break;
        }
      }
      return queryProcurement(client, history.data.page, history.data.q);
    });
    if (removedPaths.length) await removeReceiptFiles(removedPaths);
    return { data };
  } catch (error) {
    if (error instanceof Error) {
      if ('code' in error && error.code === '42501') return { error: '无权操作此采购单。' };
      if (error.message === 'PROCUREMENT_BUYER_UNAVAILABLE') return { error: '该采购负责人已不可用。' };
      if (error.message === 'CATALOG_CODE_IMMUTABLE') return { error: '商品已有货号，不能覆盖。' };
      if ('code' in error && error.code === '23505') return { error: '货号已使用。' };
      if (error.message === 'PROCUREMENT_PRODUCT_UNAVAILABLE') return { error: '该商品已不可用。' };
      if ('code' in error && error.code === '22023') return { error: error.message };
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


export async function createProcurementProduct(form: FormData): Promise<{ product: ProcurementProduct } | { error: string }> {
  const actor = await getCurrentActiveUser();
  if (!actor) return { error: '请重新登录。' };
  const input = z.object({
    nameCn: z.string().trim().min(1).max(200),
    iceCode: z.string().trim().max(50),
    specification: z.string().trim().max(200),
    factory: z.string().trim().max(200),
  }).safeParse(Object.fromEntries(form));
  if (!input.success) return { error: '请检查品名、货号、规格和工厂。' };
  const { nameCn, iceCode, specification, factory } = input.data;
  try {
    const { rows } = await withAppDb({ profileUserId: actor.id }, (client) =>
      client.query<{ product: ProcurementProduct }>(
        'SELECT catalog.create_procurement_new_product($1,$2,$3,$4) AS product',
        [nameCn, iceCode || null, specification || null, factory || null],
      ));
    return { product: rows[0].product };
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      if (error.code === '42501') return { error: '无权新建商品。' };
      if (error.code === '23505') return { error: '货号已使用。' };
      if (error.code === '22023') return { error: error.message };
    }
    throw error;
  }
}
