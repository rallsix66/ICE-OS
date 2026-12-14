'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTransition } from 'react';
import { displayFact, EmptyState, StatusDot } from '@/ui/ice-v4/data-surface';
import surface from '@/ui/ice-v4/data-surface.module.css';
import { SortableTh, type TableColumn, type TableControls } from '@/ui/ice-v4/table-tools';
import styles from './inventory.module.css';
import {
  buildInventoryListHref,
  domesticCellQuantity,
  marketCellQuantity,
  productOverseasTotalText,
  UNKNOWN_MARKET_TOKEN,
  type InventoryQueryState,
  type InventorySortDir,
  type InventorySortKey,
  type Tone,
} from '../model';
import type { InventoryProductSummaryRowDto } from '../types';
import type { ProductSummaryMergeResult } from '../dual-view';
import { columnOf } from './inventory-columns';
import { useInventoryDetail } from './detail-context';
import type { InventoryForecastRow } from '../server/forecast';
import type { InventoryProductTransit } from '@/features/shipment/types';
import { forecastText, productTransitQuantity, productTransitText } from './product-summary-facts';

/** 商品状态只留绑定与数据有无，不再解释“计入/待核对/采用”。 */
function summaryStatus(row: InventoryProductSummaryRowDto, domesticOnlyScope: boolean): { text: string; tone: Tone } {
  if (domesticOnlyScope) {
    return row.domestic ? { text: '已绑定', tone: 'green' } : { text: '未绑定', tone: 'amber' };
  }
  if (!row.hasCurrentData) return { text: '无当前库存', tone: 'neutral' };
  const bound = row.mapped || row.notMappedWarehouses.length < row.scopeWarehouseCount;
  return bound ? { text: '已绑定', tone: 'green' } : { text: '未绑定', tone: 'amber' };
}

/** 估算货值：服务端已按当前来源范围的数量与采用成本算好；缺失显示“—”。 */
function summaryValueText(row: InventoryProductSummaryRowDto): string {
  return row.estimatedValueText ?? '—';
}

function ProductNameButton({
  row,
  onOpen,
}: {
  row: InventoryProductSummaryRowDto;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      className={styles.rowNameButton}
      title={row.nameCn ?? undefined}
      onClick={(event) => {
        event.stopPropagation();
        onOpen();
      }}
      data-testid="inventory-summary-open"
    >
      {row.nameCn ?? row.iceCode ?? '未命名商品'}
    </button>
  );
}

/**
 * 商品汇总表：一行一个标准商品，按市场分格；数量为纯数字，可显示列、调列宽。
 * 排序走 URL（sort/dir），在合并层对全量行排序后再切页；整行点击与「详情」按钮都打开详情。
 */
export function ProductSummaryTable({
  query,
  merged,
  domesticOnlyScope,
  controls,
  columns,
  showValue,
  showTransit,
  productTransit,
  forecastRows,
  marketDetail,
}: {
  query: InventoryQueryState;
  merged: ProductSummaryMergeResult;
  domesticOnlyScope: boolean;
  controls: TableControls;
  columns: TableColumn[];
  showValue: boolean;
  showTransit: boolean;
  productTransit: InventoryProductTransit | null;
  forecastRows: InventoryForecastRow[];
  marketDetail: boolean;
}) {
  const api = useInventoryDetail();
  const router = useRouter();
  const [, startTransition] = useTransition();
  const marketColumns = merged.marketColumns.filter((column) => controls.isVisible(column.key));
  const sort = query.sort ? { key: query.sort, dir: query.sortDir } : null;
  const focused = query.focus ? merged.rows.find((row) => row.itemId === query.focus) ?? null : null;
  const forecastByItem = new Map<string, InventoryForecastRow[]>();
  for (const row of forecastRows) {
    if ((row.market ?? UNKNOWN_MARKET_TOKEN) !== query.market
      || (query.warehouse !== 'all' && row.warehouseId !== query.warehouse)) continue;
    const rows = forecastByItem.get(row.itemId) ?? [];
    rows.push(row);
    forecastByItem.set(row.itemId, rows);
  }

  function handleSort(key: string) {
    const column = columns.find((entry) => entry.key === key);
    const defaultDir: InventorySortDir = column?.numeric ? 'desc' : 'asc';
    let nextSort: InventorySortKey = key as InventorySortKey;
    let nextDir: InventorySortDir = defaultDir;
    if (query.sort === key) {
      if (query.sortDir === defaultDir) nextDir = defaultDir === 'desc' ? 'asc' : 'desc';
      else {
        nextSort = '';
        nextDir = 'asc';
      }
    }
    startTransition(() => router.replace(buildInventoryListHref({
      ...query,
      page: 1,
      sort: nextSort,
      sortDir: nextDir,
    }), { scroll: false }));
  }

  return (
    <section className={`${styles.panelSection} ${styles.summaryPanel}`} data-testid="inventory-product-summary">
      <div className={styles.summaryPanelHead}>
        <h2>{marketDetail ? marketColumns[0]?.label ?? '市场库存' : domesticOnlyScope ? '国内库存' : '各市场库存'}</h2>
        <span>{merged.total.toLocaleString('zh-CN')} 款商品</span>
      </div>
      {focused ? (
        <div className={styles.panelBar}>
          <span className={styles.focusTag}>已定位 {focused.iceCode ?? focused.nameCn ?? '目标商品'}</span>
        </div>
      ) : null}

      {!merged.domesticAvailable && query.source !== 'overseas' ? (
        <p className={styles.inlineError} data-testid="inventory-summary-domestic-unavailable">
          聚水潭未读取{merged.domesticReason ? `：${merged.domesticReason}` : ''}
        </p>
      ) : null}
      {merged.unlinkedSelected > 0 ? (
        <p className={styles.panelNote} data-testid="inventory-summary-domestic-unlinked">
          聚水潭 {merged.unlinkedSelected} 条未关联商品
          <Link
            className={`${surface.button} ${surface.buttonSmall}`}
            href={buildInventoryListHref({ ...query, view: 'warehouse', source: 'domestic' })}
          >
            查看
          </Link>
        </p>
      ) : null}

      {merged.rows.length === 0 ? (
        <div data-testid="inventory-empty">
          <EmptyState
            title={domesticOnlyScope ? '当前范围内没有带国内选择的商品' : '当前范围内没有可汇总的商品'}
            hint="切换来源范围或清空搜索"
          />
        </div>
      ) : (
        <div className={styles.tableScroll} tabIndex={0} role="region" aria-label="商品汇总表格" data-testid="inventory-table-scroll">
          <table className={`${styles.table} ${styles.fixedTable} ${styles.matrixTable} ${styles.summaryMatrix}`}>
            <thead>
              <tr>
                <SortableTh column={columnOf(columns, 'name')} controls={controls} sort={sort} onSort={handleSort} className={styles.stickyCol} sticky />
                {merged.domesticIncluded && controls.isVisible('domestic') ? (
                  <SortableTh column={columnOf(columns, 'domestic')} controls={controls} sort={sort} onSort={handleSort} className={styles.numericHead} sticky />
                ) : null}
                {marketColumns.map((column) => (
                  <SortableTh key={column.key} column={columnOf(columns, column.key)} controls={controls} sort={sort} onSort={handleSort} className={styles.numericHead} sticky>
                    <span data-testid={`inventory-market-column-${column.market ?? 'unknown'}`}>
                      {column.market === null ? '市场待确认' : column.label}
                    </span>
                  </SortableTh>
                ))}
                {!domesticOnlyScope && !marketDetail && controls.isVisible('total') ? (
                  <SortableTh column={columnOf(columns, 'total')} controls={controls} sort={sort} onSort={handleSort} className={`${styles.numericHead} ${styles.summaryStrong}`} sticky />
                ) : null}
                {showTransit && controls.isVisible('transit') ? (
                  <SortableTh column={columnOf(columns, 'transit')} controls={controls} className={styles.numericHead} sticky />
                ) : null}
                {marketDetail && controls.isVisible('forecast') ? (
                  <SortableTh column={columnOf(columns, 'forecast')} controls={controls} sticky>
                    <span className={styles.summaryForecastLine}>
                      <span>仓库 / SKU</span><span>预测日销量</span><span>可售天数</span>
                    </span>
                  </SortableTh>
                ) : null}
                {showValue && controls.isVisible('value') ? (
                  <SortableTh column={columnOf(columns, 'value')} controls={controls} sort={sort} onSort={handleSort} className={styles.numericHead} sticky />
                ) : null}
                {controls.isVisible('status') ? (
                  <SortableTh column={columnOf(columns, 'status')} controls={controls} sort={sort} onSort={handleSort} className={styles.stickyStatus} sticky />
                ) : null}
                <SortableTh
                  column={columnOf(columns, 'actions')}
                  controls={controls}
                  className={`${styles.stickyAction} ${styles.actionHead} ${styles.numericHead}`}
                  sticky
                />
              </tr>
            </thead>
            <tbody>
              {merged.rows.map((row) => {
                const status = summaryStatus(row, domesticOnlyScope);
                const focusedRow = row.itemId === query.focus;
                const transitQuantity = productTransitQuantity(productTransit, row.itemId, query.market);
                const open = (market?: string) => api.openProduct({ itemId: row.itemId, label: row.nameCn, sublabel: row.iceCode, market });
                return (
                  <tr
                    key={row.itemId}
                    data-testid="inventory-summary-row"
                    data-item-code={row.iceCode ?? undefined}
                    data-focus={focusedRow ? 'true' : undefined}
                    data-pending={status.tone === 'amber'}
                    className={`${styles.clickableRow} ${focusedRow ? styles.focusRow : ''}`}
                    onClick={() => open()}
                  >
                    <td data-label="商品" className={styles.stickyCol}>
                      <span className={styles.rowTitle}><ProductNameButton row={row} onOpen={() => open()} /></span>
                      {row.iceCode && row.iceCode !== row.nameCn ? <span className={styles.summaryCode}>{row.iceCode}</span> : null}
                    </td>
                    {merged.domesticIncluded && controls.isVisible('domestic') ? (
                      <td data-label="国内库存" className={styles.numCell} data-testid="inventory-summary-domestic">
                        {row.domestic
                          ? <strong>{displayFact(domesticCellQuantity(row.domestic))}</strong>
                          : <span className={styles.numCellMuted}>{displayFact(null)}</span>}
                      </td>
                    ) : null}
                    {marketColumns.map((column) => {
                      const cell = row.marketCells.find((entry) => entry.market === column.market) ?? null;
                      if (!cell) {
                        return <td data-label={column.label} key={column.key} className={styles.numCellMuted}>{displayFact(null)}</td>;
                      }
                      return (
                        <td data-label={column.label}
                          key={column.key}
                          className={styles.numCell}
                          data-testid={`inventory-market-cell-${column.market ?? 'unknown'}`}
                        >
                          <button
                            type="button"
                            className={styles.summaryCellButton}
                            aria-label={`${row.nameCn ?? row.iceCode ?? '商品'} ${column.label} 明细`}
                            onClick={(event) => {
                              event.stopPropagation();
                              open(column.market ?? UNKNOWN_MARKET_TOKEN);
                            }}
                          >
                            {displayFact(marketCellQuantity(cell))}
                          </button>
                        </td>
                      );
                    })}
                    {!domesticOnlyScope && !marketDetail && controls.isVisible('total') ? (
                      <td data-label="海外合计" className={`${styles.numCell} ${styles.summaryStrong}`}>
                        <strong>{displayFact(productOverseasTotalText(row))}</strong>
                      </td>
                    ) : null}
                    {showTransit && controls.isVisible('transit') ? (
                      <td data-label="在途"
                        className={styles.numCell}
                        data-testid="inventory-summary-transit"
                        title={transitQuantity?.partial && transitQuantity.remaining != null ? '部分在途数量待核，详见商品明细' : undefined}
                      >
                        {displayFact(productTransitText(transitQuantity))}
                      </td>
                    ) : null}
                    {marketDetail && controls.isVisible('forecast') ? (
                      <td data-label="预测" data-testid="inventory-summary-forecast">
                        {(forecastByItem.get(row.itemId) ?? []).map((stock) => (
                          <div className={styles.summaryForecastLine} key={`${stock.warehouseId}:${stock.externalSku}`}>
                            <span><strong>{stock.warehouseName}</strong><small>{stock.externalSku}</small></span>
                            <span>{displayFact(forecastText(stock.forecastDailySales))}</span>
                            <span>{displayFact(forecastText(stock.estimatedSellableDays))}</span>
                          </div>
                        ))}
                        {forecastByItem.has(row.itemId) ? null : displayFact(null)}
                      </td>
                    ) : null}
                    {showValue && controls.isVisible('value') ? (
                      <td data-label="货值" className={styles.numCell} data-testid="inventory-summary-value">
                        {displayFact(summaryValueText(row))}
                      </td>
                    ) : null}
                    {controls.isVisible('status') ? (
                      <td data-label="状态" className={styles.stickyStatus}>
                        <StatusDot tone={status.tone}>{status.text}</StatusDot>
                      </td>
                    ) : null}
                    <td data-label="操作" className={styles.stickyAction}>
                      <button
                        type="button"
                        className={`${surface.button} ${styles.summaryAction}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          open();
                        }}
                        data-testid="inventory-summary-detail"
                      >
                        明细
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
