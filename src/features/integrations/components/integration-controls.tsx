'use client';

import { useActionState, useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowRight, Braces, ChevronDown, Copy } from 'lucide-react';
import { runIntegrationTrial } from '@/features/integrations/server/trial-action';
import surface from '@/ui/ice-v4/data-surface.module.css';
import { invalidateWorkspaceReadViews } from '@/ui/ice-v4/workspace-read-view';
import styles from './integration.module.css';

const countFormat = new Intl.NumberFormat('zh-CN');

const stages = [
  { key: 'domestic', label: '国内库存' },
  { key: 'overseas', label: '海外库存' },
  { key: 'inTransit', label: '在途库存' },
] as const;

export function CopyIntegrationText({ caption, text }: { caption: string; text: string }) {
  const [copyStatus, setCopyStatus] = useState('');

  async function copyText() {
    try {
      await navigator.clipboard.writeText(text);
      setCopyStatus('已复制');
    } catch {
      setCopyStatus('请选中文本复制');
    }
  }

  return (
    <div className={styles.copyGroup}>
      <span className={styles.muted} role="status">{copyStatus}</span>
      <button className={styles.copyButton} type="button" onClick={copyText}>
        <Copy size={14} aria-hidden="true" /> {caption}
      </button>
    </div>
  );
}

export function IntegrationTrial({ protocol, enabled }: { protocol: 'rest' | 'mcp'; enabled: boolean }) {
  const [state, action, pending] = useActionState(runIntegrationTrial, {});
  const [iceCode, setIceCode] = useState('');
  const [page, setPage] = useState('1');
  const isRest = protocol === 'rest';
  const { result, error, recordId } = state;
  useEffect(() => {
    if (recordId) invalidateWorkspaceReadViews('/dashboard/operations');
  }, [recordId]);

  return (
    <section className={styles.card} aria-labelledby="integration-trial-heading">
      <header className={styles.cardHeader}>
        <h2 id="integration-trial-heading">{isRest ? '试查商品' : '试用库存工具'}</h2>
      </header>
      <p className={styles.muted}>
        {isRest
          ? '输入标准货号，查看专用成员权限范围内的真实库存。留空时按页读取。'
          : '输入标准货号，预览专用成员权限范围内的工具结果。留空时按页读取。请在 MCP 客户端验证协议连接。'}
      </p>
      <form className={styles.trialForm} action={action}>
        <input type="hidden" name="protocol" value={protocol} />
        <label className={styles.iceCode}>
          标准货号
          <input name="iceCode" value={iceCode} onChange={(event) => setIceCode(event.target.value)} placeholder="输入标准货号" maxLength={50} autoComplete="off" />
        </label>
        <label className={styles.pageNumber}>
          <span className="required-label">页码</span>
          <input name="page" type="number" min={1} max={2_147_483_647} step={1} value={page} onChange={(event) => setPage(event.target.value)} required />
        </label>
        <button type="submit" className={`${surface.button} ${surface.buttonPrimary}`} disabled={!enabled || pending}>
          {pending ? '查询中…' : isRest ? '查询商品' : '预览结果'}
        </button>
      </form>
      {error ? <p className={styles.notice} role="alert">{error}</p> : null}
      <div className={styles.results} aria-busy={pending}>
        {result ? (
          <>
            <p className={styles.resultCount} role="status">
              查询完成。本页返回 {result.products.length} 款，共 {result.total} 款。
            </p>
            {result.products.map((product) => (
              <article className={styles.product} key={product.itemId}>
                <h3>{product.nameCn || '未命名商品'} <code>{product.iceCode}</code></h3>
                <dl className={styles.stages}>
                  {stages.map(({ key, label }) => {
                    const stock = product[key];
                    if (!stock) return null;
                    return (
                      <div className={styles.stage} key={key}>
                        <dt>{label}</dt>
                        <dd className={styles.quantity}>
                          {stock.quantity === null ? '待核实' : countFormat.format(stock.quantity)}
                          {'unit' in stock && stock.unit ? ` ${stock.unit}` : ''}
                          {stock.status === 'partial' ? <small>已知小计</small> : null}
                        </dd>
                        {'valueCny' in stock ? (
                          <dd className={styles.value}>
                            {stock.valueCny == null ? '货值待核实' : `¥${stock.valueCny}`}
                            {stock.valueStatus === 'partial' ? '（已知小计）' : ''}
                          </dd>
                        ) : null}
                      </div>
                    );
                  })}
                </dl>
              </article>
            ))}
          </>
        ) : !error ? (
          <p className={styles.idle} role="status">{enabled ? '等待试查' : '接入就绪后可试查'}</p>
        ) : null}
      </div>
      {recordId ? (
        <div className={styles.receipt}>
          <Link href={`/dashboard/operations/calls/${recordId}`}>查看本次调用记录 <ArrowRight size={15} aria-hidden="true" /></Link>
        </div>
      ) : null}
      <details className={styles.disclosure}>
        <summary>
          <Braces size={16} aria-hidden="true" />
          {isRest ? '查看原始返回' : '查看结构化结果'}
          <ChevronDown className={styles.chevron} size={16} aria-hidden="true" />
        </summary>
        {result ? (
          <pre className={styles.response} tabIndex={0}>{JSON.stringify(isRest ? result : { structuredContent: result }, null, 2)}</pre>
        ) : (
          <p className={styles.rawPlaceholder}>
            {isRest ? '试查取得商品查询响应后在此显示。' : '试查完成后在此显示工具的结构化数据。'}
          </p>
        )}
      </details>
    </section>
  );
}
