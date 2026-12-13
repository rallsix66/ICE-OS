'use client';

import Link from 'next/link';
import { useContext, useEffect, useRef } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { ActionLink } from '@/ui/ice-v4/action-link';
import { EmptyState, PageHeading } from '@/ui/ice-v4/data-surface';
import surface from '@/ui/ice-v4/data-surface.module.css';
import { verifyWorkspaceReadScope, WorkspaceReadRegistry } from '@/ui/ice-v4/workspace-read-view';
import { MemberMenuPagination, MemberMenuTable } from '@/features/access/components/member-menu-view';
import styles from '@/features/access/components/member-menu-view.module.css';
import type { MemberCatalogItem, MemberMenuPage } from '@/features/access/server/member-menu-reads';
import type { CatalogUrlState } from '../shell/catalog-url-params';

export function MemberCatalogView({ query, page }: { query: CatalogUrlState; page: MemberMenuPage<MemberCatalogItem> }) {
  const router = useRouter();
  const scope = useContext(WorkspaceReadRegistry)?.scope;
  const pendingOpen = useRef<AbortController | null>(null);
  useEffect(() => () => pendingOpen.current?.abort(), []);
  const openedItemId = useSearchParams().get('detail');
  const item = query.detail
    ? page.rows[0]
    : page.rows.find((row) => row.itemId === openedItemId);

  function href(currentPage: number, itemId?: string) {
    const params = new URLSearchParams();
    if (query.q) params.set('q', query.q);
    if (currentPage > 1) params.set('page', String(currentPage));
    if (itemId) params.set('detail', itemId);
    const search = params.toString();
    return search ? `/dashboard/catalog?${search}` : '/dashboard/catalog';
  }

  async function openDetail(itemId: string) {
    const target = href(page.page, itemId);
    if (!scope) {
      router.push(target);
      return;
    }
    pendingOpen.current?.abort();
    const request = new AbortController();
    pendingOpen.current = request;
    const previousUrl = window.location.href;
    const allowed = await verifyWorkspaceReadScope(scope, request.signal);
    if (request.signal.aborted || window.location.href !== previousUrl) return;
    if (!allowed) {
      router.push(target);
      return;
    }
    window.history.pushState({ memberCatalogListHref: href(page.page) }, '', target);
    window.scrollTo(0, 0);
  }

  if (query.detail || item) {
    const listHref = href(query.detail ? query.page : page.page);
    return (
      <div data-testid="member-catalog-detail">
        <PageHeading
          title={item?.nameCn ?? '商品资料'}
          actions={(
            <ActionLink
              href={listHref}
              onNavigate={query.detail ? undefined : (event) => {
                event.preventDefault();
                if (window.history.state?.memberCatalogListHref === listHref) window.history.back();
                else window.history.replaceState(null, '', listHref);
              }}
            >
              返回商品库
            </ActionLink>
          )}
        />
        {item && (query.revision > 0 || query.revisionInvalid) ? (
          <EmptyState title="成员可查看当前商品资料"
            action={<ActionLink href={href(query.page, item.itemId)}>查看当前资料</ActionLink>} />
        ) : item ? (
          <div className={styles.tablePanel}>
            <dl className={styles.details}>
              <div><dt>ICE 货号</dt><dd>{item.iceCode || '—'}</dd></div>
              <div><dt>英文品名</dt><dd>{item.englishName || '—'}</dd></div>
              <div><dt>规格</dt><dd>{item.specification || '—'}</dd></div>
              <div><dt>商品条码</dt><dd>{item.barcode || '—'}</dd></div>
            </dl>
          </div>
        ) : <EmptyState title="没有找到该商品" />}
      </div>
    );
  }

  return (
    <div data-testid="member-catalog-page">
      <PageHeading title="ICE 商品库" meta={`${page.total} 款商品`} />
      <form action="/dashboard/catalog" className={surface.toolbar}>
        <label className={surface.search}>
          <span className={surface.srOnly}>搜索商品</span>
          <input type="search" name="q" maxLength={120} defaultValue={query.q} placeholder="货号、品名或条码" className={surface.searchInput} />
        </label>
        <button type="submit" className={surface.button}>查询</button>
      </form>
      {page.rows.length > 0 ? (
        <MemberMenuTable label="商品资料" headings={['ICE 货号', '品名', '规格', '条码']}>
          {page.rows.map((row) => (
            <tr key={row.itemId}>
              <td>{row.iceCode || '—'}</td>
              <td>
                <Link
                  href={href(page.page, row.itemId)}
                  prefetch={false}
                  onNavigate={(event) => {
                    event.preventDefault();
                    void openDetail(row.itemId);
                  }}
                >
                  {row.nameCn}
                </Link>
              </td>
              <td>{row.specification || '—'}</td>
              <td>{row.barcode || '—'}</td>
            </tr>
          ))}
        </MemberMenuTable>
      ) : <EmptyState title="没有找到匹配的商品" />}
      <MemberMenuPagination total={page.total} page={page.page} href={href} />
    </div>
  );
}
