'use client';

import { useRouter } from 'next/navigation';
import { useTransition } from 'react';
import { displayFact, EmptyState } from '@/ui/ice-v4/data-surface';
import surface from '@/ui/ice-v4/data-surface.module.css';
import { ResizeSpacer, SortableTh, type TableColumn, type TableControls } from '@/ui/ice-v4/table-tools';
import styles from './inventory.module.css';
import {
  buildInventoryListHref,
  formatQuantityOr,
  warehouseRowTitleDisplay,
  type InventoryQueryState,
  type InventorySortDir,
  type InventorySortKey,
  type Tone,
} from '../model';
import type { InventoryWarehouseRowDto } from '../types';
import type { WarehouseRowsPageResult } from '../dual-view';
import { columnOf } from './inventory-columns';
import { useInventoryDetail } from './detail-context';
import { forecastText } from './product-summary-facts';

/** 展示层短状态：只留绑定与数据有无，不用 model 里的括号长句。 */
function shortRowStatus(row: InventoryWarehouseRowDto): { text: string; tone: Tone } {
  if (row.source === 'domestic') {
    return row.status === 'adopted' ? { text: '已绑定', tone: 'green' } : { text: '未绑定', tone: 'amber' };
  }
  if (row.status === 'adopted' || row.status === 'pending_adoption') return { text: '已绑定', tone: 'green' };
  return { text: '未绑定', tone: 'amber' };
}

function RowTitleButton({ row }: { row: InventoryWarehouseRowDto }) {
  const api = useInventoryDetail();
  const title = warehouseRowTitleDisplay(row);
  return (
    <button
      type="button"
      className={styles.rowNameButton}
      onClick={(event) => {
        event.stopPropagation();
        api.openRow(row);
      }}
      data-testid="inventory-row-open"
    >
      {title.title}
    </button>
  );
}

/** 估算货值：服务端已按「行内实物数量 × 当前采用单位成本」算好；缺失显示“—”。 */
function valueText(row: InventoryWarehouseRowDto): string {
  return row.estimatedValueText ?? '—';
}

/**
 * 仓库明细表按来源行展示，先排序再切页。
 * 整行点击与「详情」按钮都打开同一详情抽屉。
 */
export function WarehouseRowsTable({
  query,
  page,
  controls,
  columns,
  showValue,
  showForecast,
}: {
  query: InventoryQueryState;
  page: WarehouseRowsPageResult;
  controls: TableControls;
  columns: TableColumn[];
  showValue: boolean;
  showForecast: boolean;
}) {
  const api = useInventoryDetail();
  const router = useRouter();
  const [, startTransition] = useTransition();
  const sort = query.sort ? { key: query.sort, dir: query.sortDir } : null;
  const showActual = query.source === 'domestic' && controls.isVisible('actual');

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
    <section className={styles.panelSection} data-testid="inventory-warehouse-rows">
      {query.source !== 'overseas' && !page.domesticAvailable ? (
        <p className={styles.inlineError} data-testid="inventory-domestic-unavailable">
          聚水潭未读取{page.domesticReason ? `：${page.domesticReason}` : ''}
        </p>
      ) : null}

      {page.rows.length === 0 ? (
        <div data-testid="inventory-empty">
          <EmptyState
            title={page.total === 0 ? '当前范围内没有来源行' : '本页没有行'}
            hint={page.total === 0 ? '清空搜索或切换来源范围' : '页码超出当前结果'}
          />
        </div>
      ) : (
        <div className={styles.tableScroll} tabIndex={0} data-testid="inventory-table-scroll">
          <table className={`${styles.table} ${styles.fixedTable} ${showForecast ? styles.warehouseForecastTable : ''}`}>
            <thead>
              <tr>
                <SortableTh column={columnOf(columns, 'name')} controls={controls} sort={sort} onSort={handleSort} className={styles.stickyCol} sticky />
                {controls.isVisible('warehouse') ? <SortableTh column={columnOf(columns, 'warehouse')} controls={controls} sort={sort} onSort={handleSort} sticky /> : null}
                {showActual ? <SortableTh column={columnOf(columns, 'actual')} controls={controls} className={styles.numericHead} sticky /> : null}
                {controls.isVisible('available') ? <SortableTh column={columnOf(columns, 'available')} controls={controls} sort={sort} onSort={handleSort} className={styles.numericHead} sticky /> : null}
                {showForecast && controls.isVisible('forecastDailySales') ? <SortableTh column={columnOf(columns, 'forecastDailySales')} controls={controls} sort={sort} onSort={handleSort} className={styles.numericHead} sticky /> : null}
                {showForecast && controls.isVisible('estimatedSellableDays') ? <SortableTh column={columnOf(columns, 'estimatedSellableDays')} controls={controls} sort={sort} onSort={handleSort} className={styles.numericHead} sticky /> : null}
                {showValue && controls.isVisible('value') ? <SortableTh column={columnOf(columns, 'value')} controls={controls} sort={sort} onSort={handleSort} className={styles.numericHead} sticky /> : null}
                {controls.isVisible('status') ? <SortableTh column={columnOf(columns, 'status')} controls={controls} sort={sort} onSort={handleSort} sticky /> : null}
                <SortableTh column={columnOf(columns, 'actions')} controls={controls} className={`${styles.actionHead} ${styles.numericHead}`} sticky />
                <ResizeSpacer controls={controls} sticky />
              </tr>
            </thead>
            <tbody>
              {page.rows.map((row) => {
                const status = shortRowStatus(row);
                const focused = Boolean(query.focus) && row.itemId === query.focus;
                const isDomestic = row.source === 'domestic';
                const availableText = formatQuantityOr(row.warehouseAvailable, '未提供');
                return (
                  <tr
                    key={row.rowKey}
                    id={`inv-row-${row.rowKey}`}
                    data-testid={isDomestic ? 'inventory-domestic-row' : 'inventory-warehouse-row'}
                    data-source={row.source}
                    data-status={row.status}
                    data-focus={focused ? 'true' : undefined}
                    data-pending={status.tone === 'amber'}
                    className={`${styles.clickableRow} ${focused ? styles.focusRow : ''}`}
                    onClick={() => api.openRow(row)}
                  >
                    <td data-label="商品" className={styles.stickyCol}>
                      <span className={styles.rowTitle}><RowTitleButton row={row} /></span>
                      <span className={styles.rowSub}>来源 SKU {row.externalSku}</span>
                    </td>
                    {controls.isVisible('warehouse') ? (
                      <td data-label="仓库">
                        <span>{row.warehouseName}</span>
                        {isDomestic ? <span className={styles.rowSub}>聚水潭</span> : null}
                      </td>
                    ) : null}
                    {showActual ? <td data-label="实物" className={styles.numCell}>{displayFact(formatQuantityOr(row.onHand, '未提供'))}</td> : null}
                    {controls.isVisible('available') ? (
                      <td data-label="可用" className={styles.numCell}>
                        {displayFact(availableText)}
                      </td>
                    ) : null}
                    {showForecast && controls.isVisible('forecastDailySales') ? <td data-label="预测日销" className={styles.numCell}>{displayFact(forecastText(row.forecastDailySales))}</td> : null}
                    {showForecast && controls.isVisible('estimatedSellableDays') ? <td data-label="可售天数" className={styles.numCell}>{displayFact(forecastText(row.estimatedSellableDays))}</td> : null}
                    {showValue && controls.isVisible('value') ? (
                      <td data-label="货值" className={styles.numCell} data-testid="inventory-row-value">
                        {displayFact(valueText(row))}
                      </td>
                    ) : null}
                    {controls.isVisible('status') ? (
                      <td data-label="状态" className={styles.wrapCell}>
                        <span className={styles.statusLine}>
                          <span className={styles.statusDot} data-tone={status.tone} aria-hidden />
                          {status.text}
                        </span>
                      </td>
                    ) : null}
                    <td data-label="操作" className={`${styles.actionCell}`}>
                      <button
                        type="button"
                        className={`${surface.button} ${surface.buttonSmall}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          api.openRow(row);
                        }}
                        data-testid="inventory-row-detail"
                      >
                        详情
                      </button>
                    </td>
                    <ResizeSpacer />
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
