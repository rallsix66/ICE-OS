import { requireAccessAdmin } from '@/features/access/server/reads';
import {
  integrationDocuments,
  parseIntegrationDocumentId,
  readIntegrationDocument,
} from '@/features/integrations/server/documents';

const headers = {
  'Cache-Control': 'private, no-store',
  Vary: 'Cookie',
  'X-Content-Type-Options': 'nosniff',
};

export async function GET(_request: Request, { params }: { params: Promise<{ document: string }> }) {
  const admin = await requireAccessAdmin().catch(() => null);
  if (!admin) return Response.json({ error: '没有权限下载接口文档' }, { status: 403, headers });

  const id = parseIntegrationDocumentId((await params).document);
  if (!id) return Response.json({ error: '未找到接口文档' }, { status: 404, headers });

  const { fileName, contentType } = integrationDocuments[id];
  try {
    return new Response(await readIntegrationDocument(id), {
      headers: {
        ...headers,
        'Content-Type': contentType,
        'Content-Disposition': `attachment; filename="${fileName}"`,
      },
    });
  } catch {
    return Response.json({ error: '接口文档暂时无法读取' }, { status: 503, headers });
  }
}
