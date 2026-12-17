'use client';

import dynamic from 'next/dynamic';

import { useCallback, useContext, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { ActionLink } from '@/ui/ice-v4/action-link';
import { PageHeading } from '@/ui/ice-v4/data-surface';
import { PendingEntry } from '@/ui/ice-v4/pending-entry';
import { useTableControls } from '@/ui/ice-v4/table-tools';
import { verifyWorkspaceReadScope, WorkspaceReadRegistry } from '@/ui/ice-v4/workspace-read-view';
import styles from './shipment.module.css';
import {
  SHIPMENT_MARKET_ALL,
  buildShipmentListHref,
  parseShipmentSearchParams,
  shipmentLiveStamp,
  shipmentReadFailureText,
  type ShipmentQueryState,
} from '../model';
import type {
  ShipmentAssociationSuggestionDto,
  ShipmentDetailDto,
  ShipmentGroupingReviewsDto,
  ShipmentListDto,
  ShipmentMarketSummaryDto,
  ShipmentSourceStatusDto,
  ShipmentValueMarketDetailDto,
  ShipmentValueOverviewDto,
} from '../types';
import { ShipmentFilterBar } from './shipment-filter-bar';
import { ShipmentGroupingReviewEntry } from './shipment-grouping-review';
import { ShipmentLiveRefresh } from './shipment-live-refresh';
import { invalidateShipmentViews } from './shipment-read-views';
import { ShipmentPagination } from './shipment-pagination';
import { ShipmentValueView } from './shipment-value-view';
import { SHIPMENT_TABLE_STORAGE_KEY, ShipmentTable, shipmentTableColumns } from './shipment-table';

const ShipmentDetailDrawer = dynamic(
  () => import('./shipment-detail-drawer').then((mod) => mod.ShipmentDetailDrawer),
);

const TICKET_REUSE_MS = 30_000;
const MAX_RECENT_TICKETS = 12;
type TicketOutcome = { detail: ShipmentDetailDto | null; error: string | null };
type TicketViewData = ShipmentListDto | ShipmentValueOverviewDto;
type TicketSelection = { viewData: TicketViewData | null; ticket: string; outcome: TicketOutcome | null };
type RecentTicket = { detail: ShipmentDetailDto; expiresAt: number };
// 重新读取当前列表或汇总后换一份缓存。侧栏回访可继续使用原授权视图中的结果。
const recentTickets = new WeakMap<TicketViewData, Map<string, RecentTicket>>();

function recentTicket(viewData: TicketViewData | null, ticket: string): TicketOutcome | null {
  const saved = viewData ? recentTickets.get(viewData)?.get(ticket) : null;
  return saved && saved.expiresAt > Date.now() ? { detail: saved.detail, error: null } : null;
}

function rememberTicket(viewData: TicketViewData | null, detail: ShipmentDetailDto) {
  if (!viewData) return;
  const entries = recentTickets.get(viewData) ?? new Map<string, RecentTicket>();
  const id = detail.shipment.shipmentId;
  entries.delete(id);
  entries.set(id, { detail, expiresAt: Date.now() + TICKET_REUSE_MS });
  const oldest = entries.keys().next().value;
  if (entries.size > MAX_RECENT_TICKETS && oldest) entries.delete(oldest);
  recentTickets.set(viewData, entries);
}

/**
 * /dashboard/in-transit 客户端壳：
 * - 两个主视图「货票列表｜货值汇总」共用市场筛选，默认货票列表；
 * - 列表视图整块主区域只放货票列表；货值汇总单独占主区域（不叠两张滚动表）；
 * - 读取状态统一在「数据同步」：本页读取失败仍展示旧数据时只留一行提示与「查看同步」；
 * - 拆票/合票复核数量可点开，面板并排显示上次/本次分组；
 * - 详情抽屉由 URL 还原，关闭后回到原筛选、视图与页码。
 */
export function InTransitView({
  query,
  list,
  sourceStatus,
  isAdmin,
  canEdit = isAdmin,
  canViewShipmentValue = false,
  detail,
  detailError,
  marketSummary,
  valueOverview,
  valueDetails,
  valueError,
  associationSuggestions,
  groupingReviews,
  groupingReviewsError,
}: {
  query: ShipmentQueryState;
  list: ShipmentListDto | null;
  sourceStatus: ShipmentSourceStatusDto | null;
  /** 管理员：完整视图；成员：只读列表 + 授权票详情（045）。 */
  isAdmin: boolean;
  canEdit?: boolean;
  /** 成员是否被授予「查看在途货值」（010 角色权限）；管理员恒为真。 */
  canViewShipmentValue?: boolean;
  detail: ShipmentDetailDto | null;
  detailError: string | null;
  /** 选中单个市场时的完整汇总（含逐商品明细）；全部市场时为 null。 */
  marketSummary: ShipmentMarketSummaryDto | null;
  valueOverview: ShipmentValueOverviewDto | null;
  /** 各市场的就地展开数据（商品构成 + 未计入明细）。 */
  valueDetails: ShipmentValueMarketDetailDto[] | null;
  /** 货值汇总读取失败原因（一个读取链，失败即整块降级，不伪造 0）。 */
  valueError: string | null;
  /** 未关联明细 itemId → 同市场同品名可选商品建议。 */
  associationSuggestions: Record<string, ShipmentAssociationSuggestionDto[]> | null;
  groupingReviews: ShipmentGroupingReviewsDto | null;
  groupingReviewsError: string | null;
}) {
  const readScope = useContext(WorkspaceReadRegistry)?.scope;
  const params = useSearchParams();
  const { ticket, item: focusItem } = parseShipmentSearchParams(params);
  const columns = shipmentTableColumns();
  const controls = useTableControls({ storageKey: SHIPMENT_TABLE_STORAGE_KEY, columns });
  const lastTriggerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const restoreRef = useRef<{ tableTop: number; windowY: number } | null>(null);
  const viewData = list ?? valueOverview;
  const [selection, setSelection] = useState<TicketSelection>(() => ({
    viewData,
    ticket,
    outcome: ticket && ticket === query.ticket
      ? { detail, error: detailError }
      : isAdmin ? recentTicket(viewData, ticket) : null,
  }));
  if (selection.viewData !== viewData || selection.ticket !== ticket) {
    setSelection({
      viewData,
      ticket,
      outcome: ticket && selection.viewData !== viewData && ticket === query.ticket
        ? { detail, error: detailError }
        : isAdmin ? recentTicket(viewData, ticket) : null,
    });
  }

  useEffect(() => {
    if (detail) rememberTicket(viewData, detail);
  }, [viewData, detail]);

  useEffect(() => {
    if (!ticket || selection.outcome) return;
    const request = new AbortController();
    async function load() {
      const saved = !isAdmin && readScope ? recentTicket(viewData, ticket) : null;
      if (saved && readScope && await verifyWorkspaceReadScope(readScope, request.signal)) {
        if (!request.signal.aborted) setSelection({ viewData, ticket, outcome: saved });
        return;
      }
      if (request.signal.aborted) return;
      try {
        const response = await fetch(`/api/shipments/in-transit/ticket?ticket=${encodeURIComponent(ticket)}`, {
          signal: request.signal,
        });
        const result: { detail?: ShipmentDetailDto | null; error?: string } = await response.json();
        if (request.signal.aborted) return;
        const nextDetail = response.ok ? result.detail ?? null : null;
        if (nextDetail) rememberTicket(viewData, nextDetail);
        setSelection({ viewData, ticket, outcome: {
          detail: nextDetail,
          error: response.ok ? null : result.error ?? '货票读取失败',
        } });
      } catch {
        if (!request.signal.aborted) {
          setSelection({ viewData, ticket, outcome: { detail: null, error: '网络或传输异常' } });
        }
      }
    }
    void load();
    return () => request.abort();
  }, [viewData, ticket, selection.outcome, isAdmin, readScope]);

  /** 关闭详情后把列表滚动位置放回打开前（焦点回焦会让原按钮滚进视野）。 */
  const restoreScroll = useCallback(() => {
    const saved = restoreRef.current;
    if (!saved) return;
    const table = document.querySelector<HTMLElement>('[data-testid="shipment-table-scroll"]');
    if (table) table.scrollTop = saved.tableTop;
    window.scrollTo(0, saved.windowY);
  }, []);

  const openTicket = useCallback((shipmentId: string, trigger: HTMLElement | null, itemId?: string) => {
    // 列表与货值汇总都要恢复：窗口滚动位置两边都记；表格内部滚动只有列表视图有。
    const table = document.querySelector<HTMLElement>('[data-testid="shipment-table-scroll"]');
    restoreRef.current = { tableTop: table?.scrollTop ?? 0, windowY: window.scrollY };
    lastTriggerRef.current = trigger ?? null;
    const href = new URL(window.location.href);
    const wasOpenedHere = window.history.state?.iceShipmentDetail === true;
    href.searchParams.set('ticket', shipmentId);
    if (itemId) href.searchParams.set('item', itemId);
    else href.searchParams.delete('item');
    if (wasOpenedHere) window.history.replaceState({ iceShipmentDetail: true }, '', href);
    else window.history.pushState({ iceShipmentDetail: true }, '', href);
  }, []);

  const closeTicket = useCallback(() => {
    const trigger = lastTriggerRef.current;
    lastTriggerRef.current = null;
    if (window.history.state?.iceShipmentDetail === true) {
      window.history.back();
    } else {
      const href = new URL(window.location.href);
      href.searchParams.delete('ticket');
      href.searchParams.delete('item');
      window.history.replaceState(null, '', href);
    }
    if (trigger) {
      window.requestAnimationFrame(() => {
        trigger.focus({ preventScroll: true });
        restoreScroll();
      });
    } else {
      window.requestAnimationFrame(restoreScroll);
    }
  }, [restoreScroll]);

  // 浏览器后退关掉抽屉：同样把滚动位置放回打开前。
  useEffect(() => {
    if (ticket) {
      wasOpenRef.current = true;
      return;
    }
    if (!wasOpenRef.current) return;
    wasOpenRef.current = false;
    const frame = window.requestAnimationFrame(restoreScroll);
    return () => window.cancelAnimationFrame(frame);
  }, [ticket, restoreScroll]);

  const outcome = selection.outcome;
  const valueView = isAdmin && query.view === 'value';
  // 货值汇总与列表共用市场筛选；汇总的票数/明细数/市场下拉全部取自同一市场范围，
  // 不再沿用列表关键词过滤后的「共 1 票」（第十三轮）。
  const valueScope = valueView
    ? (query.market === SHIPMENT_MARKET_ALL ? valueOverview : marketSummary)
    : null;
  const valueMarkets = valueView && valueOverview
    ? valueOverview.markets.map((row) => ({
      market: row.unknownMarket ? null : row.market,
      count: row.ticketCount,
    }))
    : list?.markets ?? [];
  const compactCountText = valueView
    ? (valueScope
      ? `共 ${valueScope.ticketCount} 票 · ${valueScope.itemCount} 条明细`
      : '')
    : undefined;

  const viewHref = (view: 'list' | 'value') => buildShipmentListHref({
    ...query,
    view,
    review: false,
  });
  const valueTicket = ticket && !outcome && valueView
    ? marketSummary?.products.flatMap(({ items }) => items).find(({ shipmentId }) => shipmentId === ticket)
      ?? valueDetails?.flatMap(({ excludedItems }) => excludedItems).find(({ shipmentId }) => shipmentId === ticket)
    : null;
  const preview = ticket && !outcome && isAdmin
    ? list?.rows.find(({ shipmentId }) => shipmentId === ticket) ?? (valueTicket ? {
      market: valueTicket.market ?? null,
      purchaseOrder: valueTicket.purchaseOrder,
      waybillsText: valueTicket.waybillsText,
    } : null)
    : null;

  return (
    <div className={styles.page} data-ledger="" data-testid="in-transit-page">
      <div className={styles.pageHeadRow}>
        <PageHeading title="物流在途" />
        {isAdmin ? <ViewTabs view={valueView ? 'value' : 'list'} hrefFor={viewHref} /> : null}
      </div>

      {isAdmin ? <ShipmentLiveRefresh stamp={sourceStatus ? shipmentLiveStamp(sourceStatus) : ''} /> : null}

      {sourceStatus ? <ShipmentReadFailureNotice sourceStatus={sourceStatus} showSyncLink={isAdmin} /> : null}

      <ShipmentFilterBar
        query={query}
        markets={valueMarkets}
        counts={list?.counts ?? null}
        absentTickets={list?.absentTickets ?? 0}
        absentItems={list?.absentItems ?? 0}
        columns={columns}
        controls={controls}
        compact={valueView}
        compactCountText={compactCountText}
        allowAbsent={isAdmin}
        allowColumns={isAdmin}
        reviewEntry={canEdit ? (
          <ShipmentGroupingReviewEntry
            reviews={groupingReviews}
            error={groupingReviewsError}
            variant="custom"
            trigger={(openModal, pendingCount) => (
              <PendingEntry
                count={pendingCount}
                state={groupingReviews ? 'ok' : 'failed'}
                onOpen={openModal}
                testId="shipment-pending-open"
              />
            )}
          />
        ) : undefined}
      />

      {valueView ? (
        <div id="shipment-panel-value" role="tabpanel" aria-label="货值汇总">
          <ShipmentValueView
            query={query}
            overview={valueOverview}
            details={valueDetails}
            summary={marketSummary}
            suggestions={associationSuggestions}
            error={valueError}
            initialExcludedOpen={query.excludedOpen}
            onOpenTicket={(shipmentId, itemId) => openTicket(shipmentId, null, itemId)}
          />
        </div>
      ) : list ? (
        <div id="shipment-panel-list" role="tabpanel" aria-label="货票列表" className={styles.listPane}>
          <ShipmentTable
            query={query}
            page={list}
            columns={columns}
            controls={controls}
            readOnly={!canEdit}
            onOpen={openTicket}
            footer={<ShipmentPagination query={query} total={list.total} limit={list.limit} page={query.page} />}
          />
        </div>
      ) : null}

      {ticket ? (
        <ShipmentDetailDrawer
          key={ticket}
          detail={outcome?.detail ?? null}
          detailError={outcome?.error ?? null}
          loading={outcome === null}
          preview={preview}
          focusItemId={focusItem}
          readOnly={!canEdit}
          showValue={isAdmin || canViewShipmentValue}
          onRetry={() => setSelection({ viewData, ticket, outcome: null })}
          onChanged={() => {
            if (viewData) recentTickets.delete(viewData);
            invalidateShipmentViews();
          }}
          onClose={closeTicket}
        />
      ) : null}
    </div>
  );
}

/**
 * 主视图页签：选中态明确（aria-selected + 高亮样式），方向键/Home/End 可切换。
 * 仍用链接导航（保留可点击地址与前进后退），但按 WAI-ARIA tabs 语义标注。
 */
function ViewTabs({
  view,
  hrefFor,
}: {
  view: 'list' | 'value';
  hrefFor: (view: 'list' | 'value') => string;
}) {
  const router = useRouter();
  const listRef = useRef<HTMLAnchorElement | null>(null);
  const valueRef = useRef<HTMLAnchorElement | null>(null);
  const focusTab = (target: 'list' | 'value') => {
    window.requestAnimationFrame(() => {
      (target === 'list' ? listRef : valueRef).current?.focus();
    });
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = event.key === 'ArrowRight' || event.key === 'End'
      ? 'value'
      : event.key === 'ArrowLeft' || event.key === 'Home'
        ? 'list'
        : null;
    if (target === null) return;
    event.preventDefault();
    if (target === view) {
      focusTab(target);
      return;
    }
    router.push(hrefFor(target), { scroll: false });
    focusTab(target);
  };
  return (
    <div
      data-segments="" className={styles.viewTabs}
      role="tablist"
      aria-label="在途主视图"
      data-testid="shipment-view-tabs"
      onKeyDown={onKeyDown}
    >
      <Link
        ref={listRef}
        href={hrefFor('list')}
        role="tab"
        aria-selected={view === 'list'}
        aria-controls="shipment-panel-list"
        tabIndex={view === 'list' ? 0 : -1}
        className={view === 'list' ? styles.viewTabActive : styles.viewTab}
        data-active={view === 'list'}
        data-testid="shipment-view-list"
      >
        货票列表
      </Link>
      <Link
        ref={valueRef}
        href={hrefFor('value')}
        role="tab"
        aria-selected={view === 'value'}
        aria-controls="shipment-panel-value"
        tabIndex={view === 'value' ? 0 : -1}
        className={view === 'value' ? styles.viewTabActive : styles.viewTab}
        data-active={view === 'value'}
        data-testid="shipment-view-value"
      >
        货值汇总
      </Link>
    </div>
  );
}

/** 读取失败但仍展示旧数据：只留一行原因 + 当前数据时间（管理员另给「查看同步」入口）。 */
function ShipmentReadFailureNotice({
  sourceStatus,
  showSyncLink,
}: {
  sourceStatus: ShipmentListDto['sourceStatus'];
  showSyncLink: boolean;
}) {
  const text = shipmentReadFailureText(sourceStatus);
  if (!text) return null;
  return (
    <p className={styles.readFailureLine} role="status" data-testid="shipment-read-failure-line">
      <span>{text}</span>
      {showSyncLink ? <ActionLink href="/dashboard/sync#feishu-shipment">查看同步</ActionLink> : null}
    </p>
  );
}
