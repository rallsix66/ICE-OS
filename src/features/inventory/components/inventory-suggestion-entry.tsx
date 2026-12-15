'use client';

import { useEffect, useState, useTransition } from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from 'next/navigation';
import { Lightbulb, Loader2, Search, X } from 'lucide-react';
import surface from '@/ui/ice-v4/data-surface.module.css';
import styles from './inventory.module.css';
import { lockPageScroll } from '@/ui/ice-v4/scroll-lock';
import { formatTimestamp } from '../model';
import type { InventorySuggestionProductDto, InventorySuggestionTargetDto, InventorySuggestionTargetsDto } from '../types';
import {
  getInventorySuggestionTargetsAction,
  searchInventorySuggestionItemsAction,
  submitInventorySuggestionAction,
} from '../server/suggestion-actions';

/**
 * 成员「提交库存 SKU 对应建议」（050）。
 * 只对授权仓最新批次里未对应的 SKU 开放；提交后进入管理员待处理，正式对应仍由管理员确认。
 */
export function InventorySuggestionEntry() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [targets, setTargets] = useState<InventorySuggestionTargetsDto | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [products, setProducts] = useState<InventorySuggestionProductDto[]>([]);
  const [picked, setPicked] = useState<InventorySuggestionProductDto | null>(null);
  const [reason, setReason] = useState('');
  const [units, setUnits] = useState<Record<string, string>>({});
  const [pending, startPending] = useTransition();

  function load(options: { keepMessage?: boolean } = {}) {
    setLoading(true);
    if (!options.keepMessage) setMessage(null);
    void getInventorySuggestionTargetsAction().then((result) => {
      setLoading(false);
      if (result.ok && result.data) setTargets(result.data);
      else setMessage(result.message ?? '未对应 SKU 读取失败');
    });
  }

  useEffect(() => {
    if (!open) return;
    const release = lockPageScroll();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 打开弹窗后读取未对应 SKU
    load();
    return release;
  }, [open]);

  function openRow(row: InventorySuggestionTargetDto) {
    setActiveKey(`${row.warehouseId}:${row.externalSku}`);
    setPicked(null);
    setProducts([]);
    setSearch('');
    setReason('');
    setUnits((current) => ({ ...current, [`${row.warehouseId}:${row.externalSku}`]: row.unit ?? '' }));
    setMessage(null);
  }

  function runSearch() {
    if (!search.trim()) return;
    void searchInventorySuggestionItemsAction({ search }).then((result) => {
      setProducts(result.items);
      setMessage(result.message);
    });
  }

  function submit(row: InventorySuggestionTargetDto) {
    if (!picked) return setMessage('请先选择要对应的商品。');
    if (!reason.trim()) return setMessage('请填写理由。');
    const key = `${row.warehouseId}:${row.externalSku}`;
    const unit = (units[key] ?? row.unit ?? '').trim();
    if (!unit) return setMessage('请填写来源单位，不能猜测单位。');
    startPending(() => {
      void submitInventorySuggestionAction({
        warehouseId: row.warehouseId,
        externalSku: row.externalSku,
        itemId: picked.itemId,
        unit,
        reason,
      }).then((result) => {
        setMessage(result.message);
        if (result.ok) {
          setActiveKey(null);
          load({ keepMessage: true });
          setMessage(result.message);
          router.refresh();
        }
      });
    });
  }

  return (
    <>
      <button
        type="button"
        className={surface.button}
        onClick={() => setOpen(true)}
        data-testid="inventory-suggestion-entry"
      >
        <Lightbulb size={16} strokeWidth={1.8} aria-hidden />
        提交 SKU 对应建议
      </button>
      {open ? createPortal(
        <div
          role="presentation"
          style={{ position: 'fixed', inset: 0, zIndex: 80, background: 'light-dark(rgba(20,30,45,0.38), rgb(8 12 21 / 64%))' }}
          onClick={(event) => { if (event.target === event.currentTarget) setOpen(false); }}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-label="提交库存 SKU 对应建议"
            data-testid="inventory-suggestion-dialog"
            className={styles.suggestionDialog}
            style={{
              position: 'fixed',
              inset: '5vh 50% auto auto',
              transform: 'translateX(50%)',
              width: 'min(920px, calc(100vw - 32px))',
              maxHeight: '86vh',
              display: 'flex',
              flexDirection: 'column',
              background: 'var(--ice-ui-surface)',
              borderRadius: 12,
              boxShadow: '0 24px 70px light-dark(rgba(18,32,52,0.28), rgb(0 0 0 / 48%))',
              overflow: 'hidden',
            }}
          >
            <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '14px 18px', borderBottom: '1px solid light-dark(#e7ebf1, var(--ice-ui-line))' }}>
              <div>
                <strong style={{ fontSize: 15, color: 'light-dark(#243247, var(--ice-ui-text))' }}>提交 SKU 对应建议</strong>
                <p style={{ margin: '4px 0 0', fontSize: 12, color: 'light-dark(#7c8899, var(--ice-ui-muted))' }}>
                  只列授权仓最新批次里未对应的 SKU；提交后由管理员在待处理中确认，正式对应才生效。
                </p>
              </div>
              <button type="button" className={surface.buttonIcon} aria-label="关闭" onClick={() => setOpen(false)}>
                <X size={16} aria-hidden />
              </button>
            </header>
            <div style={{ padding: '12px 18px', overflow: 'auto' }}>
              {message ? <p style={{ margin: '0 0 10px', fontSize: 12, color: 'light-dark(#7a5a1f, var(--ice-ui-warning))' }} data-testid="inventory-suggestion-message">{message}</p> : null}
              {loading ? (
                <p style={{ fontSize: 12, color: 'light-dark(#7c8899, var(--ice-ui-muted))' }}><Loader2 size={14} aria-hidden /> 正在读取未对应 SKU…</p>
              ) : !targets || targets.rows.length === 0 ? (
                <p style={{ fontSize: 12, color: 'light-dark(#7c8899, var(--ice-ui-muted))' }} data-testid="inventory-suggestion-empty">当前授权仓没有未对应的 SKU。</p>
              ) : (
                <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 8 }}>
                  {targets.rows.map((row) => {
                    const key = `${row.warehouseId}:${row.externalSku}`;
                    const active = activeKey === key;
                    return (
                      <li key={key} style={{ border: '1px solid light-dark(#e6ebf2, var(--ice-ui-line))', borderRadius: 8, padding: 10 }} data-testid="inventory-suggestion-row">
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'baseline', justifyContent: 'space-between' }}>
                          <div>
                            <strong style={{ fontSize: 13, color: 'light-dark(#28364b, var(--ice-ui-text))' }}>{row.externalSku}</strong>
                            <span style={{ marginLeft: 8, fontSize: 12, color: 'light-dark(#7c8899, var(--ice-ui-muted))' }}>
                              {row.warehouseName} · 实物 {row.onHand ?? '未提供'} · 可售 {row.warehouseAvailable ?? '未提供'} · 单位 {row.unit ?? '未提供'}
                            </span>
                            <div style={{ marginTop: 3, fontSize: 11, color: 'light-dark(#98a3b3, var(--ice-ui-faint))' }}>
                              最近观测 {formatTimestamp(row.observationAt) || '时间未提供'}
                              {row.suggestion ? ` · 已有待确认建议：${row.suggestion.memberName ?? '成员'} → ${row.suggestion.reason}（${row.suggestion.own ? '本人' : '他人'}）` : ''}
                            </div>
                          </div>
                          <button
                            type="button"
                            className={surface.button}
                            onClick={() => (active ? setActiveKey(null) : openRow(row))}
                            disabled={row.suggestion !== null && row.suggestion.own !== true}
                            data-testid="inventory-suggestion-start"
                          >
                            {row.suggestion?.own ? '修改建议' : '建议对应'}
                          </button>
                        </div>
                        {active ? (
                          <div style={{ marginTop: 8, display: 'grid', gap: 6 }}>
                            <div style={{ display: 'flex', gap: 6 }}>
                              <input
                                value={search}
                                onChange={(event) => setSearch(event.target.value)}
                                onKeyDown={(event) => { if (event.key === 'Enter') runSearch(); }}
                                placeholder="搜索 ICE 货号或商品名称"
                                aria-label="搜索建议商品"
                                data-testid="inventory-suggestion-search"
                                style={{ flex: 1, height: 32, borderRadius: 6, padding: '0 8px', fontSize: 12 }}
                              />
                              <button type="button" className={surface.button} onClick={runSearch} data-testid="inventory-suggestion-search-button">
                                <Search size={14} aria-hidden /> 搜索
                              </button>
                            </div>
                            {products.length > 0 ? (
                              <div style={{ display: 'grid', gap: 4 }}>
                                {products.map((product) => (
                                  <label key={product.itemId} style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12 }}>
                                    <input
                                      type="radio"
                                      name={`pick-${key}`}
                                      checked={picked?.itemId === product.itemId}
                                      onChange={() => setPicked(product)}
                                      data-testid="inventory-suggestion-product"
                                    />
                                    <span><strong>{product.iceCode}</strong> · {product.nameCn ?? '名称未提供'}{product.specification ? ` · ${product.specification}` : ''}</span>
                                  </label>
                                ))}
                              </div>
                            ) : null}
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                              <label style={{ fontSize: 12, color: 'light-dark(#667386, var(--ice-ui-muted))' }}>
                                来源单位
                                <input
                                  value={units[key] ?? row.unit ?? ''}
                                  onChange={(event) => setUnits((current) => ({ ...current, [key]: event.target.value }))}
                                  placeholder="如：个 / 瓶 / 箱"
                                  aria-label="来源单位"
                                  data-testid="inventory-suggestion-unit"
                                  maxLength={20}
                                  style={{ marginLeft: 6, width: 110, height: 28, borderRadius: 6, padding: '0 6px', fontSize: 12 }}
                                />
                              </label>
                            </div>
                            <label><span className="required-label">建议理由</span>
                            <textarea
                              value={reason}
                              onChange={(event) => setReason(event.target.value)}
                              placeholder="写明依据（例如：同款商品在其他仓已对应 / 来源 SKU 与商品条码一致）"
                              aria-label="建议理由"
                              maxLength={300}
                              data-testid="inventory-suggestion-reason"
                              style={{ minHeight: 56, borderRadius: 6, padding: 8, fontSize: 12 }}
                            /></label>
                            <div>
                              <button
                                type="button"
                                className={`${surface.button} ${surface.buttonPrimary}`}
                                onClick={() => submit(row)}
                                disabled={pending || !picked || !reason.trim()}
                                data-testid="inventory-suggestion-submit"
                              >
                                {pending ? '提交中…' : '提交建议'}
                              </button>
                            </div>
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </section>
        </div>,
        document.body,
      ) : null}
    </>
  );
}
