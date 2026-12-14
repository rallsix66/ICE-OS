import { ChevronDown } from 'lucide-react';
import type { CSSProperties } from 'react';
import { ActionLink } from '@/ui/ice-v4/action-link';
import { EmptyState } from '@/ui/ice-v4/data-surface';
import type { HomeMarketRow } from '../aggregate';
import { formatCnyAmount, formatHomeQuantity } from '../model';
import styles from './business-overview.module.css';

const shades = ['var(--ink-primary)', 'var(--ink-secondary)', 'var(--ink-tertiary)', 'var(--rule-strong)'];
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
    color: shades[index % shades.length],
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
            </figure>
          ) : null}
          <div data-testid="home-market-rows">
            {displayRows.map((row) => (
              <details
                className={styles.marketDetails}
                key={row.market ?? '__unknown__'}
                data-testid="home-market-row"
                data-market={row.market ?? ''}
                style={{ '--market-accent': row.color } as CSSProperties}
              >
                <summary>
                  <span className={styles.marketLegendName}>
                    {total > 0 && <i aria-hidden />}
                    {row.label}
                  </span>
                  <span className={styles.marketLegendValues}>
                    {showAmounts ? (
                      <>
                        {total > 0 && <strong><span className="sr-only">货值占比 </span>{row.share === null ? <span data-unknown="true">待核</span> : percent.format(row.share)}</strong>}
                        {row.value === null ? <span data-unknown="true">未提供</span> : formatCnyAmount(row.onHandValueCny)}
                      </>
                    ) : (
                      <>海外实物 {row.onHand === null ? <span data-unknown="true">未提供</span> : formatHomeQuantity(row.onHand)}</>
                    )}
                  </span>
                <ChevronDown className="ice-chevron" size={14} strokeWidth={1.5} aria-hidden /></summary>
                <dl>
                  {showAmounts && <>
                    <dt>海外实物</dt>
                    <dd>{row.onHand === null ? <span data-unknown="true">未提供</span> : formatHomeQuantity(row.onHand)}</dd>
                  </>}
                  <dt>在途剩余</dt>
                  <dd>{row.transitRemaining === null ? <span data-unknown="true">未提供</span> : formatHomeQuantity(row.transitRemaining)}</dd>
                  {showAmounts && <>
                    <dt>已知在途货值</dt>
                    <dd>{row.transitValueCny === null ? <span data-unknown="true">未提供</span> : formatCnyAmount(row.transitValueCny)}</dd>
                  </>}
                </dl>
                <div className={styles.marketActions}>
                  {row.unknownProducts > 0 && <span className={styles.flag}>{row.unknownProducts} 款待核</span>}
                  <ActionLink href={`/dashboard/inventory?view=product&market=${encodeURIComponent(row.market ?? '__unknown__')}`} prefetch={false} className={styles.tableAction} aria-label={`查看${row.label}商品`}>
                    查看商品
                  </ActionLink>
                </div>
              </details>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
