import type { IntegrationCallRecord } from '@/features/integrations/server/call-records';
import { OPERATION_PAGE_SIZE } from './model';

export const INTEGRATION_CALLS_HREF = '/dashboard/operations/calls';

export type CallsQuery = {
  protocol?: IntegrationCallRecord['protocol'];
  outcome?: 'success' | 'failure';
  page: number;
};

export function parseIntegrationCallsQuery({ page, protocol, outcome }: Record<string, string | string[] | undefined>): CallsQuery {
  const requestedPage = typeof page === 'string' && /^[1-9]\d*$/.test(page) ? Number(page) : 1;
  return {
    protocol: protocol === 'rest' || protocol === 'mcp' ? protocol : undefined,
    outcome: outcome === 'success' || outcome === 'failure' ? outcome : undefined,
    page: Number.isSafeInteger(requestedPage * OPERATION_PAGE_SIZE) ? requestedPage : 1,
  };
}

export function callsHref(query: CallsQuery, page = query.page, id?: string) {
  const params = new URLSearchParams();
  if (query.protocol) params.set('protocol', query.protocol);
  if (query.outcome) params.set('outcome', query.outcome);
  if (page > 1) params.set('page', String(page));
  const path = id ? `${INTEGRATION_CALLS_HREF}/${id}` : INTEGRATION_CALLS_HREF;
  return params.size ? `${path}?${params}` : path;
}
