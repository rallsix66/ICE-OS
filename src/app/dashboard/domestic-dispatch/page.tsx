import type { Metadata } from 'next';
import { requireSupplyChainMenu } from '@/features/access/server/reads';
import { PageHeading } from '@/ui/ice-v4/data-surface';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '国内发货' };

export default async function DomesticDispatchPage() {
  await requireSupplyChainMenu('domestic_dispatch');
  return <PageHeading title="国内发货" meta="功能尚未开放。" />;
}
