import { WorkspaceReadView } from '@/ui/ice-v4/workspace-read-view';
import type { Metadata } from 'next';
import { ProcurementView } from '@/features/procurement/procurement-view';
import { readProcurement } from '@/features/procurement/server/reads';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '采购下单' };

export default async function ProcurementPage() {
  return (
    <WorkspaceReadView moduleHref="/dashboard/procurement">
      <ProcurementView data={await readProcurement()} />
    </WorkspaceReadView>
  );
}
