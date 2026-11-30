'use client';

import { useEffect, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2 } from 'lucide-react';
import surface from '@/ui/ice-v4/data-surface.module.css';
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
  const [loading, setLoading] = useState(true);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [pending, startPending] = useTransition();

  useEffect(() => {
    let cancelled = false;
    void getPendingInventorySuggestionsAction().then((result) => {
      if (cancelled) return;
      setLoading(false);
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

  return (
    <section style={{ marginBottom: 14 }} data-testid="inventory-suggestion-review">
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
        <strong style={{ fontSize: 13, color: '#344154' }}>成员 SKU 对应建议 {loading ? '' : rows.length}</strong>
        <span style={{ fontSize: 11, color: '#8a96a6' }}>同意后调用现有对应流程正式生效</span>
      </div>
      {message ? <p style={{ margin: '6px 0', fontSize: 12, color: '#7a5a1f' }} data-testid="inventory-suggestion-review-message">{message}</p> : null}
      {loading ? (
        <p style={{ fontSize: 12, color: '#7c8899' }}><Loader2 size={13} aria-hidden /> 正在读取建议…</p>
      ) : rows.length === 0 ? (
        <p style={{ margin: '6px 0', fontSize: 12, color: '#8a96a6' }} data-testid="inventory-suggestion-review-empty">暂无成员建议。</p>
      ) : (
        <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 6 }}>
          {rows.map((row) => (
            <li key={row.suggestionId} style={{ border: '1px solid #e6ebf2', borderRadius: 8, padding: 9 }} data-testid="inventory-suggestion-review-row">
              <div style={{ fontSize: 12, color: '#344154' }}>
                <strong>{row.memberName}</strong> 建议把 <strong>{row.warehouseName}</strong> 的 <strong>{row.externalSku}</strong>
                {' '}对应到 <strong>{row.iceCode ?? '待补货号'} · {row.nameCn ?? '名称未提供'}</strong>（单位 {row.unit}）
              </div>
              <div style={{ marginTop: 3, fontSize: 11, color: '#7c8899' }}>
                理由：{row.reason} · {formatTimestamp(row.submittedAt) || '时间未提供'}
              </div>
              <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                <input
                  value={notes[row.suggestionId] ?? ''}
                  onChange={(event) => setNotes((current) => ({ ...current, [row.suggestionId]: event.target.value }))}
                  placeholder="处理备注（可选）"
                  aria-label="建议处理备注"
                  style={{ flex: '1 1 220px', height: 30, border: '1px solid #d9e0e9', borderRadius: 6, padding: '0 8px', fontSize: 12 }}
                />
                <button type="button" className={`${surface.button} ${surface.buttonPrimary}`} disabled={pending} onClick={() => decide(row, 'approve')} data-testid="inventory-suggestion-approve">
                  同意并建立对应
                </button>
                <button type="button" className={surface.button} disabled={pending} onClick={() => decide(row, 'reject')} data-testid="inventory-suggestion-reject">
                  驳回
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
