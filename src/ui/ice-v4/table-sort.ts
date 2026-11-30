export type SortDir = 'asc' | 'desc';
export type SortState = { key: string; dir: SortDir } | null;

/** 按当前排序状态排序（稳定排序；空值排在最后）。 */
export function sortRows<T>(
  rows: T[],
  sort: SortState,
  accessors: Record<string, (row: T) => string | number | null | undefined>,
): T[] {
  if (!sort || !Object.hasOwn(accessors, sort.key)) return rows;
  const accessor = accessors[sort.key];
  const factor = sort.dir === 'asc' ? 1 : -1;
  return rows
    .map((row) => ({ row, key: accessor(row) }))
    .sort((left, right) => {
      const a = left.key;
      const b = right.key;
      const aEmpty = a === null || a === undefined || a === '';
      const bEmpty = b === null || b === undefined || b === '';
      if (aEmpty && bEmpty) return 0;
      if (aEmpty) return 1;
      if (bEmpty) return -1;
      if (typeof a === 'number' && typeof b === 'number') return (a - b) * factor;
      return String(a).localeCompare(String(b), 'zh-Hans-CN') * factor;
    })
    .map((entry) => entry.row);
}
