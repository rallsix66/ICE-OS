import Link from 'next/link';
import { Suspense, type ReactNode } from 'react';
import { ArrowRight, ChevronDown } from 'lucide-react';
import { WorkspaceHeaderContent } from '@/ui/ice-v4/workspace-shell';
import type { MemberInventoryWarehouseDto } from '@/features/member-overview/types';
import { marketLabel } from '../markets';
import { LoadingRows } from '@/ui/ice-v4/data-surface';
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
  domestic: { title: '国内库存', index: 1, href: '/dashboard/inventory?source=domestic' },
  transit: { title: '物流在途', index: 2, href: '/dashboard/in-transit' },
  overseas: { title: '海外库存', index: 3, href: productSummaryHref },
};

function StageCard({
  kind,
  stage,
  date,
  dateTime,
  available,
  showAmounts,
  costReadFailed,
  warning,
  zeroAvailableCount,
  tickets,
}: {
  kind: keyof typeof stageInfo;
  stage: HomeStage;
  date: string;
  dateTime: string | null;
  available: boolean;
  showAmounts: boolean;
  costReadFailed: boolean;
  warning?: string | null;
  zeroAvailableCount?: number;
  tickets?: number;
}) {
  const { title, index, href } = stageInfo[kind];
  const quantity = available ? stage.quantity : null;
  const pending = kind === 'overseas' && stage.pendingTotalProducts > 0;
  return (
    <article className={styles.stage} data-stage={kind} data-testid={`home-stage-${kind}`}>
      <header className={styles.stageHead}>
        <b>{index}</b>
        <h2><Link href={href} prefetch={false}>{title}</Link></h2>
        <span className={styles.stageTime}>
          {dateTime ? <time dateTime={dateTime}>{date}</time> : date}
        </span>
      </header>
      <div className={styles.stageValue}>
        <strong data-unknown={quantity === null} data-testid={`home-stage-${kind}-quantity`}>
          {quantity === null ? '未提供' : formatHomeQuantity(quantity)}
        </strong>
        {quantity !== null && <span>{kind === 'transit' ? '已知剩余' : '实物'}</span>}
      </div>
      <div className={styles.stageFacts}>
        {showAmounts && available && (
          <span data-testid={`home-stage-${kind}-value`} data-unknown={stage.valueCny === null}>
            {stage.valueCny === null ? '待核' : formatCnyAmount(stage.valueCny)}
          </span>
        )}
        {costReadFailed && <span role="alert">进货价读取失败</span>}
        {available && tickets !== undefined && <span>{formatHomeQuantity(tickets)} 票</span>}
        {stage.unknownItems > 0 && available && <span className={styles.stageWarn}>{stage.unknownItems} 项待核</span>}
      {zeroAvailableCount !== undefined ? <DomesticRiskLink count={zeroAvailableCount} /> : null}
      {pending || warning ? (
        <p className={styles.stageWarn} role="status" data-testid={kind === 'overseas' ? 'home-stage-overseas-pending' : undefined}>
          {warning ?? `含 ${stage.pendingTotalProducts} 款已知小计，合计待核`}
        </p>
      ) : null}
      </div>
    </article>
  );
}

type Warehouse = Pick<MemberInventoryWarehouseDto, 'name' | 'warehouseId' | 'market' | 'onHand' | 'onHandUnknownRows' | 'pendingProductCount'>;

async function Warehouses({ result }: { result: Promise<Warehouse[] | null> }) {
  const rows = await result;
  return (
    <section className={styles.panel}>
      <header className={styles.panelHead}>
        <h2>授权海外仓{rows && `（${rows.length}）`}</h2><span>实物数</span>
      </header>
      {!rows ? <p role="alert">库存读取失败 <a href="/dashboard">重试</a></p>
        : !rows.length ? <p className={styles.riskEmpty}>暂无授权仓库</p>
        : rows.map(row => (
          <Link key={row.warehouseId} className={styles.warehouse} prefetch={false}
            href={`/dashboard/inventory?source=overseas&view=warehouse&warehouse=${encodeURIComponent(row.warehouseId)}`}>
            <span>{marketLabel(row.market)} · {row.name}</span>
            <strong data-unknown={row.onHand === null}>{row.onHand === null ? '未提供' : formatHomeQuantity(row.onHand)}</strong>
            {(row.pendingProductCount > 0 || row.onHandUnknownRows > 0) && <small>部分待核</small>}
          </Link>
        ))}
    </section>
  );
}

export function BusinessOverviewPage({ data, domesticAlerts, warehouses }: {
  data: HomePageData;
  domesticAlerts?: ReactNode;
  warehouses?: Promise<Warehouse[] | null> | null;
}) {
  const { aggregate } = data;
  const showAmounts = data.amountsVisible && !data.costReadFailed;
  const amountStateText = data.costReadFailed ? '进货价读取失败' : '无金额权限';

  return (
    <div className={styles.page} data-testid="business-overview-page">
      <WorkspaceHeaderContent>
        <div className={styles.context}>
          <div className={styles.sources}>
            <span>海外同步 {formatTimestamp(aggregate.times.overseas).slice(5) || '未提供'}</span>
            <span>飞书物流 {formatTimestamp(aggregate.times.transit).slice(5) || '未提供'}</span>
            <span>聚水潭快照 {data.domesticFileDate ?? '未提供'}</span>
          </div>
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
            <Link className={styles.headAction} href={productSummaryHref}>
              商品汇总 <ArrowRight size={15} aria-hidden />
            </Link>
            <Link className={styles.primary} href="/dashboard/inventory?source=domestic" prefetch={false}>导入库存表</Link>
        </div>
      </WorkspaceHeaderContent>

      <section className={styles.stages} aria-label="国内、在途与海外库存" data-testid="home-data-times">
        <StageCard
          kind="domestic"
          stage={aggregate.stages.domestic}
          date={data.domesticFileDate ?? '国内快照未读取'}
          dateTime={data.domesticFileDate}
          available={data.domesticAvailable}
          showAmounts={showAmounts}
          costReadFailed={data.costReadFailed}
          warning={data.domesticReason}
          zeroAvailableCount={data.domesticMonitor?.available ? data.domesticMonitor.rows.length : undefined}
        />
        <StageCard
          kind="transit"
          tickets={data.transitTicketCount}
          stage={aggregate.stages.transit}
          date={formatTimestamp(aggregate.times.transit).slice(5) || '未提供'}
          dateTime={aggregate.times.transit}
          available={data.transitAvailable}
          showAmounts={showAmounts}
          costReadFailed={data.costReadFailed}
          warning={data.transitError}
        />
        <StageCard
          kind="overseas"
          stage={aggregate.stages.overseas}
          date={formatTimestamp(aggregate.times.overseas).slice(5) || '未提供'}
          dateTime={aggregate.times.overseas}
          available={aggregate.stages.overseas.quantity !== null}
          showAmounts={showAmounts}
          costReadFailed={data.costReadFailed}
        />
      </section>

      <div className={styles.left}>
        {data.details && (
          <Suspense fallback={<OverviewSectionLoading title="待处理" />}>
            <OverviewPendingSection pending={data.details.pending} missingCostProducts={aggregate.valuation.missingCostProducts} />
          </Suspense>
        )}
        {warehouses && <Suspense fallback={<OverviewSectionLoading title="授权海外仓" />}><Warehouses result={warehouses} /></Suspense>}
      </div>
      <div className={styles.center}>
        {data.details && (
          <HomeRiskPanel domestic={data.domesticMonitor}>
            <Suspense fallback={<LoadingRows />}>
              <OverviewRisksSection products={aggregate.products} risks={data.details.risks} valuationAvailable={showAmounts} />
            </Suspense>
          </HomeRiskPanel>
        )}
      </div>
      <div className={styles.right}>
        <HomeMarketDistribution markets={aggregate.markets} showAmounts={showAmounts} />
        {domesticAlerts}
      </div>
    </div>
  );
}

function OverviewSectionLoading({ title }: { title: string }) {
  return (
    <section className={styles.panel} aria-label={title} aria-busy="true">
      <header className={styles.panelHead}><h2>{title}</h2></header>
      <LoadingRows />
    </section>
  );
}

async function OverviewRisksSection({ risks, valuationAvailable, products }: {
  products: HomePageData['aggregate']['products'];
  risks: Promise<OverviewRisks | null>;
  valuationAvailable: boolean;
}) {
  const rows = await risks;
  const byId = new Map(products.map(product => [product.itemId, product]));
  const productLabels = Object.fromEntries([...(rows?.shortage ?? []), ...(rows?.excess ?? [])]
    .map(row => {
      const product = byId.get(row.itemId);
      return [row.itemId, { code: product?.iceCode, pending: product?.pendingTotal }];
    }));
  return <HomeInventoryRisks productLabels={productLabels} risks={rows} valuationAvailable={valuationAvailable} />;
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
        <details open className={interactions.pendingDisclosure}>
          <summary className={interactions.pendingToggle}>
            <span className={interactions.pendingTitle}>待处理</span>
            <span className={interactions.pendingToggleMeta}>
              {formatHomeQuantity(items.length)} 项
              <span className={interactions.pendingExpand}>展开</span>
              <span className={interactions.pendingCollapse}>收起</span>
              <ChevronDown size={17} aria-hidden="true" />
            </span>
          </summary>
          <ul className={`${pendingStyles.groupItems} ${styles.pending}`} data-testid="home-pending-list">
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
