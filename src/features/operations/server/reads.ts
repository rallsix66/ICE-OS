import 'server-only';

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
  return withReadOnlyAppDb(identity, async (client) => {
    const businessLimit = input.category === 'access' ? 1 : (input.category === 'all' ? 200 : input.limit);
    const businessOffset = input.category === 'access' ? 0 : (input.category === 'all' ? 0 : input.offset);
    const businessResult = await client.query<{ result: unknown }>(
      `SELECT catalog.read_operation_records($1::text,$2::uuid,$3::timestamptz,$4::timestamptz,$5::text,$6::integer,$7::integer) AS result`,
      [
        input.category === 'access' ? 'all' : input.category,
        input.actor || null, input.from, input.to, input.search || null,
        businessLimit, businessOffset,
      ],
    );
    const accessLimit = input.category === 'all' ? 200 : (input.category === 'access' ? input.limit : 1);
    const accessOffset = input.category === 'all' ? 0 : (input.category === 'access' ? input.offset : 0);
    const accessResult = await client.query<{ result: unknown }>(
      `SELECT catalog.read_access_operation_records($1::uuid,$2::timestamptz,$3::timestamptz,$4::text,$5::integer,$6::integer) AS result`,
      [input.actor || null, input.from, input.to, input.search || null, accessLimit, accessOffset],
    );
    const businessPage = asRecord(businessResult.rows[0]?.result);
    const accessPage = asRecord(accessResult.rows[0]?.result);
    if (businessPage.ok !== true) throw new Error('OPERATION_RECORDS_INVALID');
    const accessTotal = asCount(accessPage.total);
    const businessTotal = asCount(businessPage.total);
    const categoryCounts = { ...toCategoryCounts(businessPage.categoryCounts), access: accessTotal };
    const accessRows = asArray(accessPage.rows).map(toRecord);
    const businessRows = asArray(businessPage.rows).map(toRecord);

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
    const need = input.offset + input.limit;
    const business = { rows: [...businessRows], total: businessTotal };
    let offset = businessRows.length;
    while (business.total > 0 && business.rows.length < Math.min(need, business.total)) {
      const next = await client.query<{ result: unknown }>(
        `SELECT catalog.read_operation_records('all',$1::uuid,$2::timestamptz,$3::timestamptz,$4::text,200,$5::integer) AS result`,
        [input.actor || null, input.from, input.to, input.search || null, offset],
      );
      const page = asRecord(next.rows[0]?.result);
      const rows = asArray(page.rows).map(toRecord);
      if (rows.length === 0) break;
      business.rows.push(...rows);
      offset += rows.length;
      if (offset >= business.total) break;
    }
    const access = { rows: [...accessRows], total: accessTotal };
    let accessCursor = accessRows.length;
    while (access.total > 0 && access.rows.length < Math.min(need, access.total)) {
      const next = await client.query<{ result: unknown }>(
        `SELECT catalog.read_access_operation_records($1::uuid,$2::timestamptz,$3::timestamptz,$4::text,200,$5::integer) AS result`,
        [input.actor || null, input.from, input.to, input.search || null, accessCursor],
      );
      const page = asRecord(next.rows[0]?.result);
      const rows = asArray(page.rows).map(toRecord);
      if (rows.length === 0) break;
      access.rows.push(...rows);
      accessCursor += rows.length;
      if (accessCursor >= access.total) break;
    }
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
  });
}
