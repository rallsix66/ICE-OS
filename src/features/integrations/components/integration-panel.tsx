import { Braces, ChevronDown, ListFilter } from 'lucide-react';
import { marketLabel } from '@/features/access/types';
import type { getIntegrationManagementAccess } from '@/features/integrations/server/management';
import { Pill } from '@/ui/ice-v4/primitives';
import { CopyIntegrationText, IntegrationTrial } from './integration-controls';
import styles from './integration.module.css';

type ManagementAccess = Awaited<ReturnType<typeof getIntegrationManagementAccess>>;

export function IntegrationPanel({
  protocol,
  origin,
  access: state,
}: {
  protocol: 'rest' | 'mcp';
  origin: string;
  access: ManagementAccess | null;
}) {
  const isRest = protocol === 'rest';
  const endpoint = isRest ? '/api/integrations/crm/v1/product-inventory' : '/api/integrations/mcp';
  const address = origin + endpoint;
  const curl = [
    `curl --get "${origin || '$ICEOS_URL'}${endpoint}"`,
    '  -H "Authorization: Bearer $ICEOS_CRM_API_TOKEN"',
    '  --data-urlencode "iceCode=标准货号"',
  ].join(' \\\n');
  const mcpConfig = [
    '[mcp_servers.iceos_inventory]',
    `url = "${origin || 'https://iceos.example.com'}${endpoint}"`,
    'bearer_token_env_var = "ICEOS_CRM_API_TOKEN"',
  ].join('\n');
  const access = state?.access;
  const warehouses = access?.warehouses.map((warehouse) => `${warehouse.name || warehouse.externalId}（${marketLabel(warehouse.market)}）`).join('、');
  const rows = [
    { label: '商品库', field: 'iceCode, nameCn', read: access?.canViewCatalog, value: null, scope: '已发布商品' },
    { label: '国内库存', field: 'domestic', read: access?.canViewDomesticInventory, value: access ? access.canViewDomesticInventory && access.canViewDomesticInventoryValue : undefined, scope: '聚水潭冻结快照' },
    { label: '海外库存', field: 'overseas', read: access?.canViewInventory, value: access ? access.canViewInventory && access.canViewAmount : undefined, scope: warehouses || '暂无授权仓库' },
    { label: '物流在途', field: 'inTransit', read: access?.canViewShipment, value: access ? access.canViewShipment && access.canViewShipmentValue : undefined, scope: access?.shipmentMarkets.join('、') || '暂无授权市场' },
  ];
  const permissionIssue = !state ? '暂时无法读取接入权限，请稍后刷新重试。' :
    state.status === 'unconfigured' ? '此开发实例尚未配齐接入令牌和专用成员。' :
    state.status === 'forbidden' ? '接入需要启用中的普通成员，并授予商品库和至少一项库存或在途查看权限。' : undefined;

  return (
    <div data-ledger="" className={styles.grid}>
      <section className={styles.card} aria-labelledby="integration-access-heading">
        <header className={styles.cardHeader}>
          <h2 id="integration-access-heading">开放内容与权限</h2>
          <Pill tone={permissionIssue ? 'amber' : 'green'}>{permissionIssue ? '接入未就绪' : '只读'}</Pill>
        </header>
        <div className={styles.codeHeader}>
          <Pill tone={isRest ? 'green' : 'blue'}>{isRest ? 'GET' : 'POST'}</Pill>
          <strong>{isRest ? '商品库存查询' : 'MCP 服务地址'}</strong>
          <CopyIntegrationText caption="复制地址" text={address} />
        </div>
        <pre className={styles.address}>{address}</pre>
        <p className={styles.muted}>
          {isRest ? <>响应中的 <code>products</code> 数组按商品返回库存和货值。</> :
            <>通过 Streamable HTTP 调用 <code>get_product_inventory</code>，结果位于 <code>structuredContent.products</code>。</>}
        </p>
        <div className={styles.tableScroll} tabIndex={0} role="region" aria-label="接口数据权限表" data-workspace-scroll>
          <table className={styles.permissions}>
            <thead><tr><th scope="col">数据内容</th><th scope="col">返回字段</th><th scope="col">查看</th><th scope="col">货值</th><th scope="col">可读范围</th></tr></thead>
            <tbody>
              {rows.map(({ label, field, read, value, scope }) => (
                <tr key={label}>
                  <th scope="row">{label}</th><td data-label="返回字段"><code>{field}</code></td>
                  <td data-label="查看"><Permission permission={read} /></td><td data-label="货值"><Permission permission={value} /></td>
                  <td data-label="可读范围">{read ? scope : read === false ? '—' : '待核实'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className={styles.muted}>
          REST API 和 MCP 共用专用成员权限{access?.roleName ? `，当前角色为「${access.roleName}」` : ''}。
        </p>
        {permissionIssue ? <p className={styles.notice} role="status">{permissionIssue}</p> : null}
        <details className={styles.disclosure}>
          <summary><ListFilter size={16} aria-hidden="true" /> 返回字段说明 <ChevronDown className={styles.chevron} size={16} aria-hidden="true" /></summary>
          <dl className={styles.definitions}>
            <div><dt><code>quantity</code></dt><dd>该库存来源的数量。</dd></div>
            <div><dt><code>valueCny</code></dt><dd>人民币估算货值，仅在拥有该来源的金额权限时返回。</dd></div>
            <div><dt><code>status</code> <code>valueStatus</code></dt><dd>表示数量和货值的完整性。<code>known</code> 为已知，<code>partial</code> 为已知小计，<code>unknown</code> 为待核。</dd></div>
            <div><dt><code>fileDates</code> <code>observedAt</code></dt><dd>国内显示快照文件日期，海外和在途显示各自的观测时间。</dd></div>
          </dl>
        </details>
      </section>
      <IntegrationTrial protocol={protocol} enabled={state?.status === 'ready'} />
      <section className={`${styles.card} ${styles.guide}`} aria-labelledby="integration-guide-heading">
        <header className={styles.cardHeader}>
          <h2 id="integration-guide-heading">{isRest ? 'REST 接入说明' : 'MCP 接入说明'}</h2>
        </header>
        <div className={styles.codeHeader}>
          <Braces size={16} aria-hidden="true" />
          <strong>{isRest ? '请求示例' : 'Codex 配置示例'}</strong>
          <CopyIntegrationText caption={isRest ? '复制示例' : '复制配置'} text={isRest ? curl : mcpConfig} />
        </div>
        <pre className={styles.codeBlock}>{isRest ? curl : mcpConfig}</pre>
        {isRest ? null :
          <p className={styles.muted}>通过 <code>tools/list</code> 发现 <code>get_product_inventory</code>。可请客户端查询某个标准货号的国内、海外及在途库存和货值。</p>}
        <dl className={styles.definitions}>
          <div><dt><code>iceCode</code></dt><dd>完整标准货号，区分大小写。省略时按页读取。</dd></div>
          <div><dt><code>page</code></dt><dd>默认第 1 页，每页最多 50 个商品。</dd></div>
        </dl>
      </section>
    </div>
  );
}

function Permission({ permission }: { permission: boolean | null | undefined }) {
  if (permission === null) return <span className={styles.muted}>不适用</span>;
  if (permission === undefined) return <Pill tone="amber">待核实</Pill>;
  return <Pill tone={permission ? 'green' : 'neutral'}>{permission ? '已授权' : '未授权'}</Pill>;
}
