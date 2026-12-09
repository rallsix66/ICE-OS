import 'server-only';

import type { MyInventoryAccessDto } from '@/features/access/types';
import type { DbIdentity } from '@/lib/database/app-db';
import { getCrmProductInventory } from '../crm/product-inventory';
import { recordIntegrationCall, type IntegrationCallInput } from './call-records';

export type IntegrationInventoryResult = Awaited<ReturnType<typeof getCrmProductInventory>>;
type InventoryQueryOutcome =
  | { status: 200; result: IntegrationInventoryResult }
  | { status: 403 | 503; error: 'forbidden' | 'service_unavailable' };

type CallContext = Pick<IntegrationCallInput, 'protocol' | 'source' | 'iceCode' | 'page'>;

export async function runLoggedInventoryQuery(
  member: { identity: DbIdentity; access: MyInventoryAccessDto },
  actor: DbIdentity,
  call: CallContext & { page: number },
) {
  const started = performance.now();
  let outcome: InventoryQueryOutcome;
  try {
    const result = await getCrmProductInventory(member.identity, member.access, {
      page: call.page,
      iceCode: call.iceCode ?? undefined,
    });
    outcome = { status: 200, result };
  } catch (error) {
    if (error instanceof Error && error.message === 'CATALOG_FORBIDDEN') {
      outcome = { status: 403, error: 'forbidden' };
    } else {
      console.error('Integration product inventory read failed', call.protocol);
      outcome = { status: 503, error: 'service_unavailable' };
    }
  }

  const recordId = await recordIntegrationCall(actor, {
    ...call,
    // MCP reports tool execution errors inside a successful HTTP response.
    status: call.protocol === 'mcp' ? 200 : outcome.status,
    errorCode: 'error' in outcome ? outcome.error : null,
    matched: 'result' in outcome ? outcome.result.total : null,
    returned: 'result' in outcome ? outcome.result.products.length : null,
    durationMs: Math.round(performance.now() - started),
  });
  return { ...outcome, recordId };
}
