'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { verifyWorkspaceReadScope, WORKSPACE_READ_INVALIDATED, type WorkspaceReadModule } from './workspace-read-view';

const REUSE_MS = 30_000;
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
  const check = useRef<AbortController | null>(null);
  const restore = useRef<{ href: string; position?: Position } | null>(null);
  const [preview, showPreview] = useState<SavedView | null>(null);
  const [reusedPath, setReusedPath] = useState<string | null>(null);
  const visiblePreview = preview?.href.split(/[?#]/, 1)[0] === pathname ? preview : null;

  const clear = useCallback(() => {
    saved.current.clear();
    check.current?.abort();
    restore.current = null;
    showPreview(null);
    setReusedPath(null);
  }, []);

  // The shell is keyed by authorization scope at its server entry.
  useEffect(() => {
    const cancelPreview = () => {
      check.current?.abort();
      restore.current = null;
      showPreview(null);
      setReusedPath(null);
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
      check.current?.abort();
    };
  }, []);

  const register = useCallback((moduleHref: WorkspaceReadModule, view: ReactNode) => {
    const currentPath = window.location.pathname;
    if (!scope || !matchesModule(currentPath, moduleHref)) return;
    setReusedPath((previous) => previous === currentPath ? previous : null);
    const href = currentHref();
    saved.current.set(moduleHref, { moduleHref, href, view, readAt: Date.now() });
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

  useEffect(() => {
    if (!preview) return;
    // A failed or redirected route may never register a successful replacement.
    const timer = window.setTimeout(() => showPreview(null), 2500);
    return () => window.clearTimeout(timer);
  }, [preview]);

  function navigate(moduleHref: string, event: { preventDefault(): void }) {
    check.current?.abort();
    const current = [...saved.current.values()].find(({ moduleHref }) => matchesModule(window.location.pathname, moduleHref));
    const successfulView = document.querySelector('[data-workspace-read-module]')?.getAttribute('data-workspace-read-module');
    if (current && (successfulView === current.moduleHref || visiblePreview?.moduleHref === current.moduleHref)) {
      current.href = currentHref();
      current.position = readPosition();
    }
    if (matchesModule(window.location.pathname, moduleHref)) return;
    const target = saved.current.get(moduleHref);
    if (!target || !scope) {
      showPreview(null);
      restore.current = null;
      return;
    }
    event.preventDefault();
    restore.current = { href: target.href, position: target.position };
    if (Date.now() - target.readAt > REUSE_MS) {
      showPreview(null);
      router.push(target.href, { scroll: false });
      return;
    }

    const pending = new AbortController();
    check.current = pending;
    void verifyWorkspaceReadScope(scope, pending.signal)
      .then((canReuse) => {
        if (pending.signal.aborted) return;
        if (canReuse && Date.now() - target.readAt <= REUSE_MS) {
          // 先设置地址并展示已读视图，随后用同一个历史项接收服务端结果。
          window.history.pushState(null, '', target.href);
          // 同一目的地从缓存切到服务端结果时也不重新淡入。
          setReusedPath(window.location.pathname);
          showPreview(target);
          router.replace(target.href, { scroll: false });
          return;
        }
        if (!canReuse) saved.current.clear();
        showPreview(null);
        router.push(target.href, { scroll: false });
      });
  }

  return { register, preview: visiblePreview, isReusedPath: reusedPath === pathname, navigate, clear };
}
