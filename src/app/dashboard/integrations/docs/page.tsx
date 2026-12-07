import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft, Download } from 'lucide-react';
import { Marked, Renderer } from 'marked';
import { requireAccessAdmin } from '@/features/access/server/reads';
import {
  integrationDocuments,
  parseIntegrationDocumentId,
  readIntegrationDocument,
} from '@/features/integrations/server/documents';
import { PageHeading } from '@/ui/ice-v4/data-surface';
import surface from '@/ui/ice-v4/data-surface.module.css';
import styles from './docs.module.css';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '接口接入文档' };

const docsPath = '/dashboard/integrations/docs';
const downloadPath = '/api/integrations/docs';

export default async function IntegrationDocsPage({
  searchParams,
}: {
  searchParams: Promise<{ document?: string | string[]; tab?: string | string[] }>;
}) {
  if (!await requireAccessAdmin().catch(() => null)) notFound();
  const { document, tab } = await searchParams;
  const id = document === undefined ? 'guide' : parseIntegrationDocumentId(document);
  if (!id) notFound();
  const entry = integrationDocuments[id];
  const mcpTab = tab === 'mcp';
  const backHref = mcpTab ? '/dashboard/integrations?tab=mcp' : '/dashboard/integrations';
  const source = await readIntegrationDocument(id).catch(() => null);

  let html;
  if (source !== null && id !== 'openapi') {
    const renderer = new Renderer();
    renderer.html = () => '';
    renderer.heading = function ({ depth, text, tokens }) {
      if (depth === 1) return '';
      const anchor = text.toLowerCase().replace(/[^\p{L}\p{N} -]/gu, '').trim().replace(/ +/g, '-');
      return `<h${depth} id="${anchor}">${this.parser.parseInline(tokens)}</h${depth}>`;
    };
    renderer.link = function (link) {
      const [fileName, fragment] = link.href.split('#', 2);
      const linked = Object.entries(integrationDocuments).find(([, doc]) => './' + doc.fileName === fileName);
      if (linked) {
        const [linkedId] = linked;
        const params = new URLSearchParams({ document: linkedId });
        if (mcpTab) params.set('tab', 'mcp');
        const href = linkedId === 'openapi'
          ? `${downloadPath}/openapi`
          : `${docsPath}?${params}${fragment ? '#' + encodeURIComponent(fragment) : ''}`;
        return Renderer.prototype.link.call(this, { ...link, href });
      }
      if (link.href.startsWith('#') || /^https?:\/\//i.test(link.href)) {
        return Renderer.prototype.link.call(this, link);
      }
      return this.parser.parseInline(link.tokens);
    };
    html = new Marked({ gfm: true, async: false, renderer }).parse(source, { async: false });
  }

  return (
    <div className={styles.page}>
      <Link className={`${surface.button} ${styles.back}`} href={backHref}>
        <ArrowLeft size={16} aria-hidden="true" /> 返回接口管理
      </Link>
      <PageHeading
        title={entry.title}
        actions={
          <div className={styles.downloads}>
            {id !== 'openapi' ? (
              <a className={surface.button} href={`${downloadPath}/${id}`}>
                <Download size={16} aria-hidden="true" /> 下载 Markdown
              </a>
            ) : null}
            <a className={surface.button} href={`${downloadPath}/openapi`}>
              <Download size={16} aria-hidden="true" /> 下载 OpenAPI
            </a>
          </div>
        }
      />
      {source === null ? (
        <p className={styles.document} role="alert">暂时无法加载接入文档。</p>
      ) : id === 'openapi' ? (
        <article className={styles.document}><pre><code>{source}</code></pre></article>
      ) : (
        <article className={styles.document} dangerouslySetInnerHTML={{ __html: html ?? '' }} />
      )}
    </div>
  );
}
