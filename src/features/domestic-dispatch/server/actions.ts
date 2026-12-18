'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { withAppDb, withReadOnlyAppDb } from '@/lib/database/app-db';
import { getDispatchActor, readDispatchArchivedPage } from './reads';
import { deleteDispatchOrder } from './attachments';
import { outboundFilter, dispatchInput, routeInput, routeOptionInput, overseasMarkInput, type Product } from './orders';

export async function searchDispatchProducts(value: unknown) {
  const actor = await getDispatchActor();
  if (!actor) return { error: '无权搜索发货商品。' };
  const search = z.string().trim().max(120).safeParse(value);
  if (!search.success) return { error: '请检查搜索词。' };
  try {
    return await withReadOnlyAppDb({ profileUserId: actor.id }, async (client) => ({
      products: (await client.query<{ products: Product[] }>(
        'SELECT catalog.search_domestic_dispatch_products($1) AS products', [search.data],
      )).rows[0].products,
    }));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === '42501') return { error: '无权搜索发货商品。' };
    throw error;
  }
}

export async function updateDispatch(value: unknown) {
  const actor = await getDispatchActor();
  if (!actor) return { error: '无权操作国内发货。' };
  const input = dispatchInput.safeParse(value);
  if (!input.success) return { error: '请检查路线、日期、必填项与数量。' };
  const { intent } = input.data;
  const id = 'id' in input.data ? input.data.id : null;
  try {
    const result = await withAppDb({ profileUserId: actor.id }, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        'SELECT catalog.save_domestic_dispatch($1,$2,$3) AS id', [intent, id, input.data],
      );
      if (intent !== 'create') return { ...rows[0], ticketNo: undefined };
      const created = await client.query<{ ticket_no: string }>(
        "SELECT o->>'ticket_no' AS ticket_no FROM jsonb_array_elements(catalog.read_domestic_dispatch_active()->'orders') o WHERE o->>'id'=$1",
        [rows[0].id],
      );
      return { ...rows[0], ticketNo: created.rows[0].ticket_no };
    });
    revalidatePath('/dashboard/domestic-dispatch');
    if (intent === 'archive' || intent === 'admin_edit_archived') revalidatePath('/dashboard/in-transit');
    return result;
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      if (error.code === '42501') return { error: '无权操作此订单。' };
      if (error.code === '22023') return { error: error.message };
    }
    throw error;
  }
}

export async function deleteDispatch(value: unknown) {
  const actor = await getDispatchActor();
  if (!actor) return { error: '无权删除订单。' };
  const input = z.uuid().safeParse(value);
  if (!input.success) return { error: '订单编号无效。' };
  try {
    await deleteDispatchOrder(actor, input.data);
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      if (error.code === '42501') return { error: '无权删除订单。' };
      if (error.code === '22023') return { error: error.message };
    }
    throw error;
  }
  revalidatePath('/dashboard/domestic-dispatch');
  revalidatePath('/dashboard/in-transit');
  return { deleted: true };
}

export async function updateDispatchRoute(value: unknown) {
  const actor = await getDispatchActor();
  if (!actor) return { error: '无权修改货代路线。' };
  const input = routeInput.safeParse(value);
  if (!input.success) return { error: '请填写国家、揽收商、报关方式、渠道和入仓地址。' };
  try {
    await withAppDb({ profileUserId: actor.id }, (client) =>
      client.query('SELECT catalog.save_domestic_dispatch_route($1)', [input.data]),
    );
    revalidatePath('/dashboard/domestic-dispatch');
    return { saved: true };
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      if (error.code === '42501') return { error: '无权修改货代路线。' };
      if (error.code === '23505') return { error: '该路线和入仓地址已存在。' };
    }
    throw error;
  }
}

export async function updateDispatchRouteOption(value: unknown) {
  const actor = await getDispatchActor();
  if (!actor) return { error: '无权修改路线选项。' };
  const input = routeOptionInput.safeParse(value);
  if (!input.success) return { error: '请填写有效的选项名称。' };
  const { field, value: name, enabled } = input.data;
  try {
    await withAppDb({ profileUserId: actor.id }, client =>
      client.query('SELECT catalog.set_dispatch_route_option($1,$2,$3)', [field, name, enabled]),
    );
    revalidatePath('/dashboard/domestic-dispatch');
    return { saved: true };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === '42501') return { error: '无权修改路线选项。' };
    throw error;
  }
}


export async function loadDispatchArchivedPageAction(value: unknown) {
  const actor = await getDispatchActor();
  if (!actor) return { error: '无权查看历史发货单。' };
  const input = z.object({
    q: z.string().trim().max(120),
    page: z.number().int().min(1).max(1_000_000),
    limit: z.number().int().min(1).max(100),
    orderId: z.uuid().optional(),
    outboundStatus: outboundFilter.default('all'),
  }).safeParse(value);
  if (!input.success) return { error: '请检查搜索词与页码。' };
  const { q, page, limit, orderId, outboundStatus } = input.data;
  return { data: await readDispatchArchivedPage({ profileUserId: actor.id }, q, page, limit, orderId, outboundStatus) };
}

export async function updateOverseasMark(value: unknown) {
  const actor = await getDispatchActor();
  if (!actor) return { error: '无权修改海外仓箱唛。' };
  const input = overseasMarkInput.safeParse(value);
  if (!input.success) return { error: '请检查国家、海外仓与箱唛文字。' };
  const { country, overseas_warehouse, mark_text } = input.data;
  try {
    await withAppDb({ profileUserId: actor.id }, client =>
      client.query('SELECT catalog.save_overseas_warehouse_mark($1,$2,$3)', [country, overseas_warehouse, mark_text]),
    );
    revalidatePath('/dashboard/domestic-dispatch');
    return { saved: true };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === '42501') return { error: '无权修改海外仓箱唛。' };
    throw error;
  }
}
