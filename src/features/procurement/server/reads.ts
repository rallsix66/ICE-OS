import 'server-only';

import { notFound, redirect } from 'next/navigation';
import type { PoolClient } from 'pg';
import { getCurrentActiveUser } from '@/lib/auth';
import { withReadOnlyAppDb } from '@/lib/database/app-db';

export type InvoiceStatus = 'pending' | 'need_invoice' | 'invoiced' | 'no_invoice';

export type ProcurementProduct = {
  itemId: string;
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
  qty: number;
  receivedQty: number;
  factoryName: string | null;
  expectedDate: string | null;
  invoiceStatus: InvoiceStatus;
  status: 'wait_buyer' | 'producing' | 'done';
  remark: string | null;
  deadline: 'overdue' | 'due_soon' | null;
};

export type ProcurementData = {
  role: 'admin' | 'buyer' | 'finance';
  buyers: { id: string; name: string }[];
  orders: ProcurementOrder[];
};

export async function queryProcurement(client: PoolClient): Promise<ProcurementData> {
  const { rows } = await client.query<{ result: ProcurementData }>('SELECT catalog.read_procurement_orders() AS result');
  return rows[0].result;
}

export async function readProcurement(): Promise<ProcurementData> {
  const actor = await getCurrentActiveUser();
  if (!actor) redirect('/auth/login');

  try {
    return await withReadOnlyAppDb({ profileUserId: actor.id }, queryProcurement);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === '42501') notFound();
    throw error;
  }
}
