'use client';

import { useEffect, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { invalidateWorkspaceReadViews } from '@/ui/ice-v4/workspace-read-view';
import { clearDetailCache } from '@/features/catalog/shell/catalog-detail-cache';
import { BadgeDollarSign, RefreshCw } from 'lucide-react';
import styles from './sync-view.module.css';
import { StatusPill } from './display';
import { formatTimestamp, type Tone } from '../model';
import {
  getItemPriceSourceStateAction,
  importFeishuPricesAction,
  type ImportPriceResult,
} from '@/features/catalog/price-source/actions';
import type { ItemPriceSourceState } from '@/features/catalog/price-source/reads';

/**
 * 数据同步 › 飞书成本价格 + 产品图片（049）。
 * 点一次读取：价格历史、旧票历史价、图片引用一起更新；不写飞书原表。
 */
export function PriceSourceCard() {
  const router = useRouter();
  const [state, setState] = useState<ItemPriceSourceState | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [result, setResult] = useState<ImportPriceResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, startPending] = useTransition();

  useEffect(() => {
    let cancelled = false;
    void getItemPriceSourceStateAction().then((response) => {
      if (cancelled) return;
      setLoading(false);
      if (response.ok && response.data) setState(response.data);
    });
    return () => { cancelled = true; };
  }, []);

  function runImport() {
    setMessage(null);
    setResult(null);
    startPending(async () => {
      try {
        const response = await importFeishuPricesAction();
        setResult(response);
        setMessage(response.message);
        if (response.ok) {
          clearDetailCache();
          invalidateWorkspaceReadViews('/dashboard', '/dashboard/catalog', '/dashboard/inventory', '/dashboard/in-transit', '/dashboard/sync');
          router.refresh();
          void getItemPriceSourceStateAction().then((next) => {
            if (next.ok && next.data) setState(next.data);
          });
        }
      } catch {
        setMessage('读取结果暂未确认，请刷新页面后核对。');
      }
    });
  }

  const counts = (result?.ok ? result.counts : null) ?? state?.lastCounts ?? null;
  const lastReadAt = (result?.ok ? result.lastReadAt : null) ?? state?.lastReadAt ?? null;
  const inserted = Number(counts?.inserted ?? 0);
  const legacySeeded = Number(counts?.legacySeeded ?? 0);
  const imageCount = Number(counts?.images ?? 0);
  const lastStatus = result ? (result.ok ? 'success' : 'failed') : state?.lastStatus;
  let status: { label: string; tone: Tone } = { label: '未读取', tone: 'amber' };
  if (pending) status = { label: '读取中', tone: 'blue' };
  else if (lastStatus === 'success') status = { label: '已读取', tone: 'green' };
  else if (lastStatus === 'failed') status = { label: '读取失败', tone: 'red' };

  return (
    <section
      className={`${styles.sourceCard} ${styles.cardProductLibrary ?? ''}`}
      data-testid="sync-source-row-prices"
      aria-label="飞书成本价格与产品图片"
    >
      <header className={styles.cardHead}>
        <span className={styles.cardIcon} aria-hidden>
          <BadgeDollarSign size={18} strokeWidth={1.8} />
        </span>
        <div className={styles.cardIdentity}>
          <h2>成本价格与图片</h2>
          <span className={styles.cardPurpose}>飞书商品库 · 手动读取</span>
        </div>
        <div className={styles.cardStatus} data-testid="sync-source-prices-status">
          <StatusPill tone={status.tone}>{status.label}</StatusPill>
        </div>
      </header>
      <dl className={styles.cardFacts}>
        <div>
          <dt>最近成功读取</dt>
          <dd data-testid="sync-source-prices-last-read">
            {lastReadAt ? (formatTimestamp(lastReadAt) || '时间未提供') : loading ? '读取中…' : '尚未读取'}
          </dd>
        </div>
        <div>
          <dt>已保存价格 / 历史价</dt>
          <dd data-testid="sync-source-prices-counts">
            {loading ? '—' : `${inserted + Number(counts?.effectiveUpdated ?? 0) + Number(counts?.unchanged ?? 0)} 条`}
            {!loading && legacySeeded > 0 ? <small className={styles.factSub}>新增旧票历史价 {legacySeeded} 条</small> : null}
            {!loading && imageCount > 0 ? <small className={styles.factSub}>图片引用更新 {imageCount} 个</small> : null}
          </dd>
        </div>
      </dl>
      {message ? (
        <p className={styles.cardNotice} data-testid="sync-source-prices-message">{message}</p>
      ) : null}
      <div className={styles.cardActions}>
        <button
          type="button"
          className={styles.primaryButton}
          onClick={runImport}
          disabled={pending}
          aria-busy={pending}
          data-testid="sync-price-import-button"
        >
          <RefreshCw size={14} aria-hidden />
          {pending ? '正在读取…' : '读取飞书价格与图片'}
        </button>
      </div>
    </section>
  );
}
