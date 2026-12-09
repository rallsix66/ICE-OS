import { z } from 'zod';
import { getCrmInventoryAccess } from '@/features/integrations/crm/auth';
import { inventoryQueryIceCode, inventoryQueryPage } from '@/features/integrations/crm/product-inventory-input';
import { runLoggedInventoryQuery } from '@/features/integrations/server/inventory-query';

const querySchema = z.strictObject({
  page: z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(inventoryQueryPage).optional(),
  iceCode: inventoryQueryIceCode,
});

function json(body: unknown, status = 200) {
  const headers = new Headers({ 'Cache-Control': 'private, no-store' });
  if (status === 401) headers.set('WWW-Authenticate', 'Bearer realm="ICEOS CRM"');
  return Response.json(body, { status, headers });
}

export async function GET(request: Request) {
  try {
    const auth = await getCrmInventoryAccess(request);
    if (!auth.ok) {
      const codes = { 401: 'unauthorized', 403: 'forbidden', 503: 'service_unavailable' } as const;
      return json({ error: codes[auth.status] }, auth.status);
    }

    const params = new URL(request.url).searchParams;
    const parsed = querySchema.safeParse(Object.fromEntries(params));
    if (!parsed.success || params.size !== new Set(params.keys()).size) {
      return json({ error: 'invalid_query' }, 400);
    }

    const { iceCode, page = 1 } = parsed.data;
    const outcome = await runLoggedInventoryQuery(auth, auth.identity, {
      protocol: 'rest', source: 'external', iceCode: iceCode ?? null, page,
    });
    return outcome.status === 200 ? json(outcome.result) : json({ error: outcome.error }, outcome.status);
  } catch (error) {
    if (error instanceof Error && error.message === 'CATALOG_FORBIDDEN') {
      return json({ error: 'forbidden' }, 403);
    }
    // Log the database error code only. Connection details and request credentials stay private.
    const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
      ? error.code : 'READ_FAILED';
    console.error('CRM product inventory read failed', code);
    return json({ error: 'service_unavailable' }, 503);
  }
}
