'use client';

import { createContext, useContext, useLayoutEffect, type ReactNode } from 'react';

export type WorkspaceReadModule =
  | '/dashboard'
  | '/dashboard/catalog'
  | '/dashboard/procurement'
  | '/dashboard/domestic-dispatch'
  | '/dashboard/inventory'
  | '/dashboard/in-transit'
  | '/dashboard/operations'
  | '/dashboard/sync'
  | '/dashboard/integrations'
  | '/dashboard/permissions';
export const WorkspaceReadRegistry = createContext<{
  register: (moduleHref: WorkspaceReadModule, view: ReactNode) => void;
  showingSavedView: boolean;
  showingSyncView: boolean;
  scope: string | null;
} | null>(null);

export const WORKSPACE_READ_INVALIDATED = 'iceos:workspace-read-invalidated';

export function invalidateWorkspaceReadViews(...modules: WorkspaceReadModule[]) {
  window.dispatchEvent(new CustomEvent(WORKSPACE_READ_INVALIDATED, { detail: modules }));
}

export async function verifyWorkspaceReadScope(scope: string, signal?: AbortSignal) {
  try {
    const response = await fetch('/api/workspace-revisit', { cache: 'no-store', signal });
    return response.ok && (await response.text()) === scope;
  } catch {
    return false;
  }
}

/** 只有读成功的页面才进回访记录。路由加载占位和错误页仍由 Next 展示。 */
export function WorkspaceReadView({ moduleHref, children }: { moduleHref: WorkspaceReadModule; children: ReactNode }) {
  const registry = useContext(WorkspaceReadRegistry);
  const register = registry?.register;
  const showingSavedView = registry?.showingSavedView ?? false;
  useLayoutEffect(() => {
    register?.(moduleHref, children);
  }, [register, moduleHref, children, showingSavedView]);
  return showingSavedView ? null : (
    <>
      <span data-workspace-read-module={moduleHref} hidden />
      {moduleHref !== '/dashboard/sync' || !registry?.showingSyncView ? children : null}
    </>
  );
}
