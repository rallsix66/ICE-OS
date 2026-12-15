'use client';

import { type ReactNode, useState, useSyncExternalStore } from 'react';
import { ActionLink, actionButtonClassName } from '@/ui/ice-v4/action-link';
import type { DomesticMonitor } from '../domestic-monitor';
import { formatHomeQuantity } from '../model';
import styles from './business-overview.module.css';
import interactions from './home-interactions.module.css';

const domesticAnchor = 'domestic-inventory-risk';
const pageSize = 5;

function subscribeToHash(onChange: () => void) {
  window.addEventListener('hashchange', onChange);
  return () => window.removeEventListener('hashchange', onChange);
}

export function DomesticRiskLink({ count }: { count: number }) {
  return <a className={interactions.zeroLink} href={`#${domesticAnchor}`}>可用为零 · {count} 款</a>;
}

export function HomeRiskPanel({ domestic, children }: { domestic: DomesticMonitor | null; children?: ReactNode }) {
  const domesticSelected = useSyncExternalStore(subscribeToHash, () => location.hash === `#${domesticAnchor}`, () => false);
  const showDomestic = domestic !== null && (!children || domesticSelected);
  const both = domestic !== null && Boolean(children);
  function selectScope(anchor: string) {
    if (showDomestic === (anchor === domesticAnchor)) return;
    const oldURL = location.href;
    window.history.pushState(null, '', `#${anchor}`);
    // pushState preserves the viewport and does not emit the hashchange our links use.
    window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: location.href }));
  }
  return (
    <section className={styles.panel} aria-labelledby="home-risk-title">
      <header className={`${styles.panelHead} ${interactions.riskHead}`}>
        <h2 id="home-risk-title">{both ? '库存风险监测' : domestic ? '国内库存监测' : '海外库存风险监测'}</h2>
        {both ? (
          <div role="group" className={interactions.riskScopes} data-segments="" aria-label="库存监测范围">
            <button type="button" id="overseas-inventory-risk" aria-pressed={!showDomestic} onClick={() => selectScope('overseas-inventory-risk')}>海外库存</button>
            <button type="button" id={domesticAnchor} aria-pressed={showDomestic} onClick={() => selectScope(domesticAnchor)}>国内库存</button>
          </div>
        ) : null}
      </header>
      <div className={interactions.riskPanels}>
        {children && <div inert={showDomestic}>{children}</div>}
        {domestic && (
          <div id={both ? undefined : domesticAnchor} inert={!showDomestic}>
            <DomesticInventoryRisks monitor={domestic} />
          </div>
        )}
      </div>
    </section>
  );
}

function DomesticInventoryRisks({ monitor }: { monitor: DomesticMonitor }) {
  const [requestedPage, setPage] = useState(0);
  if (!monitor.available) return <p className={styles.riskEmpty} role="status">{monitor.reason ?? '国内库存快照暂不可用。'}</p>;

  const { rows, fileDates, unknownAvailableProducts } = monitor;
  const pages = Math.ceil(rows.length / pageSize);
  const page = Math.min(requestedPage, Math.max(0, pages - 1));
  return (
    <>
      <div className={interactions.domesticRiskHead}>
        <h3>可用库存为零 <span>{rows.length} 款</span></h3>
        <span>聚水潭快照 · {fileDates.join('、') || '日期未提供'}</span>
      </div>
      {rows.length ? (
        <div className={styles.tableWrap}>
          <table className={styles.table} aria-label="国内可用库存为零的商品">
            <thead><tr>
              <th scope="col">货号</th><th scope="col">商品</th>
              <th scope="col" className={styles.num}>国内实物</th><th scope="col" className={styles.num}>国内可用</th>
              {fileDates.length > 1 ? <th scope="col">文件日期</th> : null}
              <th scope="col">操作</th>
            </tr></thead>
            <tbody>
              {rows.slice(page * pageSize, (page + 1) * pageSize).map((row) => (
                <tr key={row.itemId}>
                  <td>{row.iceCode ?? <span data-unknown="true">未提供</span>}</td><th scope="row" className={styles.rowName}>{row.productName}</th>
                  <td data-label="国内实物" className={styles.num}>{row.onHand === null ? <span data-unknown="true">未提供</span> : formatHomeQuantity(row.onHand)}</td>
                  <td data-label="国内可用" className={`${styles.num} ${styles.shortDays}`}>{formatHomeQuantity(row.available)}</td>
                  {fileDates.length > 1 ? <td>{row.fileDates.join('、') || '—'}</td> : null}
                  <td><ActionLink href={`/dashboard/inventory?source=domestic&view=product&item=${row.itemId}`} prefetch={false} aria-label={`查看 ${row.productName} 国内库存明细`}>明细</ActionLink></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <p className={styles.riskEmpty}>本次快照中，没有已确认可用库存为零的商品。</p>}
      {unknownAvailableProducts > 0 ? <p className={interactions.domesticNote}>{unknownAvailableProducts} 款商品的可用数缺失，未计入。</p> : null}
      {pages > 1 ? (
        <nav className={interactions.domesticPages} aria-label="国内库存监测分页">
          <span aria-live="polite">第 {page + 1} / {pages} 页</span>
          <button type="button" className={actionButtonClassName} disabled={page === 0} onClick={() => setPage(page - 1)}>上一页</button>
          <button type="button" className={actionButtonClassName} disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>下一页</button>
        </nav>
      ) : null}
    </>
  );
}
