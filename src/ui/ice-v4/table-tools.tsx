'use client';

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { ArrowDown, ArrowUp, ChevronsLeftRight, ChevronsUpDown, SlidersHorizontal } from 'lucide-react';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuCheckboxItem, DropdownMenuItem } from '@/components/ui/dropdown-menu';
import type { SortState } from './table-sort';
import styles from './table-tools.module.css';

export { sortRows } from './table-sort';
export type { SortDir, SortState } from './table-sort';

export type TableColumn = {
  key: string;
  label: string;
  /** 数值列：排序默认从大到小。 */
  numeric?: boolean;
  /** 操作/主标识列可设为 false，不出现在「显示列」里也不允许隐藏。 */
  hideable?: boolean;
  /** 不可排序列（如「操作」）：保留表头与列宽拖拽，但不显示排序按钮。 */
  sortable?: boolean;
  /** 固定宽度列不显示拖拽分界线。 */
  resizable?: boolean;
  /** 默认列宽：px 数字，或百分比字符串（如 '33%'）。百分比列随表格宽度伸缩，拖拽后按实测列宽比例保存。 */
  width?: number | string;
};

type StoredLayout = {
  hidden: string[];
  /** 列宽：百分比字符串（默认/跟随表格宽度）或像素数字（拖拽后即时值）。 */
  widths: Record<string, number | string>;
  /** undefined = 用户从未改过排序（用调用方的 defaultSort）；null = 用户显式取消排序。 */
  sort?: SortState;
};

const SERVER_LAYOUT: StoredLayout = { hidden: [], widths: {} };
/** 布局记忆版本：v2 起列宽默认是百分比，旧的像素布局不再兼容（读到时回默认值）。 */
const STORAGE_VERSION = 2;

const layoutCache = new Map<string, StoredLayout>();
const layoutListeners = new Map<string, Set<() => void>>();

function readLayout(storageKey: string): StoredLayout {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return SERVER_LAYOUT;
    const parsed = JSON.parse(raw) as Partial<StoredLayout> & { version?: number };
    if (parsed.version !== STORAGE_VERSION) return SERVER_LAYOUT;
    return {
      hidden: Array.isArray(parsed.hidden) ? parsed.hidden : [],
      widths: parsed.widths && typeof parsed.widths === 'object' ? parsed.widths : {},
      sort: parsed.sort === undefined ? undefined : parsed.sort,
    };
  } catch {
    return SERVER_LAYOUT;
  }
}

function getLayout(storageKey: string): StoredLayout {
  const cached = layoutCache.get(storageKey);
  if (cached) return cached;
  const loaded = readLayout(storageKey);
  layoutCache.set(storageKey, loaded);
  return loaded;
}

function emitLayout(storageKey: string) {
  for (const listener of layoutListeners.get(storageKey) ?? []) listener();
}

function setLayout(storageKey: string, patch: Partial<StoredLayout>) {
  const next = { ...getLayout(storageKey), ...patch };
  layoutCache.set(storageKey, next);
  try {
    window.localStorage.setItem(storageKey, JSON.stringify({ ...next, version: STORAGE_VERSION }));
  } catch {
    // 隐私模式/配额满：布局照常生效，只是不记忆。
  }
  emitLayout(storageKey);
}

function subscribeLayout(storageKey: string, listener: () => void) {
  const set = layoutListeners.get(storageKey) ?? new Set<() => void>();
  set.add(listener);
  layoutListeners.set(storageKey, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) layoutListeners.delete(storageKey);
  };
}

/**
 * 表格基础能力：排序、显示列、列宽。三张表共用同一套状态与记忆规则。
 *
 * - 排序按列循环：未排 → 升序 → 降序 → 未排；
 * - 显示列与列宽写 localStorage（按 storageKey 区分表/视图）；
 * - 布局状态放在组件外的 store 里（useSyncExternalStore），避免 effect 里 setState 造成的二次渲染，
 *   也避免服务端首帧读到 null 后在客户端闪烁；
 * - columns 传入当前表所有列（含不可隐藏列，hideable=false）。
 */
export function useTableControls({
  storageKey,
  columns,
  defaultSort = null,
}: {
  storageKey: string;
  columns: TableColumn[];
  defaultSort?: SortState;
}) {
  const stored = useSyncExternalStore(
    useCallback((onStoreChange: () => void) => subscribeLayout(storageKey, onStoreChange), [storageKey]),
    useCallback(() => getLayout(storageKey), [storageKey]),
    useCallback(() => SERVER_LAYOUT, []),
  );

  const keys = new Set(columns.map((column) => column.key));
  const hideable = new Set(columns.filter((column) => column.hideable !== false).map((column) => column.key));
  const hidden = stored.hidden.filter((key) => keys.has(key) && hideable.has(key));
  const visibleKeys = columns.filter((column) => !hidden.includes(column.key)).map((column) => column.key);
  const widths = Object.keys(stored.widths).length === visibleKeys.length + 1
    && [RESIZE_SPACE, ...visibleKeys].every((key) => Object.hasOwn(stored.widths, key)) ? stored.widths : {};
  const fallbackSort = defaultSort && keys.has(defaultSort.key) ? defaultSort : null;
  const sort: SortState = stored.sort === undefined
    ? fallbackSort
    : stored.sort === null
      ? null
      : keys.has(stored.sort.key) ? stored.sort : null;

  const toggleSort = useCallback((key: string) => {
    const current = getLayout(storageKey).sort;
    const effective = current === undefined ? fallbackSort : current;
    const column = columns.find((entry) => entry.key === key);
    const next: SortState = !effective || effective.key !== key
      ? { key, dir: column?.numeric ? 'desc' : 'asc' }
      : effective.dir === 'asc' ? { key, dir: 'desc' } : null;
    setLayout(storageKey, { sort: next });
  }, [columns, fallbackSort, storageKey]);

  const setWidths = useCallback((widths: StoredLayout['widths']) => {
    setLayout(storageKey, { widths });
  }, [storageKey]);

  const resetWidths = useCallback(() => setLayout(storageKey, { widths: {} }), [storageKey]);

  const isVisible = useCallback((key: string) => !hidden.includes(key), [hidden]);

  const toggleVisible = useCallback((key: string) => {
    const next = hidden.includes(key) ? hidden.filter((entry) => entry !== key) : [...hidden, key];
    setLayout(storageKey, { hidden: next, widths: {} });
  }, [hidden, storageKey]);

  const visibleColumns = columns.filter((column) => isVisible(column.key));

  return {
    sort,
    toggleSort,
    hidden,
    isVisible,
    visibleColumns,
    toggleVisible,
    hiddenCount: hidden.length,
    widths,
    setWidths,
    resetWidths,
    resetLayout: useCallback(() => {
      setLayout(storageKey, { hidden: [], widths: {}, sort: undefined });
    }, [storageKey]),
  };
}

export type TableControls = ReturnType<typeof useTableControls>;

const MIN_COLUMN_WIDTH = 64;
const MAX_COLUMN_WIDTH = 560;
const RESIZE_SPACE = 'resize-space';

export function ResizeSpacer({ controls, sticky = false }: { controls?: TableControls; sticky?: boolean }) {
  return controls
    ? <th aria-hidden="true" className={sticky ? `${styles.resizeSpace} ${styles.sticky}` : styles.resizeSpace} data-resize-key={RESIZE_SPACE}
        style={{ width: controls.widths[RESIZE_SPACE] ?? 0 }} />
    : <td aria-hidden="true" className={styles.resizeSpace} data-table-tail="" />;
}

function measureColumns(header: HTMLTableCellElement) {
  return Array.from(header.parentElement?.querySelectorAll<HTMLTableCellElement>('th[data-resize-key]') ?? [], cell => ({
    cell,
    key: cell.dataset.resizeKey!,
    width: cell.getBoundingClientRect().width,
    originalWidth: cell.style.width,
    fixed: cell.hasAttribute('data-resize-fixed'),
  }));
}

function applyColumnWidths(columns: ReturnType<typeof measureColumns>, key: string, delta: number) {
  const index = columns.findIndex(column => column.key === key);
  const space = columns.findIndex(column => column.key === RESIZE_SPACE);
  if (index < 0 || space < 0) return {};
  const widths = columns.map(column => column.width);
  const right = columns.slice(index + 1, space).filter(column => !column.fixed);
  const shrinkRoom = (width: number) => Math.max(0, width - MIN_COLUMN_WIDTH);
  const growth = widths[space] + right.reduce((sum, column) => sum + shrinkRoom(column.width), 0);
  const current = widths[index];
  const change = Math.max(Math.min(0, MIN_COLUMN_WIDTH - current), Math.min(delta, growth, Math.max(0, MAX_COLUMN_WIDTH - current)));
  widths[index] += change;
  widths[space] -= change;
  for (let next = index + 1; widths[space] < 0 && next < space; next++) {
    if (columns[next].fixed) continue;
    const take = Math.min(-widths[space], shrinkRoom(widths[next]));
    widths[next] -= take;
    widths[space] += take;
  }
  const total = widths.reduce((sum, width) => sum + width, 0);
  if (total <= 0) return {};
  return Object.fromEntries(columns.map((column, position) => {
    const width = `${(widths[position] / total * 100).toFixed(6)}%`;
    column.cell.style.width = width;
    return [column.key, width];
  }));
}

export function SortableTh({
  column,
  controls,
  sort,
  onSort,
  className,
  sticky = false,
  children,
}: {
  column: TableColumn;
  controls?: TableControls;
  sort?: SortState;
  onSort?: (key: string) => void;
  className?: string;
  sticky?: boolean;
  children?: ReactNode;
}) {
  const active = onSort ? (sort?.key === column.key ? sort.dir : null) : controls?.sort?.key === column.key ? controls.sort.dir : null;
  const sortable = column.sortable !== false;
  const resizable = Boolean(controls) && column.resizable !== false;
  const width = controls?.widths[column.key] ?? column.width;
  const dragRef = useRef<{ x: number; columns: ReturnType<typeof measureColumns> } | null>(null);
  const frameRef = useRef<number | null>(null);
  const [guideLeft, setGuideLeft] = useState<number | null>(null);

  const clearDrag = useCallback(() => {
    if (frameRef.current !== null) {
      window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    dragRef.current = null;
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  }, []);
  useEffect(() => () => {
    if (dragRef.current) clearDrag();
  }, [clearDrag]);

  function onPointerDown(event: React.PointerEvent<HTMLSpanElement>) {
    const header = event.currentTarget.closest('th');
    if (!header || event.button !== 0) return;
    event.stopPropagation();
    dragRef.current = { x: event.clientX, columns: measureColumns(header) };
    event.currentTarget.setPointerCapture(event.pointerId);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }

  function onPointerMove(event: React.PointerEvent<HTMLSpanElement>) {
    const drag = dragRef.current;
    if (!drag) return;
    if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
    const header = event.currentTarget.closest('th');
    const delta = event.clientX - drag.x;
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null;
      applyColumnWidths(drag.columns, column.key, delta);
      setGuideLeft(header?.getBoundingClientRect().right ?? null);
    });
  }

  function finishDrag(event: React.PointerEvent<HTMLSpanElement>) {
    const drag = dragRef.current;
    if (!drag) return;
    const delta = event.clientX - drag.x;
    if (Math.abs(delta) >= 1) controls?.setWidths(applyColumnWidths(drag.columns, column.key, delta));
    else for (const entry of drag.columns) entry.cell.style.setProperty('width', entry.originalWidth);
    clearDrag();
    setGuideLeft(null);
  }

  function cancelDrag() {
    for (const entry of dragRef.current?.columns ?? []) entry.cell.style.setProperty('width', entry.originalWidth);
    clearDrag();
    setGuideLeft(null);
  }

  function resizeBy(handle: HTMLSpanElement, delta: number) {
    const header = handle.closest('th');
    if (header) controls?.setWidths(applyColumnWidths(measureColumns(header), column.key, delta));
  }

  function onHandleKeyDown(event: React.KeyboardEvent<HTMLSpanElement>) {
    if (event.key === 'Home') {
      event.preventDefault();
      controls?.resetWidths();
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      resizeBy(event.currentTarget, event.key === 'ArrowLeft' ? -16 : 16);
    }
  }

  function fitContent(handle: HTMLSpanElement) {
    const header = handle.closest('th');
    const table = header?.closest('table');
    if (!header || !table) return;
    const probe = table.cloneNode(true) as HTMLTableElement;
    probe.setAttribute('aria-hidden', 'true');
    probe.inert = true;
    probe.classList.add(styles.fitProbe);
    table.after(probe);
    const width = probe.tHead?.rows[0]?.cells[header.cellIndex]?.getBoundingClientRect().width ?? 0;
    probe.remove();
    const target = Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, Math.ceil(width)));
    resizeBy(handle, target - header.getBoundingClientRect().width);
  }

  const widthLabel = typeof width === 'number' ? `${Math.round(width)}px` : typeof width === 'string' ? width : '自动';

  return (
    <th
      scope="col"
      className={[className, styles.head, sticky ? styles.sticky : '', active ? styles.headActive : '', guideLeft !== null ? styles.headDragging : ''].filter(Boolean).join(' ')}
      style={controls && width ? { width } : undefined}
      aria-sort={sortable && active ? (active === 'asc' ? 'ascending' : 'descending') : undefined}
      data-sort-key={column.key}
      data-resize-key={column.key}
      data-resize-fixed={!resizable || undefined}
      data-sort-dir={sortable ? active ?? undefined : undefined}
    >
      <div className={styles.headInner}>
        {sortable ? (
          <button
            type="button"
            className={styles.sortButton}
            onClick={() => (onSort ? onSort(column.key) : controls?.toggleSort(column.key))}
            data-testid={`sort-${column.key}`}
            aria-label={`${column.label}${active === 'asc' ? '，已升序，点击降序' : active === 'desc' ? '，已降序，点击取消排序' : '，点击升序'}`}
          >
            <span className={styles.sortLabel}>{children ?? column.label}</span>
            {active === 'asc' ? (
              <ArrowUp className={styles.sortIcon} size={13} strokeWidth={2.2} aria-hidden />
            ) : active === 'desc' ? (
              <ArrowDown className={styles.sortIcon} size={13} strokeWidth={2.2} aria-hidden />
            ) : (
              <ChevronsUpDown className={styles.sortIconIdle} size={13} strokeWidth={1.8} aria-hidden />
            )}
          </button>
        ) : (
          <span className={styles.sortLabel}>{children ?? column.label}</span>
        )}
        {resizable ? (
          <span
            className={styles.resizeHandle}
            role="separator"
            aria-orientation="vertical"
            aria-label={`调整「${column.label}」列宽，当前 ${widthLabel}`}
            aria-valuemin={MIN_COLUMN_WIDTH}
            aria-valuemax={MAX_COLUMN_WIDTH}
            aria-valuenow={typeof width === 'number' ? Math.round(width) : undefined}
            tabIndex={0}
            title="左右拖动调整列宽，双击按内容适宽"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={finishDrag}
            onPointerCancel={cancelDrag}
            onLostPointerCapture={() => { if (dragRef.current) cancelDrag(); }}
            onKeyDown={onHandleKeyDown}
            onDoubleClick={(event) => fitContent(event.currentTarget)}
            data-testid={`resize-${column.key}`}
          >
            <ChevronsLeftRight className={styles.resizeIcon} size={12} strokeWidth={2.2} aria-hidden />
          </span>
        ) : null}
      </div>
      {guideLeft !== null ? <span className={styles.resizeGuide} style={{ left: guideLeft }} aria-hidden /> : null}
    </th>
  );
}

/** 工具栏「显示列」：勾选即生效，可一键恢复默认布局。 */
export function ColumnsMenu({
  columns,
  controls,
  testId = 'columns-menu',
}: {
  columns: TableColumn[];
  controls: TableControls;
  testId?: string;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger className={styles.menuButton} aria-label="显示列" data-testid={testId}>
        <SlidersHorizontal size={14} strokeWidth={1.5} aria-hidden />
        显示列
        {controls.hiddenCount > 0 && <span className={styles.menuBadge}>{controls.hiddenCount}</span>}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" aria-label="显示列" data-testid={`${testId}-panel`}>
        {columns.filter(column => column.hideable !== false).map(column => (
          <DropdownMenuCheckboxItem key={column.key} checked={controls.isVisible(column.key)}
            closeOnClick={false} onCheckedChange={() => controls.toggleVisible(column.key)}
            data-testid={`${testId}-${column.key}`}>{column.label}</DropdownMenuCheckboxItem>
        ))}
        <DropdownMenuItem onClick={controls.resetLayout} data-testid={`${testId}-reset`}>恢复默认</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
