import Link from 'next/link';
import { ActionLink } from '@/ui/ice-v4/action-link';
import { EmptyState, PageHeading } from '@/ui/ice-v4/data-surface';
import surface from '@/ui/ice-v4/data-surface.module.css';
import { MemberMenuPagination, MemberMenuTable } from '@/features/access/components/member-menu-view';
import styles from '@/features/access/components/member-menu-view.module.css';
import type { MemberCatalogItem, MemberMenuPage } from '@/features/access/server/member-menu-reads';
import type { CatalogUrlState } from '../shell/catalog-url-params';

export function MemberCatalogView({ query, page }: { query: CatalogUrlState; page: MemberMenuPage<MemberCatalogItem> }) {
  function href(currentPage: number, itemId?: string) {
    const params = new URLSearchParams();
    if (query.q) params.set('q', query.q);
    if (currentPage > 1) params.set('page', String(currentPage));
    if (itemId) params.set('detail', itemId);
    const search = params.toString();
    return search ? `/dashboard/catalog?${search}` : '/dashboard/catalog';
  }

  if (query.detail) {
    const item = page.rows[0];
    return (
      <div data-testid="member-catalog-detail">
        <PageHeading title={item?.nameCn ?? '商品资料'} actions={<ActionLink href={href(query.page)}>返回商品库</ActionLink>} />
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
          {page.rows.map((item) => (
            <tr key={item.itemId}>
              <td>{item.iceCode || '—'}</td>
              <td><Link href={href(page.page, item.itemId)}>{item.nameCn}</Link></td>
              <td>{item.specification || '—'}</td>
              <td>{item.barcode || '—'}</td>
            </tr>
          ))}
        </MemberMenuTable>
      ) : <EmptyState title="没有找到匹配的商品" />}
      <MemberMenuPagination total={page.total} page={page.page} href={href} />
    </div>
  );
}
