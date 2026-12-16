import { LoadingRows } from '@/ui/ice-v4/data-surface';
import Link from 'next/link';
import { Suspense, type ReactNode } from 'react';
import { ArrowRight, RefreshCw, Table2 } from 'lucide-react';
import { PageHeading } from '@/ui/ice-v4/data-surface';
import shared from '@/ui/ice-v4/data-surface.module.css';
import styles from './sync-view.module.css';
import { StatusPill } from './display';
import { SyncControls } from './sync-controls';
import {
  buildSyncUrl,
  formatQuantity,
  formatTimestamp,
  pendingBlocksWrites,
  selectedScopeWarehouseIds,
  type SyncQueryState,
  type Tone,
} from '../model';
import type {
  InventoryDomesticSnapshotDto,
  InventoryOverviewDto,
  InventoryWarehouseReadStateV2Dto,
} from '../types';
import type { LocalViewerIdentity } from '../client-pending';

/**
 * /dashboard/sync 页面主体（四张来源卡）：
 * 海外库存 / 国内库存 / 物流在途 / 商品库更新，桌面 2×2、窄屏一列。
 * 首页只保留来源状态与既有业务操作；商品库更新的差异、待人工确认与采用记录收进同一弹窗。
 * 写动作仍由客户端组件完成，统一走 pending 登记 → 原动作 → 结果未知核对流程。
 */

/** 最近成功批次时间：取逐仓最后完整成功批次时间（lastSuccessAt）的最新一条；没有成功批次返回 null。 */
function latestBatchSuccessAt(states: InventoryWarehouseReadStateV2Dto[] | null): string | null {
  let latest: string | null = null;
  let latestTime = Number.NEGATIVE_INFINITY;
  for (const state of states ?? []) {
    if (!state.lastSuccessAt) continue;
    const time = Date.parse(state.lastSuccessAt);
    if (!Number.isFinite(time)) continue;
    if (time > latestTime) {
      latest = state.lastSuccessAt;
      latestTime = time;
    }
  }
  return latest;
}

export function SyncView({
  overview,
  query,
  warehouseRead,
  domesticRead,
  loginEnabled,
  viewer,
  shipmentCard,
  productLibraryCard,
  priceCard,
}: {
  overview: InventoryOverviewDto;
  query: SyncQueryState;
  warehouseRead: Promise<InventoryWarehouseReadStateV2Dto[] | null>;
  domesticRead: Promise<InventoryDomesticSnapshotDto | null>;
  loginEnabled?: boolean;
  /** 服务端会话身份（页面传入）：本地保留原请求的归属判断与本地记录绑定；客户端不自行生成。 */
  viewer: LocalViewerIdentity | null;
  /** 物流在途来源卡（读取状态统一在本页，与其它来源同网格）。 */
  shipmentCard?: ReactNode;
  /** 商品库更新卡（真实差异 + 待人工确认 + 采用记录收进弹窗）。 */
  productLibraryCard?: ReactNode;
  /** 飞书成本价格 + 产品图片读取卡。 */
  priceCard?: ReactNode;
}) {
  const selectedIds = selectedScopeWarehouseIds(overview);
  const pending = overview.pendingAction;
  const pendingLocked = pendingBlocksWrites(pending);

  return (
    <div data-ledger="" className={styles.page} data-testid="sync-page">
      <PageHeading
        title="数据同步"
        actions={
          <a
            className={`${shared.button} ${shared.buttonIcon}`}
            href={buildSyncUrl(query)}
            aria-label="刷新状态"
            title="刷新状态"
            data-testid="sync-refresh-status"
          >
            <RefreshCw size={16} strokeWidth={1.8} aria-hidden />
          </a>
        }
      />

      <section data-testid="sync-status-overview" aria-label="数据来源同步状态">
        <SyncControls
          overview={overview}
          loginEnabled={loginEnabled}
          selectedWarehouseIds={selectedIds}
          pendingLocked={pendingLocked}
          viewer={viewer}
          lastSuccess={
            <Suspense fallback={overview.scopeLastAllSuccessAt ? formatTimestamp(overview.scopeLastAllSuccessAt) : '读取中…'}>
              <LastWarehouseSuccess read={warehouseRead} allSuccessAt={overview.scopeLastAllSuccessAt} />
            </Suspense>
          }
          domesticCard={
            <Suspense key="domestic" fallback={<SyncCardLoading title="国内库存" className={styles.cardDomestic} />}>
              <DomesticSyncCard read={domesticRead} />
            </Suspense>
          }
          shipmentCard={shipmentCard ?? null}
          productLibraryCard={productLibraryCard ?? null}
          priceCard={priceCard ?? null}
        />
      </section>
    </div>
  );
}

async function LastWarehouseSuccess({
  read,
  allSuccessAt,
}: {
  read: Promise<InventoryWarehouseReadStateV2Dto[] | null>;
  allSuccessAt: string | null | undefined;
}) {
  const states = await read;
  const latest = latestBatchSuccessAt(states) ?? allSuccessAt;
  if (latest) return formatTimestamp(latest) || '时间未记录';
  return states === null ? '逐仓状态读取失败' : '尚无成功记录';
}

export function SyncCardLoading({ title, className }: { title: string; className?: string }) {
  return (
    <section className={`${styles.sourceCard} ${styles.sourceCardLoading} ${className ?? ''}`} aria-label={title} aria-busy="true">
      <header className={styles.cardHead}>
        <div className={styles.cardIdentity}><h2>{title}</h2></div>
        <StatusPill tone="blue">读取中</StatusPill>
      </header>
      <LoadingRows />
    </section>
  );
}

async function DomesticSyncCard({ read }: { read: Promise<InventoryDomesticSnapshotDto | null> }) {
  const domesticSnapshot = await read;

  const domesticAvailable = domesticSnapshot?.available === true;
  const domesticDates = domesticAvailable
    ? (domesticSnapshot?.fileDates ?? []).map((entry) => entry.fileDate).filter(Boolean).sort()
    : [];
  const domesticLatestFile = domesticDates.length > 0
    ? (domesticSnapshot?.fileDates ?? []).find((entry) => entry.fileDate === domesticDates[domesticDates.length - 1]) ?? null
    : null;
  const domesticStatus: { label: string; tone: Tone } = domesticAvailable
    ? { label: '快照可用', tone: 'green' }
    : { label: '未读取', tone: 'amber' };

  return (
    <section
      key="sync-domestic"
      className={`${styles.sourceCard} ${styles.cardDomestic}`}
      data-testid="sync-source-row-domestic"
      aria-label="国内库存"
    >
      <header className={styles.cardHead}>
        <span className={styles.cardIcon} aria-hidden>
          <Table2 size={18} strokeWidth={1.8} />
        </span>
        <div className={styles.cardIdentity}>
          <h2>国内库存</h2>
          <span className={styles.cardPurpose}>聚水潭 · 表格导入</span>
        </div>
        <div className={styles.cardStatus} data-testid="sync-source-domestic-status">
          <StatusPill tone={domesticStatus.tone}>{domesticStatus.label}</StatusPill>
        </div>
      </header>
      <dl className={styles.cardFacts}>
        <div data-testid="sync-source-domestic-last-success">
          <dt>最近成功</dt>
          <dd>
            {domesticSnapshot?.importedAt ? formatTimestamp(domesticSnapshot.importedAt) : '暂无记录'}
            {domesticAvailable && domesticLatestFile ? (
              <small className={styles.factSub}>
                原文件 {domesticLatestFile.fileDate} · {formatQuantity(domesticSnapshot?.recordCount ?? 0)} 条
              </small>
            ) : null}
          </dd>
        </div>
        <div data-testid="sync-source-domestic-next-plan">
          <dt>下次同步</dt>
          <dd>手动导入</dd>
        </div>
      </dl>
      <div className={styles.cardActions}>
        <Link className={styles.secondaryButton} href="/dashboard/inventory?source=domestic" data-testid="sync-source-domestic-link">
          <ArrowRight size={14} aria-hidden />
          查看库存明细
        </Link>
      </div>
    </section>
  );
}
