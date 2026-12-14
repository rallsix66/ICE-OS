'use client';

import { ChoiceField } from '@/components/ui/choice-field';
import { useActionState } from 'react';
import type { DomesticInventoryAlert } from '@/features/inventory/server/domestic-reads';
import { updateDomesticAlert } from '@/features/inventory/server/domestic-actions';
import { invalidateWorkspaceReadViews } from '@/ui/ice-v4/workspace-read-view';
import styles from './domestic-inventory-alerts.module.css';

export function DomesticInventoryAlertActions({ alert }: { alert: DomesticInventoryAlert }) {
  const [message, action, pending] = useActionState(async (previous: string | null, form: FormData) => {
    const result = await updateDomesticAlert(previous, form);
    if (result === null) invalidateWorkspaceReadViews('/dashboard');
    return result;
  }, null);
  const orders = alert.orders ?? [];
  return (
    <>
      {orders.length > 0 ? (
        <form className={styles.actions} action={action}>
          <input type="hidden" name="alertId" value={alert.id} />
          {orders.length === 1 ? <input type="hidden" name="orderId" value={orders[0].id} /> : (
            <label><span className="required-label">核销采购单</span><ChoiceField name="orderId" aria-label="核销采购单" defaultValue="" required disabled={pending}>
              <option value="" disabled>选择采购单</option>
              {orders.map((order) => (
                <option key={order.id} value={order.id}>{order.orderNo} · 待到 {order.remaining}</option>
              ))}
            </ChoiceField></label>
          )}
          <button className={styles.reconcile} disabled={pending} type="submit">
            {orders.length === 1 ? `核销至采购单 ${orders[0].orderNo}` : '核销至采购单'}
          </button>
        </form>
      ) : null}
      {alert.isRead ? <span className={styles.meta}>已读</span> : (
        <form action={action}>
          <input type="hidden" name="alertId" value={alert.id} />
          <button disabled={pending} type="submit">标为已读</button>
        </form>
      )}
      {message ? <small className={styles.decrease} role="alert">{message}</small> : null}
    </>
  );
}
