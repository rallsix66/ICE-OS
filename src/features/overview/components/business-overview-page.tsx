import Link from 'next/link';
import { Suspense, type ReactNode } from 'react';
import { ArrowRight, Boxes, ChevronDown, Clock3, Ship, Warehouse } from 'lucide-react';
import { ActionLink } from '@/ui/ice-v4/action-link';
import { PageHeading } from '@/ui/ice-v4/data-surface';
import surface from '@/ui/ice-v4/data-surface.module.css';
import { PendingItem } from '@/ui/ice-v4/pending-entry';
import pendingStyles from '@/ui/ice-v4/pending-entry.module.css';
import { formatTimestamp } from '@/features/inventory/model';
import type { HomeStage } from '../aggregate';
import { formatCnyAmount, formatHomeQuantity } from '../model';
import type { HomePageData, HomePendingData } from '../server/reads';
import type { OverviewRisks } from '../risks';
import { HomeInfoPopover } from './home-info-popover';
import { HomeInventoryRisks } from './home-inventory-risks';
import { DomesticRiskLink, HomeRiskPanel } from './home-risk-panel';
import { HomeMarketDistribution } from './home-market-distribution';
import { HomeMissingCost } from './home-missing-cost';
import { HomePendingReview } from './home-pending-review';
import styles from './business-overview.module.css';
import interactions from './home-interactions.module.css';

const productSummaryHref = '/dashboard/inventory?view=product';

const stageInfo = {
  domestic: { title: '国内库存', icon: Warehouse, href: '/dashboard/inventory?source=domestic' },
  transit: { title: '已知在途', icon: Ship, href: '/dashboard/in-transit' },
  overseas: { title: '海外库存', icon: Boxes, href: productSummaryHref },
};

function StageCard({
  kind,
  stage,
  date,
  dateTime,
  available,
  showAmounts,
  amountStateText,
  warning,
  zeroAvailableCount,
}: {
  kind: keyof typeof stageInfo;
  stage: HomeStage;
  date: string;
  dateTime: string | null;
  available: boolean;
  showAmounts: boolean;
  amountStateText: string;
  warning?: string | null;
  zeroAvailableCount?: number;
}) {
  const { title, icon: Icon, href } = stageInfo[kind];
  const quantity = available ? stage.quantity : null;
  const pending = kind === 'overseas' && stage.pendingTotalProducts > 0;
  return (
    <article className={styles.stage} data-stage={kind} data-testid={`home-stage-${kind}`}>
      <header className={styles.stageHead}>
        <span className={styles.stageIcon}><Icon size={18} aria-hidden /></span>
        <h2>{title}</h2>
      </header>
      <div className={styles.stageValue}>
        <strong data-testid={`home-stage-${kind}-quantity`}>{formatHomeQuantity(quantity)}</strong>
        {quantity !== null ? <span>{kind === 'transit' ? '已知剩余' : '实物'}</span> : null}
      </div>
      <dl className={styles.stageFacts}>
        <div>
          <dt>已知估算货值</dt>
          <dd data-testid={`home-stage-${kind}-value`}>
            {!available ? '—' : showAmounts ? formatCnyAmount(stage.valueCny) : amountStateText}
          </dd>
        </div>
      </dl>
      {zeroAvailableCount !== undefined ? <DomesticRiskLink count={zeroAvailableCount} /> : null}
      {pending || warning ? (
        <p className={styles.stageWarn} role="status" data-testid={kind === 'overseas' ? 'home-stage-overseas-pending' : undefined}>
          {warning ?? `含 ${stage.pendingTotalProducts} 款已知小计，合计待核`}
        </p>
      ) : null}
      <div className={styles.stageFoot}>
        <span className={styles.stageTime} title={kind === 'domestic' ? '最近国内库存快照日期' : '最近数据观测时间'}>
          <Clock3 size={14} aria-hidden />
          {dateTime ? <time dateTime={dateTime}>{date}</time> : date}
        </span>
        <ActionLink href={href} prefetch={false} aria-label={`查看${title}明细`}>
          查看 <ArrowRight size={13} aria-hidden />
        </ActionLink>
      </div>
    </article>
  );
}

export function BusinessOverviewPage({ data, domesticAlerts }: { data: HomePageData; domesticAlerts?: ReactNode }) {
  const { aggregate } = data;
  const showAmounts = data.amountsVisible && !data.costReadFailed;
  const amountStateText = data.costReadFailed ? '进货价读取失败' : '无金额权限';

  return (
    <div className={styles.page} data-testid="business-overview-page">
      <PageHeading
        title="经营总览"
        actions={(
          <>
            <HomeInfoPopover title="数据说明">
              <dl className={interactions.sourceRows}>
                <div><dt>国内库存</dt><dd>聚水潭库存快照，日期见国内库存卡片。</dd></div>
                <div><dt>海外库存</dt><dd>BigSeller 库存清单，含预测日销量和预计可售天数。</dd></div>
                <div><dt>物流在途</dt><dd>飞书物流货票，统计可确认的剩余在途数量。</dd></div>
              </dl>
              <p className={interactions.valueNote}>
                {showAmounts
                  ? '库存按商品库采用进货价估值，在途按发货适用单价估值。缺价数量不计入货值，运费另计。'
                  : `${amountStateText}，暂不显示估算货值。`}
              </p>
            </HomeInfoPopover>
            <Link className={`${styles.headAction} ${styles.headActionTall}`} href={productSummaryHref}>
              商品汇总 <ArrowRight size={15} aria-hidden />
            </Link>
          </>
        )}
      />

      <section className={styles.stages} aria-label="国内、在途与海外库存" data-testid="home-data-times">
        <StageCard
          kind="domestic"
          stage={aggregate.stages.domestic}
          date={data.domesticFileDate ?? '国内快照未读取'}
          dateTime={data.domesticFileDate}
          available={data.domesticAvailable}
          showAmounts={showAmounts}
          amountStateText={amountStateText}
          warning={data.domesticReason}
          zeroAvailableCount={data.domesticMonitor?.available ? data.domesticMonitor.rows.length : undefined}
        />
        <StageCard
          kind="transit"
          stage={aggregate.stages.transit}
          date={formatTimestamp(aggregate.times.transit) || '暂无物流记录'}
          dateTime={aggregate.times.transit}
          available={data.transitAvailable}
          showAmounts={showAmounts}
          amountStateText={amountStateText}
          warning={data.transitError}
        />
        <StageCard
          kind="overseas"
          stage={aggregate.stages.overseas}
          date={formatTimestamp(aggregate.times.overseas) || '暂无成功记录'}
          dateTime={aggregate.times.overseas}
          available={aggregate.stages.overseas.quantity !== null}
          showAmounts={showAmounts}
          amountStateText={amountStateText}
        />
      </section>

      {domesticAlerts}

      {data.details && (
        <HomeRiskPanel domestic={data.domesticMonitor}>
          <Suspense fallback={<p className={styles.riskEmpty} role="status">正在读取海外库存风险…</p>}>
            <OverviewRisksSection risks={data.details.risks} valuationAvailable={showAmounts} />
          </Suspense>
        </HomeRiskPanel>
      )}
      <HomeMarketDistribution markets={aggregate.markets} showAmounts={showAmounts} />
      {data.details && (
        <Suspense fallback={<OverviewSectionLoading title="待处理" />}>
          <OverviewPendingSection pending={data.details.pending} missingCostProducts={aggregate.valuation.missingCostProducts} />
        </Suspense>
      )}
    </div>
  );
}

function OverviewSectionLoading({ title }: { title: string }) {
  return (
    <section className={styles.panel} aria-label={title} aria-busy="true">
      <header className={styles.panelHead}><h2>{title}</h2></header>
      <p role="status">正在读取…</p>
    </section>
  );
}

async function OverviewRisksSection({ risks, valuationAvailable }: {
  risks: Promise<OverviewRisks | null>;
  valuationAvailable: boolean;
}) {
  return <HomeInventoryRisks risks={await risks} valuationAvailable={valuationAvailable} />;
}

async function OverviewPendingSection({ pending, missingCostProducts }: {
  pending: Promise<HomePendingData>;
  missingCostProducts: HomePageData['aggregate']['valuation']['missingCostProducts'];
}) {
  const { items, groupingReviews, groupingReviewsError } = await pending;
  return (
    <section className={styles.panel} aria-label="待处理" id="home-pending" data-testid="home-pending-section">
      {items.length === 0 ? (
        <div className={interactions.pendingEmpty}>
          <h2 className={interactions.pendingTitle}>待处理</h2>
          <span className={interactions.pendingToggleMeta}>暂无待处理事项</span>
        </div>
      ) : (
        <details className={interactions.pendingDisclosure}>
          <summary className={interactions.pendingToggle}>
            <span className={interactions.pendingTitle}>待处理</span>
            <span className={interactions.pendingToggleMeta}>
              {formatHomeQuantity(items.length)} 项
              <span className={interactions.pendingExpand}>展开</span>
              <span className={interactions.pendingCollapse}>收起</span>
              <ChevronDown size={17} aria-hidden="true" />
            </span>
          </summary>
          <ul className={pendingStyles.groupItems} data-testid="home-pending-list">
            {items.map((item) => {
              const rowProps = {
                'data-testid': 'home-pending-item',
                'data-key': item.key,
                'data-category': item.category,
                'data-action': item.action,
              };
              return item.action === 'missing-cost' ? (
                <HomeMissingCost key={item.key} item={item} rowProps={rowProps} items={missingCostProducts} />
              ) : (
                <PendingItem
                  key={item.key}
                  rowProps={rowProps}
                  title={item.title}
                  detail={item.detail}
                  action={item.action === 'review' ? (
                    <HomePendingReview reviews={groupingReviews} error={groupingReviewsError} label={item.actionLabel} />
                  ) : (
                    <Link className={`${surface.button} ${surface.buttonSmall}`} href={item.href} data-testid={`home-pending-action-${item.key}`}>
                      {item.actionLabel}
                    </Link>
                  )}
                />
              );
            })}
          </ul>
        </details>
      )}
    </section>
  );
}
