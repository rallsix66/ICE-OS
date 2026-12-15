'use client';

import { useContext, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { IntegrationCallRecord } from '@/features/integrations/server/call-records';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { ActionLink } from '@/ui/ice-v4/action-link';
import { EmptyState, PageHeading, StatusDot } from '@/ui/ice-v4/data-surface';
import { verifyWorkspaceReadScope, WorkspaceReadRegistry } from '@/ui/ice-v4/workspace-read-view';
import surface from '@/ui/ice-v4/data-surface.module.css';
import { callsHref, type CallsQuery } from '../integration-calls-query';
import { formatOperationTime } from '../model';
import { IntegrationCallFilters } from './integration-call-filters';
import { OperationsSections } from './operations-sections';
import styles from './operations.module.css';

const protocols = {
  rest: {
    label: 'REST API',
    method: 'GET',
    path: '/api/integrations/crm/v1/product-inventory',
    managementHref: '/dashboard/integrations',
  },
  mcp: {
    label: 'MCP',
    method: 'POST',
    path: '/api/integrations/mcp',
    managementHref: '/dashboard/integrations?tab=mcp',
  },
};
const sources = { management: '管理页试查', external: '外部调用' };

function CallsFrame({ children }: { children: ReactNode }) {
  return (
    <div data-ledger="" className={styles.page}>
      <PageHeading title="操作记录" meta="时间：北京时间" />
      <OperationsSections current="calls" />
      {children}
    </div>
  );
}

function CallOutcome({ record }: { record: IntegrationCallRecord }) {
  const success = record.status >= 200 && record.status < 300 && record.errorCode === null;
  return <StatusDot tone={success ? 'green' : 'red'}>{success ? '成功' : '失败'} · HTTP {record.status}</StatusDot>;
}

export function IntegrationCallsView({
  query,
  result,
}: {
  query: CallsQuery;
  result: { rows: IntegrationCallRecord[]; hasNext: boolean } | null;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const scope = useContext(WorkspaceReadRegistry)?.scope;
  const lastSegment = pathname.split('/').at(-1);
  const opened = result?.rows.find(({ id }) => id === lastSegment);
  const hasFilters = Boolean(query.protocol || query.outcome);
  return (
    <CallsFrame>
      {opened && <IntegrationCallDetailView record={opened} returnHref={callsHref(query)} local />}
      <IntegrationCallFilters query={query} />

      {result === null ? (
        <div className={styles.failure} role="alert">
          <strong>接口调用记录读取失败。</strong>
          <span>请稍后重新读取。</span>
          <ActionLink href={callsHref(query)}>重新读取</ActionLink>
        </div>
      ) : (
        <section className={styles.panel} aria-label="接口调用记录">
          {result.rows.length === 0 ? (
            <EmptyState
              title={query.page > 1 ? '本页暂无调用记录' : hasFilters ? '暂无符合条件的调用' : '暂无接口调用'}
              hint={!hasFilters && query.page === 1 ? '在接口管理试查商品后，可以在这里查看本次调用。' : undefined}
              action={!hasFilters && query.page === 1 ? <ActionLink href={protocols.rest.managementHref}>去试查商品</ActionLink> : undefined}
            />
          ) : (
            <div className={styles.listScroll} tabIndex={0} role="region" aria-label="接口调用列表" data-workspace-scroll>
              <table className={styles.callTable}>
                <thead>
                  <tr><th scope="col">调用时间</th><th scope="col">来源</th><th scope="col">接口</th><th scope="col">查询对象</th><th scope="col">结果</th><th scope="col">详情</th></tr>
                </thead>
                <tbody>
                  {result.rows.map((record) => (
                    <tr key={record.id}>
                      <td data-label="调用时间"><time dateTime={record.at.toISOString()}>{formatOperationTime(record.at.toISOString())}</time></td>
                      <td data-label="来源">{sources[record.source]}</td>
                      <td data-label="接口">{protocols[record.protocol].label}</td>
                      <td data-label="查询对象">{record.iceCode ?? (record.page === null ? '—' : `商品列表 · 第 ${record.page} 页`)}</td>
                      <td data-label="结果"><CallOutcome record={record} /></td>
                      <td data-label="详情">
                        <ActionLink
                          href={callsHref(query, query.page, record.id)}
                          prefetch={false}
                          onNavigate={(event) => {
                            if (!scope) return;
                            event.preventDefault();
                            const from = window.location.href;
                            const href = callsHref(query, query.page, record.id);
                            void verifyWorkspaceReadScope(scope).then((same) => {
                              if (window.location.href !== from) return;
                              if (same) window.history.pushState({ iceIntegrationDetail: true }, '', href);
                              else router.push(href);
                            });
                          }}
                        >查看详情</ActionLink>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {query.page > 1 || result.hasNext ? (
            <div className={styles.pagerBar}>
              <div className={surface.pager}>
                <span className={surface.pagerInfo}>第 {query.page} 页</span>
                <nav className={surface.pagerNav} aria-label="接口调用分页">
                  {query.page > 1 ? <Link className={surface.pageBtn} href={callsHref(query, query.page - 1)}><ChevronLeft size={14} aria-hidden />上一页</Link> : null}
                  {result.hasNext ? <Link className={surface.pageBtn} href={callsHref(query, query.page + 1)}>下一页<ChevronRight size={14} aria-hidden /></Link> : null}
                </nav>
              </div>
            </div>
          ) : null}
        </section>
      )}
    </CallsFrame>
  );
}

export function IntegrationCallDetailView({
  record,
  returnHref,
  local = false,
}: {
  record: IntegrationCallRecord | null | undefined;
  returnHref: string;
  local?: boolean;
}) {
  const endpoint = record && protocols[record.protocol];
  const router = useRouter();
  return (
    <Sheet open onOpenChange={open => {
      if (open) return;
      if (local && window.history.state?.iceIntegrationDetail) window.history.back();
      else router.push(returnHref);
    }}>
      <SheetContent data-ice-drawer="" className="overflow-y-auto p-3">
      <SheetTitle>接口调用详情</SheetTitle>
      {record && endpoint ? (
        <section className={styles.callDetail} aria-labelledby="call-detail-title" data-testid="integration-call-detail">
          <header className={styles.callDetailHeader}>
            <h2 id="call-detail-title">{endpoint.label} 调用详情</h2>
            <CallOutcome record={record} />
          </header>
          <dl className={styles.callFacts}>
            <div><dt>请求编号</dt><dd><code>{record.id}</code></dd></div>
            <div><dt>调用时间</dt><dd>{formatOperationTime(record.at.toISOString())}</dd></div>
            <div><dt>调用来源</dt><dd>{sources[record.source]}</dd></div>
            <div><dt>接口地址</dt><dd><code>{endpoint.method} {endpoint.path}</code></dd></div>
            {record.protocol === 'mcp' ? <div><dt>工具名称</dt><dd><code>get_product_inventory</code></dd></div> : null}
            <div><dt>标准货号</dt><dd>{record.iceCode ?? (record.page === null ? '—' : '全部商品')}</dd></div>
            <div><dt>页码</dt><dd>{record.page ?? '—'}</dd></div>
            <div><dt>命中商品数</dt><dd>{record.matched ?? '—'}</dd></div>
            <div><dt>本页返回数</dt><dd>{record.returned ?? '—'}</dd></div>
            <div><dt>调用耗时</dt><dd>{record.durationMs.toLocaleString('zh-CN')} ms</dd></div>
            {record.errorCode ? <div><dt>错误代码</dt><dd><code>{record.errorCode}</code></dd></div> : null}
          </dl>
          <footer><ActionLink href={endpoint.managementHref}>打开接口管理</ActionLink></footer>
        </section>
      ) : record === undefined ? (
        <div className={styles.failure} role="alert"><strong>调用详情读取失败。</strong><button type="button" onClick={() => router.refresh()}>重试</button></div>
      ) : (
        <section className={styles.callDetail}><EmptyState title="没有找到这条调用记录" /></section>
      )}
      </SheetContent>
    </Sheet>
  );
}
