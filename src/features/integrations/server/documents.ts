import 'server-only';

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const integrationDocuments = {
  guide: {
    title: 'ICEOS 商品库存接入指南',
    fileName: 'iceos-integration-guide.md',
    contentType: 'text/markdown; charset=utf-8',
  },
  rest: {
    title: 'REST API 接口说明',
    fileName: 'crm-product-inventory-api.md',
    contentType: 'text/markdown; charset=utf-8',
  },
  mcp: {
    title: 'MCP 接入说明',
    fileName: 'iceos-inventory-mcp.md',
    contentType: 'text/markdown; charset=utf-8',
  },
  openapi: {
    title: 'REST OpenAPI 3.1 定义',
    fileName: 'iceos-product-inventory.openapi.json',
    contentType: 'application/json; charset=utf-8',
  },
} as const;

export type IntegrationDocumentId = keyof typeof integrationDocuments;

export function parseIntegrationDocumentId(value: unknown): IntegrationDocumentId | null {
  return Object.keys(integrationDocuments).find(
    (id): id is IntegrationDocumentId => id === value,
  ) ?? null;
}

export function readIntegrationDocument(id: IntegrationDocumentId): Promise<string> {
  return readFile(join(process.cwd(), 'docs', 'inventory', integrationDocuments[id].fileName), 'utf8');
}
