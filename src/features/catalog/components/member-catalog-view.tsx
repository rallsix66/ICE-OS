'use client';

import Link from 'next/link';
import { useContext, useEffect, useRef } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { ActionLink } from '@/ui/ice-v4/action-link';
import { EmptyState, PageHeading } from '@/ui/ice-v4/data-surface';
import surface from '@/ui/ice-v4/data-surface.module.css';
import { verifyWorkspaceReadScope, WorkspaceReadRegistry } from '@/ui/ice-v4/workspace-read-view';
import { MemberMenuPagination, MemberMenuTable } from '@/features/access/components/member-menu-view';
import styles from '@/features/access/components/member-menu-view.module.css';
import type { MemberCatalogItem, MemberMenuPage } from '@/features/access/server/member-menu-reads';
import { MemberCatalogItemActions, MemberCatalogSourceActions } from './member-catalog-actions';
import type { CatalogUrlState } from '../shell/catalog-url-params';

export function MemberCatalogView({ query, page, preview = false, canEdit = false, canViewCost = false }: { preview?: boolean; canEdit?: boolean; canViewCost?: boolean; query: CatalogUrlState; page: MemberMenuPage<MemberCatalogItem> }) {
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
    if (preview) params.set("view", "catalog");
    if (query.q) params.set('q', query.q);
    if (currentPage > 1) params.set('page', String(currentPage));
    if (itemId) params.set('detail', itemId);
    const search = params.toString();
    if (preview) return `/demo/ui-preview?${search}`;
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

  }

  const listHref = href(query.detail ? query.page : page.page);
  function closeDetail() {
    if (query.detail) router.push(listHref);
    else if (window.history.state?.memberCatalogListHref === listHref) window.history.back();
    else window.history.replaceState(null, '', listHref);
  }

  return (
    <div data-ledger="" data-testid="member-catalog-page">
      <Sheet open={Boolean(query.detail || item)} onOpenChange={open => { if (!open) closeDetail(); }}>
        <SheetContent data-ice-drawer="" data-testid="member-catalog-detail" className="overflow-y-auto p-3">
          <SheetTitle>{item?.nameCn ?? '商品资料'}</SheetTitle>
        {item && (query.revision > 0 || query.revisionInvalid) ? (
          <EmptyState title="成员可查看当前商品资料"
            action={<ActionLink href={href(query.page, item.itemId)}>查看当前资料</ActionLink>} />
        ) : item ? (
          <div className={styles.tablePanel}>
            <dl className={styles.details}>
              <div><dt>ICE 货号</dt><dd>{item.iceCode || <span data-unknown="true">未提供</span>}</dd></div>
              <div><dt>英文品名</dt><dd>{item.englishName || <span data-unknown="true">未提供</span>}</dd></div>
              <div><dt>规格</dt><dd>{item.specification || <span data-unknown="true">未提供</span>}</dd></div>
              <div><dt>商品条码</dt><dd>{item.barcode || <span data-unknown="true">未提供</span>}</dd></div>
              <div><dt>每箱件数</dt><dd>{item.cartonQuantity || <span data-unknown="true">未提供</span>}</dd></div>
              <div><dt>包装</dt><dd>{item.packaging || <span data-unknown="true">未提供</span>}</dd></div>
              <div><dt>生产工厂</dt><dd>{item.factoryName || <span data-unknown="true">未提供</span>}</dd></div>
            </dl>
            {(canEdit || canViewCost) && <MemberCatalogItemActions key={item.itemId} item={item} canEdit={canEdit} canViewCost={canViewCost} />}
          </div>
        ) : <EmptyState title="没有找到该商品" />}
        </SheetContent>
      </Sheet>
      <PageHeading title="ICE 商品库" meta={`${page.total} 款商品`} actions={canEdit ? <MemberCatalogSourceActions /> : undefined} />
      <form action={preview ? '/demo/ui-preview' : '/dashboard/catalog'} className={surface.toolbar}>
        {preview && <input type="hidden" name="view" value="catalog" />}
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
              <td data-label="ICE 货号">{row.iceCode || <span data-unknown="true">未提供</span>}</td>
              <td data-label="品名">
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
              <td data-label="规格">{row.specification || <span data-unknown="true">未提供</span>}</td>
              <td data-label="条码">{row.barcode || <span data-unknown="true">未提供</span>}</td>
            </tr>
          ))}
        </MemberMenuTable>
      ) : <EmptyState title="没有找到匹配的商品" />}
      <MemberMenuPagination total={page.total} page={page.page} href={href} />
    </div>
  );
}
