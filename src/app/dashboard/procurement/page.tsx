import type { Metadata } from 'next';
import { ProcurementView } from '@/features/procurement/procurement-view';
import { readProcurement } from '@/features/procurement/server/reads';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '采购下单' };

export default async function ProcurementPage() {
  return <ProcurementView data={await readProcurement()} />;
}
