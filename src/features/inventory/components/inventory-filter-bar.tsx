'use client';

import { useEffect, useRef, useState, useTransition, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { RefreshCw } from 'lucide-react';
import { FilterChip, SearchField, SelectMenu } from '@/ui/ice-v4/data-surface';
import surface from '@/ui/ice-v4/data-surface.module.css';
import { ColumnsMenu, type TableColumn, type TableControls } from '@/ui/ice-v4/table-tools';
import styles from './inventory.module.css';
import { buildInventoryListHref, marketScopeLabel, UNKNOWN_MARKET_TOKEN, type InventoryQueryState } from '../model';
import type { InventoryWarehouseDto } from '../types';

const SEARCH_DEBOUNCE_MS = 300;

const SOURCE_OPTIONS = [
  { value: 'all', label: '全部来源' },
  { value: 'overseas', label: '海外库存（BigSeller）' },
  { value: 'domestic', label: '国内库存（聚水潭）' },
];

/**
 * 库存工具栏：搜索输入即查（300ms 防抖，保留旧结果，输入框内转圈），
 * 来源/仓库下拉即查，刷新为图标按钮；显示列、清空、计数与商品库同一行。
 */
export function InventoryFilterBar({
  query,
  warehouses,
  columns,
  controls,
  total,
  pendingEntry,
  suggestEntry,
  allowDomestic,
  allowOverseas,
}: {
  query: InventoryQueryState;
  warehouses: InventoryWarehouseDto[];
  allowDomestic: boolean;
  allowOverseas: boolean;
  /** 当前视图的列定义与布局状态（显示列菜单与表格共用）。 */
  columns: TableColumn[];
  controls: TableControls;
  /** 当前筛选范围的总条数（null = 尚未读取）。 */
  total: number | null;
  /** 「待处理」入口（服务端 Suspense 流式计数 + 弹窗懒加载），保持在工具栏最后。 */
  pendingEntry: ReactNode;
  /** 成员「提交 SKU 对应建议」入口；无权限时不传。 */
  suggestEntry?: ReactNode;
}) {
  const router = useRouter();
  const [term, setTerm] = useState(query.q);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [searchPending, startSearch] = useTransition();
  const [, startFilter] = useTransition();
  const [refreshPending, startRefresh] = useTransition();
  // URL 是唯一事实：清空标签/前进后退时同步输入框；输入中的值未被导航覆盖（等值即保留）。
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 受控输入需要跟随 URL 外部变化
    setTerm((current) => (current.trim() === query.q ? current : query.q));
  }, [query.q]);

  const domesticScope = query.source === 'domestic';
  const sourceOptions = SOURCE_OPTIONS.filter(({ value }) => {
    if (value === 'domestic') return allowDomestic;
    if (value === 'overseas') return allowOverseas;
    return allowDomestic && allowOverseas;
  });
  const warehouseOptions = [
    { value: 'all', label: '全部仓库' },
    ...warehouses
      .filter((warehouse) => warehouse.status === 'confirmed')
      .map((warehouse) => ({ value: warehouse.id, label: warehouse.name })),
  ];
  const selectedWarehouse = warehouses.find((warehouse) => warehouse.id === query.warehouse) ?? null;
  const markets = [...new Set(warehouses.filter((warehouse) => warehouse.status === 'confirmed')
    .map((warehouse) => warehouse.market ?? UNKNOWN_MARKET_TOKEN))].sort();
  if (query.market !== 'all' && !markets.includes(query.market)) markets.push(query.market);
  const hasFilters = Boolean(query.q) || query.warehouse !== 'all' || query.market !== 'all';
  const sortParams = { sort: query.sort, sortDir: query.sortDir };
  const clearHref = buildInventoryListHref({
    q: '',
    warehouse: 'all',
    market: 'all',
    view: query.view,
    source: query.source,
    page: 1,
    ...sortParams,
  });
  const chips: Array<{ key: string; label: string; href: string }> = [];
  if (query.q) {
    chips.push({
      key: 'q',
      label: `搜索「${query.q}」`,
      href: buildInventoryListHref({ q: '', warehouse: query.warehouse, market: query.market, view: query.view, source: query.source, page: 1, ...sortParams }),
    });
  }
  if (!domesticScope && query.warehouse !== 'all') {
    chips.push({
      key: 'warehouse',
      label: selectedWarehouse ? `仓库：${selectedWarehouse.name}` : '仓库：已选',
      href: buildInventoryListHref({ q: query.q, warehouse: 'all', market: query.market, view: query.view, source: query.source, page: 1, ...sortParams }),
    });
  }
  if (!domesticScope && query.market !== 'all') {
    chips.push({
      key: 'market',
      label: marketScopeLabel(query.market) || '市场待确认',
      href: buildInventoryListHref({ q: query.q, warehouse: query.warehouse, market: 'all', view: query.view, source: query.source, page: 1, ...sortParams }),
    });
  }

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  function applySearch(nextTerm: string) {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const href = buildInventoryListHref({
      q: nextTerm.trim(),
      warehouse: query.warehouse,
      market: query.market,
      view: query.view,
      source: query.source,
      focus: query.focus,
      page: 1,
      sort: query.sort,
      sortDir: query.sortDir,
    });
    startSearch(() => router.replace(href, { scroll: false }));
  }

  function onSearchChange(value: string) {
    setTerm(value);
    if (timerRef.current) clearTimeout(timerRef.current);
    if (value.trim() === '') {
      applySearch('');
      return;
    }
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      applySearch(value);
    }, SEARCH_DEBOUNCE_MS);
  }

  function onSourceChange(next: string) {
    const nextDomestic = next === 'domestic';
    startFilter(() => router.replace(buildInventoryListHref({
      q: query.q,
      warehouse: nextDomestic ? 'all' : query.warehouse,
      market: nextDomestic ? 'all' : query.market,
      view: query.view,
      source: next === 'overseas' || next === 'domestic' ? next : 'all',
      focus: query.focus,
      page: 1,
      sort: query.sort,
      sortDir: query.sortDir,
    }), { scroll: false }));
  }

  function onWarehouseChange(next: string) {
    startFilter(() => router.replace(buildInventoryListHref({
      q: query.q,
      warehouse: next,
      market: query.market,
      view: query.view,
      source: query.source,
      focus: query.focus,
      page: 1,
      sort: query.sort,
      sortDir: query.sortDir,
    }), { scroll: false }));
  }

  function onMarketChange(market: string) {
    startFilter(() => router.replace(buildInventoryListHref({
      ...query, market, warehouse: 'all', row: '', page: 1,
    }), { scroll: false }));
  }

  function onClear() {
    if (!hasFilters) return;
    startFilter(() => router.replace(clearHref, { scroll: false }));
  }

  return (
    <section className={styles.toolbarWrap} data-testid="inventory-toolbar">
      <div className={surface.toolbar} data-testid="inventory-filters">
        <SearchField
          value={term}
          onChange={onSearchChange}
          placeholder="搜索商品名称 / 货号 / 69 编码 / 来源 SKU"
          ariaLabel="搜索商品名称、货号、69 编码或来源 SKU"
          testId="inventory-search"
          pending={searchPending}
        />
        <SelectMenu
          value={query.source}
          onChange={onSourceChange}
          options={sourceOptions}
          disabled={sourceOptions.length === 1}
          ariaLabel="来源范围"
          testId="inventory-source-scope"
        />
        {!domesticScope && query.view === 'product' ? (
          <SelectMenu
            value={query.market}
            onChange={onMarketChange}
            options={[
              { value: 'all', label: '全部市场' },
              ...markets.map((value) => ({ value, label: marketScopeLabel(value) || '市场待确认' })),
            ]}
            ariaLabel="市场筛选"
            testId="inventory-market-filter"
          />
        ) : null}
        {!domesticScope && (query.view === 'warehouse' || query.warehouse !== 'all') ? (
          <SelectMenu
            value={query.warehouse}
            onChange={onWarehouseChange}
            options={warehouseOptions}
            ariaLabel="仓库筛选"
            testId="inventory-warehouse-filter"
          />
        ) : null}
        <button
          type="button"
          className={`${surface.button} ${surface.buttonIcon}`}
          aria-label="刷新"
          title="刷新"
          onClick={() => startRefresh(() => router.refresh())}
          disabled={refreshPending}
          data-testid="inventory-refresh"
        >
          <RefreshCw
            className={refreshPending ? styles.refreshSpinning : undefined}
            size={16}
            strokeWidth={1.8}
            aria-hidden
          />
        </button>
        <ColumnsMenu
          columns={columns}
          controls={controls}
          testId={query.view === 'warehouse' ? 'inventory-warehouse-columns' : 'inventory-summary-columns'}
        />
        <button
          type="button"
          className={surface.button}
          onClick={onClear}
          disabled={!hasFilters}
          data-testid="inventory-clear-filters"
        >
          清空
        </button>
        {pendingEntry}
        {suggestEntry ?? null}
        {query.view === 'warehouse' && total !== null ? (
          <span className={surface.count} data-testid="inventory-counts">共 {total} 条</span>
        ) : null}
      </div>
      {chips.length > 0 ? (
        <div className={surface.chips} data-testid="inventory-filter-chips">
          {chips.map((chip) => (
            <FilterChip key={chip.key} href={chip.href} testId={`inventory-chip-${chip.key}`}>
              {chip.label}
            </FilterChip>
          ))}
        </div>
      ) : null}
    </section>
  );
}
