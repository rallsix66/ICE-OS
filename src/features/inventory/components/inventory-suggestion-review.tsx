'use client';

import { ChevronDown } from 'lucide-react';
import { useEffect, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { actionButtonClassName } from '@/ui/ice-v4/action-link';
import { PendingGroup, PendingItem } from '@/ui/ice-v4/pending-entry';
import surface from '@/ui/ice-v4/data-surface.module.css';
import styles from './inventory.module.css';
import { formatTimestamp } from '../model';
import type { InventoryPendingSuggestionDto } from '../types';
import {
  decideInventorySuggestionAction,
  getPendingInventorySuggestionsAction,
} from '../server/suggestion-actions';

/** 管理员「待处理」里的成员 SKU 对应建议：同意才正式对应，驳回只留原因。 */
export function InventorySuggestionReview({ onDecided }: { onDecided?: () => void }) {
  const router = useRouter();
  const [rows, setRows] = useState<InventoryPendingSuggestionDto[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [pending, startPending] = useTransition();

  useEffect(() => {
    let cancelled = false;
    void getPendingInventorySuggestionsAction().then((result) => {
      if (cancelled) return;
      if (result.ok) setRows(result.suggestions);
      else setMessage(result.message ?? '建议读取失败');
    });
    return () => { cancelled = true; };
  }, []);

  function decide(row: InventoryPendingSuggestionDto, decision: 'approve' | 'reject') {
    startPending(() => {
      void decideInventorySuggestionAction({
        suggestionId: row.suggestionId,
        decision,
        note: notes[row.suggestionId] ?? '',
      }).then((result) => {
        setMessage(result.message);
        if (result.ok) {
          setRows((current) => current.filter((entry) => entry.suggestionId !== row.suggestionId));
          onDecided?.();
          router.refresh();
        }
      });
    });
  }

  if (rows.length === 0 && !message) return null;

  return (
    <div className={styles.pendingPanel} data-testid="inventory-suggestion-review">
      {message ? <p className={styles.pendingMessage} role="status" data-testid="inventory-suggestion-review-message">{message}</p> : null}
      {rows.length > 0 ? (
        <PendingGroup title="成员建议待审核">
          {rows.map((row) => (
            <PendingItem
              key={row.suggestionId}
              rowProps={{ 'data-testid': 'inventory-suggestion-review-row' }}
              title={`${row.warehouseName}的 SKU ${row.externalSku} 待确认`}
              detail={`建议绑定 ${row.iceCode ?? '待补货号'} · ${row.nameCn ?? '名称未提供'}（${row.unit}）`}
              action={
                <div className={styles.pendingActions}>
                  <button type="button" className={`${actionButtonClassName} ${surface.buttonPrimary}`} disabled={pending} onClick={() => decide(row, 'approve')} data-testid="inventory-suggestion-approve">
                    同意并绑定
                  </button>
                  <button type="button" className={actionButtonClassName} disabled={pending} onClick={() => decide(row, 'reject')} data-testid="inventory-suggestion-reject">
                    驳回
                  </button>
                </div>
              }
            >
              <details className={styles.pendingDetails}>
                <summary>建议理由与处理备注<ChevronDown className="ice-chevron" size={14} strokeWidth={1.5} aria-hidden /></summary>
                <p className={styles.pendingPanelHint}>{row.memberName} · {formatTimestamp(row.submittedAt) || '时间未提供'}</p>
                <p className={styles.pendingPanelHint}>{row.reason}</p>
                <div className={styles.intervalRow}>
                  <input
                    value={notes[row.suggestionId] ?? ''}
                    onChange={(event) => setNotes((current) => ({ ...current, [row.suggestionId]: event.target.value }))}
                    placeholder="处理备注（可选）"
                    aria-label="建议处理备注"
                  />
                </div>
              </details>
            </PendingItem>
          ))}
        </PendingGroup>
      ) : null}
    </div>
  );
}
