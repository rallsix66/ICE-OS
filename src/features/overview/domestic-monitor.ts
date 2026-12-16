import type { InventoryDomesticRowDto, InventoryDomesticSnapshotDto } from '@/features/inventory/types';

export interface DomesticMonitor {
  available: boolean;
  reason: string | null;
  fileDates: string[];
  unknownAvailableProducts: number;
  rows: Array<{
    itemId: string;
    iceCode: string | null;
    productName: string;
    onHand: number | null;
    available: number;
    fileDates: string[];
  }>;
}

export function buildDomesticMonitor(snapshot: InventoryDomesticSnapshotDto | null): DomesticMonitor {
  if (!snapshot?.available) {
    return {
      available: false,
      reason: snapshot?.reason ?? '国内冻结快照未读取',
      fileDates: [],
      unknownAvailableProducts: 0,
      rows: [],
    };
  }

  const byItem = new Map<string, InventoryDomesticRowDto[]>();
  for (const row of snapshot.rows) {
    if (row.reviewState !== 'manual_selected' || !row.itemId) continue;
    const group = byItem.get(row.itemId);
    if (group) group.push(row);
    else byItem.set(row.itemId, [row]);
  }

  const rows: DomesticMonitor['rows'] = [];
  let unknownAvailableProducts = 0;
  for (const [itemId, group] of byItem) {
    let available: number | null = 0;
    let onHand: number | null = 0;
    for (const row of group) {
      available = available === null || row.availableQty === null ? null : available + row.availableQty;
      onHand = onHand === null || row.quantityState !== 'ok' || row.actualQty === null ? null : onHand + row.actualQty;
    }
    if (available === null) {
      unknownAvailableProducts++;
      continue;
    }
    if (available > 0) continue;

    const product = group[0];
    rows.push({
      itemId,
      iceCode: product.iceCode,
      productName: product.itemNameCn ?? product.sourceName ?? product.externalSku,
      onHand,
      available,
      fileDates: [...new Set(group.map((row) => row.fileDate))].sort(),
    });
  }
  rows.sort((a, b) => (a.iceCode ?? a.productName).localeCompare(b.iceCode ?? b.productName, 'zh-CN'));
  return {
    available: true,
    reason: null,
    fileDates: [...new Set(snapshot.fileDates.map((file) => file.fileDate))].sort(),
    unknownAvailableProducts,
    rows,
  };
}
