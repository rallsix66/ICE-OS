import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { getCrmInventoryAccess } from '@/features/integrations/crm/auth';
import { inventoryQueryIceCode, inventoryQueryPage } from '@/features/integrations/crm/product-inventory-input';
import { runLoggedInventoryQuery } from '@/features/integrations/server/inventory-query';

const inputSchema = z.strictObject({
  page: inventoryQueryPage.optional().describe('Page number, defaults to 1. Each page contains up to 50 products.'),
  iceCode: inventoryQueryIceCode.describe('Exact, case-sensitive ICE product code. Omit to list published products.'),
});

export async function POST(request: Request) {
  const headers = new Headers({ 'Cache-Control': 'private, no-store' });
  const origin = request.headers.get('origin');
  const siteOrigin = URL.parse(process.env.P0_02_BETTER_AUTH_URL ?? '')?.origin;
  if (origin !== null && (origin === 'null' || origin !== siteOrigin)) {
    return Response.json({ error: 'forbidden_origin' }, { status: 403, headers });
  }

  try {
    const auth = await getCrmInventoryAccess(request);
    if (!auth.ok) {
      const errors = { 401: 'unauthorized', 403: 'forbidden', 503: 'service_unavailable' } as const;
      if (auth.status === 401) headers.set('WWW-Authenticate', 'Bearer realm="ICEOS CRM"');
      return Response.json({ error: errors[auth.status] }, { status: auth.status, headers });
    }

    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: 'iceos-inventory', version: '1.0.0' });
      server.registerTool('get_product_inventory', {
        description: 'Read authorized domestic, overseas and in-transit inventory and their CNY values for ICEOS products. Missing sections or values indicate that the member lacks permission. Use status and valueStatus to distinguish known, partial and unknown data.',
        inputSchema,
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      }, async ({ page = 1, iceCode }) => {
        try {
          const outcome = await runLoggedInventoryQuery(auth, auth.identity, {
            protocol: 'mcp', source: 'external', iceCode: iceCode ?? null, page,
          });
          if (outcome.status !== 200) {
            return { isError: true, content: [{ type: 'text', text: outcome.error }] };
          }
          const { result } = outcome;
          return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
        } catch {
          console.error('MCP product inventory call could not be recorded');
          return {
            isError: true,
            content: [{ type: 'text', text: 'service_unavailable' }],
          };
        }
      });
      return server;
    });

    const response = await handler.fetch(request);
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  } catch {
    console.error('MCP product inventory request failed');
    return Response.json({ error: 'service_unavailable' }, { status: 503, headers });
  }
}
