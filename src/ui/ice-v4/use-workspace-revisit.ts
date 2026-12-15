'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useTransition, type ReactNode } from 'react';
import { verifyWorkspaceReadScope, WORKSPACE_READ_INVALIDATED, type WorkspaceReadModule } from './workspace-read-view';

const REUSE_MS = 300_000;
const SCROLL_REGIONS = '[data-workspace-scroll], [data-testid="inventory-table-scroll"], [data-testid="inventory-snapshot-table-scroll"], [data-testid="shipment-table-scroll"]';

type Position = { x: number; y: number; regions: Array<{ top: number; left: number }>; openDetails: string[] };
type SavedView = { moduleHref: WorkspaceReadModule; href: string; view: ReactNode; readAt: number; position?: Position };

function matchesModule(pathname: string, moduleHref: string) {
  return pathname === moduleHref || (moduleHref !== '/dashboard' && pathname.startsWith(moduleHref + '/'));
}

function currentHref() {
  const { pathname, search, hash } = window.location;
  return pathname + search + hash;
}

function readPosition(): Position {
  return {
    x: window.scrollX,
    y: window.scrollY,
    regions: Array.from(document.querySelectorAll(SCROLL_REGIONS), (node) => ({
      top: node.scrollTop, left: node.scrollLeft,
    })),
    openDetails: Array.from(document.querySelectorAll('details[data-workspace-detail][open]'), (node) => node.getAttribute('data-workspace-detail') ?? ''),
  };
}

function restorePosition(position: Position | undefined) {
  if (!position) return;
  for (const detail of document.querySelectorAll<HTMLDetailsElement>('details[data-workspace-detail]')) {
    detail.open = position.openDetails.includes(detail.dataset.workspaceDetail ?? '');
  }
  window.scrollTo(position.x, position.y);
  document.querySelectorAll(SCROLL_REGIONS).forEach((node, index) => {
    const saved = position.regions[index];
    if (saved) node.scrollTo(saved.left, saved.top);
  });
}

export function useWorkspaceRevisit(scope: string | null) {
  const router = useRouter();
  const pathname = usePathname();
  const saved = useRef(new Map<string, SavedView>());
  const check = useRef<{ moduleHref: string; controller: AbortController; result: Promise<boolean>; warming: boolean } | null>(null);
  const restore = useRef<{ href: string; position?: Position } | null>(null);
  const [preview, showPreview] = useState<SavedView | null>(null);
  const [revalidating, startRevalidation] = useTransition();
  const [navigationPending, startNavigation] = useTransition();
  const [checking, setChecking] = useState(false);
  const [syncView, setSyncView] = useState<{ view: ReactNode } | null>(null);
  const [syncActive, setSyncActive] = useState(false);
  const [revealingSync, setRevealingSync] = useState(false);
  const [, updateSyncView] = useTransition();
  if (revealingSync && pathname === '/dashboard/sync') setRevealingSync(false);
  // A verified revisit can reveal the retained view while Next is still fetching the route.
  const showSync = syncActive && syncView !== null
    && (pathname === '/dashboard/sync' || (revealingSync && window.location.pathname === '/dashboard/sync'));
  // pushState updates the address before the router commits the new server tree.
  const visiblePreview = revalidating && preview && currentHref() === preview.href ? preview : null;
  const cancelPendingCheck = () => {
    check.current?.controller.abort();
    check.current = null;
    setChecking(false);
  };

  const clear = useCallback(() => {
    saved.current.clear();
    check.current?.controller.abort();
    check.current = null;
    restore.current = null;
    showPreview(null);
    setChecking(false);
    setSyncActive(false);
    setRevealingSync(false);
    setSyncView(null);
  }, []);

  // The shell is keyed by authorization scope at its server entry.
  useEffect(() => {
    const cancelPreview = () => {
      check.current?.controller.abort();
      check.current = null;
      restore.current = null;
      showPreview(null);
      setChecking(false);
      setSyncActive(false);
      setRevealingSync(false);
    };
    const invalidate = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const modules: readonly WorkspaceReadModule[] = event.detail;
      for (const moduleHref of modules) {
        const entry = saved.current.get(moduleHref);
        if (entry) entry.readAt = 0;
      }
      showPreview((current) => current && modules.includes(current.moduleHref) ? null : current);
    };
    window.addEventListener('popstate', cancelPreview);
    window.addEventListener(WORKSPACE_READ_INVALIDATED, invalidate);
    return () => {
      window.removeEventListener('popstate', cancelPreview);
      window.removeEventListener(WORKSPACE_READ_INVALIDATED, invalidate);
      check.current?.controller.abort();
      check.current = null;
    };
  }, []);

  const register = useCallback((moduleHref: WorkspaceReadModule, view: ReactNode) => {
    const currentPath = window.location.pathname;
    if (!scope || !matchesModule(currentPath, moduleHref)) return;
    const href = currentHref();
    const position = saved.current.get(moduleHref)?.position;
    saved.current.set(moduleHref, { moduleHref, href, view, readAt: Date.now(), position });
    if (moduleHref === '/dashboard/sync') {
      updateSyncView(() => setSyncView((previous) => previous?.view === view ? previous : { view }));
      setSyncActive(true);
    }
    const returning = restore.current;
    if (returning?.href === href) {
      showPreview(null);
      window.requestAnimationFrame(() => {
        if (restore.current !== returning || currentHref() !== href) return;
        restorePosition(returning.position);
        restore.current = null;
      });
    }
  }, [scope]);

  useLayoutEffect(() => {
    if (visiblePreview) restorePosition(visiblePreview.position);
  }, [visiblePreview]);

  useLayoutEffect(() => {
    if (showSync && restore.current?.href === currentHref()) {
      restorePosition(restore.current.position);
      restore.current = null;
    }
  }, [showSync]);

  function startCheck(scope: string) {
    const controller = new AbortController();
    const result = verifyWorkspaceReadScope(scope, controller.signal);
    return { controller, result };
  }

  function warm(moduleHref: string) {
    cancelPendingCheck();
    const target = saved.current.get(moduleHref);
    if (!scope || !target || matchesModule(window.location.pathname, moduleHref)) return;
    if (Date.now() - target.readAt <= REUSE_MS || (moduleHref === '/dashboard/sync' && syncView)) {
      check.current = { moduleHref, ...startCheck(scope), warming: true };
    }
  }

  function cancelWarmup() {
    if (check.current?.warming) cancelPendingCheck();
  }

  function navigate(moduleHref: string, event: { preventDefault(): void }) {
    const warmed = check.current?.warming && check.current.moduleHref === moduleHref ? check.current : null;
    if (!warmed) cancelPendingCheck();
    const current = [...saved.current.values()].find(({ moduleHref }) => matchesModule(window.location.pathname, moduleHref));
    const successfulView = document.querySelector('[data-workspace-read-module]')?.getAttribute('data-workspace-read-module');
    if (current && (successfulView === current.moduleHref || visiblePreview?.moduleHref === current.moduleHref || showSync)) {
      current.href = currentHref();
      current.position = readPosition();
    }
    if (matchesModule(window.location.pathname, moduleHref)) {
      if (moduleHref === '/dashboard/sync') event.preventDefault();
      return;
    }
    const target = saved.current.get(moduleHref);
    if (!target || !scope) {
      restore.current = null;
      return;
    }
    event.preventDefault();
    restore.current = { href: target.href, position: target.position };
    const syncRevisit = moduleHref === '/dashboard/sync' && syncView !== null;
    if (!syncRevisit && Date.now() - target.readAt > REUSE_MS) {
      cancelWarmup();
      startNavigation(() => router.push(target.href, { scroll: false }));
      return;
    }

    const pending = warmed ?? startCheck(scope);
    check.current = { moduleHref, ...pending, warming: false };
    const leavingHref = currentHref();
    setChecking(true);
    void pending.result
      .then((canReuse) => {
        if (pending.controller.signal.aborted) return;
        check.current = null;
        setChecking(false);
        if (currentHref() !== leavingHref) return;
        if (canReuse && (syncRevisit || Date.now() - target.readAt <= REUSE_MS)) {
          // 先设置地址并展示已读视图，随后用同一个历史项接收服务端结果。
          window.history.pushState(null, '', target.href);
          if (syncRevisit) {
            setSyncActive(true);
            setRevealingSync(true);
          }
          else showPreview(target);
          startRevalidation(() => router.replace(target.href, { scroll: false }));
          return;
        }
        if (!canReuse) {
          saved.current.clear();
          setSyncActive(false);
          setRevealingSync(false);
          setSyncView(null);
        }
        showPreview(null);
        startNavigation(() => router.push(target.href, { scroll: false }));
      });
  }

  return { register, warm, cancelWarmup, preview: visiblePreview, syncView, showSync, waiting: checking || navigationPending, navigate, cancelPendingCheck, clear };
}
