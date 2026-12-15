import { MemberMenuTable } from '@/features/access/components/member-menu-view';
import type { MemberSyncSource } from '@/features/access/server/member-menu-reads';
import { readCurrentProductSourceReaderStatus } from '@/features/catalog/product-source/service';
import { PageHeading, StatusDot } from '@/ui/ice-v4/data-surface';
import { loadDomesticSource } from '../domestic/snapshot';
import { formatTimestamp, runStatusDisplay, type Tone } from '../model';

function readStatus(status: string | null | undefined): { label: string; tone: Tone } {
  if (status === 'success' || status === 'captured') return { label: '已读取', tone: 'green' };
  if (status === 'unchanged') return { label: '来源无变化', tone: 'green' };
  return runStatusDisplay(status);
}

export async function MemberSyncView({ sources }: { sources: MemberSyncSource[] }) {
  const productSource = readCurrentProductSourceReaderStatus();
  const domesticDates = await loadDomesticSource()
    .then(({ records }) => [...new Set(records.map((record) => record.fileDate))].sort())
    .catch(() => null);

  const overseas = sources.find((row) => row.source === 'overseas_inventory');
  const shipment = sources.find((row) => row.source === 'shipment');
  const price = sources.find((row) => row.source === 'item_price');
  const rows: readonly {
    title: string;
    status: { label: string; tone: Tone };
    date: string;
  }[] = [
    {
      title: '海外库存',
      status: runStatusDisplay(overseas?.status),
      date: formatTimestamp(overseas?.observed_at?.toISOString()),
    },
    {
      title: '国内库存快照',
      status: domesticDates?.length ? { label: '已读取快照', tone: 'green' } : { label: '快照未读到', tone: 'neutral' },
      date: domesticDates?.join('、') ?? '',
    },
    {
      title: '物流在途',
      status: readStatus(shipment?.status),
      date: formatTimestamp(shipment?.observed_at?.toISOString()),
    },
    {
      title: '商品库更新',
      status: readStatus(productSource?.lastResult),
      date: formatTimestamp(productSource?.capturedAt),
    },
    {
      title: '成本价格与图片',
      status: readStatus(price?.status),
      date: formatTimestamp(price?.observed_at?.toISOString()),
    },
  ];

  return <SyncStatusTable rows={rows} />;
}

export function SyncStatusTable({ rows }: { rows: readonly {
  title: string; status: { label: string; tone: Tone }; date: string;
}[] }) {
  return (
    <div data-ledger="" data-testid="member-sync-page">
      <PageHeading title="数据同步" meta="来源读取状态 · 北京时间" />
      <MemberMenuTable label="来源读取状态" headings={['数据来源', '最近状态', '数据时间']}>
        {rows.map((row) => (
          <tr key={row.title} data-pending={row.status.tone === 'amber'}>
            <td data-label="数据来源">{row.title}</td>
            <td data-label="最近状态"><StatusDot tone={row.status.tone}>{row.status.label}</StatusDot></td>
            <td data-label="数据时间">{row.date || <span data-unknown="true">未提供</span>}</td>
          </tr>
        ))}
      </MemberMenuTable>
    </div>
  );
}
