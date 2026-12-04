import { MemberMenuPagination, MemberMenuTable } from '@/features/access/components/member-menu-view';
import type { MemberMenuPage, MemberOperationRecord } from '@/features/access/server/member-menu-reads';
import { EmptyState, PageHeading, StatusDot } from '@/ui/ice-v4/data-surface';
import surface from '@/ui/ice-v4/data-surface.module.css';
import { buildOperationHref, formatOperationTime, type OperationQueryState } from '../model';

const OUTCOMES = {
  pending: { label: '待复核', tone: 'amber' },
  approved: { label: '已采纳', tone: 'green' },
  rejected: { label: '未采纳', tone: 'red' },
  superseded: { label: '已替代', tone: 'neutral' },
} as const;

export function MemberOperationsView({
  query, page, rangeInvalid, readError,
}: {
  query: OperationQueryState;
  page: MemberMenuPage<MemberOperationRecord> | null;
  rangeInvalid: boolean;
  readError: boolean;
}) {
  return (
    <div data-testid="member-operations-page">
      <PageHeading title="操作记录" meta="本人提交的库存对应建议与处理结果" />
      <form action="/dashboard/operations" className={surface.toolbar}>
        <label className={surface.search}>
          <span className={surface.srOnly}>搜索操作记录</span>
          <input type="search" name="q" maxLength={120} defaultValue={query.q} placeholder="SKU、商品或仓库" className={surface.searchInput} />
        </label>
        <label className={surface.selectWrap}><span className={surface.srOnly}>开始日期</span><input type="date" name="from" defaultValue={query.from} className={surface.select} /></label>
        <label className={surface.selectWrap}><span className={surface.srOnly}>结束日期</span><input type="date" name="to" defaultValue={query.to} className={surface.select} /></label>
        <button type="submit" className={surface.button}>查询</button>
      </form>
      {rangeInvalid ? <EmptyState title="开始日期不能晚于结束日期" /> : readError ? (
        <EmptyState title="操作记录暂时读取失败" />
      ) : page && page.rows.length > 0 ? (
        <MemberMenuTable label="本人操作记录" headings={['提交时间', '仓库', '来源 SKU', '建议商品', '处理结果']}>
          {page.rows.map((record) => (
            <tr key={record.id}>
              <td>{formatOperationTime(record.at)}</td>
              <td>{record.warehouseName}</td>
              <td>{record.externalSku}</td>
              <td>{[record.iceCode, record.nameCn].filter(Boolean).join(' ') || '—'}</td>
              <td><StatusDot tone={OUTCOMES[record.status].tone}>{OUTCOMES[record.status].label}</StatusDot></td>
            </tr>
          ))}
        </MemberMenuTable>
      ) : <EmptyState title="没有符合条件的建议记录" />}
      {page && <MemberMenuPagination total={page.total} page={page.page} href={(nextPage) => buildOperationHref(query, { page: nextPage })} />}
    </div>
  );
}
