import 'server-only';

import type { PoolClient } from 'pg';

import { requireActiveAdmin } from '@/lib/auth';
import { withReadOnlyAppDb, type DbIdentity } from '@/lib/database/app-db';
import type {
  OperationActorDto,
  OperationCategory,
  OperationRecordDto,
  OperationRecordsPageDto,
} from '../types';

/**
 * 「操作记录」服务端读取层。
 *
 * - 服务端鉴权（启用中的管理员）→ app 角色只读事务（withReadOnlyAppDb）；
 * - 只调用 042 只读函数 catalog.read_operation_records，不读业务表、不写任何数据；
 * - 返回结构做一次外部边界校验：结构不对就报错（页面显示读取失败），不显示半份/伪造记录。
 */

export interface OperationRecordsReadInput {
  category: OperationCategory | 'all';
  actor: string;
  /** 已换算为 timestamptz 的边界（含起点、不含终点）；null = 不限。 */
  from: string | null;
  to: string | null;
  search: string;
  limit: number;
  offset: number;
}

export async function requireOperationsAdmin(): Promise<DbIdentity> {
  const actor = await requireActiveAdmin();
  return { profileUserId: actor.id };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('OPERATION_RECORDS_INVALID');
  return value as Record<string, unknown>;
}
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function asStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}
function asString(value: unknown): string {
  if (typeof value !== 'string') throw new Error('OPERATION_RECORDS_INVALID');
  return value;
}
function asCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('OPERATION_RECORDS_INVALID');
  return Math.max(0, Math.trunc(value));
}

function toRecord(raw: unknown): OperationRecordDto {
  const row = asRecord(raw);
  const category = asString(row.category);
  if (category !== 'catalog' && category !== 'inventory' && category !== 'shipment' && category !== 'access') {
    throw new Error('OPERATION_RECORDS_INVALID');
  }
  return {
    id: asString(row.id),
    at: asString(row.at),
    category,
    action: asString(row.action),
    actorId: asStringOrNull(row.actorId),
    actorName: asStringOrNull(row.actorName),
    objectKind: asString(row.objectKind),
    objectTitle: asString(row.objectTitle),
    objectRef: asStringOrNull(row.objectRef),
    itemId: asStringOrNull(row.itemId),
    ticketId: asStringOrNull(row.ticketId),
    batchId: asStringOrNull(row.batchId),
    iceCode: asStringOrNull(row.iceCode),
    externalSku: asStringOrNull(row.externalSku),
    ticketNo: asStringOrNull(row.ticketNo),
    market: asStringOrNull(row.market),
    detail: asRecord(row.detail),
  };
}

function toActor(raw: unknown): OperationActorDto {
  const row = asRecord(raw);
  return {
    actorId: asStringOrNull(row.actorId),
    name: asString(row.name),
    count: asCount(row.count),
  };
}

function toCategoryCounts(raw: unknown): Partial<Record<OperationCategory, number>> {
  const row = asRecord(raw);
  const counts: Partial<Record<OperationCategory, number>> = {};
  for (const key of ['catalog', 'inventory', 'shipment', 'access'] as const) {
    const value = row[key];
    if (typeof value === 'number' && Number.isFinite(value)) counts[key] = Math.max(0, Math.trunc(value));
  }
  return counts;
}

export async function getOperationRecords(
  identity: DbIdentity,
  input: OperationRecordsReadInput,
): Promise<OperationRecordsPageDto> {
  const all = input.category === 'all';
  const need = input.offset + input.limit;
  const readPages = async (client: PoolClient, source: 'business' | 'access') => {
    const businessLimit = input.category === 'access' ? 1 : (input.category === 'all' ? 200 : input.limit);
    const businessOffset = input.category === 'access' ? 0 : (input.category === 'all' ? 0 : input.offset);
    const accessLimit = all ? 200 : (input.category === 'access' ? input.limit : 1);
    const accessOffset = input.category === 'access' ? input.offset : 0;
    const filters = [input.actor || null, input.from, input.to, input.search || null];
    const readPage = (limit: number, offset: number) => source === 'business'
      ? client.query<{ result: unknown }>(
        `SELECT catalog.read_operation_records($1::text,$2::uuid,$3::timestamptz,$4::timestamptz,$5::text,$6::integer,$7::integer) AS result`,
        [input.category === 'access' ? 'all' : input.category, ...filters, limit, offset],
      )
      : client.query<{ result: unknown }>(
        `SELECT catalog.read_access_operation_records($1::uuid,$2::timestamptz,$3::timestamptz,$4::text,$5::integer,$6::integer) AS result`,
        [...filters, limit, offset],
      );
    const first = await readPage(
      source === 'business' ? businessLimit : accessLimit,
      source === 'business' ? businessOffset : accessOffset,
    );
    const page = asRecord(first.rows[0]?.result);
    if (source === 'business' && page.ok !== true) throw new Error('OPERATION_RECORDS_INVALID');
    const total = asCount(page.total);
    const rows = asArray(page.rows).map(toRecord);
    while (all && rows.length < Math.min(need, total)) {
      const next = await readPage(200, rows.length);
      const more = asArray(asRecord(next.rows[0]?.result).rows).map(toRecord);
      if (more.length === 0) break;
      rows.push(...more);
    }
    return { page, total, rows };
  };

  const [business, access] = all
    ? await Promise.all([
      withReadOnlyAppDb(identity, (client) => readPages(client, 'business')),
      withReadOnlyAppDb(identity, (client) => readPages(client, 'access')),
    ])
    : await withReadOnlyAppDb(identity, async (client) => [
      await readPages(client, 'business'),
      await readPages(client, 'access'),
    ] as const);

  const { page: businessPage, total: businessTotal, rows: businessRows } = business;
  const { page: accessPage, total: accessTotal, rows: accessRows } = access;
  const categoryCounts = { ...toCategoryCounts(businessPage.categoryCounts), access: accessTotal };

  if (input.category !== 'all') {
    if (input.category === 'access') {
      return {
        total: accessTotal,
        offset: asCount(accessPage.offset),
        limit: asCount(accessPage.limit) || input.limit,
        rows: accessRows,
        actors: asArray(accessPage.actors).map(toActor),
        categoryCounts,
        readAt: asStringOrNull(accessPage.readAt) ?? '',
      };
    }
    return {
      total: businessTotal,
      offset: asCount(businessPage.offset),
      limit: asCount(businessPage.limit),
      rows: businessRows,
      actors: asArray(businessPage.actors).map(toActor),
      categoryCounts,
      readAt: asStringOrNull(businessPage.readAt) ?? '',
    };
  }

  // 全部：两个只读函数各自分页，按时间合并后再切当前页。总数来自两边 total 相加，
  // 不把权限记录排除在「全部业务」之外；每一侧只读到 offset+limit 所需条数为止。
  const rows = [...business.rows, ...access.rows]
    .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))
    .slice(input.offset, input.offset + input.limit);
  const actorMap = new Map<string, OperationActorDto>();
  for (const actor of [...asArray(businessPage.actors).map(toActor), ...asArray(accessPage.actors).map(toActor)]) {
    const key = actor.actorId ?? `name:${actor.name}`;
    const existing = actorMap.get(key);
    if (existing) existing.count += actor.count;
    else actorMap.set(key, { ...actor });
  }
  return {
    total: businessTotal + accessTotal,
    offset: input.offset,
    limit: input.limit,
    rows,
    actors: [...actorMap.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    categoryCounts,
    readAt: asStringOrNull(accessPage.readAt) ?? asStringOrNull(businessPage.readAt) ?? '',
  };
}
