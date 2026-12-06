'use client';

import { useCallback, useEffect, useMemo, useRef, useTransition } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  buildCatalogListPath,
  buildCatalogUrl,
  DEFAULT_CATALOG_URL_STATE,
  normalizePageNumber,
  normalizeRevisionParam,
  parseCatalogSearchParams,
  type CatalogUrlState,
} from './catalog-url-params';
import { safeCatalogReturnHref, sameCatalogHref } from './safe-return';

export type { CatalogUrlState } from './catalog-url-params';
export { normalizePageNumber, normalizeRevisionParam } from './catalog-url-params';

function readFromLocation(): CatalogUrlState {
  if (typeof window === 'undefined') return DEFAULT_CATALOG_URL_STATE;
  return parseCatalogSearchParams(new URLSearchParams(window.location.search));
}

/** 列表条件变化由服务端重新查询，详情和历史版本仍在当前页面内切换。 */
export function useCatalogUrlState(initial: CatalogUrlState) {
  const router = useRouter();
  const [listPending, startListNavigation] = useTransition();
  const searchParams = useSearchParams();
  const state = useMemo(() => parseCatalogSearchParams(searchParams), [searchParams]);
  const stateRef = useRef(state);
  // 查询尚未返回时，下一次搜索、切仓或排序沿用已提交的列表条件。
  const requestedList = useRef<Pick<CatalogUrlState, 'q' | 'warehouse' | 'page' | 'sort'> | null>(null);
  useEffect(() => {
    stateRef.current = state;
    if (!listPending) requestedList.current = null;
  }, [state, listPending]);

  const detailPushed = useRef(false);
  const returnList = useRef<CatalogUrlState | null>(null);
  const scrollY = useRef<number | null>(null);
  /** 最近一次已知的完整 URL（pathname + search）；守卫取消历史变化时用它 pushState 回原位。 */
  const currentUrlRef = useRef<string>(typeof window === 'undefined' ? '' : `${window.location.pathname}${window.location.search}`);
  /**
   * R4：外部（如编辑弹窗）注册的离开守卫。返回 false = 取消这次历史变化。
   *
   * “放行一次后自动复位”由调用方实现：调用方在批准一次离开（例如 approveNavigation）时置位内部标志，
   * 守卫返回 true 后立刻自行清除该标志；hook 每次 popstate 都调用同一个守卫函数，不缓存结果，
   * 因此一次放行不会让后续返回也被默默放行。
   */
  const guardRef = useRef<(() => boolean) | null>(null);

  const syncUrlRef = useCallback(() => {
    currentUrlRef.current = `${window.location.pathname}${window.location.search}`;
  }, []);

  const registerNavigationGuard = useCallback((guard: (() => boolean) | null) => {
    guardRef.current = guard;
  }, []);

  const commit = useCallback((next: CatalogUrlState, mode: 'push' | 'replace') => {
    const url = buildCatalogUrl(next);
    if (mode === 'push') window.history.pushState(null, '', url);
    else window.history.replaceState(null, '', url);
    stateRef.current = next;
    currentUrlRef.current = `${window.location.pathname}${window.location.search}`;
  }, []);

  useEffect(() => {
    const onPop = () => {
      // 守卫必须在改变 React state 之前判断：返回 false 时整体取消（不关闭详情、不换页、不恢复滚动）。
      if (guardRef.current && !guardRef.current()) {
        window.history.pushState(null, '', currentUrlRef.current);
        return;
      }
      if (window.location.pathname !== '/dashboard/catalog') return;
      const locationState = readFromLocation();
      const next = !locationState.detail && returnList.current ? returnList.current : locationState;
      stateRef.current = next;
      syncUrlRef();
      if (!next.detail && returnList.current) {
        // 后退先恢复真实的上一页，再请求输入时尚未提交的筛选。
        const restoredUrl = currentUrlRef.current;
        const listPath = buildCatalogListPath(next);
        window.requestAnimationFrame(() => {
          if (window.location.pathname + window.location.search === restoredUrl) {
            returnList.current = null;
            startListNavigation(() => router.replace(listPath, { scroll: false }));
          }
        });
      }
      if (!next.detail && scrollY.current !== null) {
        const y = scrollY.current;
        scrollY.current = null;
        detailPushed.current = false;
        window.requestAnimationFrame(() => window.scrollTo({ top: y }));
      }
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [router, syncUrlRef]);

  // Canonicalize the address bar for out-of-range/invalid parameters (e.g. page=abc, page=-2,
  // warehouse=all) as soon as the client has a state to build the canonical URL from.
  useEffect(() => {
    const actual = readFromLocation();
    // 列表读取可将超范围页码收敛到最后一页。详情和历史版本始终以浏览器地址为准。
    const sameFilters = buildCatalogListPath({ ...actual, page: initial.page }) === buildCatalogListPath(initial);
    const canonical = buildCatalogUrl(sameFilters && actual.page > initial.page ? { ...actual, page: initial.page } : actual);
    const current = `${window.location.pathname}${window.location.search}`;
    if (current !== canonical) {
      window.history.replaceState(null, '', canonical);
    }
    syncUrlRef();
  }, [initial, syncUrlRef]);

  const apply = useCallback((patch: Partial<CatalogUrlState>, mode: 'push' | 'replace') => {
    const next = { ...stateRef.current, ...patch };
    next.page = normalizePageNumber(next.page);
    if (!next.detail) {
      next.detailWarehouse = '';
      next.revision = 0;
      next.revisionInvalid = false;
      next.evidence = false;
      next.from = '';
    } else {
      next.revision = normalizeRevisionParam(next.revision);
      next.revisionInvalid = next.revision > 0 ? false : Boolean(next.revisionInvalid);
      /* V4-06：任何写回 URL 的 from 都先规范化；非法/旧详情/嵌套来源直接丢弃，不产生循环。 */
      next.from = safeCatalogReturnHref(next.from);
    }
    commit(next, mode);
  }, [commit]);

  const navigateList = useCallback((patch: Partial<CatalogUrlState>) => {
    const next = { ...stateRef.current, ...requestedList.current, ...patch };
    requestedList.current = { q: next.q, warehouse: next.warehouse, page: next.page, sort: next.sort };
    startListNavigation(() => router.replace(buildCatalogUrl(next), { scroll: false }));
  }, [router]);
  const setQuery = useCallback((q: string) => navigateList({ q, page: 1 }), [navigateList]);
  const setWarehouse = useCallback((warehouse: string) => navigateList({ warehouse, page: 1 }), [navigateList]);
  const setPage = useCallback((page: number) => navigateList({ page }), [navigateList]);
  const setSort = useCallback((sort: CatalogUrlState['sort']) => navigateList({ sort, page: 1 }), [navigateList]);
  const resetFilters = useCallback(() => navigateList({
    q: '', warehouse: 'all', page: 1, detail: '', revision: 0, revisionInvalid: false, evidence: false, from: '',
  }), [navigateList]);

  /**
   * 详情弹窗内切仓只更新弹窗参数，让目标仓读取直接开始，复用当前列表及筛选条件。
   */
  const setWarehouseInDetail = useCallback((warehouse: string) => {
    apply({ detailWarehouse: warehouse.trim() || 'all' }, 'replace');
  }, [apply]);

  const openDetail = useCallback((detail: string, options: { q?: string; from?: string } = {}) => {
    if (scrollY.current === null) scrollY.current = window.scrollY;
    detailPushed.current = true;
    const list = { ...stateRef.current, ...requestedList.current };
    if (options.q !== undefined && options.q !== list.q) {
      list.q = options.q;
      list.page = 1;
    }
    returnList.current = buildCatalogListPath(list) === buildCatalogListPath(stateRef.current) ? null : list;
    apply({ ...list, detail, detailWarehouse: '', revision: 0, revisionInvalid: false, evidence: false, from: options.from ?? '' }, 'push');
  }, [apply]);

  /**
   * 关闭弹窗：优先回到明确的安全来源（例如 `/dashboard/catalog/issues`），
   * 否则回到原列表并恢复阅读位置。绝不退到不相关外站。
   */
  const closeDetail = useCallback(() => {
    const current = stateRef.current;
    const listPath = buildCatalogListPath(current);
    const hasExternalFrom = Boolean(current.from) && !sameCatalogHref(current.from, listPath);    if (hasExternalFrom) {
      detailPushed.current = false;
      scrollY.current = null;
      /* 来源页属于另一条服务端路由：用一次真实导航确保列表筛选/滚动重新建立，不留在旧 state 上。 */
      window.location.assign(current.from);
      return;
    }
    if (detailPushed.current) {
      window.history.back();
      return;
    }
    apply({ detail: '', revision: 0, revisionInvalid: false, evidence: false, from: '' }, 'replace');
  }, [apply]);

  /** 弹窗内切换历史版本（只读）；不新开页面、不叠加第二个弹窗。 */
  const setRevision = useCallback((revision: number) => {
    apply({ revision: normalizeRevisionParam(revision), revisionInvalid: false, evidence: false }, 'replace');
  }, [apply]);

  /** 弹窗内打开/关闭“来源与证据”子视图；分区与滚动位置由组件恢复。 */
  const setEvidence = useCallback((evidence: boolean) => {
    apply({ evidence }, 'replace');
  }, [apply]);

  return {
    ...state,
    setQuery,
    setWarehouse,
    setPage,
    setSort,
    listPending,
    setWarehouseInDetail,
    registerNavigationGuard,
    resetFilters,
    openDetail,
    closeDetail,
    setRevision,
    setEvidence,
    clearDetailParam: () => apply({ detail: '', revision: 0, revisionInvalid: false, evidence: false, from: '' }, 'replace'),
  };
}
