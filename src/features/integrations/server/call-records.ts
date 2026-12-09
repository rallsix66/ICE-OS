import 'server-only';

import { randomUUID } from 'node:crypto';
import { withAppDb, withReadOnlyAppDb, type DbIdentity } from '@/lib/database/app-db';

export interface IntegrationCallInput {
  protocol: 'rest' | 'mcp';
  source: 'management' | 'external';
  iceCode: string | null;
  page: number | null;
  status: number;
  errorCode?: string | null;
  matched?: number | null;
  returned?: number | null;
  durationMs: number;
}

export interface IntegrationCallRecord extends Required<IntegrationCallInput> {
  id: string;
  at: Date;
}

interface IntegrationCallListInput {
  limit: number;
  offset: number;
  protocol?: IntegrationCallInput['protocol'];
  outcome?: 'success' | 'failure';
}

const columns = `id, called_at AS at, protocol, source, ice_code AS "iceCode",
  page, http_status AS status, error_code AS "errorCode", matched, returned,
  duration_ms AS "durationMs"`;

export async function recordIntegrationCall(
  identity: DbIdentity,
  input: IntegrationCallInput,
): Promise<string> {
  const id = randomUUID();
  await withAppDb(identity, async (client) => {
    await client.query(
      `INSERT INTO catalog.integration_call
        (id, protocol, source, ice_code, page, http_status, error_code, matched, returned, duration_ms)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        id, input.protocol, input.source, input.iceCode, input.page, input.status,
        input.errorCode ?? null, input.matched ?? null, input.returned ?? null, input.durationMs,
      ],
    );
  });
  return id;
}

export async function listIntegrationCalls(identity: DbIdentity, input: IntegrationCallListInput) {
  return withReadOnlyAppDb(identity, async (client) => {
    const { rows } = await client.query<IntegrationCallRecord>(
      `SELECT ${columns}
        FROM catalog.integration_call
        WHERE ($1::text IS NULL OR protocol = $1)
          AND ($2::boolean IS NULL OR (http_status BETWEEN 200 AND 299 AND error_code IS NULL) = $2)
        ORDER BY called_at DESC, id DESC
        LIMIT $3 OFFSET $4`,
      [input.protocol ?? null, input.outcome ? input.outcome === 'success' : null, input.limit + 1, input.offset],
    );
    return { rows: rows.slice(0, input.limit), hasNext: rows.length > input.limit };
  });
}

export async function getIntegrationCall(identity: DbIdentity, id: string): Promise<IntegrationCallRecord | null> {
  return withReadOnlyAppDb(identity, async (client) => {
    const { rows } = await client.query<IntegrationCallRecord>(
      `SELECT ${columns} FROM catalog.integration_call WHERE id = $1`,
      [id],
    );
    return rows[0] ?? null;
  });
}
