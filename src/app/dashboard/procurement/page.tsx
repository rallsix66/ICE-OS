import type { Metadata } from 'next';
import { requireSupplyChainMenu } from '@/features/access/server/reads';
import { PageHeading } from '@/ui/ice-v4/data-surface';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '采购下单' };

export default async function ProcurementPage() {
  await requireSupplyChainMenu('procurement');
  return <PageHeading title="采购下单" meta="功能尚未开放。" />;
}
