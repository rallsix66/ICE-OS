import type { Metadata } from 'next';
import { WorkspaceReadView } from '@/ui/ice-v4/workspace-read-view';
import { z } from 'zod';
import { getIntegrationCall } from '@/features/integrations/server/call-records';
import { IntegrationCallDetailView } from '@/features/operations/components/integration-calls-view';
import { OperationsUnavailable } from '@/features/operations/components/operations-view';
import { callsHref, parseIntegrationCallsQuery } from '@/features/operations/integration-calls-query';
import { requireOperationsAdmin } from '@/features/operations/server/reads';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '操作记录 · 接口调用详情' };

export default async function IntegrationCallDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const identity = await requireOperationsAdmin().catch(() => null);
  if (!identity) return <OperationsUnavailable kind="forbidden" />;

  const [{ id }, filters] = await Promise.all([params, searchParams]);
  const parsedId = z.uuid().safeParse(id);
  const record = parsedId.success
    ? await getIntegrationCall(identity, parsedId.data).catch(() => undefined)
    : null;

  const view = <IntegrationCallDetailView record={record} returnHref={callsHref(parseIntegrationCallsQuery(filters))} />;
  return record ? <WorkspaceReadView moduleHref="/dashboard/operations">{view}</WorkspaceReadView> : view;
}
