'use client';

import { ChoiceField } from '@/components/ui/choice-field';
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import Link, { useLinkStatus } from 'next/link';
import { usePathname } from 'next/navigation';
import { createPortal, flushSync } from 'react-dom';
import { Activity, createContext, useContext, useState, useSyncExternalStore } from 'react';
import {
  Menu,
  Search,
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
import { WorkspaceAccountMenu } from './workspace-account-menu';
import { AppearanceMenu } from './appearance-menu';
import { useWorkspaceRevisit } from './use-workspace-revisit';
import { WorkspaceReadRegistry } from './workspace-read-view';

import shellStyles from './shell.module.css';

type NavItem = {
  href: string;
  label: string;
  icon: typeof Package;
  match?: (pathname: string) => boolean;
  requires?: 'admin' | keyof MemberMenus;
};

type MemberMenus = Record<'overview' | 'procurement' | 'domesticDispatch' | 'inventory' | 'shipment' | 'catalog' | 'operations' | 'sync', boolean>;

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
  if (pathname.startsWith('/dashboard/catalog/source-identity')) return '来源身份与观测';
  if (pathname.startsWith('/dashboard/catalog/admin/evidence')) return '数据来源';
  if (pathname.startsWith('/dashboard/catalog/admin')) return '数据维护';
  if (/^\/dashboard\/catalog\/[0-9a-f-]{36}$/i.test(pathname)) return '商品详情';
  return fallback;
}

function WorkspaceLinkStatus() {
  const { pending } = useLinkStatus();
  return <span className={shellStyles.navStatus} data-pending={pending || undefined} aria-hidden="true" />;
}

function watchCompact(update: () => void) {
  const media = window.matchMedia('(901px <= width <= 1365px)');
  media.addEventListener('change', update);
  return () => media.removeEventListener('change', update);
}

const groups = [
  ['运营', ['overview', 'inventory', 'shipment', 'catalog']],
  ['国内供应链', ['procurement', 'domesticDispatch']],
  ['系统', ['operations', 'sync', 'admin']],
] as const;

const HeaderSlot = createContext<HTMLElement | null>(null);

export function WorkspaceHeaderContent({ children }: { children: React.ReactNode }) {
  const slot = useContext(HeaderSlot);
  return slot ? createPortal(children, slot) : null;
}

// 仅对展开后换位的相邻行做位移，保留原生 details 的键盘和焦点行为。
function animateDisclosure({ target }: React.MouseEvent) {
  if (!(target instanceof Element)) return;
  const control = target.closest('summary, button[aria-expanded]:not([aria-haspopup]), tr[aria-expanded]');
  if (!control || !control.closest('main, [role="dialog"]') || matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  const before = new Map<Element, number>();
  let group = control.closest('details, tr, li') ?? control;
  while (group.parentElement && !group.matches('main, [role="dialog"]')) {
    // 手机拼图使用 display: contents 和 order，视觉顺序可能早于 DOM 顺序。
    const first = getComputedStyle(group).display === 'contents' ? group.parentElement.firstElementChild : group.nextElementSibling;
    for (let next = first; next; next = next.nextElementSibling) {
      if (next === group) continue;
      const rect = next.getBoundingClientRect();
      if (rect.height && rect.top < innerHeight && rect.bottom > 0) before.set(next, rect.top + scrollY);
    }
    group = group.parentElement;
  }

  requestAnimationFrame(() => {
    for (const [element, top] of before) {
      if (!element.isConnected) continue;
      element.getAnimations().find(animation => animation.id === 'ice-disclosure')?.cancel();
      const delta = top - element.getBoundingClientRect().top - scrollY;
      if (Math.abs(delta) < 1) continue;
      element.animate([{ transform: `translateY(${delta}px)` }, { transform: 'none' }],
        { id: 'ice-disclosure', duration: 180, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' });
    }
  });
}

export function IceV4WorkspaceShell({
  displayName,
  roleName,
  isAdmin,
  initialSidebarCollapsed,
  readScope,
  menus,
  previewPage,
  children,
}: {
  displayName: string;
  roleName: string;
  isAdmin: boolean;
  initialSidebarCollapsed: boolean;
  readScope: string | null;
  menus: MemberMenus;
  previewPage?: string;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const { register, warm, cancelWarmup, preview, syncView, showSync, waiting, navigate, cancelPendingCheck, clear } = useWorkspaceRevisit(readScope);
  const compact = useSyncExternalStore(watchCompact,
    () => window.matchMedia('(901px <= width <= 1365px)').matches, () => false);
  const [collapsed, setCollapsed] = useState(initialSidebarCollapsed);
  const [rail, setRail] = useState(true);
  const sidebarCollapsed = compact ? rail : collapsed;
  const [open, setOpen] = useState(false);
  const sidebarAction = sidebarCollapsed ? '展开侧栏' : '收起侧栏';
  const SidebarIcon = sidebarCollapsed ? ChevronsRight : ChevronsLeft;
  const items = NAV.filter(({ requires }) => isAdmin || !requires || (requires !== 'admin' && menus[requires]));
  const currentRole = roleLabel(roleName);
  const visiblePath = showSync ? '/dashboard/sync' : preview?.href.split(/[?#]/, 1)[0] ?? pathname;
  const active = resolveActive(previewPage ?? visiblePath, items) ?? items[0];
  const currentPage = pageLabel(visiblePath, active?.label ?? '工作台');
  const targets = items.filter(item => item.requires === 'catalog' || item.requires === 'shipment');
  const [target, setTarget] = useState('');
  const searchPath = targets.find(item => item.href === target)?.href ?? targets[0]?.href;
  const search = searchPath && (
    <form role="search" className={shellStyles.search} action={searchPath}>
      {targets.length > 1 && <ChoiceField aria-label="搜索范围" value={searchPath} onValueChange={setTarget}>
        {targets.map(item => <option key={item.href} value={item.href}>{item.label}</option>)}
      </ChoiceField>}
      <input name="q" type="search" aria-label="搜索" required
        placeholder={searchPath.endsWith('catalog') ? '搜索货号 / SKU' : '搜索物流单号'} />
      <button aria-label="提交搜索"><Search size={15} /></button>
    </form>
  );
  const navigation = (
    <nav aria-label="工作台导航" className={shellStyles.nav}>
      {groups.map(([name, keys]) => {
        const links = keys.flatMap(key => items.filter(item => item.requires === key));
        if (!links.length) return null;
        return (
          <section key={name} aria-label={name}>
            <h2>{name}</h2>
            {links.map((item) => {
              const isActive = item.href === active?.href;
              return (
                <Link
                  key={item.href}
                  href={previewPage
                    ? `/demo/ui-preview?view=${item.requires === 'admin' ? item.href.split('/').pop() : item.requires}` : item.href}
                  onClick={() => setOpen(false)}
                  aria-current={isActive ? 'page' : undefined}
                  aria-label={item.label}
                  title={sidebarCollapsed ? item.label : undefined}
                  data-nav-primary="true"
                  onPointerDown={(event) => {
                    if (event.isPrimary && event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
                      if (!previewPage) warm(item.href);
                    }
                  }}
                  onPointerLeave={cancelWarmup}
                  onPointerCancel={cancelWarmup}
                  onDragStart={cancelWarmup}
                  onNavigate={previewPage ? undefined : (event) => navigate(item.href, event)}
                >
                  <item.icon size={16} strokeWidth={1.6} aria-hidden />
                  <span className={shellStyles.navText}>
                    <span>{item.label}</span>
                  </span>
                  <WorkspaceLinkStatus />
                </Link>
              );
            })}
          </section>
        );
      })}
    </nav>
  );

  return (
    <div data-workspace onClickCapture={animateDisclosure} className={shellStyles.workspaceShell} data-sidebar-collapsed={sidebarCollapsed || undefined}
      data-navigation-waiting={waiting || undefined}>
      <aside className={shellStyles.sidebar} id="ice-v4-sidebar-nav">
        <div className={shellStyles.brand}><b>I</b><span>ICEOS</span></div>
        {navigation}
        {active?.requires === 'overview' && (
          <div className={shellStyles.sidebarAccount}>{displayName} · {currentRole}</div>
        )}
        <div className={shellStyles.sidebarUtilities} role="group" aria-label="工作台外观与布局">
          <AppearanceMenu location="sidebar" />
          <button
            type="button"
            className={shellStyles.utilityButton}
            aria-controls="ice-v4-sidebar-nav"
            aria-expanded={!sidebarCollapsed}
            aria-label={sidebarAction}
            title={sidebarAction}
            onClick={(event) => {
              const next = !sidebarCollapsed;
              const shell = event.currentTarget.closest('[data-workspace]');
              const moving = shell && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
                ? Array.from(shell.querySelectorAll('aside nav a > svg, aside button, [data-content]'))
                : [];
              const before = moving.map(node => node.getBoundingClientRect());
              flushSync(() => (compact ? setRail : setCollapsed)(next));
              moving.forEach((node, index) => {
                const after = node.getBoundingClientRect();
                const x = before[index].left - after.left;
                const y = before[index].top - after.top;
                node.animate([{ transform: `translate(${x}px, ${y}px)` }, { transform: 'none' }],
                  { duration: 180, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' });
              });
              if (compact) return;
              document.cookie = `ice_sidebar_collapsed=${next ? '1' : '0'}; Path=/dashboard; Max-Age=2592000; SameSite=Lax`;
            }}
          >
            <SidebarIcon size={20} strokeWidth={1.75} aria-hidden />
          </button>
        </div>
      </aside>
      <div data-content className={shellStyles.workspace}>
        <header className={shellStyles.topbar}>
          <Sheet open={open} onOpenChange={setOpen}>
            <SheetTrigger className={shellStyles.mobile} aria-label="打开导航"><Menu size={20} /></SheetTrigger>
            <SheetContent side="left" className={shellStyles.drawer}>
              <SheetTitle className={shellStyles.brand}>ICEOS</SheetTitle>
              <div>{displayName} · {currentRole}</div>
              {search}
              {navigation}
            </SheetContent>
          </Sheet>
          <h1>{currentPage}</h1>
          <div ref={setSlot} className={shellStyles.context} />
          {search}
          <div className={shellStyles.mobile}><AppearanceMenu location="header" /></div>
          {pathname === '/demo/ui-preview'
            ? <div className={shellStyles.accountStatic}>{displayName} · {currentRole}</div>
            : <WorkspaceAccountMenu label={`${displayName} · ${currentRole}`} onLogout={clear} />}
          <span className={shellStyles.navigationProgress} data-testid="workspace-navigation-progress" aria-hidden="true" />
        </header>
        <main className={shellStyles.main} id="ice-v4-main" onClickCapture={cancelPendingCheck}>
          <HeaderSlot.Provider value={active?.requires === 'overview' ? slot : null}>
          <WorkspaceReadRegistry.Provider value={{ register, showingSavedView: preview !== null, showingSyncView: showSync && !preview, scope: readScope }}>
            <div hidden={preview !== null || showSync}>{children}</div>
            {syncView && <Activity mode={showSync && !preview ? 'visible' : 'hidden'}>{syncView.view}</Activity>}
            {preview && <div key={preview.href}>{preview.view}</div>}
          </WorkspaceReadRegistry.Provider>
          </HeaderSlot.Provider>
        </main>
      </div>
    </div>
  );
}
