'use client';

import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, CheckCircle2, X } from 'lucide-react';
import { actionButtonClassName } from '@/ui/ice-v4/action-link';
import { PendingGroup, PendingItem } from '@/ui/ice-v4/pending-entry';
import pendingStyles from '@/ui/ice-v4/pending-entry.module.css';
import { useDialogFocusTrap } from '@/features/catalog/components/use-dialog-focus-trap';
import { lockPageScroll } from '@/ui/ice-v4/scroll-lock';
import styles from './shipment.module.css';
import { GROUPING_DECISION_LABELS, groupingOverrideTitle, groupingReviewSummary } from '../grouping-review-summary';
import { shipmentStatusLabel } from '../model';
import type {
  ShipmentDuplicateReviewDto,
  ShipmentGroupingActiveOverrideDto,
  ShipmentGroupingDecision,
  ShipmentGroupingReviewDto,
  ShipmentGroupingReviewTicketSide,
  ShipmentGroupingReviewsDto,
} from '../types';

function kindText(kind: 'split' | 'merge'): string {
  return kind === 'split' ? '货票拆分待确认' : '货票合并待确认';
}

/**
 * 生效中人工决定的来源识别（第十四轮）：市场 + 票号（采购单号→首张运单号→票键）+ 运单号原文。
 * 没有任何单号时写「无单号·市场」（未提供市场写「无单号」），不显示空或 UUID。
 */
function overrideTicketText(override: ShipmentGroupingActiveOverrideDto): string {
  const market = (override.market ?? '').trim();
  const ticketNo = (override.ticketNo ?? '').trim();
  const waybills = (override.waybillsText ?? '').trim();
  const marketText = market || '未提供市场';
  const ticketText = ticketNo || (market ? `无单号·${market}` : '无单号');
  const waybillPart = waybills ? ` · 运单 ${waybills}` : '';
  return `${marketText} · ${ticketText}${waybillPart}`;
}

function TicketCard({ side }: { side: ShipmentGroupingReviewTicketSide }) {
  return (
    <div className={styles.reviewTicket} data-testid="shipment-review-ticket" data-ticket-key={side.ticketKey}>
      <div className={styles.reviewTicketHead}>
        <strong>{side.ticketNo || '无单号'}</strong>
        <span>{side.market ?? '未提供'}</span>
      </div>
      {side.waybillsText || side.purchaseOrder ? (
        <p className={styles.reviewTicketMeta}>
          {[side.purchaseOrder ? `采购单 ${side.purchaseOrder}` : null,
            side.waybillsText ? `运单 ${side.waybillsText}` : null].filter(Boolean).join(' · ')}
        </p>
      ) : null}
      <ul className={styles.reviewItems}>
        {side.items.map((item) => (
          <li key={`${side.ticketKey}-${item.productNameNorm}-${item.shippedQuantity}`}>
            <span>{item.productNameRaw}</span>
            <span>{item.shippedQuantity.toLocaleString('zh-CN')}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function DuplicateReviewItem({
  review,
  active,
  expanded,
  busy,
  disabled,
  onToggle,
  onDecision,
}: {
  review: ShipmentDuplicateReviewDto;
  active: boolean;
  expanded: boolean;
  busy: boolean;
  disabled: boolean;
  onToggle: () => void;
  onDecision: () => void;
}) {
  const purchaseOrder = review.tickets[0]?.purchaseOrder;
  const numberLabel = purchaseOrder ? '采购单号' : '运单号';
  return (
    <PendingItem
      rowProps={{
        'data-testid': active ? 'shipment-duplicate-decision' : 'shipment-duplicate-review',
        'data-review-id': review.id,
      }}
      title={active ? '重复单号自动合票' : '重复单号待确认'}
      detail={`${review.market ?? '市场未提供'} · ${numberLabel} ${review.ticketNo} · ${review.tickets.length} 段记录`}
      action={(
        <button type="button" className={actionButtonClassName} aria-expanded={expanded} onClick={onToggle}>
          {expanded ? '收起' : active ? '查看合票范围' : '对照货票'}
        </button>
      )}
    >
      {expanded ? (
        <div className={styles.reviewComparison}>
          <div className={styles.reviewGrid}>
            {review.tickets.map((ticket) => (
              <div className={styles.reviewSide} key={ticket.sourceRowStart}>
                <h3>飞书第 {ticket.sourceRowStart}{ticket.sourceRowEnd > ticket.sourceRowStart ? `–${ticket.sourceRowEnd}` : ''} 行</h3>
                <div className={styles.reviewTicket} data-testid="shipment-duplicate-segment">
                  <div className={styles.reviewTicketHead}>
                    <strong>{review.market ?? '市场未提供'}</strong>
                    <span>{shipmentStatusLabel(ticket.statusClass)}</span>
                  </div>
                  {ticket.purchaseOrder ? <p className={styles.reviewTicketMeta}>采购单号 {ticket.purchaseOrder}</p> : null}
                  <p className={`${styles.reviewTicketMeta} ${styles.reviewSourceText}`}>
                    运单号 {ticket.waybillsText ?? '未填写'}
                  </p>
                  {ticket.transportText ? (
                    <p className={`${styles.reviewTicketMeta} ${styles.reviewSourceText}`}>运输进度 {ticket.transportText}</p>
                  ) : null}
                  {ticket.arrivalText ? (
                    <p className={`${styles.reviewTicketMeta} ${styles.reviewSourceText}`}>到货说明 {ticket.arrivalText}</p>
                  ) : null}
                  <ul className={styles.reviewItems} aria-label="商品及发货数量">
                    {ticket.items.map((item) => (
                      <li key={item.sourceRow}>
                        <span>{item.productNameRaw}</span>
                        <span>{item.shippedQuantity.toLocaleString('zh-CN')}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            ))}
          </div>
          <div className={styles.reviewActions}>
            <button
              type="button"
              className={actionButtonClassName}
              onClick={onDecision}
              disabled={disabled}
              data-testid={active ? 'shipment-duplicate-revoke' : 'shipment-duplicate-confirm'}
            >
              {busy ? '正在重新同步' : active ? '撤销自动合票' : '确认为同一票，以后自动合并'}
            </button>
          </div>
        </div>
      ) : null}
    </PendingItem>
  );
}

export function ShipmentGroupingReviewDialog({
  reviews,
  error,
  pending,
  pendingCount,
  overrides,
  localReviewIds,
  savedIds,
  busyId,
  refreshing,
  notice,
  actionError,
  decide,
  restore,
  decideDuplicate,
  expandedReviewId,
  setExpandedReviewId,
  opener,
  close,
}: {
  reviews: ShipmentGroupingReviewsDto | null;
  error: string | null;
  pending: ShipmentGroupingReviewDto[];
  pendingCount: number;
  overrides: ShipmentGroupingActiveOverrideDto[];
  localReviewIds: Set<string>;
  savedIds: string[];
  busyId: string;
  refreshing: boolean;
  notice: { text: string; tone: 'ok' | 'warn' } | null;
  actionError: string;
  decide: (review: ShipmentGroupingReviewDto, decision: ShipmentGroupingDecision) => Promise<void>;
  restore: (reviewId: string) => Promise<void>;
  decideDuplicate: (reviewId: string, approved: boolean) => Promise<void>;
  expandedReviewId: string;
  setExpandedReviewId: (id: string) => void;
  opener: { element: HTMLElement | null; top: number } | null;
  close: () => void;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const duplicatePending = reviews?.duplicateReviews?.pending ?? [];
  const duplicateActive = reviews?.duplicateReviews?.active ?? [];

  useDialogFocusTrap(true, '#shipment-review-dialog');
  useEffect(() => {
    closeRef.current?.focus();
    const releaseScrollLock = lockPageScroll();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      close();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      releaseScrollLock();
      requestAnimationFrame(() => {
        if (opener) {
          window.scrollTo({ top: opener.top, left: window.scrollX, behavior: 'auto' });
          opener.element?.focus({ preventScroll: true });
        }
      });
    };
  }, [opener, close]);

  return createPortal(
    <div
      className={pendingStyles.backdrop}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
      data-testid="shipment-review-backdrop"
    >
      <section
        id="shipment-review-dialog"
        data-ice-write="" className={`${pendingStyles.dialog} ${styles.reviewModal}${pendingCount > 0 ? ` ${styles.reviewModalWithPending}` : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="shipment-review-modal-title"
        data-testid="shipment-review-modal"
      >
        <header className={pendingStyles.dialogHead}>
          <div>
            <h2 id="shipment-review-modal-title" className={pendingStyles.dialogTitle}>物流在途待处理</h2>
            {reviews && !error ? (
              <p className={pendingStyles.dialogSub} data-testid="shipment-review-subtitle">
                {pendingCount} 项待处理
              </p>
            ) : null}
          </div>
          <button
            type="button"
            ref={closeRef}
            className={pendingStyles.dialogClose}
            onClick={close}
            aria-label="关闭复核"
            data-testid="shipment-review-close"
          >
            <X size={18} aria-hidden />
          </button>
        </header>

        <div className={`${pendingStyles.dialogBody} ${styles.reviewModalBody}`}>
          {notice ? (
            <p
              className={styles.reviewNotice}
              data-tone={notice.tone}
              role="status"
              data-testid="shipment-review-notice"
            >
              {notice.tone === 'ok' ? <CheckCircle2 size={15} aria-hidden /> : <AlertTriangle size={15} aria-hidden />}
              <span>{notice.text}</span>
            </p>
          ) : null}

          {actionError ? (
            <p className={styles.inlineError} role="alert" data-testid="shipment-review-action-error">
              {actionError}
            </p>
          ) : null}

          {error ? (
            <p className={styles.inlineError} role="alert" data-testid="shipment-review-error">
              待复核读取失败：{error}
            </p>
          ) : !reviews ? (
            <p className={styles.detailEmpty}>读取中</p>
          ) : (
            <>
              {pendingCount === 0 ? (
                <p className={pendingStyles.emptyText} data-testid="shipment-review-empty">暂无待处理事项</p>
              ) : (
                <ul className={pendingStyles.groupItems}>
                  {duplicatePending.map((review) => (
                    <DuplicateReviewItem
                      key={review.id}
                      review={review}
                      active={false}
                      expanded={expandedReviewId === review.id}
                      busy={busyId === review.id}
                      disabled={Boolean(busyId) || refreshing}
                      onToggle={() => setExpandedReviewId(expandedReviewId === review.id ? '' : review.id)}
                      onDecision={() => void decideDuplicate(review.id, true)}
                    />
                  ))}
                  {pending.map((review) => {
                    const summary = groupingReviewSummary(review);
                    const expanded = expandedReviewId === review.id;
                    const decisions: ShipmentGroupingDecision[] = review.kind === 'split'
                      ? ['keep_one', 'split_confirmed']
                      : ['merge_confirmed', 'keep_separate'];
                    return (
                      <PendingItem
                        key={review.id}
                        rowProps={{
                          'data-testid': 'shipment-review-card',
                          'data-review-id': review.id,
                          'data-kind': review.kind,
                        }}
                        title={kindText(review.kind)}
                        detail={<span data-testid="shipment-review-summary">{summary.text}</span>}
                        action={(
                          <button
                            type="button"
                            className={actionButtonClassName}
                            aria-expanded={expanded}
                            onClick={() => setExpandedReviewId(expanded ? '' : review.id)}
                          >
                            {expanded ? '收起' : '对照货票'}
                          </button>
                        )}
                      >
                        {expanded ? (
                          <div className={styles.reviewComparison}>
                            {review.createdAt ? (
                              <p className={styles.reviewComparisonTime}>发现时间 {review.createdAt.slice(0, 16).replace('T', ' ')}</p>
                            ) : null}
                            <div className={styles.reviewGrid}>
                              <div className={styles.reviewSide} data-testid="shipment-review-previous">
                                <h3>上次（{summary.previousCount} 票）</h3>
                                {review.evidence.previous.tickets.map((ticket) => (
                                  <TicketCard key={ticket.ticketKey} side={ticket} />
                                ))}
                              </div>
                              <div className={styles.reviewSide} data-testid="shipment-review-current">
                                <h3>本次（{summary.currentCount} 票）</h3>
                                {review.evidence.current.tickets.map((ticket) => (
                                  <TicketCard key={ticket.ticketKey} side={ticket} />
                                ))}
                              </div>
                            </div>
                            <div className={styles.reviewActions}>
                              {decisions.map((decision) => (
                                <button
                                  key={decision}
                                  type="button"
                                  className={actionButtonClassName}
                                  onClick={() => void decide(review, decision)}
                                  disabled={busyId === review.id || savedIds.includes(review.id)}
                                  data-testid={`shipment-review-decide-${decision}`}
                                >
                                  {GROUPING_DECISION_LABELS[decision]}
                                </button>
                              ))}
                            </div>
                          </div>
                        ) : null}
                      </PendingItem>
                    );
                  })}
                </ul>
              )}

              {overrides.length > 0 || duplicateActive.length > 0 ? (
                <div className={styles.reviewOverrides} data-testid="shipment-review-overrides">
                  <PendingGroup title="已有人工决定">
                    {duplicateActive.map((review) => (
                      <DuplicateReviewItem
                        key={review.id}
                        review={review}
                        active
                        expanded={expandedReviewId === review.id}
                        busy={busyId === review.id}
                        disabled={Boolean(busyId) || refreshing}
                        onToggle={() => setExpandedReviewId(expandedReviewId === review.id ? '' : review.id)}
                        onDecision={() => void decideDuplicate(review.id, false)}
                      />
                    ))}
                    {overrides.map((override) => {
                      const isLocal = localReviewIds.has(override.reviewId) && !(reviews?.activeOverrides ?? [])
                        .some((server) => server.reviewId === override.reviewId);
                      return (
                        <PendingItem
                          key={override.id}
                          rowProps={{
                            'data-testid': 'shipment-review-override',
                            'data-review-id': override.reviewId,
                            'data-decision': override.decision ?? '',
                            'data-source': isLocal ? 'local' : 'server',
                            'data-market': override.market ?? '',
                            'data-ticket-no': override.ticketNo ?? '',
                            'data-waybills': override.waybillsText ?? '',
                          }}
                          title={groupingOverrideTitle(override)}
                          detail={<span className={styles.reviewOverrideMeta} data-testid="shipment-review-override-ticket">{overrideTicketText(override)}</span>}
                          meta={override.createdAt?.slice(0, 16).replace('T', ' ')}
                          action={(
                            <button
                              type="button"
                              className={actionButtonClassName}
                              onClick={() => void restore(override.reviewId)}
                              disabled={busyId === override.reviewId}
                              data-testid="shipment-review-restore"
                            >
                              {busyId === override.reviewId ? '恢复中' : '恢复按飞书判断'}
                            </button>
                          )}
                        />
                      );
                    })}
                  </PendingGroup>
                </div>
              ) : null}
            </>
          )}
        </div>
      </section>
    </div>,
    document.body,
  );
}
