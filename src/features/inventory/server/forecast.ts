import 'server-only';

import { withReadOnlyAppDb, type DbIdentity } from '@/lib/database/app-db';

export interface InventoryForecastRow {
  itemId: string;
  iceCode: string | null;
  itemName: string | null;
  warehouseId: string;
  warehouseName: string;
  market: string | null;
  externalSku: string;
  unit: string | null;
  onHand: number | null;
  warehouseAvailable: number | null;
  batchId: string;
  observedAt: string | null;
  forecastDailySales: number | null;
  estimatedSellableDays: number | null;
}

export async function getInventoryForecastRows(
  identity: DbIdentity,
  itemIds: readonly string[] | null = null,
): Promise<InventoryForecastRow[]> {
  if (itemIds?.length === 0) return [];
  return withReadOnlyAppDb(identity, async (client) => {
    const { rows } = await client.query<{ result: InventoryForecastRow[] }>(
      'SELECT catalog.read_inventory_sale_forecasts($1::uuid[]) AS result',
      [itemIds],
    );
    return rows[0].result;
  });
}
