'use client';

import { useCallback, useState, useTransition, type ReactNode } from 'react';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import surface from '@/ui/ice-v4/data-surface.module.css';
import syncStyles from '@/features/inventory/components/sync-view.module.css';
import styles from './shipment.module.css';
import { invalidateShipmentViews } from './shipment-read-views';
import {
  resolveShipmentGroupingReview,
  restoreShipmentGroupingJudgement,
  setShipmentDuplicateDecision,
} from '../server/actions';
import {
  buildLocalOverride,
  decisionSavedText,
  mergeActiveOverrides,
} from '../grouping-review-summary';
import type {
  ShipmentGroupingActiveOverrideDto,
  ShipmentGroupingDecision,
  ShipmentGroupingReviewDto,
  ShipmentGroupingReviewsDto,
} from '../types';

const ShipmentGroupingReviewDialog = dynamic(
  () => import('./shipment-grouping-review-dialog').then((mod) => mod.ShipmentGroupingReviewDialog),
  { ssr: false },
);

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
  const [opener, setOpener] = useState<{ element: HTMLElement | null; top: number } | null>(null);
  const pending = (reviews?.pending ?? []).filter((review) => !savedIds.includes(review.id));
  const duplicatePending = reviews?.duplicateReviews?.pending ?? [];
  const pendingCount = pending.length + duplicatePending.length;
  // 服务端 props 的 activeOverrides 与本地新增行按 reviewId 去重；已恢复的立即隐藏。
  const overrides = mergeActiveOverrides(reviews?.activeOverrides ?? [], localOverrides, restoredIds);
  const localReviewIds = new Set(localOverrides.map((override) => override.reviewId));


  const close = useCallback(() => {
    setOpen(false);
    setActionError('');
  }, []);

  function openModal(element?: HTMLButtonElement) {
    setOpener({
      element: element ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null),
      top: window.scrollY,
    });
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
      className={syncStyles.factButton}
      onClick={(event) => openModal(event.currentTarget)}
      data-testid="shipment-review-open"
      aria-haspopup="dialog"
      title="打开物流在途待复核"
    >
      {reviews ? `${pendingCount} 项` : '—'}
    </button>
  ) : (
    <button
      type="button"
      className={surface.button}
      onClick={(event) => openModal(event.currentTarget)}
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

      {open ? (
        <ShipmentGroupingReviewDialog
          reviews={reviews}
          error={error}
          pending={pending}
          pendingCount={pendingCount}
          overrides={overrides}
          localReviewIds={localReviewIds}
          savedIds={savedIds}
          busyId={busyId}
          refreshing={refreshing}
          notice={notice}
          actionError={actionError}
          decide={decide}
          restore={restore}
          decideDuplicate={decideDuplicate}
          expandedReviewId={expandedReviewId}
          setExpandedReviewId={setExpandedReviewId}
          opener={opener}
          close={close}
        />
      ) : null}
    </>
  );
}
