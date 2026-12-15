'use client';

import dynamic from 'next/dynamic';

import type { CatalogListClientPayload } from '../local-display/list-client-types';
import type { CatalogPendingPreview } from '../issues/service';
import type { CatalogDetailCacheContext } from './catalog-detail-cache';
import { CatalogProductsPage } from './catalog-products-page';
import { useCatalogUrlState, type CatalogUrlState } from './use-catalog-url-state';

const CatalogDetailDialog = dynamic(
  () => import('../components/catalog-detail-dialog').then((mod) => mod.CatalogDetailDialog),
  { ssr: false },
);

export function CatalogShell({
  payload,
  displayStatus,
  displayError,
  itemCount,
  filteredCount,
  pageCount,
  auxiliaryErrors,
  initialUrl,
  cacheContext,
  pendingPreview,
  autoOpenPending = false,
}: {
  payload: CatalogListClientPayload | null;
  displayStatus: 'loaded' | 'not_imported' | 'read_failed' | 'forbidden';
  displayError: string | null;
  itemCount: number;
  filteredCount: number;
  pageCount: number;
  auxiliaryErrors: string[];
  initialUrl: CatalogUrlState;
  cacheContext: CatalogDetailCacheContext;
  /** 待处理索引的只读投影（弹窗内容）；null = 未接线/不可用，入口显示读取失败。 */
  pendingPreview: Promise<CatalogPendingPreview | null>;
  /** /dashboard/catalog?pending=open：首屏自动打开待处理弹窗一次（不新增历史记录）。 */
  autoOpenPending?: boolean;
}) {
  const url = useCatalogUrlState(initialUrl);
  return (
    <>
      <CatalogProductsPage
        payload={payload}
        displayStatus={displayStatus}
        displayError={displayError}
        itemCount={itemCount}
        filteredCount={filteredCount}
        pageCount={pageCount}
        auxiliaryErrors={auxiliaryErrors}
        url={url}
        issuesPreview={pendingPreview}
        autoOpenPending={autoOpenPending}
      />
      {url.detail ? <CatalogDetailDialog payload={payload} url={url} cacheContext={cacheContext} /> : null}
    </>
  );
}
