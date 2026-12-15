import type { Metadata } from 'next';
import Link from 'next/link';
import { BookOpen, Braces, Network } from 'lucide-react';
import { requireAccessAdmin } from '@/features/access/server/reads';
import { IntegrationPanel } from '@/features/integrations/components/integration-panel';
import styles from '@/features/integrations/components/integration.module.css';
import { getIntegrationManagementAccess } from '@/features/integrations/server/management';
import { PageHeading } from '@/ui/ice-v4/data-surface';
import { WorkspaceReadView } from '@/ui/ice-v4/workspace-read-view';
import surface from '@/ui/ice-v4/data-surface.module.css';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '接口管理' };

export default async function IntegrationManagementPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string | string[] }>;
}) {
  const admin = await requireAccessAdmin().catch(() => null);
  if (!admin) {
    return (
      <div className={styles.page}>
        <PageHeading title="接口管理" />
        <section className={styles.card} data-testid="integration-access-denied">
          <p className={styles.muted}>当前账号没有权限使用接口管理。</p>
          <Link className={surface.button} href="/dashboard">返回工作台</Link>
        </section>
      </div>
    );
  }

  const { tab } = await searchParams;
  const protocol = tab === 'mcp' ? 'mcp' : 'rest';
  const access = await getIntegrationManagementAccess().catch(() => null);
  const origin = URL.parse(process.env.P0_02_BETTER_AUTH_URL ?? '')?.origin ?? '';

  const view = (
    <div className={styles.page} data-testid="integration-management">
      <PageHeading
        title="接口管理"
        actions={
          <Link
            className={surface.button}
            href={protocol === 'mcp' ? '/dashboard/integrations/docs?tab=mcp' : '/dashboard/integrations/docs'}
          >
            <BookOpen size={16} aria-hidden="true" /> 接入文档
          </Link>
        }
      />
      <nav className={styles.tabs} data-segments="" aria-label="接口管理页签">
        <Link href="/dashboard/integrations" aria-current={protocol === 'rest' ? 'page' : undefined}>
          <Braces size={16} aria-hidden="true" /> REST API
        </Link>
        <Link href="/dashboard/integrations?tab=mcp" aria-current={protocol === 'mcp' ? 'page' : undefined}>
          <Network size={16} aria-hidden="true" /> MCP 工具
        </Link>
      </nav>
      <IntegrationPanel key={protocol} protocol={protocol} origin={origin} access={access} />
    </div>
  );
  return access ? <WorkspaceReadView moduleHref="/dashboard/integrations">{view}</WorkspaceReadView> : view;
}
