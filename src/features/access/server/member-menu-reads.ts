import 'server-only';

import { withReadOnlyAppDb, type DbIdentity } from '@/lib/database/app-db';

export interface MemberCatalogItem {
  itemId: string;
  iceCode: string | null;
  nameCn: string;
  englishName: string | null;
  specification: string | null;
  barcode: string | null;
  cartonQuantity: string | null;
  packaging: string | null;
  factoryName: string | null;
}

export interface MemberMenuPage<T> {
  total: number;
  page: number;
  rows: T[];
}

export async function getMemberCatalogItems(identity: DbIdentity, input: { search: string; page: number; itemId?: string }) {
  return withReadOnlyAppDb(identity, async (client) => {
    const { rows } = await client.query<{ result: MemberMenuPage<MemberCatalogItem> }>(
      'SELECT catalog.read_member_catalog_items($1::text,$2::integer,$3::uuid) AS result',
      [input.search, Math.min(input.page, 2_147_483_647), input.itemId ?? null],
    );
    return rows[0].result;
  });
}

export interface MemberOperationRecord {
  id: string;
  externalSku: string;
  at: string;
  status: 'pending' | 'approved' | 'rejected' | 'superseded';
  warehouseName: string;
  iceCode: string | null;
  nameCn: string | null;
}

export async function getMemberOperationRecords(
  identity: DbIdentity,
  input: { from: string | null; to: string | null; search: string; page: number },
) {
  return withReadOnlyAppDb(identity, async (client) => {
    const { rows } = await client.query<{ result: MemberMenuPage<MemberOperationRecord> }>(
      'SELECT catalog.read_member_operation_records($1::timestamptz,$2::timestamptz,$3::text,$4::integer) AS result',
      [input.from, input.to, input.search, Math.min(input.page, 2_147_483_647)],
    );
    return rows[0].result;
  });
}

export interface MemberSyncSource {
  source: 'overseas_inventory' | 'shipment' | 'item_price';
  status: string | null;
  observed_at: Date | null;
}

export async function getMemberSyncStatus(identity: DbIdentity): Promise<MemberSyncSource[]> {
  return withReadOnlyAppDb(identity, async (client) => {
    const { rows } = await client.query<MemberSyncSource>('SELECT source,status,observed_at FROM catalog.read_member_sync_status()');
    return rows;
  });
}
