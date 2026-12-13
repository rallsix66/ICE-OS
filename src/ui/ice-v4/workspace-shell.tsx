'use client';

import Image from 'next/image';
import Link, { useLinkStatus } from 'next/link';
import { usePathname } from 'next/navigation';
import { Activity, useState } from 'react';
import {
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  LayoutDashboard,
  Package,
  ClipboardList,
  Warehouse,
  Boxes,
  RefreshCw,
  Truck,
  History,
  Cable,
  ShieldCheck,
} from 'lucide-react';
import { LogoutButton } from '@/app/dashboard/_components/logout-button';
import { AppearanceMenu } from './appearance-menu';
import { useWorkspaceRevisit } from './use-workspace-revisit';
import { WorkspaceReadRegistry } from './workspace-read-view';
import styles from './ice-v4.module.css';
import shellStyles from './shell.module.css';

type NavItem = {
  href: string;
  label: string;
  icon: typeof Package;
  match?: (pathname: string) => boolean;
  requires?: 'admin' | keyof MemberMenus;
};

type MemberMenus = Record<'overview' | 'procurement' | 'domesticDispatch' | 'inventory' | 'shipment' | 'catalog' | 'operations' | 'sync', boolean>;

/**
 * 一级常驻导航：经营总览 → 商品库 → 商品库存 → 物流在途 → 操作记录 → 数据同步。
 * 数据维护/待处理等内部页面不放进日常界面，URL 仍保留可达。
 * 接口管理和权限设置只对管理员显示。
 */
const NAV: NavItem[] = [
  {
    href: '/dashboard',
    label: '经营总览',
    icon: LayoutDashboard,
    requires: 'overview',
    match: (pathname) => pathname === '/dashboard' || pathname.startsWith('/dashboard?'),
  },
  {
    href: '/dashboard/catalog',
    label: 'ICE 商品库',
    icon: Package,
    requires: 'catalog',
    match: (pathname) =>
      pathname === '/dashboard/catalog'
      || /^\/dashboard\/catalog\/[0-9a-f-]{36}$/i.test(pathname)
      || pathname.startsWith('/dashboard/catalog/issues'),
  },
  {
    href: '/dashboard/procurement',
    label: '采购下单',
    icon: ClipboardList,
    requires: 'procurement',
  },
  {
    href: '/dashboard/inventory',
    label: '商品库存',
    icon: Boxes,
    requires: 'inventory',
  },
  {
    href: '/dashboard/domestic-dispatch',
    label: '国内发货',
    icon: Warehouse,
    requires: 'domesticDispatch',
  },
  {
    href: '/dashboard/in-transit',
    label: '物流在途',
    icon: Truck,
    requires: 'shipment',
  },
  {
    href: '/dashboard/operations',
    label: '操作记录',
    icon: History,
    requires: 'operations',
  },
  {
    href: '/dashboard/sync',
    label: '数据同步',
    icon: RefreshCw,
    requires: 'sync',
  },
  {
    href: '/dashboard/integrations',
    label: '接口管理',
    icon: Cable,
    requires: 'admin',
  },
  {
    href: '/dashboard/permissions',
    label: '权限设置',
    icon: ShieldCheck,
    requires: 'admin',
  },
];

function roleLabel(roleName: string): string {
  const labels: Record<string, string> = {
    admin: '管理员',
    operator: '运营人员',
    viewer: '只读查看',
  };
  return labels[roleName] ?? roleName ?? '受限角色';
}

function resolveActive(pathname: string, items: NavItem[]) {
  return (
    items.find((item) => (
      item.match?.(pathname)
      ?? (pathname === item.href || pathname.startsWith(`${item.href}/`))
    )) ?? items[0]
  );
}

/** 面包屑文案：子页面不改一级导航归属，只改当前页标签。 */
function pageLabel(pathname: string, fallback: string): string {
  if (pathname === '/dashboard') return '经营总览';
  if (pathname.startsWith('/dashboard/sync')) return '数据同步';
  if (pathname.startsWith('/dashboard/operations/calls')) return '操作记录 · 接口调用';
  if (pathname.startsWith('/dashboard/operations')) return '操作记录';
  if (pathname.startsWith('/dashboard/in-transit')) return '物流在途';
  if (pathname.startsWith('/dashboard/inventory')) return '商品库存';
  if (pathname.startsWith('/dashboard/permissions/accounts')) return '权限设置 · 账号管理';
  if (pathname.startsWith('/dashboard/permissions')) return '权限设置 · 角色管理';
  if (pathname.startsWith('/dashboard/catalog/issues')) return '待处理';
  if (pathname.startsWith('/dashboard/catalog/intake')) return '持续新品（旧入口）';
  if (pathname.startsWith('/dashboard/catalog/sources')) return '来源核实（旧入口）';
  if (pathname.startsWith('/dashboard/catalog/admin/evidence')) return '数据来源';
  if (pathname.startsWith('/dashboard/catalog/admin')) return '数据维护';
  if (/^\/dashboard\/catalog\/[0-9a-f-]{36}$/i.test(pathname)) return '商品详情';
  return fallback;
}

function WorkspaceLinkStatus() {
  const { pending } = useLinkStatus();
  return <span className={shellStyles.navStatus} data-pending={pending || undefined} aria-hidden="true" />;
}

export function IceV4WorkspaceShell({
  displayName,
  roleName,
  isAdmin,
  initialSidebarCollapsed,
  readScope,
  menus,
  children,
}: {
  displayName: string;
  roleName: string;
  isAdmin: boolean;
  initialSidebarCollapsed: boolean;
  readScope: string | null;
  menus: MemberMenus;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const { register, warm, cancelWarmup, preview, syncView, showSync, waiting, navigate, cancelPendingCheck, clear } = useWorkspaceRevisit(readScope);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(initialSidebarCollapsed);
  const sidebarAction = sidebarCollapsed ? '展开侧栏' : '收起侧栏';
  const SidebarIcon = sidebarCollapsed ? ChevronsRight : ChevronsLeft;
  const items = NAV.filter(({ requires }) => isAdmin || !requires || (requires !== 'admin' && menus[requires]));
  const currentRole = roleLabel(roleName);
  const visiblePath = showSync ? '/dashboard/sync' : preview?.href.split(/[?#]/, 1)[0] ?? pathname;
  const active = resolveActive(visiblePath, items) ?? items[0];
  const currentPage = pageLabel(visiblePath, active?.label ?? '工作台');
  const initials = displayName.slice(0, 2).toUpperCase();

  return (
    <div className={`${styles.app} ${shellStyles.workspaceShell}`} data-sidebar-collapsed={sidebarCollapsed || undefined}
      data-navigation-waiting={waiting || undefined}>
      <aside className={`${styles.sidebar} ${shellStyles.sidebar}`}>
        <div className={shellStyles.brand} role="img" aria-label="ICE">
          <Image className={shellStyles.brandMark} src="/favicon.ico" alt="" width={34} height={34} unoptimized />
          <span className={shellStyles.brandText}>ICE</span>
        </div>
        <nav id="ice-v4-sidebar-nav" aria-label="工作台导航" className={`${styles.navigation} ${shellStyles.nav}`}>
          {items.map((item) => {
            const isActive = item.href === active?.href;
            return (
              <Link
                key={item.href}
                href={item.href}
                className={isActive ? styles.navActive : undefined}
                aria-current={isActive ? 'page' : undefined}
                aria-label={item.label}
                title={sidebarCollapsed ? item.label : undefined}
                data-nav-primary="true"
                onPointerDown={(event) => {
                  if (event.isPrimary && event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
                    warm(item.href);
                  }
                }}
                onPointerLeave={cancelWarmup}
                onPointerCancel={cancelWarmup}
                onDragStart={cancelWarmup}
                onNavigate={(event) => navigate(item.href, event)}
              >
                <item.icon size={19} strokeWidth={1.6} aria-hidden />
                <span className={`${styles.navLinkText} ${shellStyles.navText}`}>
                  <span>{item.label}</span>
                </span>
                <WorkspaceLinkStatus />
              </Link>
            );
          })}
        </nav>
        <div className={shellStyles.sidebarUtilities} role="group" aria-label="工作台外观与布局">
          <AppearanceMenu location="sidebar" />
          <button
            type="button"
            className={shellStyles.utilityButton}
            aria-controls="ice-v4-sidebar-nav"
            aria-expanded={!sidebarCollapsed}
            aria-label={sidebarAction}
            title={sidebarAction}
            onClick={() => {
              const next = !sidebarCollapsed;
              setSidebarCollapsed(next);
              document.cookie = `ice_sidebar_collapsed=${next ? '1' : '0'}; Path=/dashboard; Max-Age=2592000; SameSite=Lax`;
            }}
          >
            <SidebarIcon size={20} strokeWidth={1.75} aria-hidden />
          </button>
        </div>
      </aside>
      <div className={`${styles.workspace} ${shellStyles.workspace}`}>
        <header className={`${styles.topbar} ${shellStyles.topbar}`}>
          <div className={`${styles.breadcrumb} ${shellStyles.breadcrumb}`}>
            工作台<ChevronRight size={13} aria-hidden /><strong>{currentPage}</strong>
          </div>
          <div className={styles.topbarRight}>
            <div className={shellStyles.topbarUtilities}>
              <AppearanceMenu location="header" />
            </div>
            <div className={shellStyles.accountStatic} data-testid="ice-v4-account">
              <span className={styles.avatar} aria-hidden>{initials}</span>
              <span className={shellStyles.accountIdentity}>
                <strong className={shellStyles.accountName}>{displayName}</strong>
                <small className={shellStyles.accountRole}>{currentRole}</small>
              </span>
            </div>
            <LogoutButton onLogout={clear} />
          </div>
          <span className={shellStyles.navigationProgress} data-testid="workspace-navigation-progress" aria-hidden="true" />
        </header>
        <main className={`${styles.main} ${shellStyles.main}`} id="ice-v4-main" onClickCapture={cancelPendingCheck}>
          <WorkspaceReadRegistry.Provider value={{ register, showingSavedView: preview !== null, showingSyncView: showSync && !preview, scope: readScope }}>
            <div hidden={preview !== null || showSync}>{children}</div>
            {syncView && <Activity mode={showSync && !preview ? 'visible' : 'hidden'}>{syncView.view}</Activity>}
            {preview && <div key={preview.href}>{preview.view}</div>}
          </WorkspaceReadRegistry.Provider>
        </main>
      </div>
    </div>
  );
}
