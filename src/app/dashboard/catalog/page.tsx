import { ActionLink } from '@/ui/ice-v4/action-link';
import { PageHeading } from '@/ui/ice-v4/data-surface';
import { WorkspaceReadView } from '@/ui/ice-v4/workspace-read-view';
import styles from '@/features/catalog/components/catalog-content.module.css';
import { DetailRetryButton } from '@/features/catalog/components/detail-retry-button';
import { MemberCatalogView } from '@/features/catalog/components/member-catalog-view';
import { getInventoryAccessV3ForIdentity } from '@/features/access/server/reads';
import { getMemberCatalogItems } from '@/features/access/server/member-menu-reads';
import { getCurrentActiveUser } from '@/lib/auth';
import { getCatalogListPage } from '@/features/catalog/service';
import { getCatalogIssuePendingPreview } from '@/features/catalog/issues/service';
import { CatalogShell } from '@/features/catalog/shell/catalog-shell';
import { CatalogDirectShell } from '@/features/catalog/shell/catalog-direct-shell';
import {
  parseCatalogSearchParams,
  searchParamsToUrlSearchParams,
  type CatalogUrlState,
} from '@/features/catalog/shell/catalog-url-params';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

type ListFailureKind = 'unavailable' | 'forbidden' | 'read_failed';

/**
 * R6：主查询失败不再 catch 成 null 后吞成一句“需要启用的管理员账号…”。
 * 未启用 / 无权限 / 读取失败三种原因分开表达，读取失败给出重试；每种都保留安全返回。
 */
function classifyListFailure(error: unknown): ListFailureKind {
  const message = error instanceof Error ? error.message : '';
  if (message === 'CATALOG_UNAVAILABLE') return 'unavailable';
  if (message === 'CATALOG_FORBIDDEN') return 'forbidden';
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === '42501') return 'forbidden';
  if (message.includes('未登录') || message.includes('停用') || message.includes('无权限') || message.includes('权限')) return 'forbidden';
  return 'read_failed';
}

function classifyItemsLoadFailure(errorText: string | null | undefined): ListFailureKind {
  const message = errorText ?? '';
  // service 把 SQLSTATE 42501 归为“读取被拒绝（权限不足）”；其余按网络/传输失败处理。
  if (message.includes('权限') || message.includes('拒绝')) return 'forbidden';
  return 'read_failed';
}

function ListErrorState({ kind }: { kind: ListFailureKind }) {
  const readFailed = kind === 'read_failed';
  const title = readFailed
    ? '商品资料读取失败（网络或传输异常）'
    : kind === 'unavailable'
      ? '商品资料暂未启用'
      : '商品资料不可用';
  const message = readFailed
    ? '本次读取因网络或传输异常中断；这不等于资料不存在或无权限。可重试，或返回商品库继续浏览。'
    : kind === 'unavailable'
      ? '商品资料仅在独立本地平台模式中可用；当前运行环境未启用该能力。这不是“没有记录”，也不当作 0 项。'
      : '账号没有访问权限，或所请求的资料不存在。';
  return (
    <div
      className={styles.page}
      data-testid="catalog-list-error"
      data-error-kind={kind}
      aria-label="商品资料读取状态"
    >
      <PageHeading title={title} />
      <section className={styles.panel}>
        <div className={styles.panelBody}>
          <p className={styles.lead}>{message}</p>
          <div className={styles.actionRow}>
            {readFailed && <DetailRetryButton />}
            <ActionLink href="/dashboard/catalog">返回商品库</ActionLink>
          </div>
        </div>
      </section>
    </div>
  );
}

export default async function CatalogPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const initialUrl: CatalogUrlState = parseCatalogSearchParams(searchParamsToUrlSearchParams(sp));
  const activeUser = await getCurrentActiveUser().catch(() => null);
  if (!activeUser) return <ListErrorState kind="forbidden" />;
  if (activeUser.roleName !== 'admin') {
    let page, access;
    try {
      const identity = { profileUserId: activeUser.id };
      [page, access] = await Promise.all([
        getMemberCatalogItems(identity, {
          search: initialUrl.q.slice(0, 120),
          page: initialUrl.page,
          itemId: initialUrl.detail || undefined,
        }),
        getInventoryAccessV3ForIdentity(identity),
      ]);
    } catch (error) {
      return <ListErrorState kind={classifyListFailure(error)} />;
    }
    return (
      <WorkspaceReadView moduleHref="/dashboard/catalog">
        <MemberCatalogView query={initialUrl} page={page}
          canEdit={access?.permissions.includes('catalog.edit')}
          canViewCost={access?.permissions.includes('catalog.view_cost')} />
      </WorkspaceReadView>
    );
  }
  // 经营总览「查看商品资料」直达：?pending=open 自动打开待处理弹窗一次；
  // 弹窗只是客户端 UI，不写入 URL，也不新增浏览器历史记录。
  const pendingParam = Array.isArray(sp.pending) ? sp.pending[0] : sp.pending;
  const autoOpenPending = pendingParam === 'open';

  // 待处理和列表同时读取，工具栏的独立加载区接收待处理结果。
  const listRead = getCatalogListPage(initialUrl);
  const issuesPreview = getCatalogIssuePendingPreview().catch(() => null);
  const listResult = await listRead.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );

  const cacheContext = {
    principalKey: activeUser.id,
    amountAllowed: false,
    displayBasisSha256: '',
  };

  if (!listResult.ok) {
    /* V3-01.8：旧直链转入“商品库背景 + 弹窗”时，背景列表失败不得阻断本来可读的商品详情。 */
    if (initialUrl.detail) {
      return (
        <CatalogDirectShell
          initialUrl={initialUrl}
          cacheContext={cacheContext}
          errorKind={classifyListFailure(listResult.error)}
        />
      );
    }
    return <ListErrorState kind={classifyListFailure(listResult.error)} />;
  }
  const list = listResult.value;
  if (list.itemsLoadFailed) {
    if (initialUrl.detail) {
      return (
        <CatalogDirectShell
          initialUrl={initialUrl}
          cacheContext={cacheContext}
          errorKind={classifyItemsLoadFailure(list.itemsLoadError)}
        />
      );
    }
    return <ListErrorState kind={classifyItemsLoadFailure(list.itemsLoadError)} />;
  }

  const listCacheContext = {
    principalKey: activeUser.id,
    amountAllowed: list.amountAllowed,
    displayBasisSha256: list.payload?.basisDocumentSha256 ?? '',
  };
  return (
    <WorkspaceReadView moduleHref="/dashboard/catalog">
      <CatalogShell
        payload={list.payload}
        displayStatus={list.displayStatus}
        displayError={list.displayError}
        itemCount={list.itemCount}
        filteredCount={list.filteredCount}
        pageCount={list.pageCount}
        auxiliaryErrors={list.auxiliaryErrors ?? []}
        initialUrl={{ ...initialUrl, page: list.page }}
        cacheContext={listCacheContext}
        pendingPreview={issuesPreview}
        autoOpenPending={autoOpenPending}
      />
    </WorkspaceReadView>
  );
}
