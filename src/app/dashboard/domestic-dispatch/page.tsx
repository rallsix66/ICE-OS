import type { Metadata } from 'next';
import { DispatchView } from '@/features/domestic-dispatch/dispatch-view';
import { readDispatch } from '@/features/domestic-dispatch/server/reads';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '国内发货' };

export default async function DomesticDispatchPage() {
  const data = await readDispatch();
  return <DispatchView data={data} />;
}
