'use client';

import { ChevronDown } from 'lucide-react';
import { useEffect, useState, useTransition } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import { actionButtonClassName } from '@/ui/ice-v4/action-link';
import { getItemPriceHistoryAction, updateItemPriceEffectiveAction } from '../price-source/actions';
import type { ItemPriceHistory, ItemPriceRow } from '../price-source/reads';
import styles from './catalog-detail.module.css';

function sourceLabel(source: string): string {
  if (source === 'legacy') return '首次接入历史价';
  if (source === 'explicit') return '飞书明确调价时间';
  if (source === 'manual') return '管理员修正';
  return '首次发现';
}

function timestamp(value: string): string {
  if (!value) return '未提供';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '未提供';
  if (date.getUTCFullYear() <= 1970) return '接入前历史价';
  return date.toLocaleString('zh-CN', { hour12: false });
}

function toLocalInput(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function PriceRow({
  row,
  onSaved,
}: {
  row: ItemPriceRow;
  onSaved: (message: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(toLocalInput(row.effectiveAt));
  const [error, setError] = useState<string | null>(null);
  const [pending, startPending] = useTransition();

  function save() {
    setError(null);
    startPending(() => {
      void updateItemPriceEffectiveAction({ priceId: row.priceId, effectiveAt: value })
        .then((result) => {
          if (!result.ok) setError(result.message);
          else {
            setEditing(false);
            onSaved(result.message);
          }
        });
    });
  }

  return (
    <tr data-testid="catalog-price-row" data-source={row.effectiveSource}>
      <td data-testid="catalog-price-amount">¥{Number(row.unitPrice).toFixed(2)}</td>
      <td>
        {editing && row.effectiveSource !== 'legacy' ? (
          <span className={styles.priceEdit}>
            <input
              type="datetime-local"
              value={value}
              onChange={(event) => setValue(event.target.value)}
              aria-label="成本价格生效时间"
              data-testid="catalog-price-effective-input"
            />
            <button type="button" className={actionButtonClassName} onClick={save} disabled={pending} data-testid="catalog-price-save">
              {pending ? '保存中…' : '保存'}
            </button>
            <button type="button" className={actionButtonClassName} onClick={() => setEditing(false)}>取消</button>
          </span>
        ) : (
          <span data-testid="catalog-price-effective">{timestamp(row.effectiveAt)}</span>
        )}
        {error ? <small className={styles.priceError}>{error}</small> : null}
      </td>
      <td><span className={styles.priceSource}>{sourceLabel(row.effectiveSource)}</span></td>
      <td>{timestamp(row.observedAt)}</td>
      <td>{row.sourceCode ?? '—'}{row.sourceRow === null ? '' : ` · 第 ${row.sourceRow} 行`}</td>
      <td>
        {row.effectiveSource === 'legacy' ? (
          <small className={styles.priceHint}>冻结的旧价，不参与修正</small>
        ) : (
          <button
            type="button"
            className={actionButtonClassName}
            onClick={() => setEditing(true)}
            data-testid="catalog-price-edit"
          >
            修正生效时间
          </button>
        )}
      </td>
    </tr>
  );
}

/**
 * 商品详情 › 飞书成本价格历史（049）。
 * 显示每款商品的价格与生效时间；管理员可把「首次发现」修正为实际约定时间。
 */
export function CatalogItemPrices({ itemId }: { itemId: string }) {
  const [history, setHistory] = useState<ItemPriceHistory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, startRefresh] = useTransition();

  function load() {
    setLoading(true);
    setError(null);
    void getItemPriceHistoryAction({ itemId }).then((result) => {
      setLoading(false);
      if (result.ok && result.data) setHistory(result.data);
      else setError(result.message ?? '价格历史读取失败');
    });
  }

  useEffect(() => {
    let cancelled = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 首帧后读取价格历史，读取完成再更新
    setLoading(true);
    void getItemPriceHistoryAction({ itemId }).then((result) => {
      if (cancelled) return;
      setLoading(false);
      if (result.ok && result.data) setHistory(result.data);
      else setError(result.message ?? '价格历史读取失败');
    });
    return () => { cancelled = true; };
  }, [itemId]);

  return (
    <details className={styles.priceHistory} data-testid="catalog-price-history" open>
      <summary>
        飞书成本价格
        <span className={styles.priceSummaryMeta}>
          {history?.lastReadAt ? `最近读取 ${timestamp(history.lastReadAt)}` : '尚未读取'}
        </span>
      <ChevronDown className="ice-chevron" size={14} strokeWidth={1.5} aria-hidden /></summary>
      <div className={styles.priceHistoryBody}>
        <p className={styles.priceNote}>
          只取飞书商品表的「成本价格」，运营价格与单品运费不参与估值。物流按票的「发出时间」选价：
          调价前发出用旧价，调价后发出用新价；旧票沿用首次接入时有依据的历史价。
        </p>
        {error ? <p className={styles.priceError}>{error}</p> : null}
        {notice ? <p className={styles.priceNotice} data-testid="catalog-price-notice">{notice}</p> : null}
        {loading ? (
          <p className={styles.priceHint}><Loader2 size={14} className={styles.priceSpin} aria-hidden /> 正在读取价格历史…</p>
        ) : history && history.prices.length > 0 ? (
          <div className={styles.priceTableWrap}>
            <table className={styles.priceTable}>
              <thead>
                <tr>
                  <th>成本单价</th>
                  <th>生效时间</th>
                  <th>依据</th>
                  <th>首次观察</th>
                  <th>来源</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {history.prices.map((row) => (
                  <PriceRow key={row.priceId} row={row} onSaved={(message) => { setNotice(message); load(); }} />
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className={styles.priceHint} data-testid="catalog-price-empty">
            暂无飞书成本价格记录；在「数据同步」读取飞书价格后显示。
          </p>
        )}
        <button
          type="button"
          className={`${actionButtonClassName} ${styles.priceRefresh}`}
          onClick={() => startRefresh(() => load())}
          disabled={refreshing || loading}
          data-testid="catalog-price-refresh"
        >
          <RefreshCw size={13} strokeWidth={1.8} aria-hidden /> 刷新价格历史
        </button>
      </div>
    </details>
  );
}
