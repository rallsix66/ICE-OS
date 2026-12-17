import 'server-only';

import { notFound, redirect } from 'next/navigation';
import type { PoolClient } from 'pg';
import { getCurrentActiveUser } from '@/lib/auth';
import { withReadOnlyAppDb } from '@/lib/database/app-db';

export type InvoiceStatus = 'pending' | 'need_invoice' | 'invoiced' | 'no_invoice';

export type ProcurementProduct = {
  itemId: string;
  defaultUnitPrice?: number | null;
  iceCode: string | null;
  nameCn: string;
  specification: string | null;
  barcode: string | null;
};

export type ProcurementOrder = Omit<ProcurementProduct, 'itemId' | 'nameCn'> & {
  id: string;
  orderNo: string;
  batchNo: string | null;
  createdDate: string;
  assigneeName: string;
  nameCn: string | null;
  unitPrice?: number | null;
  qty: number;
  receivedQty: number;
  factoryName: string | null;
  expectedDate: string | null;
  expectedDateLocked?: boolean;
  progressNote?: string | null;
  closedManually?: boolean;
  receipts?: { id: string; qty: number; note: string | null; fileName: string | null; createdAt: string }[];
  logs?: { action: string; detail: { old?: string | number | boolean | null; new?: string | number | boolean | null; reason?: string | null }; actorName: string; createdAt: string }[];
  invoiceStatus: InvoiceStatus;
  status: 'wait_buyer' | 'producing' | 'done';
  remark: string | null;
  deadline: 'overdue' | 'due_soon' | null;
};

export type ProcurementData = {
  role: 'admin' | 'buyer' | 'finance' | 'member';
  capabilities: { isAdmin?: boolean; canCreate: boolean; canFillDate: boolean; canInvoice: boolean; canViewPrice: boolean };
  buyers: { id: string; name: string }[];
  orders: ProcurementOrder[];
};

export type ProcurementPageData = Omit<ProcurementData, 'orders'> & {
  activeOrders: ProcurementOrder[];
  doneOrders: ProcurementOrder[];
  doneTotal: number;
  doneLimit: number;
};

export const PROCUREMENT_PAGE_SIZE = 50;

export async function queryProcurement(client: PoolClient, page = 1, q = ''): Promise<ProcurementPageData> {
  const { rows } = await client.query<{ result: ProcurementPageData }>(
    "SELECT catalog.read_procurement_orders_page($1,$2,$3) || jsonb_build_object('doneLimit',$1::integer) AS result",
    [PROCUREMENT_PAGE_SIZE, (page - 1) * PROCUREMENT_PAGE_SIZE, q || null],
  );
  return rows[0].result;
}

export async function readProcurement(): Promise<ProcurementPageData> {
  const actor = await getCurrentActiveUser();
  if (!actor) redirect('/auth/login');

  try {
    return await withReadOnlyAppDb({ profileUserId: actor.id }, (client) => queryProcurement(client));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === '42501') notFound();
    throw error;
  }
}
