'use client';

import { useCallback, useEffect, useRef, useState, useTransition, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from 'next/navigation';
import { AlertTriangle, CheckCircle2, X } from 'lucide-react';
import { actionButtonClassName } from '@/ui/ice-v4/action-link';
import surface from '@/ui/ice-v4/data-surface.module.css';
import { PendingGroup, PendingItem } from '@/ui/ice-v4/pending-entry';
import pendingStyles from '@/ui/ice-v4/pending-entry.module.css';
import syncStyles from '@/features/inventory/components/sync-view.module.css';
import { useDialogFocusTrap } from '@/features/catalog/components/use-dialog-focus-trap';
import { lockPageScroll } from '@/ui/ice-v4/scroll-lock';
import styles from './shipment.module.css';
import { invalidateShipmentViews } from './shipment-read-views';
import {
  resolveShipmentGroupingReview,
  restoreShipmentGroupingJudgement,
  setShipmentDuplicateDecision,
} from '../server/actions';
import {
  GROUPING_DECISION_LABELS,
  buildLocalOverride,
  decisionSavedText,
  groupingOverrideTitle,
  groupingReviewSummary,
  mergeActiveOverrides,
} from '../grouping-review-summary';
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

/**
 * 「待复核」入口 + 复核弹窗（同步卡 / 物流在途页共用同一组件）。
 *
 * - count = 同步卡信息栏里的「N 项」；toolbar = 物流在途页工具栏按钮（兼容保留）；
 *   custom = 由调用方用 render prop 提供入口（例如统一「待处理」按钮），
 *   组件仍负责弹窗与数据，trigger 收到的 openModal 就是打开同一个整页居中弹窗。
 * - 弹窗相对整个浏览器视口居中，遮罩覆盖整页，标题与关闭按钮固定，正文独立滚动；
 * - 每条先用一句话说明市场、采购单/运单、上次/本次票数，下面并排显示两侧单号、商品、数量；
 * - 保存「仍然分开 / 仍是一票」（会写人工覆盖）后，立即在同一弹窗的「已有人工决定」区
 *   加入该行，可直接点「恢复按飞书判断」；保存/恢复后都刷新待复核数量与已有人工决定；
 * - 保存后说明实际采用的结论（不写死票数）；若决定已保存但货票分组更新失败，两个结果都写清楚；
 * - 关闭不写 URL，恢复打开前的滚动位置并把焦点还给入口。
 */
export function ShipmentGroupingReviewEntry({
  reviews,
  error,
  variant = 'toolbar',
  trigger,
}: {
  reviews: ShipmentGroupingReviewsDto | null;
  error: string | null;
  variant?: 'count' | 'toolbar' | 'custom';
  /** variant='custom' 时的入口渲染器：openModal 打开同一个复核弹窗，pendingCount 为待复核数。 */
  trigger?: (openModal: () => void, pendingCount: number) => ReactNode;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [expandedReviewId, setExpandedReviewId] = useState('');
  const [busyId, setBusyId] = useState('');
  const [refreshing, startRefresh] = useTransition();
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState<{ text: string; tone: 'ok' | 'warn' } | null>(null);
  const [savedIds, setSavedIds] = useState<string[]>([]);
  /** 本次会话刚保存、尚未随服务端 props 刷新回来的「已有人工决定」行。 */
  const [localOverrides, setLocalOverrides] = useState<ShipmentGroupingActiveOverrideDto[]>([]);
  /** 已「恢复按飞书判断」的 reviewId：立即隐藏对应行，不用等刷新。 */
  const [restoredIds, setRestoredIds] = useState<string[]>([]);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const scrollRef = useRef(0);
  const pending = (reviews?.pending ?? []).filter((review) => !savedIds.includes(review.id));
  const duplicatePending = reviews?.duplicateReviews?.pending ?? [];
  const duplicateActive = reviews?.duplicateReviews?.active ?? [];
  const pendingCount = pending.length + duplicatePending.length;
  // 服务端 props 的 activeOverrides 与本地新增行按 reviewId 去重；已恢复的立即隐藏。
  const overrides = mergeActiveOverrides(reviews?.activeOverrides ?? [], localOverrides, restoredIds);
  const localReviewIds = new Set(localOverrides.map((override) => override.reviewId));

  useDialogFocusTrap(open, '#shipment-review-dialog');

  const close = useCallback(() => {
    setOpen(false);
    setActionError('');
  }, []);

  useEffect(() => {
    if (!open) return;
    // 打开瞬间记录滚动位置与真正聚焦的入口（custom 入口拿不到 ref，用 activeElement 兜底）。
    scrollRef.current = window.scrollY;
    const triggerElement = triggerRef.current
      ?? (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null);
    closeRef.current?.focus();
    // 共享滚动锁：补滚动条宽度、支持与详情抽屉嵌套；释放时回到打开前位置。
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
      const top = scrollRef.current;
      requestAnimationFrame(() => {
        window.scrollTo({ top, left: window.scrollX, behavior: 'auto' });
        triggerElement?.focus({ preventScroll: true });
      });
    };
  }, [open, close]);

  function openModal() {
    setActionError('');
    setNotice(null);
    setExpandedReviewId('');
    setOpen(true);
  }

  /** 保存「仍然分开 / 仍是一票」后立即生成人工决定行；接受飞书原分组返回 null。 */
  function rememberOverride(review: ShipmentGroupingReviewDto, decision: ShipmentGroupingDecision) {
    const row = buildLocalOverride(review, decision, new Date());
    if (!row) return;
    setLocalOverrides((current) => [row, ...current.filter((override) => override.reviewId !== row.reviewId)]);
  }

  /** 恢复成功后：本地行立即移除，服务端行按 reviewId 立即隐藏。 */
  function forgetOverride(reviewId: string) {
    setLocalOverrides((current) => current.filter((override) => override.reviewId !== reviewId));
    setRestoredIds((current) => (current.includes(reviewId) ? current : [...current, reviewId]));
  }

  function refreshAfterDecision() {
    invalidateShipmentViews();
    router.refresh();
  }

  async function decide(review: ShipmentGroupingReviewDto, decision: ShipmentGroupingDecision) {
    if (busyId || savedIds.includes(review.id)) return;
    setBusyId(review.id);
    setActionError('');
    setNotice(null);
    try {
      const result = await resolveShipmentGroupingReview({ reviewId: review.id, decision });
      const actual = result.decision ?? decision;
      if (!result.ok) {
        if (result.errorCode === 'SHIPMENT_GROUPING_REINGEST_FAILED') {
          // 决定已写入，只是货票分组重新入库失败：两个结果都说明，避免用户重复确认。
          setSavedIds((current) => [...current, review.id]);
          rememberOverride(review, actual);
          setNotice({
            tone: 'warn',
            text: `${decisionSavedText(actual)}；但货票分组更新失败：${result.errorMessage ?? '原因未返回'}。待复核数量已刷新；请不要重复确认，可稍后刷新来源或重试。`,
          });
          refreshAfterDecision();
          return;
        }
        setActionError(result.errorMessage ?? '保存失败，请刷新后重试');
        return;
      }
      setSavedIds((current) => [...current, review.id]);
      rememberOverride(review, actual);
      setNotice({
        tone: 'ok',
        text: `${decisionSavedText(actual)}；待复核数量已刷新。`,
      });
      refreshAfterDecision();
    } catch {
      setActionError('保存失败：网络或传输异常');
    } finally {
      setBusyId('');
    }
  }

  async function restore(reviewId: string) {
    // 恢复不能被 savedIds 阻挡：刚保存的决定行要能当场撤销。
    if (busyId) return;
    setBusyId(reviewId);
    setActionError('');
    setNotice(null);
    try {
      const result = await restoreShipmentGroupingJudgement(reviewId, null);
      if (!result.ok) {
        if (result.errorCode === 'SHIPMENT_GROUPING_REINGEST_FAILED') {
          // 覆盖已停用，只是分组重新入库失败：行照常移除，两个结果都说明。
          forgetOverride(reviewId);
          setNotice({
            tone: 'warn',
            text: `已恢复按飞书判断；但货票分组更新失败：${result.errorMessage ?? '原因未返回'}。待复核数量已刷新；请不要重复确认，可稍后刷新来源或重试。`,
          });
          refreshAfterDecision();
          return;
        }
        setActionError(result.errorMessage ?? '恢复失败');
        return;
      }
      forgetOverride(reviewId);
      setNotice({ tone: 'ok', text: '已恢复按飞书判断；待复核数量已刷新。' });
      refreshAfterDecision();
    } catch {
      setActionError('恢复失败：网络或传输异常');
    } finally {
      setBusyId('');
    }
  }

  async function decideDuplicate(reviewId: string, approved: boolean) {
    if (busyId || refreshing) return;
    setBusyId(reviewId);
    setActionError('');
    setNotice(null);
    try {
      const result = await setShipmentDuplicateDecision(reviewId, approved);
      if (!result.saved) {
        setActionError(result.errorMessage ?? '决定保存失败，请刷新后重试。');
      } else {
        invalidateShipmentViews();
        const savedText = approved ? '已确认自动合票。' : '已撤销自动合票。';
        setExpandedReviewId('');
        setNotice(result.refreshOk
          ? { tone: 'ok', text: approved ? `${savedText}来源已同步。` : savedText }
          : { tone: 'warn', text: `${savedText}本次同步未完成。${result.errorMessage ?? '请查看同步状态。'}` });
      }
      startRefresh(() => router.refresh());
    } catch {
      setActionError('请求未完成，请刷新后查看决定及同步状态。');
    } finally {
      setBusyId('');
    }
  }

  const entry = variant === 'custom' && trigger ? trigger(openModal, pendingCount) : variant === 'count' ? (
    <button
      type="button"
      ref={triggerRef}
      className={syncStyles.factButton}
      onClick={openModal}
      data-testid="shipment-review-open"
      aria-haspopup="dialog"
      title="打开物流在途待复核"
    >
      {reviews ? `${pendingCount} 项` : '—'}
    </button>
  ) : (
    <button
      type="button"
      ref={triggerRef}
      className={surface.button}
      onClick={openModal}
      data-testid="shipment-review-open"
      aria-haspopup="dialog"
    >
      待复核
      <span className={styles.reviewCountText} data-testid="shipment-review-count">{pendingCount} 项</span>
    </button>
  );

  return (
    <>
      {entry}

      {open && typeof document !== 'undefined' ? createPortal((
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
        </div>
      ), document.body) : null}
    </>
  );
}
