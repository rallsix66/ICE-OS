import { ChevronDown } from 'lucide-react';
import Link from 'next/link';
import { readDomesticAlerts, type DomesticInventoryAlert } from '@/features/inventory/server/domestic-reads';
import { DomesticInventoryAlertActions } from './domestic-inventory-alert-actions';
import styles from './domestic-inventory-alerts.module.css';

const quantity = new Intl.NumberFormat('zh-CN');
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Shanghai' });

export async function DomesticInventoryAlerts({ actorId, admin }: { actorId: string; admin: boolean }) {
  const alerts = await readDomesticAlerts({ profileUserId: actorId }).catch(() => null);
  return <DomesticAlertList alerts={alerts} admin={admin} />;
}

export function DomesticAlertList({ alerts, admin }: { alerts: DomesticInventoryAlert[] | null; admin: boolean }) {
  return (
    <section className={styles.card} aria-labelledby="domestic-alerts-title">
      <header className={styles.heading}>
        <h2 id="domestic-alerts-title">国内库存变动</h2>
        {admin ? <Link href="/dashboard/inventory?source=domestic">去导入库存表</Link> : null}
      </header>
      {!alerts ? <p role="alert">库存变动通知读取失败。<a href="/dashboard">重试</a></p> : alerts.length === 0 ? (
        <p>暂无国内库存变动。</p>
      ) : (
        <ul className={styles.list}>
          {alerts.map((alert) => (
            <li key={alert.id} className={styles.row}>
              <details>
                <summary><span>{alert.iceCode}</span>
                <strong className={alert.delta > 0 ? styles.increase : styles.decrease}>
                  {alert.delta > 0 ? '新增入库 +' : alert.current === 0 ? '减少归零 ' : '库存减少 '}
                  {quantity.format(alert.delta)}
                </strong>
                <ChevronDown className="ice-chevron" size={14} strokeWidth={1.5} aria-hidden /></summary>
                {alert.nameCn}
                <div className={styles.meta}>
                  {quantity.format(alert.previous)} → {quantity.format(alert.current)}
                  {' · '}<time dateTime={alert.createdAt}>{date.format(new Date(alert.createdAt))}</time>
                </div>
              <div className={styles.actions}>
                {alert.reconciled ? <span className={styles.meta}>已核销</span> : null}
                {admin && (!alert.isRead || alert.orders?.length)
                  ? <DomesticInventoryAlertActions alert={alert} />
                  : <span className={styles.meta}>{alert.isRead ? '已读' : '未读'}</span>}
              </div>
              </details>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
