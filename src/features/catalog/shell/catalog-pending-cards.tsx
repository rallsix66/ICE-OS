'use client';

import { ChevronDown } from 'lucide-react';
import { ActionLink, actionButtonClassName } from '@/ui/ice-v4/action-link';
import { useEffect, useRef, useState, useTransition, type ComponentProps, type ReactNode } from 'react';
import { PendingItem } from '@/ui/ice-v4/pending-entry';
import pendingStyles from '@/ui/ice-v4/pending-entry.module.css';
import {
  assignProductSourceCodeAction,
  decideDuplicateSourceRowAction,
} from '../product-source/actions';
import { SourceIssueEditor } from '../components/product-source-panel';
import type { CatalogPendingItem } from '../issues/types';
import styles from './catalog-pending-entry.module.css';

/**
 * 商品库「待处理」可操作卡片：弹窗与整页待处理界面**共用同一套卡片与动作**，
 * 保证总览、商品库徽标、弹窗、完整待处理页看到的是同一份 5 项清单。
 *
 * - 同号多行：两张来源行选项卡 + 「确认使用这份资料」→ decideDuplicateSourceRowAction；
 * - 缺货号（飞书已补号）：显示「飞书已补充货号 X」→「确认采用此货号」→ assignProductSourceCodeAction；
 * - 其余事项只显示原因与商品详情定位，不提供旧来源页跳转。
 */

type SourceActionResult = { success: boolean; error?: string; data?: { message?: string } };

function readSuccessMessage(data: unknown): string | null {
  if (!data || typeof data !== 'object' || !('message' in data)) return null;
  const message = (data as { message?: unknown }).message;
  return typeof message === 'string' && message.trim() !== '' ? message.trim() : null;
}

export function CatalogPendingCards({
  items,
  onResolved,
  onNavigate,
  onOpenDetail,
}: {
  items: CatalogPendingItem[];
  onResolved: (item: CatalogPendingItem, index: number, message: string) => void;
  onNavigate?: () => void;
  /** 弹窗可在当前列表打开详情；完整待处理页使用原链接。 */
  onOpenDetail?: (itemId: string) => void;
}) {
  return (
    <ul className={pendingStyles.groupItems}>
      {items.map((item, index) => (
        <PendingCard
          key={item.key}
          item={item}
          index={index}
          onNavigate={onNavigate}
          onOpenDetail={onOpenDetail}
          onResolved={onResolved}
        />
      ))}
    </ul>
  );
}

function PendingCard({
  item,
  index,
  onNavigate,
  onOpenDetail,
  onResolved,
}: {
  item: CatalogPendingItem;
  index: number;
  onNavigate?: () => void;
  onOpenDetail?: (itemId: string) => void;
  onResolved: (item: CatalogPendingItem, index: number, message: string) => void;
}) {
  const formulaErrors = item.formulaErrors ?? null;
  const formulaHint = item.formulaState === 'fixed' || item.formulaState === 'unreadable';
  const duplicate = item.sourceKind === 'duplicate_code_inconsistent' && item.candidateRows.length >= 2;
  const missingCode = (item.sourceKind === 'missing_code' || item.sourceKind === 'missing_code_candidate')
    && item.candidateCode !== null;
  const itemId = item.itemId;
  const [expanded, setExpanded] = useState(false);
  const anchorId = item.issueId ? `catalog-pending-issue-${item.issueId}` : undefined;
  useEffect(() => {
    if (!anchorId || new URLSearchParams(window.location.search).get('issue') !== item.issueId) return;
    const row = document.getElementById(anchorId);
    row?.scrollIntoView({ block: 'center' });
    row?.focus({ preventScroll: true });
  }, [anchorId, item.issueId]);
  const rowProps = {
    id: anchorId,
    'data-testid': 'catalog-pending-card',
    'data-pending-kind': item.sourceKind ?? item.kind,
    tabIndex: -1,
  };
  const identity = (
    <span data-testid="catalog-pending-identity">
      {[item.nameCn, item.iceCode ?? (item.specificationText === '规格未填写' ? null : item.specificationText)].filter(Boolean).join(' · ')}
    </span>
  );
  const openDetail = onOpenDetail && itemId ? () => onOpenDetail(itemId) : undefined;
  const detailLink = item.referenceHref ? (
    <ActionLink
      href={item.referenceHref}
      prefetch={openDetail ? false : undefined}
      onNavigate={openDetail ? (event) => {
        event.preventDefault();
        openDetail();
      } : onNavigate}
      data-testid="catalog-pending-detail-link"
    >
      在商品详情查看
    </ActionLink>
  ) : null;
  if (formulaHint) {
    const fixed = item.formulaState === 'fixed';
    return (
      <PendingItem
        rowProps={rowProps}
        title={<span data-testid={fixed ? 'catalog-pending-formula-fixed' : 'catalog-pending-formula-unreadable'}>{identity}</span>}
        detail={item.reason}
        action={item.referenceHref ? (
          <ActionLink
            href={item.referenceHref}
            onClick={onNavigate}
            data-testid={fixed ? 'catalog-pending-formula-fixed-open' : 'catalog-pending-formula-unreadable-open'}
          >
            {item.formulaActionLabel ?? (fixed ? '查看更新' : '检查更新')}
          </ActionLink>
        ) : undefined}
      />
    );
  }
  if (formulaErrors) {
    return (
      <PendingItem
        rowProps={rowProps}
        title={<span data-testid="catalog-pending-formula">生产工厂资料有 <span data-testid="catalog-pending-formula-count">{formulaErrors.count} 个公式错误</span></span>}
        detail="请在飞书原表修正，再到数据同步确认更新。"
        action={item.referenceHref ? (
          <a
            className={actionButtonClassName}
            href={item.referenceHref}
            target="_blank"
            rel="noreferrer"
            data-testid="catalog-pending-formula-open"
          >打开飞书原表</a>
        ) : undefined}
      >
        <FormulaErrorDetails group={formulaErrors} />
      </PendingItem>
    );
  }
  if (missingCode) {
    return <MissingCodeChoice item={item} index={index} identity={identity} detailLink={detailLink} onResolved={onResolved} rowProps={rowProps} />;
  }
  const comparison = item.comparison ?? [];
  const sourceLink = item.sourceHref ? (
    <a className={actionButtonClassName} href={item.sourceHref} target="_blank" rel="noreferrer">打开飞书原表</a>
  ) : null;
  const reviewId = !duplicate ? item.issueId : null;
  const hasDetails = duplicate || comparison.length > 0 || item.differences.length > 0;
  return (
    <PendingItem
      rowProps={rowProps}
      title={duplicate ? '同一货号有多份飞书商品资料' : item.reason}
      detail={(
        <>
          {identity}
          {item.sourceRows?.length && item.iceCode ? <span> · 飞书第 {item.sourceRows.join('、')} 行</span> : null}
          {!duplicate && item.fixGuidance && <p className={styles.question}>{item.fixGuidance}</p>}
        </>
      )}
      action={<div className={styles.actions}>
        {(hasDetails || reviewId) && (
          <button type="button" className={actionButtonClassName} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? '收起' : reviewId ? '处理问题' : '对比资料'}
          </button>
        )}
        {sourceLink}{detailLink}
      </div>}
    >
      {expanded && (
        <div>
          {duplicate ? (
            <DuplicateChoice item={item} index={index} onResolved={onResolved} />
          ) : (
            <div className={styles.interactive}>
              {comparison.length > 0 && (
                <table className={styles.comparison} aria-label="飞书与商品库对比">
                  <thead><tr><th scope="col">字段</th><th scope="col">ICE 商品库</th><th scope="col">飞书原表</th></tr></thead>
                  <tbody>
                    {comparison.map(({ label, current, source }) => (
                      <tr key={label}>
                        <th scope="row">{label}</th><td>{current ?? '未记录'}</td><td>{source ?? '未记录'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {item.differences.length > 0 && (
                <ul className={styles.differences}>
                  {item.differences.map((line) => <li key={line}>{line}</li>)}
                </ul>
              )}
              {reviewId && <SourceIssueEditor issueId={reviewId}
                onResolved={message => onResolved(item, index, message)} />}
            </div>
          )}
        </div>
      )}
    </PendingItem>
  );
}

/**
 * 飞书原表「生产工厂」公式错误：合并一条展示，可展开逐行明细（货号/品名/单元格/错误原文），
 * 并可直接打开飞书原表；不在页面修数据，也不写飞书/数据库。
 */
function FormulaErrorDetails({
  group,
}: {
  group: NonNullable<CatalogPendingItem['formulaErrors']>;
}) {
  return (
    <details className={styles.formulaDetails} data-testid="catalog-pending-formula-details">
        <summary className={styles.formulaSummary}>查看受影响商品<ChevronDown className="ice-chevron" size={14} strokeWidth={1.5} aria-hidden /></summary>
        <div className={styles.formulaTableWrap}>
          <table className={styles.formulaTable}>
            <caption>读取时间 {group.capturedAtDisplay}</caption>
            <thead>
              <tr>
                <th scope="col">货号</th>
                <th scope="col">品名</th>
                <th scope="col">单元格</th>
                <th scope="col">错误原文</th>
              </tr>
            </thead>
            <tbody>
              {group.rows.map((row) => (
                <tr key={row.cell} data-testid="catalog-pending-formula-row">
                  <td>{row.iceCode ?? '（空）'}</td>
                  <td>{row.nameCn ?? '（空）'}</td>
                  <td data-testid="catalog-pending-formula-cell">{row.cell}</td>
                  <td data-testid="catalog-pending-formula-error">{row.error}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
    </details>
  );
}

/** 同号多行：两张来源行选项卡 + 「确认使用这份资料」。 */
function DuplicateChoice({
  item,
  index,
  onResolved,
}: {
  item: CatalogPendingItem;
  index: number;
  onResolved: (item: CatalogPendingItem, index: number, message: string) => void;
}) {
  const [chosenRowNumber, setChosenRowNumber] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [busy, startTransition] = useTransition();
  /** 同一张卡片的重试复用同一 requestId：服务端按既有请求幂等返回，不重复写入。 */
  const requestIdRef = useRef<string | null>(null);

  function confirm() {
    if (chosenRowNumber === null || item.issueId === null) return;
    requestIdRef.current ??= crypto.randomUUID();
    const requestId = requestIdRef.current;
    setError('');
    startTransition(async () => {
      try {
        const result: SourceActionResult = await decideDuplicateSourceRowAction({
          requestId,
          issueId: item.issueId,
          chosenRowNumber,
          note: '已核对：飞书同号两行资料，确认以后更新采用这一份',
        });
        if (result.success) {
          onResolved(
            item,
            index,
            readSuccessMessage(result.data) ?? `已保存，以后更新使用来源第 ${chosenRowNumber} 行的这份资料。`,
          );
        } else {
          setError(result.error ?? '本次未保存；请重新确认后重试。');
        }
      } catch {
        setError('提交结果暂未确认；请刷新后重试（同一请求不会重复写入）。');
      }
    });
  }

  return (
    <div className={styles.interactive}>
      <p className={styles.question}>请选择以后更新时采用的商品资料。</p>
      <div className={styles.options} role="radiogroup" aria-label={`选择以后采用的来源行（${item.nameCn}）`}>
        {item.candidateRows.map((row) => {
          const active = chosenRowNumber === row.rowNumber;
          return (
            <button
              key={row.rowNumber}
              type="button"
              role="radio"
              aria-checked={active}
              className={`${styles.option} ${active ? styles.optionActive : ''}`}
              disabled={busy}
              onClick={() => setChosenRowNumber(row.rowNumber)}
              data-testid={`catalog-pending-choice-${row.rowNumber}`}
            >
              <span className={styles.optionHead}>来源第 {row.rowNumber} 行</span>
              <span className={styles.optionFields}>
                {row.fieldLines.map((line) => (
                  <span key={line} className={styles.optionField}>{line}</span>
                ))}
              </span>
            </button>
          );
        })}
      </div>
      {error ? (
        <p className={styles.error} role="alert" data-testid="catalog-pending-error">{error}</p>
      ) : null}
      <div className={styles.actions}>
        <button
          type="button"
          className={styles.primaryButton}
          disabled={busy || chosenRowNumber === null}
          onClick={confirm}
          data-testid="catalog-pending-confirm-duplicate"
        >
          {busy ? '正在保存…' : '确认使用这份资料'}
        </button>
      </div>
    </div>
  );
}

/** 缺货号：飞书已补充正式货号，直接「确认采用此货号」。 */
function MissingCodeChoice({
  item,
  index,
  identity,
  detailLink,
  onResolved,
  rowProps,
}: {
  item: CatalogPendingItem;
  index: number;
  identity: ReactNode;
  detailLink: ReactNode;
  onResolved: (item: CatalogPendingItem, index: number, message: string) => void;
  rowProps: NonNullable<ComponentProps<typeof PendingItem>['rowProps']>;
}) {
  const [error, setError] = useState('');
  const [busy, startTransition] = useTransition();
  const requestIdRef = useRef<string | null>(null);
  const actionable = Boolean(item.itemId) && item.itemRevision !== null && Boolean(item.candidateCode);

  function confirm() {
    if (!actionable || !item.itemId || item.itemRevision === null || !item.candidateCode) return;
    requestIdRef.current ??= crypto.randomUUID();
    const requestId = requestIdRef.current;
    const code = item.candidateCode;
    setError('');
    startTransition(async () => {
      try {
        const result: SourceActionResult = await assignProductSourceCodeAction({
          requestId,
          itemId: item.itemId,
          expectedRevision: item.itemRevision,
          code,
          reason: '人工确认采用飞书补充货号',
        });
        if (result.success) {
          onResolved(item, index, readSuccessMessage(result.data) ?? `已采用飞书补充货号 ${code}。`);
        } else {
          setError(result.error ?? '本次未采用；请刷新后重试。');
        }
      } catch {
        setError('提交结果暂未确认；请刷新后重试（同一请求不会重复写入）。');
      }
    });
  }

  return (
    <PendingItem
      rowProps={rowProps}
      title={<>缺少正式货号，飞书已补充 <span data-testid="catalog-pending-candidate-code">{item.candidateCode}</span></>}
      detail={identity}
      action={(
        <>
          <button
            type="button"
            className={actionButtonClassName}
            disabled={busy || !actionable}
            onClick={confirm}
            data-testid="catalog-pending-confirm-code"
          >
            {busy ? '正在保存…' : '确认采用此货号'}
          </button>
          {detailLink}
        </>
      )}
    >
      {actionable ? null : (
        <p className={styles.hint}>请先在商品详情核对商品和版本信息。</p>
      )}
      {error ? (
        <p className={styles.error} role="alert" data-testid="catalog-pending-error">{error}</p>
      ) : null}
    </PendingItem>
  );
}
