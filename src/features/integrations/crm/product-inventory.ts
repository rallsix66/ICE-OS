import 'server-only';

import { getMemberCatalogItems } from '@/features/access/server/member-menu-reads';
import type { MyInventoryAccessDto } from '@/features/access/types';
import { adoptedUnitCostFromFinancial } from '@/features/catalog/local-display/adopted-price';
import { formatMoney } from '@/features/catalog/local-display/decimal';
import type { PreparedFinancial } from '@/features/catalog/types';
import { buildDomesticCell, estimateValueScaled } from '@/features/inventory/dual-view';
import { getInventoryDomesticSnapshotForIdentity } from '@/features/inventory/server/domestic-reads';
import { getInventoryProductSummary, getMemberItemAmounts } from '@/features/inventory/server/reads';
import type { InventoryDomesticRowDto, InventoryProductSummaryRowDto } from '@/features/inventory/types';
import { getShipmentSummaryForProducts } from '@/features/shipment/server/reads';
import type { DbIdentity } from '@/lib/database/app-db';

const PAGE_SIZE = 50; // read_member_catalog_items 的固定页长

type QuantityStatus = 'known' | 'partial' | 'unknown';

function quantityStatus(quantity: number | null, partial: boolean): QuantityStatus {
  if (quantity === null) return 'unknown';
  return partial ? 'partial' : 'known';
}

function stockStage(
  itemId: string,
  quantity: number | null,
  partial: boolean,
  amounts: ReadonlyMap<string, PreparedFinancial | null> | null,
) {
  const status = quantityStatus(quantity, partial);
  if (!amounts) return { quantity, status };
  const cost = adoptedUnitCostFromFinancial(amounts.get(itemId));
  const value = estimateValueScaled(quantity, cost.state === 'priced' ? cost.amountCny : null);
  return { quantity, status, valueCny: value === null ? null : formatMoney(value), valueStatus: value === null ? 'unknown' : status };
}

async function readProducts(identity: DbIdentity, page: number, iceCode?: string) {
  const search = iceCode ?? '';
  let catalog = await getMemberCatalogItems(identity, { search, page: iceCode ? 1 : page });
  if (!iceCode) return { total: catalog.total, rows: catalog.page === page ? catalog.rows : [] };

  // 主档 RPC 同时匹配品名/条码，精确货号可能在后续页。
  for (let nextPage = 2; ; nextPage += 1) {
    const match = catalog.rows.find((row) => row.iceCode === iceCode);
    if (match) return { total: 1, rows: page === 1 ? [match] : [] };
    if ((nextPage - 1) * PAGE_SIZE >= catalog.total) return { total: 0, rows: [] };
    catalog = await getMemberCatalogItems(identity, { search, page: nextPage });
  }
}

async function readOverseas(identity: DbIdentity, itemIds: Set<string>, iceCode?: string) {
  const products = new Map<string, InventoryProductSummaryRowDto>();
  const q = (iceCode ?? '').replace(/[\\%_]/g, '\\$&'); // RPC 使用 ILIKE，货号作为原文。
  const limit = 200;
  for (let offset = 0; ; offset += limit) {
    const result = await getInventoryProductSummary(identity, { q, warehouse: 'all', market: 'all', limit, offset });
    for (const row of result.rows) {
      if (itemIds.has(row.itemId)) products.set(row.itemId, row);
    }
    if (offset + limit >= result.total || products.size === itemIds.size) return products;
  }
}

export async function getCrmProductInventory(
  identity: DbIdentity,
  access: MyInventoryAccessDto,
  { page, iceCode }: { page: number; iceCode?: string },
) {
  const catalog = await readProducts(identity, page, iceCode);
  const pagination = { page, pageSize: PAGE_SIZE, total: catalog.total };
  if (!catalog.rows.length) return { ...pagination, products: [] };

  const itemIds = new Set(catalog.rows.map((row) => row.itemId));
  const [overseas, overseasAmounts, domestic, domesticAmounts, shipment] = await Promise.all([
    access.canViewInventory ? readOverseas(identity, itemIds, iceCode) : null,
    access.canViewInventory && access.canViewAmount ? getMemberItemAmounts(identity) : null,
    access.canViewDomesticInventory ? getInventoryDomesticSnapshotForIdentity(identity) : null,
    access.canViewDomesticInventory && access.canViewDomesticInventoryValue ? getMemberItemAmounts(identity, 'domestic') : null,
    access.canViewShipment ? getShipmentSummaryForProducts(identity, catalog.rows, access.canViewShipmentValue) : null,
  ]);

  const domesticRows = new Map<string, InventoryDomesticRowDto[]>();
  if (domestic && !domestic.available) throw new Error('CRM_DOMESTIC_SOURCE_UNAVAILABLE');
  for (const row of domestic?.rows ?? []) {
    if (!row.itemId || !itemIds.has(row.itemId)) continue;
    const rows = domesticRows.get(row.itemId);
    if (rows) rows.push(row);
    else domesticRows.set(row.itemId, [row]);
  }
  const transitProducts = new Map(shipment?.products.map((row) => [row.productId, row]));

  const products = catalog.rows.map(({ itemId, iceCode, nameCn }) => {
    const row = overseas?.get(itemId);
    const overseasQuantity = row && !row.unitConflict && !row.unitUnconfirmed && !row.verificationOnly ? row.overseasOnHand : null;
    const overseasPartial = Boolean(row && (
      row.hasPendingTotal || row.knownSubtotalComplete === false || row.hasPendingSourceWarehouses
      || row.hasPendingAdoptionWarehouses || (row.coverage && row.coverage.coveredWarehouses < row.coverage.scopeWarehouses)
      || row.failedWarehouses.length > 0 || row.marketCells.some((cell) => cell.onHand === null)
    ));
    const cell = domestic ? buildDomesticCell(domesticRows.get(itemId) ?? []) : null;
    const transit = transitProducts.get(itemId);
    const hasTransitSnapshot = Boolean(shipment?.latestReadAt);
    // 成功读取且无此商品的关联明细，已关联在途为零；全部待核或尚无成功快照时数量未知。
    const remaining = !hasTransitSnapshot ? null : !transit ? 0 : transit.quantityKnownItemCount ? transit.remainingQuantity : null;
    const transitPartial = Boolean(transit && (transit.quantityPendingCount || transit.reviewPendingCount));
    const transitValue = !hasTransitSnapshot ? null : transit ? transit.valueCny : '0';
    return {
      itemId, iceCode, nameCn,
      ...(overseas && {
        overseas: {
          ...stockStage(itemId, overseasQuantity, overseasPartial, overseasAmounts),
          unit: row && !row.unitUnconfirmed && row.unitGroups.length === 1 ? row.unitGroups[0].unit : null,
          unitConflict: row?.unitConflict ?? false,
          observedAt: row?.lastObservedAt ?? null,
        },
      }),
      ...(domestic && {
        domestic: {
          ...stockStage(itemId, cell?.onHand ?? null, cell?.hasQuantityAnomaly ?? false, domesticAmounts),
          fileDates: cell?.fileDates ?? [],
        },
      }),
      ...(shipment && {
        inTransit: {
          quantity: remaining,
          status: quantityStatus(remaining, transitPartial),
          observedAt: shipment.latestReadAt,
          ...(access.canViewShipmentValue && {
            valueCny: transitValue,
            valueStatus: transitValue === null ? 'unknown' : transitPartial || transit?.unpricedItemCount ? 'partial' : 'known',
          }),
        },
      }),
    };
  });
  return { ...pagination, products };
}
