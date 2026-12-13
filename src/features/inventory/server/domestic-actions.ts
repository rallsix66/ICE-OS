'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { getCurrentActiveUser } from '@/lib/auth';
import { withAppDb } from '@/lib/database/app-db';

const alertChange = z.object({ alertId: z.uuid(), orderId: z.uuid().nullable() });

export async function updateDomesticAlert(_previous: string | null, form: FormData) {
  const actor = await getCurrentActiveUser();
  if (actor?.roleName !== 'admin' || actor.domesticWarehouseCode) return '无权处理库存变动通知。';
  const input = alertChange.safeParse({ alertId: form.get('alertId'), orderId: form.get('orderId') });
  if (!input.success) return '请选择有效的采购单。';

  try {
    await withAppDb({ profileUserId: actor.id }, async (client) => {
      await client.query('SELECT catalog.update_scm_domestic_alert($1,$2)', [input.data.alertId, input.data.orderId]);
    });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === '42501') return '无权处理库存变动通知。';
    if (error instanceof Error && error.message === 'DOMESTIC_ALERT_UNAVAILABLE') return '通知已核销或采购单已不可用，请刷新。';
    throw error;
  }

  revalidatePath('/dashboard');
  if (input.data.orderId) revalidatePath('/dashboard/procurement');
  return null;
}
