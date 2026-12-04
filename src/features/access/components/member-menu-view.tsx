import type { ReactNode } from 'react';
import Link from 'next/link';
import surface from '@/ui/ice-v4/data-surface.module.css';
import styles from './member-menu-view.module.css';

export function MemberMenuTable({ label, headings, children }: { label: string; headings: string[]; children: ReactNode }) {
  return (
    <div className={styles.tablePanel}>
      <table className={styles.table} aria-label={label}>
        <thead><tr>{headings.map((heading) => <th key={heading} scope="col">{heading}</th>)}</tr></thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

export function MemberMenuPagination({ total, page, href }: { total: number; page: number; href: (page: number) => string }) {
  const lastPage = Math.ceil(total / 50);
  if (lastPage < 2) return null;
  return (
    <nav className={surface.pager} aria-label="列表分页">
      <span className={surface.pagerInfo}>第 {page} / {lastPage} 页，共 {total} 条</span>
      <span className={surface.pagerNav}>
        {page > 1 && <Link className={surface.pageBtn} href={href(page - 1)}>上一页</Link>}
        {page < lastPage && <Link className={surface.pageBtn} href={href(page + 1)}>下一页</Link>}
      </span>
    </nav>
  );
}
