import { WorkspaceReadView } from '@/ui/ice-v4/workspace-read-view';
import type { Metadata } from 'next';
import { z } from 'zod';
import { DispatchView } from '@/features/domestic-dispatch/dispatch-view';
import { readDispatch } from '@/features/domestic-dispatch/server/reads';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '国内发货' };

export default async function DomesticDispatchPage({ searchParams }: {
  searchParams: Promise<{ tab?: string | string[]; order?: string | string[]; q?: string | string[]; page?: string | string[] }>;
}) {
  const params = await searchParams;
  const orderId = z.uuid().safeParse(params.order).data;
  const q = z.string().trim().max(120).catch('').parse(params.q);
  const page = z.coerce.number().int().min(1).max(1_000_000).catch(1).parse(params.page);
  const { data, history } = await readDispatch(params.tab === 'archived' || orderId ? { q, page, orderId } : undefined);
  return (
    <WorkspaceReadView moduleHref="/dashboard/domestic-dispatch">
      <DispatchView data={data} initialHistory={history} initialHistoryQuery={q} />
    </WorkspaceReadView>
  );
}
