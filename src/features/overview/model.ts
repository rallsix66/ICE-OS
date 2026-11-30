/**
 * 经营总览首页的金额/数量显示和待处理事项模型。
 *
 * 口径与读取都在 `server/reads.ts` 与 `aggregate.ts`；这里只做显示转换，
 * 不另算业务数量，不把未知写成 0。
 */

/** 需要处理事项的动作：跳转 / 当场打开复核弹窗 / 就地展开缺价清单。 */
export type HomePendingAction = 'link' | 'review' | 'missing-cost';

export interface HomePendingItem {
  key: string;
  /** 业务分类：库存待对应 / 物流待复核 / 在途未计入 / 商品资料 / 同步状态。 */
  category: string;
  title: string;
  detail?: string;
  href: string;
  /** 明确动作：跳转目标页 / 当场复核 / 就地展开清单。 */
  action: HomePendingAction;
  /** 动作按钮文字（按业务写明，不用「处理 →」）。 */
  actionLabel: string;
}

/** 金额展示：保留原始小数位，仅给整数部分加千分位；null 不显示 0。 */
export function formatCnyAmount(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '—';
  const text = String(raw).trim();
  if (!/^\d+(\.\d+)?$/.test(text)) return '—';
  const [whole, frac] = text.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `¥${grouped}${frac ? `.${frac}` : ''}`;
}

/** 数量展示：整数千分位；null 保持「—」（未知/未计入，不是 0）。 */
export function formatHomeQuantity(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return Math.trunc(value).toLocaleString('zh-CN');
}
