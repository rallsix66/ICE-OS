import type { CSSProperties } from 'react';
import { ActionLink } from '@/ui/ice-v4/action-link';
import { EmptyState } from '@/ui/ice-v4/data-surface';
import type { HomeMarketRow } from '../aggregate';
import { formatCnyAmount, formatHomeQuantity } from '../model';
import styles from './business-overview.module.css';

const marketColors: Record<string, string> = {
  PH: 'light-dark(#5263b6, #a9b9ff)',
  TH: 'light-dark(#34796d, #81c7b3)',
  VN: 'light-dark(#3f769d, #87bfe5)',
  MY: 'light-dark(#855ca1, #cea4e5)',
  ID: 'light-dark(#946633, #e5b884)',
  SG: 'light-dark(#427689, #83c4d6)',
  KH: 'light-dark(#945b77, #e3a1c5)',
};
const fallbackColors = ['#a9b7cb', '#c8b3a3', '#90b9b8', '#baaccd'];
const tenThousands = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });

export function HomeMarketDistribution({
  markets,
  showAmounts,
}: {
  markets: readonly HomeMarketRow[];
  showAmounts: boolean;
}) {
  const rows = markets.map((row) => ({
    ...row,
    value: showAmounts && row.onHandValueCny !== null ? Number(row.onHandValueCny) : null,
  })).sort((a, b) => {
    if (a.market === null || b.market === null) return Number(a.market === null) - Number(b.market === null);
    return (b.value ?? -1) - (a.value ?? -1);
  });
  const total = rows.reduce((sum, row) => sum + (row.value ?? 0), 0);
  const displayRows = rows.map((row, index) => ({
    ...row,
    color: marketColors[row.market ?? ''] ?? fallbackColors[index % fallbackColors.length],
    share: total > 0 && row.value !== null ? row.value / total : null,
  }));
  return (
    <section className={styles.panel} aria-labelledby="home-market-title">
      <header className={styles.panelHead}><h2 id="home-market-title">海外市场分布</h2></header>
      {rows.length === 0 ? <EmptyState title="暂无海外市场数据" /> : (
        <div className={styles.marketDistribution}>
          {total > 0 ? (
            <figure className={styles.marketSummary} aria-labelledby="market-share-label" aria-describedby="market-share-basis">
              <figcaption className={styles.marketSummaryTotal}>
                <span id="market-share-label">海外已知库存货值</span>
                <strong>{tenThousands.format(total / 10_000)} <small>万元</small></strong>
              </figcaption>
              <span id="market-share-basis" className="sr-only">按各市场占海外已知库存货值的比例展示。</span>
              <div className={styles.marketShareBar} aria-hidden="true" data-testid="home-market-share-bar">
                {displayRows.map((row) => row.share !== null && row.share > 0 && (
                  <span
                    key={row.market ?? '__unknown__'}
                    data-market={row.market ?? ''}
                    style={{ flexGrow: row.share, backgroundColor: row.color }}
                  />
                ))}
              </div>
              <ul className={styles.marketLegend} data-testid="home-market-value-cards">
                {displayRows.map((row) => (
                  <li
                    key={row.market ?? '__unknown__'}
                    style={{ '--market-accent': row.color } as CSSProperties}
                  >
                    <div className={styles.marketLegendName}>
                      <i aria-hidden />
                      <span>{row.label}</span>
                    </div>
                    <div className={styles.marketLegendValues}>
                      <span>{row.value === null ? '—' : <>{tenThousands.format(row.value / 10_000)} <small>万元</small></>}</span>
                      <strong><span className="sr-only">货值占比 </span>{row.share === null ? '—' : percent.format(row.share)}</strong>
                    </div>
                  </li>
                ))}
              </ul>
            </figure>
          ) : null}
          <div className={styles.tableWrap} tabIndex={0} aria-label="市场库存与在途明细">
            <table className={styles.table} data-testid="home-market-rows">
              <thead>
                <tr>
                  <th scope="col">市场</th>
                  <th scope="col" className={styles.num}>海外实物</th>
                  {showAmounts ? <th scope="col" className={styles.num}>已知库存货值</th> : null}
                  {showAmounts ? <th scope="col" className={styles.num}>货值占比</th> : null}
                  <th scope="col" className={styles.num}>在途剩余</th>
                  {showAmounts ? <th scope="col" className={styles.num}>已知在途货值</th> : null}
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                {displayRows.map((row) => (
                  <tr key={row.market ?? '__unknown__'} data-testid="home-market-row" data-market={row.market ?? ''}>
                    <th scope="row" className={styles.rowName}>
                      <span className={styles.marketName}>
                        {total > 0 ? <i style={{ backgroundColor: row.color }} aria-hidden /> : null}
                        {row.label}
                      </span>
                    </th>
                    <td className={styles.num}>
                      {formatHomeQuantity(row.onHand)}
                      {row.unknownProducts > 0 ? <span className={styles.cellSub}>{row.unknownProducts} 款待核</span> : null}
                    </td>
                    {showAmounts ? <td className={styles.num}>{formatCnyAmount(row.onHandValueCny)}</td> : null}
                    {showAmounts ? <td className={styles.num}>{row.share === null ? '—' : percent.format(row.share)}</td> : null}
                    <td className={styles.num}>{formatHomeQuantity(row.transitRemaining)}</td>
                    {showAmounts ? <td className={styles.num}>{formatCnyAmount(row.transitValueCny)}</td> : null}
                    <td>
                      <ActionLink href={`/dashboard/inventory?view=product&market=${encodeURIComponent(row.market ?? '__unknown__')}`} prefetch={false} className={styles.tableAction} aria-label={`查看${row.label}商品`}>
                        查看商品
                      </ActionLink>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}
