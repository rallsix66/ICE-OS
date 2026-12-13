import { WorkspaceReadView } from '@/ui/ice-v4/workspace-read-view';
import type { Metadata } from 'next';
import { DispatchView } from '@/features/domestic-dispatch/dispatch-view';
import { readDispatch } from '@/features/domestic-dispatch/server/reads';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '国内发货' };

export default async function DomesticDispatchPage() {
  const data = await readDispatch();
  return (
    <WorkspaceReadView moduleHref="/dashboard/domestic-dispatch">
      <DispatchView data={data} />
    </WorkspaceReadView>
  );
}
