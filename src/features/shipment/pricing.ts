import type { ShipmentItemPricingDto } from './types';

/**
 * 物流在途「按发货时间选价」（2026-11-26 确认）。
 *
 * 价格历史由飞书成本表读取：每款商品保存生效时间；首次接入时把商品主资料里有依据的
 * 历史成本价冻结为 legacy 价（1970 起生效）。选价规则：
 * - 有「发出时间」：取生效时间 <= 发出时间的最新一条；调价前发旧价、调价后发新价；
 * - 没有「发出时间」的旧票（首次接入前已存在）：沿用 legacy 历史价，并写明原因；
 * - 没有「发出时间」的新票：无法按发货时间选价，标成本待核（不猜、不拿当前价顶替）；
 * - 有发出时间但早于所有已记录价格：退到 legacy 价，没有 legacy 就成本待核。
 */

export interface PriceHistoryRow {
  itemId: string;
  unitPrice: string;
  effectiveAt: string;
  effectiveSource: string;
}

export interface PriceContext {
  cutoffAt: string | null;
  rows: PriceHistoryRow[];
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * 解析「发出时间」文本。支持 2026-11-01、2026/11/01 10:30、11/20、11月20日。
 * 缺年份时只用首次入库时的北京时间确定年份。月日超出当时日期，需要源表补全年份。
 * 缺时分按 00:00（北京时间）。解析不出明确日期返回 null。
 */
export function parseDispatchTime(value: string | null | undefined, firstSeenAt: string | null = null): string | null {
  const raw = (value ?? '').trim();
  if (!raw) return null;
  const normalized = raw
    .replace(/[年/.]/g, '-')
    .replace(/[月]/g, '-')
    .replace(/日/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  let year: number | null = null;
  let month: number | null = null;
  let day: number | null = null;
  let hour = 0;
  let minute = 0;
  let match = normalized.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2}))?/);
  if (match) {
    year = Number(match[1]);
    month = Number(match[2]);
    day = Number(match[3]);
    hour = Number(match[4] ?? 0);
    minute = Number(match[5] ?? 0);
  } else {
    match = normalized.match(/^(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2}))?/);
    const firstSeen = firstSeenAt === null ? NaN : Date.parse(firstSeenAt);
    if (!match || !Number.isFinite(firstSeen)) return null;
    const firstSeenInBeijing = new Date(firstSeen + 8 * 60 * 60 * 1000);
    year = firstSeenInBeijing.getUTCFullYear();
    month = Number(match[1]);
    day = Number(match[2]);
    if (month * 100 + day > (firstSeenInBeijing.getUTCMonth() + 1) * 100 + firstSeenInBeijing.getUTCDate()) return null;
    hour = Number(match[3] ?? 0);
    minute = Number(match[4] ?? 0);
  }
  if (!year || !month || !day) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:00+08:00`;
}

function priced(
  amountCny: string,
  basis: 'dispatch' | 'legacy',
  dispatchAt: string | null,
  effectiveAt: string,
  reason: string,
): ShipmentItemPricingDto {
  return {
    state: 'priced',
    amountCny,
    label: `¥${Number(amountCny).toFixed(2)}`,
    basis,
    dispatchAt,
    effectiveAt,
    reason,
  };
}

function pending(dispatchAt: string | null, reason: string): ShipmentItemPricingDto {
  return {
    state: 'pending',
    amountCny: null,
    label: '成本待核',
    basis: null,
    dispatchAt,
    effectiveAt: null,
    reason,
  };
}

/** 单条在途明细的发货时单价。rows 必须只属于同一个商品。 */
export function resolveShipmentItemPricing(input: {
  itemId: string | null;
  dispatchText: string | null;
  firstSeenAt: string | null;
  context: PriceContext;
}): ShipmentItemPricingDto {
  const rows = input.itemId
    ? input.context.rows
      .filter((row) => row.itemId === input.itemId)
      .sort((a, b) => Date.parse(a.effectiveAt) - Date.parse(b.effectiveAt))
    : [];
  const dispatchAt = parseDispatchTime(input.dispatchText, input.firstSeenAt);
  const legacy = rows.find((row) => row.effectiveSource === 'legacy') ?? null;

  if (dispatchAt) {
    const dispatchMs = Date.parse(dispatchAt);
    let chosen: PriceHistoryRow | null = null;
    for (const row of rows) {
      const time = Date.parse(row.effectiveAt);
      if (Number.isFinite(time) && time <= dispatchMs) chosen = row;
    }
    if (chosen) {
      return priced(
        chosen.unitPrice,
        chosen.effectiveSource === 'legacy' ? 'legacy' : 'dispatch',
        dispatchAt,
        chosen.effectiveAt,
        chosen.effectiveSource === 'legacy'
          ? '调价前发出，沿用首次接入的历史价'
          : `按发出时间选价（${chosen.effectiveSource === 'manual' ? '管理员修正生效' : chosen.effectiveSource === 'explicit' ? '飞书明确调价时间' : '首次观察生效'}）`,
      );
    }
    if (legacy) {
      return priced(legacy.unitPrice, 'legacy', dispatchAt, legacy.effectiveAt, '发出时间早于已记录价格，沿用首次接入的历史价');
    }
    return pending(dispatchAt, '发出时间早于已记录价格，且没有历史价格依据');
  }

  if (input.dispatchText?.trim()) return pending(null, '发出时间无法确定，请核对来源日期和年份');
  const cutoff = input.context.cutoffAt ? Date.parse(input.context.cutoffAt) : Number.NaN;
  const firstSeen = input.firstSeenAt ? Date.parse(input.firstSeenAt) : Number.NaN;
  const isLegacyTicket = Number.isFinite(cutoff) && Number.isFinite(firstSeen) && firstSeen <= cutoff;
  if (isLegacyTicket && legacy) {
    return priced(legacy.unitPrice, 'legacy', null, legacy.effectiveAt, '旧票没有发出时间，沿用首次接入的历史价');
  }
  if (isLegacyTicket) {
    return pending(null, '旧票没有发出时间，且没有历史价格依据');
  }
  return pending(null, '发出时间未提供，无法按发货时间选价');
}
