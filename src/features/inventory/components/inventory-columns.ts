import type { TableColumn } from '@/ui/ice-v4/table-tools';
import type { ProductSummaryMergeResult } from '../dual-view';

/**
 * 列定义与工具栏「显示列」共用；列顺序：商品身份 → 属性 → 数值 → 状态 → 操作。
 * 密集的市场列按标签和数字的阅读宽度安排，商品和分仓列随表格伸缩。
 * 操作列吸收剩余宽度，在拖动列宽时给其他列让出空间。
 */

export const WAREHOUSE_TABLE_STORAGE_KEY = 'ice-inventory-warehouse-rows.v2';
export const SUMMARY_TABLE_STORAGE_KEY = 'ice-inventory-product-summary.v2';

/** 操作列：不可隐藏、不可排序、不可拖拽；不写宽度，由它吸收剩余宽度（状态列右边界就是操作列左边界）。 */
export const ACTION_COLUMN: TableColumn = {
  key: 'actions',
  label: '操作',
  hideable: false,
  sortable: false,
  resizable: false,
};

export function warehouseTableColumns(showValue: boolean, showForecast: boolean, domesticOnly: boolean): TableColumn[] {
  return [
    { key: 'name', label: '商品', hideable: false, width: showForecast ? '23%' : '28%' },
    { key: 'warehouse', label: '仓库', width: showForecast ? '15%' : '22%' },
    ...(domesticOnly ? [{ key: 'actual', label: '实物库存', numeric: true, sortable: false, width: '11%' }] : []),
    { key: 'available', label: domesticOnly ? '可用库存' : '可售', numeric: true, width: showForecast ? 84 : '11%' },
    ...(showForecast ? [
      { key: 'forecastDailySales', label: '预测日销量', numeric: true, width: 145 },
      { key: 'estimatedSellableDays', label: '预计可售天数', numeric: true, width: 158 },
    ] : []),
    ...(showValue ? [{ key: 'value', label: '估算货值', numeric: true, width: showForecast ? 128 : '11%' }] : []),
    { key: 'status', label: '状态', width: showForecast ? 85 : '11%' },
    ACTION_COLUMN,
  ];
}

export function summaryTableColumns(input: {
  merged: ProductSummaryMergeResult | null;
  domesticOnlyScope: boolean;
  showValue: boolean;
  showTransit?: boolean;
  marketDetail?: boolean;
}): TableColumn[] {
  const marketColumns = input.merged?.marketColumns ?? [];
  return [
    { key: 'name', label: '商品 / 货号', hideable: false, width: input.marketDetail ? '23%' : '19%' },
    ...(input.merged?.domesticIncluded
      ? [{ key: 'domestic', label: '国内实物', numeric: true, width: 99 }]
      : []),
    ...marketColumns.map((column) => ({
      key: column.key,
      label: column.market === null ? '市场待确认' : column.label,
      numeric: true,
      width: Math.max(76, (column.market === null ? '市场待确认' : column.label).length * 14 + 38),
    })),
    ...(input.domesticOnlyScope || input.marketDetail ? [] : [{ key: 'total', label: '海外合计', numeric: true, width: 99 }]),
    ...(input.showTransit ? [{ key: 'transit', label: '在途数量', numeric: true, width: 123, sortable: false }] : []),
    ...(input.marketDetail ? [{ key: 'forecast', label: '分仓预测', sortable: false, width: '30%' }] : []),
    ...(input.showValue ? [{ key: 'value', label: '估算货值', numeric: true, width: 125 }] : []),
    { key: 'status', label: '状态', width: 102 },
    ACTION_COLUMN,
  ];
}

export function columnOf(columns: TableColumn[], key: string): TableColumn {
  return columns.find((column) => column.key === key) ?? columns[0];
}
