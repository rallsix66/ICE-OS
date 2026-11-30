import Link from 'next/link';
import {
  ArrowRight,
  Boxes,
  Clock3,
  Ship,
  Warehouse,
} from 'lucide-react';
import { ActionLink } from '@/ui/ice-v4/action-link';
import { EmptyState, PageHeading, StatusDot } from '@/ui/ice-v4/data-surface';
import surface from '@/ui/ice-v4/data-surface.module.css';
import { HomeMissingCost } from './home-missing-cost';
import { HomePendingReview } from './home-pending-review';
import { formatTimestamp } from '@/features/inventory/model';
import { formatCnyAmount, formatHomeQuantity } from '../model';
import type { HomePageData } from '../server/reads';
import styles from './business-overview.module.css';

function timeText(iso: string | null | undefined, fallback: string): string {
  const text = formatTimestamp(iso);
  return text || fallback;
}

function quantityText(value: number | null, fallback: string): string {
  return value === null ? fallback : formatHomeQuantity(value);
}

export function BusinessOverviewPage({ data }: { data: HomePageData }) {
  const { aggregate } = data;
  // 金额权限与「进货价读取失败」分开：成本失败不是权限不足，也不是缺价 0。
  const costFailed = data.costReadFailed;
  const showAmounts = data.amountsVisible && !costFailed;
  const amountStateText = costFailed ? '进货价读取失败' : '无金额权限';
  const domestic = aggregate.stages.domestic;
  const transit = aggregate.stages.transit;
  const overseas = aggregate.stages.overseas;
  const marketsWithStock = aggregate.markets.filter((row) => (row.onHand ?? 0) > 0 || row.transitTickets > 0);
  const domesticTime = data.domesticFileDate
    ? `冻结文件日期 ${data.domesticFileDate}`
    : '国内冻结快照未读取';
  const overseasTime = `最近成功 ${timeText(aggregate.times.overseas, '尚无记录')}`;
  const transitTime = `最近成功 ${timeText(aggregate.times.transit, '尚无记录')}`;

  return (
    <div className={styles.page} data-testid="business-overview-page">
      <PageHeading
        title="经营总览"
        actions={(
          <Link className={`${styles.headAction} ${styles.headActionTall}`} href="/dashboard/inventory">
            查看商品库存 <ArrowRight size={15} aria-hidden />
          </Link>
        )}
      />

      <div className={styles.timeBar} data-testid="home-data-times">
        <span><Clock3 size={14} aria-hidden /> 国内：{domesticTime}</span>
        <span>海外：{overseasTime}</span>
        <span>在途：{transitTime}</span>
      </div>

      <section className={styles.statStrip} aria-label="经营概况指标">
        <div className={styles.stat}>
          <span className={styles.statLabel}><Boxes size={15} aria-hidden /> 商品覆盖</span>
          <strong>{formatHomeQuantity(aggregate.productCount)}<small>款</small></strong>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}><Warehouse size={15} aria-hidden /> 海外市场</span>
          <strong>{formatHomeQuantity(marketsWithStock.length)}<small>个</small></strong>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}><Ship size={15} aria-hidden /> 运输在途</span>
          <strong>
            {data.transitAvailable ? formatHomeQuantity(data.transitTicketCount) : '未读取'}
            {data.transitAvailable ? <small>票</small> : null}
          </strong>
        </div>
      </section>

      <section className={styles.stages} aria-label="国内、在途与海外库存">
        <article className={styles.stage} data-testid="home-stage-domestic">
          <header className={styles.stageHead}>
            <span className={styles.stageIcon}><Warehouse size={16} aria-hidden /></span>
            <h2>国内库存</h2>
          </header>
          <div className={styles.stageValue}>
            <strong data-testid="home-stage-domestic-quantity">{data.domesticAvailable ? quantityText(domestic.quantity, '未读取') : '未读取'}</strong>
            {data.domesticAvailable && domestic.quantity !== null ? <span>实物</span> : null}
          </div>
          <dl className={styles.stageFacts}>
            <div><dt>已知估算货值</dt><dd data-testid="home-stage-domestic-value">{!data.domesticAvailable ? '未读取' : showAmounts ? formatCnyAmount(domestic.valueCny) : amountStateText}</dd></div>
            <div><dt>已计价 / 缺价</dt><dd>{data.domesticAvailable && !costFailed ? `${formatHomeQuantity(domestic.pricedQuantity)} / ${formatHomeQuantity(domestic.unpricedQuantity)}` : '—'}</dd></div>
            <div><dt>未计入</dt><dd>{data.domesticAvailable ? `${domestic.excludedItems} 条` : '—'}</dd></div>
          </dl>
          <div className={styles.stageFoot}>
            <ActionLink href="/dashboard/inventory?source=domestic">查看国内明细 <ArrowRight size={14} aria-hidden /></ActionLink>
          </div>
          {!data.domesticAvailable ? (
            <p className={styles.stageWarn} role="status">{data.domesticReason}</p>
          ) : null}
        </article>

        <article className={styles.stage} data-testid="home-stage-transit">
          <header className={styles.stageHead}>
            <span className={styles.stageIcon}><Ship size={16} aria-hidden /></span>
            <h2>物流在途</h2>
          </header>
          <div className={styles.stageValue}>
            <strong data-testid="home-stage-transit-quantity">{data.transitAvailable ? quantityText(transit.quantity, '无已知剩余') : '未读取'}</strong>
            {data.transitAvailable && transit.quantity !== null ? <span>已知剩余</span> : null}
          </div>
          <dl className={styles.stageFacts}>
            <div><dt>已知估算货值</dt><dd data-testid="home-stage-transit-value">{!data.transitAvailable ? '未读取' : showAmounts ? formatCnyAmount(transit.valueCny) : amountStateText}</dd></div>
            <div><dt>已计价 / 缺价</dt><dd>{data.transitAvailable && !costFailed ? `${formatHomeQuantity(transit.pricedQuantity)} / ${formatHomeQuantity(transit.unpricedQuantity)}` : '—'}</dd></div>
            <div><dt>未计入货值</dt><dd>{data.transitAvailable ? `${transit.excludedItems} 条` : '—'}</dd></div>
          </dl>
          <div className={styles.stageFoot}>
            <ActionLink href="/dashboard/in-transit?view=value">查看在途汇总 <ArrowRight size={14} aria-hidden /></ActionLink>
          </div>
          {data.transitError ? <p className={styles.stageWarn} role="status">{data.transitError}</p> : null}
        </article>

        <article className={styles.stage} data-testid="home-stage-overseas">
          <header className={styles.stageHead}>
            <span className={styles.stageIcon}><Boxes size={16} aria-hidden /></span>
            <h2>海外库存</h2>
          </header>
          <div className={styles.stageValue}>
            <strong data-testid="home-stage-overseas-quantity">{quantityText(overseas.quantity, '未计入')}</strong>
            {overseas.quantity !== null ? <span>实物</span> : null}
          </div>
          <dl className={styles.stageFacts}>
            <div>
              <dt>已知估算货值</dt>
              <dd data-testid="home-stage-overseas-value">
                {showAmounts ? formatCnyAmount(overseas.valueCny) : amountStateText}
                {showAmounts && overseas.pendingTotalProducts > 0 ? (
                  <small className={styles.cellSub} data-testid="home-stage-overseas-value-note">
                    含 {overseas.pendingTotalProducts} 款已知小计、合计待核对
                  </small>
                ) : null}
              </dd>
            </div>
            <div><dt>已计价 / 缺价</dt><dd>{!costFailed ? `${formatHomeQuantity(overseas.pricedQuantity)} / ${formatHomeQuantity(overseas.unpricedQuantity)}` : '—'}</dd></div>
            <div>
              <dt>数量待核</dt>
              <dd data-testid="home-stage-overseas-pending">
                {overseas.unknownItems} 款数量未知
                {overseas.pendingTotalProducts > 0 ? ` · ${overseas.pendingTotalProducts} 款合计待核对` : ''}
              </dd>
            </div>
          </dl>
          <div className={styles.stageFoot}>
            <ActionLink href="/dashboard/inventory?view=product&source=overseas">查看商品汇总 <ArrowRight size={14} aria-hidden /></ActionLink>
          </div>
        </article>
      </section>

      <div className={styles.twoColumns}>
        <section className={styles.panel} aria-label="海外市场分布">
          <header className={styles.panelHead}>
            <h2>海外各市场分布</h2>
          </header>
          {aggregate.markets.length === 0 ? (
            <EmptyState title="暂无海外市场数据" />
          ) : (
            <div className={styles.tableWrap}>
              <table className={styles.table} data-testid="home-market-rows">
                <thead>
                  <tr>
                    <th scope="col">市场</th>
                    <th scope="col" className={styles.num}>海外实物</th>
                    <th scope="col" className={styles.num}>库存估算货值</th>
                    <th scope="col" className={styles.num}>在途剩余</th>
                    <th scope="col" className={styles.num}>在途估算货值</th>
                    <th scope="col">明细</th>
                  </tr>
                </thead>
                <tbody>
                  {aggregate.markets.map((row) => {
                    const code = row.market ?? '__unknown__';
                    const inventoryHref = row.market
                      ? `/dashboard/inventory?view=product&market=${encodeURIComponent(row.market)}`
                      : '/dashboard/inventory?view=product&market=__unknown__';
                    const transitHref = row.label && row.label !== '市场待确认'
                      ? `/dashboard/in-transit?market=${encodeURIComponent(row.label)}`
                      : '/dashboard/in-transit?market=__unknown__';
                    return (
                      <tr key={code} data-testid="home-market-row" data-market={row.market ?? ''}>
                        <td><span className={styles.marketName}>{row.label}</span></td>
                        <td className={styles.num}>{quantityText(row.onHand, '—')}{row.unknownProducts > 0 ? <small className={styles.cellSub}>{row.unknownProducts} 款待核</small> : null}</td>
                        <td className={styles.num}>{showAmounts ? formatCnyAmount(row.onHandValueCny) : '—'}</td>
                        <td className={styles.num}>{quantityText(row.transitRemaining, '—')}</td>
                        <td className={styles.num}>{showAmounts ? formatCnyAmount(row.transitValueCny) : '—'}</td>
                        <td>
                          <span className={styles.rowLinks}>
                            <ActionLink href={inventoryHref}>库存</ActionLink>
                            <ActionLink href={transitHref}>在途</ActionLink>
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className={styles.panel} aria-label="需要处理" id="home-pending" data-testid="home-pending-section">
          <header className={styles.panelHead}>
            <h2>需要处理</h2>
          </header>
          {data.pending.length === 0 ? (
            <EmptyState title="暂无待处理事项" />
          ) : (
            <ul className={styles.pendingList} data-testid="home-pending-list">
              {data.pending.map((item) => (
                <li
                  className={styles.pendingItem}
                  key={item.key}
                  data-testid="home-pending-item"
                  data-key={item.key}
                  data-category={item.category}
                  data-action={item.action}
                >
                  <span className={styles.pendingDot} aria-hidden />
                  <div className={styles.pendingInfo}>
                    <span className={styles.pendingTags}>
                      <span className={styles.pendingCategory}>{item.category}</span>
                    </span>
                    <h3>{item.title}</h3>
                    {item.detail ? <p>{item.detail}</p> : null}
                  </div>
                  {item.action === 'review' ? (
                    <HomePendingReview
                      reviews={data.groupingReviews}
                      error={data.groupingReviewsError}
                      label={item.actionLabel}
                    />
                  ) : item.action === 'missing-cost' ? (
                    <HomeMissingCost
                      label={item.actionLabel}
                      items={aggregate.valuation.missingCostProducts}
                    />
                  ) : (
                    <Link
                      className={`${surface.button} ${surface.buttonSmall}`}
                      href={item.href}
                      data-testid={`home-pending-action-${item.key}`}
                    >
                      {item.actionLabel}
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          )}
          <p className={styles.panelFoot}>
            <StatusDot tone={data.inventoryStateLabel === '自动同步运行中' ? 'green' : 'amber'}>
              {data.inventoryStateLabel}
            </StatusDot>
          </p>
        </section>
      </div>

      <ActionLink className={styles.valuationLink} href="/dashboard/valuation">
        估值口径与未计入说明
      </ActionLink>
    </div>
  );
}
