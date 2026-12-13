import type { Metadata } from 'next';
import { WorkspaceReadView } from '@/ui/ice-v4/workspace-read-view';
import { IntegrationCallsView } from '@/features/operations/components/integration-calls-view';
import { parseIntegrationCallsQuery } from '@/features/operations/integration-calls-query';
import { OperationsUnavailable } from '@/features/operations/components/operations-view';
import { requireOperationsAdmin } from '@/features/operations/server/reads';
import { OPERATION_PAGE_SIZE } from '@/features/operations/model';
import { listIntegrationCalls } from '@/features/integrations/server/call-records';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '操作记录 · 接口调用' };

export default async function IntegrationCallsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const identity = await requireOperationsAdmin().catch(() => null);
  if (!identity) return <OperationsUnavailable kind="forbidden" />;

  const query = parseIntegrationCallsQuery(await searchParams);
  const result = await listIntegrationCalls(identity, {
    protocol: query.protocol,
    outcome: query.outcome,
    limit: OPERATION_PAGE_SIZE,
    offset: (query.page - 1) * OPERATION_PAGE_SIZE,
  }).catch(() => null);

  const view = <IntegrationCallsView query={query} result={result} />;
  return result ? <WorkspaceReadView moduleHref="/dashboard/operations">{view}</WorkspaceReadView> : view;
}
