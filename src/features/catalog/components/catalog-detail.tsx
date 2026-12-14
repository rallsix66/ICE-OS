'use client';

import { ChevronDown } from 'lucide-react';
import { ChoiceField } from '@/components/ui/choice-field';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, useTransition } from 'react';
import { ActionLink, actionButtonClassName } from '@/ui/ice-v4/action-link';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import demoStyles from '@/ui/ice-v4/ice-v4.module.css';
import surface from '@/ui/ice-v4/data-surface.module.css';
import { DetailTabs } from '@/ui/ice-v4/detail-tabs';
import { Pill } from '@/ui/ice-v4/primitives';
import {
  confirmInventoryMappingsAction,
  getItemBindingsAction,
  replaceInventoryMappingAction,
  searchWarehouseSourceItemsAction,
} from '@/features/inventory/server/actions';
import type { ItemBindingsDto, WarehouseSourceItemDto } from '@/features/inventory/types';
import { buildConfirmMappingsIntent, buildReplaceMappingIntent, currentMappingStatusLabel } from '@/features/inventory/model';
import { executeBindingWrite } from '@/features/inventory/components/binding-write';
import {
  getLocalUnknownServerSnapshot,
  getLocalUnknownSnapshot,
  localUnknownOwnerCheck,
  subscribeLocalUnknown,
} from '@/features/inventory/client-pending';
import { invalidateDetailCacheItem } from '../shell/catalog-detail-cache';
import { adoptedUnitCostFromFinancial, type AdoptedUnitCost } from '../local-display/adopted-price';
import { formatCnyPrice } from '../local-display/money-display';
import {
  CATALOG_FIELD_LABELS,
  fieldAuditValue,
  fieldBusinessValue,
  optionalFieldRow,
} from '../local-display/field-labels';
import { resolveSpecification } from '../specification';
import {
  appendNonPriceRevisionAction,
  assignInitialCodeAction,
  checkCatalogRequestOutcomeAction,
  fetchCatalogDetailHistoryAction,
} from '../actions';
import { fetchProductShipmentTransitAction } from '@/features/shipment/server/actions';
import type { ProductShipmentTransitDto, ProductShipmentTransitTicketDto } from '@/features/shipment/types';
import { DetailAttachments, type DetailAttachmentsModel } from './detail-attachments';
import { CatalogItemImage } from './catalog-item-image';
import { CatalogItemPrices } from './catalog-item-prices';
import { DetailRetryButton } from './detail-retry-button';
import { useUnsavedLeaveGuard } from './use-unsaved-leave-guard';
import styles from './catalog-detail.module.css';
import type { getCatalogDetailCore, getCatalogItemBsSample } from '../service';
import type { CatalogRevisionHistoryDto, FieldObservation } from '../types';

export type CatalogDetailCoreView = Awaited<ReturnType<typeof getCatalogDetailCore>>;
type BsSampleDetail = Awaited<ReturnType<typeof getCatalogItemBsSample>>;
type CodeRequest = { itemId: string; expectedRevision: number; requestId: string; code: string; reason: string };
type RevisionRequest = { itemId: string; expectedRevision: number; requestId: string; reason: string; fields: Record<string, FieldObservation> };
type PendingRequest = { kind: 'initial_code'; input: CodeRequest } | { kind: 'nonprice_revision'; input: RevisionRequest };

type EditDraft = { code: string; codeReason: string; field: string; fieldValue: string; evidenceRef: string; reason: string; confirmEmpty: boolean };
const EMPTY_DRAFT: EditDraft = { code: '', codeReason: '', field: 'factory', fieldValue: '', evidenceRef: '', reason: '', confirmEmpty: false };

/**
 * 可修订字段：只保留冻结输入中确有来源列的业务字段。
 * `packaging` 在本批 126 份主资料中没有来源列（baseline-adapter 无该映射），
 * 因此不再作为默认可填项；已有历史值仍按原样读取和展示，不改写。
 */
const REVISION_FIELDS: Array<{ value: string; label: string }> = [
  { value: 'factory', label: '工厂' },
  { value: 'specification', label: '规格' },
  { value: 'nameCn', label: '中文名称' },
  { value: 'barcode', label: '辅助条码' },
  { value: 'cartonQuantity', label: '装箱数量' },
  { value: 'englishName', label: '英文名称' },
  { value: 'imageRef', label: '图片引用' },
];

/** 商品资料分区：真实来源列（尺寸/重量/装箱）分组，单产品与外箱不混用。 */
const SINGLE_SIZE_KEYS = ['length', 'width', 'height'] as const;
const CARTON_SIZE_KEYS = ['cartonLength', 'cartonWidth', 'cartonHeight'] as const;

const SECTIONS = [
  { key: 'material', label: '商品资料' },
  { key: 'inventory', label: '库存明细' },
  { key: 'shipments', label: '关联货票' },
  { key: 'history', label: '变更记录' },
] as const;
export type CatalogDetailSection = (typeof SECTIONS)[number]['key'];
/** 弹窗加载/切版本时用同一排页签占位，外框与标题不跳动。 */
export const CATALOG_DETAIL_SECTIONS = SECTIONS;

/** 关联货票页签 & 概览卡片用：固定 en-US 千分位（验收文本 30,000）。 */
const TRANSIT_QUANTITY_FORMAT = new Intl.NumberFormat('en-US');

function formatTransitQuantity(value: number): string {
  return TRANSIT_QUANTITY_FORMAT.format(value);
}

/** 关联货票页签的“物流情况”：票级状态短标签（H 判断）+ G 列原文；两列各管各的，不互相顶替。 */
const TRANSIT_STATUS_LABELS: Record<ProductShipmentTransitTicketDto['effectiveStatusClass'], string> = {
  in_transit: '运输在途',
  partial: '部分到货',
  arrived_pending_shelving: '已到货待上架',
  arrived: '全部已上架',
  unknown: '状态未知',
};

function transitStatusLabel(ticket: ProductShipmentTransitTicketDto): string {
  return TRANSIT_STATUS_LABELS[ticket.effectiveStatusClass] ?? TRANSIT_STATUS_LABELS.unknown;
}

/** 关联货票页签的“物流情况”：只显示飞书 G 列原文；G 为空才是「未填写」（不借 H 列补位）。 */
function transitStatusText(ticket: ProductShipmentTransitTicketDto): string {
  const text = (ticket.transportText ?? '').trim();
  return text || '未填写';
}

function transitReadAtText(iso: string | null): string {
  if (!iso) return '—';
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return '—';
  return new Date(timestamp).toLocaleString('zh-CN', { hour12: false });
}

/** 概览卡片/页签摘要的“票数 + 待核条数（含待复核）”短句。 */
function transitPendingHint(data: ProductShipmentTransitDto): string {
  if (data.pendingItemCount === 0) return `${data.ticketCount} 票在途`;
  const conflict = data.conflictItemCount > 0 ? `（含 ${data.conflictItemCount} 条待复核）` : '';
  return `${data.ticketCount} 票 · ${data.pendingItemCount} 条明细待核${conflict}`;
}

/** 页签单行：剩余在途展示（全待核/全待复核才写提示；已知数量即使为 0 也照常显示）。 */
function transitRemainingText(ticket: ProductShipmentTransitTicketDto): string {
  if (ticket.remainingState !== 'known' || ticket.remainingQuantity === null) {
    return ticket.conflictItemCount > 0 ? '待复核' : '待核';
  }
  return formatTransitQuantity(ticket.remainingQuantity);
}

type Fact = { value: string; hint?: string | null; warn?: boolean };

function qtyCell(value: unknown) {
  return value == null ? '—' : String(value);
}

/**
 * V3-02：体积等小数值不用裸科学计数法，也不能因为两位小数把小正数变成 0。
 * 正常可读值原样保留（不改写底层精确值），仅把 1e-5 这类形态转成十进制并去掉多余零。
 */
export function formatMeasureValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  if (!/^[-+]?\d+(?:\.\d+)?(?:e[-+]?\d+)?$/i.test(trimmed)) return trimmed;
  if (!/e/i.test(trimmed) && Math.abs(Number(trimmed)) >= 0.01) return trimmed;
  const value = Number(trimmed);
  if (!Number.isFinite(value)) return trimmed;
  const fixed = value.toFixed(10);
  const withoutZero = fixed.replace(/0+$/, '').replace(/\.$/, '');
  return withoutZero === '-0' ? '0' : withoutZero;
}

/** 附加字段只在确有真实值时显示；未读取/无文本/解析失败不制造空项。 */
function legacyFieldValue(field: FieldObservation | undefined): string | null {
  if (!field) return null;
  if (field.state !== 'observed') return null;
  if (field.meaning === 'explicit_empty') return '明确为空';
  if (field.meaning === 'explicit_null') return '明确空值';
  const raw = field.raw?.trim();
  return raw ? raw : null;
}

/**
 * 规格 / 单位：表列优先，规格缺失时从标准名称提取（与列表同一解析器）。
 * - `parse_failed` 是真实错误，必须显式告警，不得被名称提取掩盖；
 * - 名称提取命中时 hint 标明「名称提取」，避免把推断值当成来源事实；
 * - 单位仍按商品库「单位」字段单独拼接，两者不互相替代。
 */
export function catalogSpecFact(item: CatalogDetailCoreView['item']): Fact {
  const field = item.fields.specification ?? item.specification;
  const unit = fieldBusinessValue(item.fields.unit);
  const unitPart = unit === '待补' || unit === '未知' || unit === '解析失败' ? '' : ` / ${unit}`;
  if (field?.state === 'parse_failed') return { value: '规格解析失败', hint: null, warn: true };
  const resolved = resolveSpecification({ specification: field, nameCn: item.nameCn });
  if (!resolved.text) {
    const business = fieldBusinessValue(field);
    if (business === '未知') return { value: '规格未知', hint: null, warn: true };
    if (business === '解析失败') return { value: '规格解析失败', hint: null, warn: true };
    return { value: '规格缺失（待补）', hint: '单位待补', warn: true };
  }
  const hints = [resolved.source === 'name' ? '名称提取' : null, unitPart ? null : '单位待补'].filter(Boolean);
  return { value: `${resolved.text}${unitPart}`, hint: hints.length ? hints.join(' · ') : null };
}

function imageCaption(item: CatalogDetailCoreView['item']): string {
  const field = item.fields.imageRef;
  if (!field) return '暂无图片';
  if (field.state === 'not_read') return '暂无图片';
  if (field.state === 'parse_failed') return '图片引用解析失败';
  if (field.state === 'no_text') return '暂无图片';
  if (field.state !== 'observed') return '暂无图片';
  if (field.meaning === 'explicit_empty' || field.meaning === 'explicit_null') return '暂无图片';
  const raw = field.raw.trim();
  if (raw) return '已记录图片引用，暂未展示';
  return '暂无图片';
}

export function warehouseLabelOf(warehouse?: string): string {
  const trimmed = warehouse?.trim();
  return trimmed && trimmed !== 'all' ? trimmed : '全部仓库';
}

/**
 * 海外库存（当前仓已确认 BS 现有库存）。
 * 数量与货值都来自同一仓库范围投影；未确认、缺价、未建档、读取失败、无权限分别表达，不写 0。
 */
function overseasInventoryFact(params: {
  historical: boolean;
  bsSample: BsSampleDetail | null;
  bsSampleError: { code: string; message: string } | null;
  bsNotCreated: boolean;
}): Fact {
  if (params.historical) return { value: '—', hint: '历史版本不显示当前库存' };
  if (params.bsSampleError) {
    return {
      value: params.bsSampleError.code === 'forbidden' ? '无读取权限（不是 0）' : '读取失败（不是 0）',
      hint: params.bsSampleError.message,
      warn: true,
    };
  }
  const sample = params.bsSample;
  if (!sample || sample.status !== 'loaded') return { value: '—', hint: '库存未接入（不是 0）', warn: true };
  if (params.bsNotCreated) return { value: '—', hint: 'BS 未建档', warn: true };
  const scope = sample.valuation;
  if (scope.pendingTotal) return { value: '合计待核对', hint: '同仓多来源编码，逐行显示', warn: true };
  if (scope.inventoryState === 'failed') return { value: '本仓同步失败', hint: '沿用上次成功值', warn: true };
  if (scope.confirmedOnHandTotal !== null) {
    const isZero = scope.confirmedOnHandTotal === '0';
    return {
      value: isZero ? '0 个（来源明确为 0）' : `${scope.confirmedOnHandTotal} 个`,
      hint: `${scope.confirmedLineCount} 行已采用 · 单个商品计数`,
    };
  }
  if (scope.inventoryState === 'unmapped_source') return { value: '—', hint: '来源未确认对应（不是 0）', warn: true };
  if (scope.inventoryState === 'unseen') return { value: '—', hint: '待下次同步采用（不是 0）', warn: true };
  if (scope.inventoryState === 'no_source' || scope.inventoryState === 'no_data') return { value: '—', hint: scope.valuationReason ?? '本仓无来源记录（不是 0）', warn: true };
  return { value: '—', hint: scope.valuationReason ?? '库存不可确认', warn: true };
}

/** 当前货值：本包不新做估值；旧样表价格不能乘新库存冒充当前货值。 */
function valuatedFact(params: {
  historical: boolean;
  bsSample: BsSampleDetail | null;
  bsSampleError: { code: string; message: string } | null;
}): Fact {
  if (params.historical) return { value: '—', hint: '历史版本不重算估值' };
  if (params.bsSampleError) {
    return { value: '暂未计算', hint: '库存读取失败', warn: true };
  }
  return { value: '暂未计算', hint: null };
}

function unitCostFact(params: { historical: boolean; adopted: AdoptedUnitCost | null; bsSampleError: { code: string; message: string } | null }): Fact {
  if (params.historical) return { value: '历史版本不显示当前价格', hint: null };
  if (params.bsSampleError) {
    return {
      value: params.bsSampleError.code === 'forbidden' ? '不可见' : '价格读取失败',
      hint: params.bsSampleError.code === 'forbidden' ? '无金额读取权限' : params.bsSampleError.message,
      warn: true,
    };
  }
  const adopted = params.adopted;
  if (!adopted) return { value: '价格未读取', hint: null, warn: true };
  if (adopted.state === 'priced') return { value: formatCnyPrice(adopted.amountCny) ?? `¥${adopted.amountCny}`, hint: '人民币 / 单品 · 不含运费不含税' };
  return { value: adopted.reason, hint: '缺价不当作 0', warn: true };
}

function OverviewCard({
  label,
  fact,
  testId,
  extra,
  hint,
  hintTestId,
  cardTestId,
  onActivate,
  activateLabel,
}: {
  label: string;
  fact: Fact;
  testId: string;
  extra?: React.ReactNode;
  /** 数值下方的补充说明（例如关联货票的票数/待核条数）。 */
  hint?: string | null;
  hintTestId?: string;
  /** 整张卡片可点击时（例如「在途库存」→ 关联货票页签）的外层测试 id。 */
  cardTestId?: string;
  onActivate?: () => void;
  activateLabel?: string;
}) {
  const content = (
    <>
      <dt>{label}</dt>
      <dd>
        <span data-testid={testId} className={fact.warn ? styles.overviewValueWarn : undefined}>{fact.value}</span>
        {hint ? <span className={styles.overviewHint} data-testid={hintTestId}>{hint}</span> : null}
        {extra}
      </dd>
    </>
  );
  if (!onActivate) {
    return <div className={styles.overviewItem} data-testid={cardTestId}>{content}</div>;
  }
  return (
    <div
      className={`${styles.overviewItem} ${styles.overviewItemAction}`}
      role="button"
      tabIndex={0}
      aria-label={activateLabel ?? label}
      data-testid={cardTestId}
      onClick={onActivate}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onActivate();
      }}
    >
      {content}
    </div>
  );
}

function SpecLine({ item }: { item: CatalogDetailCoreView['item'] }) {
  const spec = catalogSpecFact(item);
  return (
    <span className={spec.warn ? styles.identityWarn : undefined} data-testid="catalog-detail-spec">
      {spec.value}
    </span>
  );
}

/** 尺寸/重量分组：只显示确有来源值的小项；全部缺失时整行不显示（不制造“待补”墙）。 */
function dimensionLine(item: CatalogDetailCoreView['item'], keys: readonly string[]) {
  const parts = keys
    .map((key) => ({ key, value: fieldBusinessValue(item.fields[key]) }))
    .filter((part) => part.value !== '待补');
  if (parts.length === 0) return null;
  return parts.map((part) => `${CATALOG_FIELD_LABELS[part.key] ?? part.key} ${part.value}`).join(' · ');
}

function MaterialRow({ label, children, testId }: { label: string; children: React.ReactNode; testId?: string }) {
  return (
    <div data-testid={testId}>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/**
 * F13 编辑资料：只允许既有首次补码与非价格修订范围。
 *
 * V3-04（R4/V2-02）：草稿、提示与“结果未知的原请求”分键存储，且键必须带当前主体：
 * - `catalog:edit-state:v3:<principalKey>:<itemId>`          普通未提交草稿
 * - `catalog:pending-request:v3:<principalKey>:<itemId>`     可能已提交但结果未知的原请求
 * 恢复时同时校验 version/principalKey/itemId，账户切换后 B 不会读到 A 的输入或 requestId。
 * 旧的无主体键 `catalog:edit-state:<itemId>` 无法确认所有者：不读取、不迁移、不删除，只在编辑区报告隔离保留。
 * 放弃草稿不得删除待核请求；核对只读，只有显式“重试原请求”才以同 requestId/参数/expectedRevision 重投。
 */
type StoredDraft = { version: 3; principalKey: string; itemId: string; draft: EditDraft; notice: string; savedAt: number };
type StoredPendingRequest = { version: 3; principalKey: string; itemId: string; pendingRequest: PendingRequest; savedAt: number };

const DRAFT_STORAGE_PREFIX = 'catalog:edit-state:v3:';
const PENDING_STORAGE_PREFIX = 'catalog:pending-request:v3:';
const LEGACY_DRAFT_PREFIX = 'catalog:edit-state:';

function editStorageKey(prefix: string, principalKey: string, itemId: string): string {
  return `${prefix}${principalKey}:${itemId}`;
}

function readStoredValue<T>(key: string, guard: (value: T) => boolean): T | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as T;
    if (!parsed || typeof parsed !== 'object') return null;
    return guard(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeStoredValue(key: string, value: unknown | null) {
  if (typeof window === 'undefined') return;
  try {
    if (!value) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 隐私模式等禁用存储时保持内存态，不阻断编辑 */
  }
}

function readStoredDraft(principalKey: string, itemId: string): StoredDraft | null {
  return readStoredValue<StoredDraft>(
    editStorageKey(DRAFT_STORAGE_PREFIX, principalKey, itemId),
    (value) => value.version === 3 && value.principalKey === principalKey && value.itemId === itemId && Boolean(value.draft),
  );
}

function readStoredPendingRequest(principalKey: string, itemId: string): StoredPendingRequest | null {
  return readStoredValue<StoredPendingRequest>(
    editStorageKey(PENDING_STORAGE_PREFIX, principalKey, itemId),
    (value) => value.version === 3 && value.principalKey === principalKey && value.itemId === itemId
      && Boolean(value.pendingRequest && value.pendingRequest.input),
  );
}

function writeStoredDraft(principalKey: string, itemId: string, value: StoredDraft | null) {
  writeStoredValue(editStorageKey(DRAFT_STORAGE_PREFIX, principalKey, itemId), value);
}

function writeStoredPendingRequest(principalKey: string, itemId: string, value: StoredPendingRequest | null) {
  writeStoredValue(editStorageKey(PENDING_STORAGE_PREFIX, principalKey, itemId), value);
}

/** 只检测旧键是否存在；不读取内容、不认领给当前登录者、不删除。 */
function hasLegacyDraft(itemId: string): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return Boolean(window.sessionStorage.getItem(`${LEGACY_DRAFT_PREFIX}${itemId}`));
  } catch {
    return false;
  }
}

function DetailEditPanel({ core, principalKey, onDirtyChange, onSaved, registerDraftBridge }: {
  core: CatalogDetailCoreView;
  /** V3-04：草稿/待核请求必须与当前登录主体绑定，不能只按 itemId 存取。 */
  principalKey: string;
  onDirtyChange?: (dirty: boolean) => void;
  onSaved?: () => void;
  /** 供外层（关闭/切分区/后退/切版本提示）落盘或清理草稿；待核请求单独保留。 */
  registerDraftBridge?: (bridge: { persist: () => void; clearDraft: () => void; clearAll: () => void }) => void;
}) {
  const { item } = core;
  const router = useRouter();
  const [busy, startTransition] = useTransition();
  /* 首次渲染即恢复“本主体、本商品”的草稿与未核对原请求（V3-04）；不在 effect 里 setState。 */
  const [initialDraft] = useState(() => readStoredDraft(principalKey, item.itemId));
  const [initialPending] = useState(() => readStoredPendingRequest(principalKey, item.itemId));
  const [legacyQuarantined] = useState(() => hasLegacyDraft(item.itemId));
  const [message, setMessage] = useState(initialDraft?.notice ?? '');
  const [pendingRequest, setPendingRequest] = useState<PendingRequest | null>(initialPending?.pendingRequest ?? null);
  const [draft, setDraft] = useState<EditDraft>(() => ({ ...EMPTY_DRAFT, ...(initialDraft?.draft ?? {}) }));
  const [restored] = useState(Boolean(initialDraft || initialPending));
  const specField = item.fields.specification ?? item.specification;

  const dirty = draft.code.trim() !== '' || draft.codeReason.trim() !== ''
    || draft.fieldValue !== '' || draft.evidenceRef.trim() !== '' || draft.reason.trim() !== ''
    || draft.confirmEmpty;

  /* 草稿与待核请求分别落盘：放弃编辑只清草稿，不抹掉原 requestId 与核对依据。 */
  useEffect(() => {
    if (!dirty) { writeStoredDraft(principalKey, item.itemId, null); return; }
    writeStoredDraft(principalKey, item.itemId, {
      version: 3, principalKey, itemId: item.itemId, draft, notice: message, savedAt: Date.now(),
    });
  }, [dirty, draft, message, principalKey, item.itemId]);

  useEffect(() => {
    if (!pendingRequest) { writeStoredPendingRequest(principalKey, item.itemId, null); return; }
    writeStoredPendingRequest(principalKey, item.itemId, {
      version: 3, principalKey, itemId: item.itemId, pendingRequest, savedAt: Date.now(),
    });
  }, [pendingRequest, principalKey, item.itemId]);

  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  /* 收起/卸载编辑表单时清空“未保存”标记，避免下次进入编辑态被上一轮草稿误判。 */
  useEffect(() => () => { onDirtyChange?.(false); }, [onDirtyChange]);

  useEffect(() => {
    registerDraftBridge?.({
      persist: () => {
        if (dirty) {
          writeStoredDraft(principalKey, item.itemId, {
            version: 3, principalKey, itemId: item.itemId, draft, notice: message, savedAt: Date.now(),
          });
        }
        if (pendingRequest) {
          writeStoredPendingRequest(principalKey, item.itemId, {
            version: 3, principalKey, itemId: item.itemId, pendingRequest, savedAt: Date.now(),
          });
        }
      },
      clearDraft: () => writeStoredDraft(principalKey, item.itemId, null),
      clearAll: () => {
        writeStoredDraft(principalKey, item.itemId, null);
        writeStoredPendingRequest(principalKey, item.itemId, null);
      },
    });
  }, [registerDraftBridge, principalKey, draft, message, pendingRequest, dirty, item.itemId]);

  async function submitOriginal(request: PendingRequest) {
    setPendingRequest(request);
    setMessage('正在提交原请求，请勿开始另一项操作。');
    try {
      const result = request.kind === 'initial_code'
        ? await assignInitialCodeAction(request.input) : await appendNonPriceRevisionAction(request.input);
      if (result.outcome === 'unknown') {
        /* 结果未知 ≠ 未保存：保留原 requestId 与原意图，不自动用新 ID 重发。 */
        setMessage(result.error ?? '提交结果暂未确认，请核对原请求。');
        return;
      }
      setPendingRequest(null);
      if (result.success) {
        setDraft(EMPTY_DRAFT);
        writeStoredDraft(principalKey, item.itemId, null);
        writeStoredPendingRequest(principalKey, item.itemId, null);
        const savedIntent = request.kind === 'initial_code' ? `首次补码已保存：${request.input.code}`
          : '资料修订已保存；旧版本和采用价格保持';
        setMessage(savedIntent);
        onSaved?.();
        router.refresh();
      } else setMessage(result.error ?? '原请求未保存。');
    } catch {
      setMessage('提交结果暂未确认。请使用“核对原请求”，不要创建另一项操作。');
    }
  }

  /**
   * V3-04.5：只读核对回执，绝不重发。找不到回执只说明“暂无回执”，不代表未提交；
   * 只有用户显式点击“重试原请求”才以同 requestId/参数/expectedRevision 调用既有幂等操作。
   */
  async function checkOriginal(request: PendingRequest) {
    setMessage('正在只读核对原请求回执…');
    try {
      const result = await checkCatalogRequestOutcomeAction({
        ...request.input,
        kind: request.kind,
      });
      if (!result.success) {
        setMessage(`核对未完成：${result.error ?? '回执读取失败'}。原请求保留，可稍后重试。`);
        return;
      }
      if (!result.data) {
        setMessage('当前账号暂无权核对原请求回执；原请求保留，权限恢复后可继续核对。');
        return;
      }
      const outcome = result.data;
      if (outcome.status === 'applied') {
        setPendingRequest(null);
        setDraft(EMPTY_DRAFT);
        writeStoredDraft(principalKey, item.itemId, null);
        writeStoredPendingRequest(principalKey, item.itemId, null);
        setMessage(`已核实原请求已保存（${outcome.actionLabel ?? '资料变更'}，资料版本 ${outcome.revision ?? '—'}）。`);
        onSaved?.();
        router.refresh();
        return;
      }
      if (outcome.status === 'no_receipt') {
        setMessage('未找到原请求回执；这不等于尚未提交。可稍后重新核对，确认后再显式重试原请求。');
        return;
      }
      if (outcome.status === 'scope_mismatch') {
        setMessage('回执与当前商品、版本或原始意图不一致，未认领；请人工核对后再处理。');
        return;
      }
      setMessage('当前账号暂无权核对原请求回执；原请求保留，权限恢复后可继续核对。');
    } catch {
      setMessage('核对失败（网络或传输异常）；原请求保留，可重试。');
    }
  }

  return (
    <section aria-label="补充资料" className={styles.formStack}>
      {restored && (
        <p className={styles.formMessage} role="status" data-testid="catalog-edit-restored">
          已恢复上次未保存的输入或未核对的原始请求；核对完成前不会另发请求。
        </p>
      )}
      {!item.iceCode && (
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault();
            if (pendingRequest) return;
            startTransition(async () => {
              await submitOriginal({
                kind: 'initial_code',
                input: {
                  itemId: item.itemId,
                  expectedRevision: item.revision,
                  requestId: crypto.randomUUID(),
                  code: draft.code,
                  reason: draft.codeReason,
                },
              });
            });
          }}
        >
          <h3 className={styles.formTitle}>首次补码（本品还没有 ICE 货号）</h3>
          <div className={styles.currentValue}>当前值：待补货号（尚未分配 ICE 货号）</div>
          <fieldset className={styles.formStack} disabled={busy || pendingRequest !== null} style={{ border: 0, padding: 0, margin: 0 }}>
            <label className={styles.field}>
              <span className="required-label">首次ICE货号</span>
              <Input name="code" required maxLength={50} value={draft.code} onChange={(event) => setDraft((prev) => ({ ...prev, code: event.target.value }))} />
            </label>
            <label className={styles.field}>
              <span className="required-label">补码依据</span>
              <Input name="reason" required maxLength={1000} value={draft.codeReason} onChange={(event) => setDraft((prev) => ({ ...prev, codeReason: event.target.value }))} />
              <span className={styles.fieldHint}>依据会写入修订审计</span>
            </label>
            <div className={styles.formActions}>
              <Button type="submit">保存首次货号</Button>
            </div>
          </fieldset>
        </form>
      )}

      <form
        className={styles.form}
        onSubmit={(event) => {
          event.preventDefault();
          if (pendingRequest) return;
          const raw = draft.fieldValue;
          if (raw === '' && !draft.confirmEmpty) {
            setMessage('尚未输入采用值：请输入明确采用值，或勾选“确认明确清空（空串）”。');
            return;
          }
          const value: FieldObservation = raw === ''
            ? { state: 'observed', meaning: 'explicit_empty', raw: '', evidenceRef: draft.evidenceRef }
            : { state: 'observed', meaning: 'value', raw, evidenceRef: draft.evidenceRef };
          const request: PendingRequest = {
            kind: 'nonprice_revision',
            input: {
              itemId: item.itemId,
              expectedRevision: item.revision,
              requestId: crypto.randomUUID(),
              reason: draft.reason,
              fields: { [draft.field]: value },
            },
          };
          startTransition(async () => { await submitOriginal(request); });
        }}
      >
        <h3 className={styles.formTitle}>非价格资料修订</h3>
        <fieldset className={styles.formStack} disabled={busy || pendingRequest !== null} style={{ border: 0, padding: 0, margin: 0 }}>
          <div className={styles.formRow}>
            <label className={styles.field}>
              修订字段
              <ChoiceField
                name="field"
                aria-label="修订字段"
                className={styles.select}
                value={draft.field}
                onValueChange={(choice) => setDraft((prev) => ({ ...prev, field: choice }))}
              >
                {REVISION_FIELDS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </ChoiceField>
            </label>
            <div className={styles.field}>
              当前值
              <span className={styles.currentValue} data-testid="catalog-edit-current-value">
                {fieldBusinessValue(draft.field === 'specification' ? specField : item.fields[draft.field])}
                <span className={styles.fieldHint}>当前记录值：{fieldAuditValue(draft.field === 'specification' ? specField : item.fields[draft.field])}</span>
              </span>
            </div>
          </div>
          <label className={styles.field}>
            <span className={draft.confirmEmpty ? undefined : "required-label"}>明确采用值（留空表示明确空串）</span>
            <Input
              name="fieldValue"
              maxLength={2000}
              value={draft.fieldValue}
              onChange={(event) => setDraft((prev) => ({ ...prev, fieldValue: event.target.value }))}
            />
            <span className={styles.fieldHint}>留空须勾选“确认明确清空”</span>
          </label>
          <label className={styles.checkRow}>
            <input
              type="checkbox"
              name="confirmEmpty"
              checked={draft.confirmEmpty}
              onChange={(event) => setDraft((prev) => ({ ...prev, confirmEmpty: event.target.checked }))}
            />
            确认明确清空（空串，不是“尚未输入”）
          </label>
          <div className={styles.formRow}>
            <label className={styles.field}>
              <span className="required-label">证据引用</span>
              <Input name="evidenceRef" required maxLength={500} value={draft.evidenceRef} onChange={(event) => setDraft((prev) => ({ ...prev, evidenceRef: event.target.value }))} />
            </label>
            <label className={styles.field}>
              <span className="required-label">修订理由</span>
              <Input name="revisionReason" required maxLength={1000} value={draft.reason} onChange={(event) => setDraft((prev) => ({ ...prev, reason: event.target.value }))} />
            </label>
          </div>
          <div className={styles.formActions}>
            <Button type="submit">保存非价格修订</Button>
          </div>
        </fieldset>
      </form>

      <p role="status" aria-live="polite" className={styles.formMessage}>{message}</p>
      {legacyQuarantined && (
        <p className={styles.formMessage} role="status" data-testid="catalog-edit-legacy-quarantined">
          发现未绑定账户的旧草稿，已隔离保留，未载入；确认归属前不会用它提交。
        </p>
      )}
      {pendingRequest && (
        <section aria-label="待核对原请求" data-testid="pending-original-request" className={styles.pendingBox}>
          <strong>原请求结果待核对</strong>
          <p data-testid="pending-original-input" className={styles.fieldHint}>
            原请求：{pendingRequest.kind === 'initial_code' ? '首次补码' : '非价格资料修订'} · 资料版本 {pendingRequest.input.expectedRevision}
          </p>
          <div className={styles.formActions}>
            <Button type="button" variant="outline" disabled={busy} data-testid="catalog-check-original" onClick={() => startTransition(() => checkOriginal(pendingRequest))}>
              只读核对原请求
            </Button>
            <Button type="button" variant="outline" disabled={busy} data-testid="catalog-retry-original" onClick={() => startTransition(() => submitOriginal(pendingRequest))}>
              重试原请求（同一编号）
            </Button>
          </div>
          <p className={styles.fieldHint}>核对只读；重试使用同一请求编号。</p>
        </section>
      )}
    </section>
  );
}

export function CatalogDetail({
  core,
  principalKey,
  bsSample = null,
  bsSampleError = null,
  warehouseFilter,
  embedded = false,
  onRevisionSaved,
  onBindingsChanged,
  editing: editingProp,
  onEditingChange,
  onDirtyChange,
  onRetry,
  warehouseOptions,
  onWarehouseChange,
  attachmentInitial = null,
  attachmentLoad,
  returnHref,
  listHref,
  currentHref,
  defaultSection = 'material',
  bodyRef,
  notices,
  onSectionChange,
  onSelectRevision,
  onBackToCurrent,
  onOpenEvidence,
}: {
  core: CatalogDetailCoreView;
  /** V3-04：草稿/待核请求必须绑定当前登录主体。 */
  principalKey: string;
  bsSample?: BsSampleDetail | null;
  bsSampleError?: { code: string; message: string } | null;
  warehouseFilter?: string;
  embedded?: boolean;
  onRevisionSaved?: () => void;
  /**
   * UI-1：仓库绑定写成功后回调（弹窗内由 loader 失效当前 detail 缓存并重取详情 + router.refresh）。
   * 未接线时组件自己 router.refresh()，保证列表相关行也会更新。
   */
  onBindingsChanged?: () => void;
  /** 弹窗由标题区控制编辑入口；直链页自己渲染入口。 */
  editing?: boolean;
  onEditingChange?: (editing: boolean) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onRetry?: () => void;
  warehouseOptions?: string[];
  onWarehouseChange?: (warehouse: string) => void;
  attachmentInitial?: DetailAttachmentsModel | null;
  attachmentLoad?: () => Promise<DetailAttachmentsModel | null>;
  /** 返回壳（保留搜索、仓库与分页；仅旧入口兜底使用）。 */
  returnHref?: string;
  /** 列表级来源（用于处理/附件返回上下文，不含嵌套 from）。 */
  listHref?: string;
  currentHref?: string;
  defaultSection?: CatalogDetailSection;
  /** 弹窗把自己的滚动体 ref 交给详情：同一滚动体，分区切换才不改变外框。 */
  bodyRef?: React.RefObject<HTMLDivElement | null>;
  /** 弹窗状态行（列表摘要 / 过期 / 失败 / 同步中）在滚动体内呈现，不挤压固定外壳。 */
  notices?: React.ReactNode;
  onSectionChange?: (section: CatalogDetailSection) => void;
  /** V3-01：在同一个弹窗内切换历史版本；不新开页面、不叠加第二个弹窗。 */
  onSelectRevision?: (revision: number) => void;
  /** V3-01：历史版本内原位返回当前资料。 */
  onBackToCurrent?: () => void;
  /** V3-01：在弹窗内容区打开“来源与证据”子视图（授权后按需读取）。 */
  onOpenEvidence?: (revision?: number) => void;
}) {
  const { item, flags, writeAccess, historical } = core;
  const router = useRouter();
  const [history, setHistory] = useState<CatalogRevisionHistoryDto[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyEmptyConfirmed, setHistoryEmptyConfirmed] = useState(false);
  const [dirtyState, setDirtyState] = useState(false);
  const [section, setSection] = useState<CatalogDetailSection>(defaultSection);
  const sectionRef = useRef<CatalogDetailSection>(defaultSection);
  const scrollPositions = useRef<Record<CatalogDetailSection, number>>({ material: 0, inventory: 0, shipments: 0, history: 0 });
  const localBodyRef = useRef<HTMLDivElement | null>(null);
  const activeBodyRef = bodyRef ?? localBodyRef;
  const dirtyBridge = useRef<{ persist: () => void; clearDraft: () => void; clearAll: () => void } | null>(null);
  const pendingHref = useRef<string | null>(null);

  /* 第十轮：概览「在途库存」与「关联货票」页签共用同一份按商品读取的在途数据。 */
  const [transit, setTransit] = useState<ProductShipmentTransitDto | null>(null);
  /* R11：数据未读完时卡片显示「读取中」；只有成功读取且确认没有当前票才显示「无在途记录」。 */
  const [transitLoading, setTransitLoading] = useState(!historical);
  const [transitError, setTransitError] = useState<string | null>(null);
  const [transitRetryToken, setTransitRetryToken] = useState(0);
  const transitSeq = useRef(0);
  const loadTransit = useCallback(async () => {
    const seq = transitSeq.current + 1;
    transitSeq.current = seq;
    if (historical) {
      setTransit(null);
      setTransitError(null);
      setTransitLoading(false);
      return;
    }
    setTransitLoading(true);
    setTransitError(null);
    try {
      const result = await fetchProductShipmentTransitAction(item.itemId);
      if (transitSeq.current !== seq) return;
      if (result.success) setTransit(result.data);
      else setTransitError(result.error);
    } catch {
      if (transitSeq.current === seq) setTransitError('在途数据读取失败（网络或传输异常），可重试。');
    } finally {
      if (transitSeq.current === seq) setTransitLoading(false);
    }
  }, [historical, item.itemId]);
  useEffect(() => {
    /* 下一帧再读：与详情其它异步读取一致，避免在 effect 里同步 setState 造成级联渲染。 */
    const frame = window.requestAnimationFrame(() => { void loadTransit(); });
    return () => window.cancelAnimationFrame(frame);
  }, [loadTransit, transitRetryToken]);

  /* 编辑入口：弹窗由标题区（loader）控制，直链页自己控制。 */
  const [internalEditing, setInternalEditing] = useState(false);
  const [editingConfirm, setEditingConfirm] = useState(false);
  const [leavePrompt, setLeavePrompt] = useState<null | { kind: 'section'; next: CatalogDetailSection } | { kind: 'href'; href: string } | { kind: 'back' }>(null);
  const editing = editingProp ?? internalEditing;
  const applyEditing = useCallback((next: boolean) => {
    if (onEditingChange) onEditingChange(next);
    else setInternalEditing(next);
  }, [onEditingChange]);

  const barcodeBusiness = fieldBusinessValue(item.fields.barcode) !== '待补'
    ? fieldBusinessValue(item.fields.barcode)
    : fieldBusinessValue(item.barcodeRefs[0]);
  const adopted = bsSample?.status === 'loaded' ? adoptedUnitCostFromFinancial(bsSample.adoptedUnitCost) : null;
  const resolvedWarehouse = warehouseFilter ?? undefined;
  /**
   * V4-01：选项顺序只由“完整仓库清单/已读到的仓库集合”决定，绝不按当前选中仓排序。
   * 完整选项与备用路径都做同一稳定排序；切仓、加载、缓存命中、后台校验或局部失败都不改变顺序。
   */
  const sampleWarehouseChoices = useMemo(() => (
    bsSample?.status === 'loaded'
      ? Array.from(new Set((bsSample.rows as unknown as Array<Record<string, unknown>>).map((row) => String(row.warehouse ?? '')).filter(Boolean)))
      : []
  ), [bsSample]);
  const [seenWarehouses, setSeenWarehouses] = useState<string[]>([]);
  /**
   * 完整选项缺失时，已见过的仓库也保留在集合里；当前选中仓只加入集合，不排到第一位。
   * 顺序只按稳定排序，不依赖当前选中仓。
   */
  const warehouseChoices = useMemo(() => {
    const source = warehouseOptions && warehouseOptions.length > 0
      ? warehouseOptions
      : [...seenWarehouses, ...sampleWarehouseChoices];
    const unique = new Set<string>();
    for (const entry of source) if (entry && entry !== 'all') unique.add(entry);
    if (resolvedWarehouse && resolvedWarehouse !== 'all') unique.add(resolvedWarehouse);
    return [...unique].sort();
  }, [warehouseOptions, seenWarehouses, sampleWarehouseChoices, resolvedWarehouse]);

  const dirty = editing && dirtyState;

  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);

  /* 未保存草稿的站内链接离开保护（R4）：直链页与弹窗共用。 */
  useUnsavedLeaveGuard({
    active: dirty,
    onBlocked: (href) => { dirtyBridge.current?.persist(); pendingHref.current = href; setLeavePrompt({ kind: 'href', href }); },
  });

  useEffect(() => {
    if (!dirty) return;
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);

  const asyncHistoryRef = useRef(false);
  const [historyRetryToken, setHistoryRetryToken] = useState(0);
  const loadHistory = useCallback(async (force = false) => {
    if (asyncHistoryRef.current) return;
    if (!force && (history.length > 0 || historyEmptyConfirmed)) return;
    asyncHistoryRef.current = true;
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const result = await fetchCatalogDetailHistoryAction(item.itemId);
      if (!result.success) {
        setHistoryError(result.error ?? '变更记录读取失败');
        return;
      }
      const rows = result.data ?? [];
      setHistory(rows);
      if (rows.length === 0) setHistoryEmptyConfirmed(true);
    } catch {
      setHistoryError('变更记录读取失败，请重试。');
    } finally {
      asyncHistoryRef.current = false;
      setHistoryLoading(false);
    }
  }, [history.length, historyEmptyConfirmed, item.itemId]);

  useEffect(() => {
    if (defaultSection !== 'history') return;
    const frame = window.requestAnimationFrame(() => { void loadHistory(); });
    return () => window.cancelAnimationFrame(frame);
  }, [defaultSection, loadHistory, historyRetryToken]);

  /* V4-01：切仓不重挂载组件，也不清空三分区滚动记录或强制回顶。
     新仓内容更短时由浏览器在渲染后做最小收敛（必要时自动 clamp），不额外指定 scrollTop。 */

  /* ---- 附件（F07：与直链同一展示组件；只在确有处理事项时出现） ---- */
  const [attachments, setAttachments] = useState<DetailAttachmentsModel | null>(attachmentInitial);
  const [attachmentsState, setAttachmentsState] = useState<'idle' | 'loading' | 'ready' | 'error'>(attachmentInitial ? 'ready' : 'idle');
  const [attachmentsError, setAttachmentsError] = useState<string | null>(null);
  const attachmentsAttempted = useRef(false);

  const loadAttachments = useCallback(async (force = false) => {
    if (!attachmentLoad) return;
    if (!force && attachmentsAttempted.current) return;
    attachmentsAttempted.current = true;
    setAttachmentsState('loading');
    setAttachmentsError(null);
    try {
      const result = await attachmentLoad();
      if (!result) {
        setAttachmentsState('error');
        setAttachmentsError('处理入口读取失败，可重试');
        return;
      }
      setAttachments(result);
      setAttachmentsState('ready');
    } catch {
      setAttachmentsState('error');
      setAttachmentsError('处理入口读取失败，可重试');
    }
  }, [attachmentLoad]);

  /* ---- 返回壳与历史链接 ---- */
  const historyFrom = listHref;
  const returnTarget = returnHref ?? listHref ?? '/dashboard/catalog';
  const attachmentFromHref = embedded ? (listHref ?? returnTarget) : (currentHref ?? listHref ?? returnTarget);
  const showWarehouseSwitcher = !historical && (Boolean(onWarehouseChange) || (!embedded && warehouseChoices.length > 0));

  function switchWarehouse(next: string) {
    setSeenWarehouses((prev) => {
      const union = new Set(prev);
      for (const entry of warehouseChoices) if (entry && entry !== 'all') union.add(entry);
      if (next && next !== 'all') union.add(next);
      return union.size === prev.length ? prev : [...union];
    });
    if (onWarehouseChange) { onWarehouseChange(next); return; }
    const params = new URLSearchParams();
    if (next && next !== 'all') params.set('warehouse', next);
    if (historyFrom) params.set('from', historyFrom);
    const qs = params.toString();
    router.replace(qs ? `/dashboard/catalog/${item.itemId}?${qs}` : `/dashboard/catalog/${item.itemId}`, { scroll: false });
  }

  /* V4-03：版本切换不清空三分区滚动记录，也不无条件回顶。
     从历史来源返回时由弹窗在目标版本就绪后恢复原滚动位置；普通版本切换保持在当前阅读位置。 */

  const canEdit = !historical && writeAccess.canWrite;
  const brushPending = flags.brushPending;
  const hasProcessingIssue = brushPending || (item.newProductConfirmed && !item.iceCode);

  const editingRequested = (next: boolean) => {
    /* 直链页自己处理未保存修改的收起确认；弹窗交给标题区的离开提示。 */
    if (!next && !onEditingChange && dirty) { setEditingConfirm(true); return; }
    setEditingConfirm(false);
    if (!next) setDirtyState(false);
    applyEditing(next);
  };

  const persistScroll = () => {
    const body = activeBodyRef.current;
    if (embedded) scrollPositions.current[sectionRef.current] = body?.scrollTop ?? 0;
    else scrollPositions.current[sectionRef.current] = window.scrollY;
  };

  const restoreScroll = (next: CatalogDetailSection) => {
    window.requestAnimationFrame(() => {
      if (embedded) {
        const body = activeBodyRef.current;
        if (body) body.scrollTop = scrollPositions.current[next];
      } else {
        window.scrollTo({ top: scrollPositions.current[next], left: 0 });
      }
    });
  };

  const applySection = (next: CatalogDetailSection) => {
    persistScroll();
    sectionRef.current = next;
    setSection(next);
    onSectionChange?.(next);
    if (next === 'history') void loadHistory();
    restoreScroll(next);
  };

  const changeSection = (next: CatalogDetailSection) => {
    if (next === section) return;
    /* 在商品资料分区编辑时切换到其它分区会卸载编辑器：先共用草稿保护（R4）。 */
    if (editing && dirty) {
      dirtyBridge.current?.persist();
      setLeavePrompt({ kind: 'section', next });
      return;
    }
    if (editing) applyEditing(false);
    applySection(next);
  };

  const resolveLeave = () => {
    /* V3-04：放弃普通草稿只清草稿；待核请求（原 requestId 与依据）必须保留。 */
    dirtyBridge.current?.clearDraft();
    setLeavePrompt(null);
    setDirtyState(false);
    setEditingConfirm(false);
    applyEditing(false);
  };

  const overviewInventory = overseasInventoryFact({ historical, bsSample, bsSampleError, bsNotCreated: flags.bsNotCreated });
  const overviewValue = valuatedFact({ historical, bsSample, bsSampleError });
  const overviewUnitCost = unitCostFact({ historical, adopted, bsSampleError });

  const domesticFact: Fact = { value: '未接入', hint: null };
  /* 第十轮：在途库存卡片使用真实数据（与「关联货票」页签同一份读取结果）。 */
  const transitFact: Fact = historical
    ? { value: '—', hint: null }
    : transitError
      ? { value: '读取失败', hint: transitError, warn: true }
      : transitLoading || !transit
        ? { value: '读取中', hint: null }
        : transit.ticketCount === 0
          ? { value: '无在途记录', hint: null }
          : transit.allPending
            ? { value: '待核', hint: transitPendingHint(transit) }
            : { value: formatTransitQuantity(transit.knownRemaining), hint: transitPendingHint(transit) };

  const overview = (
    <section className={styles.overview} aria-label="库存与货值概览" data-testid="catalog-detail-overview">
      <div className={styles.overviewHead}>
        <CatalogItemImage itemId={item.itemId} label={`${item.iceCode ?? '待补货号'} · ${item.nameCn}`} />
        <div className={styles.overviewIdentity}>
          <Pill tone={item.newProductConfirmed && !item.iceCode ? 'amber' : historical ? 'neutral' : 'green'}>
            {item.newProductConfirmed && !item.iceCode ? '新品，待补货号' : historical ? '历史资料版本' : '当前采用资料'}
          </Pill>
          {brushPending && <Pill tone="amber">刷子待确认</Pill>}
        </div>
        <p className={styles.overviewMeta}>
          仓库范围 <strong data-testid="catalog-overview-warehouse">{warehouseLabelOf(resolvedWarehouse)}</strong>
          {' · '}
          <span data-testid="catalog-overview-sample">
            {(() => {
              const observationAt = bsSample?.status === 'loaded' ? bsSample.observationAt : null;
              return observationAt ? `BigSeller · 最近来源 ${new Date(observationAt).toLocaleString('zh-CN', { hour12: false })}` : 'BigSeller 库存';
            })()}
          </span>
        </p>
      </div>
      {brushPending ? (
        <p className={styles.brushPendingNote} data-testid="catalog-detail-brush-note">
          两款刷子历史资料当时分别保留，是否同款尚未确认；确认方式待业务定义，当前只在商品详情查看。
        </p>
      ) : null}
      <dl className={styles.overviewGrid}>
        <OverviewCard label="国内库存" fact={domesticFact} testId="catalog-overview-domestic" />
        <OverviewCard label="BigSeller 库存" fact={overviewInventory} testId="catalog-overview-overseas" />
        <OverviewCard
          label="在途库存"
          fact={transitFact}
          testId="catalog-overview-transit"
          hint={transitFact.hint}
          hintTestId="catalog-overview-transit-hint"
          cardTestId="catalog-overview-transit-card"
          onActivate={() => changeSection('shipments')}
          activateLabel="查看该商品的相关货票"
        />
        <OverviewCard label="当前货值" fact={overviewValue} testId="catalog-overview-valuated" />
      </dl>
    </section>
  );

  const pageHeader = !embedded ? (
    <header className={styles.pageHeader}>
      <nav className={styles.returnBar} aria-label="返回">
        <ActionLink
          href={returnTarget}
          onClick={(event) => {
            if (!dirty) return;
            event.preventDefault();
            dirtyBridge.current?.persist();
            setLeavePrompt({ kind: 'href', href: returnTarget });
          }}
        >
          ← 返回商品库（保留搜索与仓库）
        </ActionLink>
        {historical && onBackToCurrent && (
          <button type="button" className={actionButtonClassName} data-testid="catalog-detail-back-current" onClick={onBackToCurrent}>
            返回当前资料
          </button>
        )}
      </nav>
      <div className={styles.pageTitleRow}>
        <div>
          <h1 className={styles.pageTitle} data-testid="catalog-detail-title">
            {item.iceCode ?? '待补货号'} · {item.nameCn}
          </h1>
          <p className={styles.pageMeta}>
            <SpecLine item={item} />
            {' · '}
            资料版本 <span data-testid="catalog-detail-version">{item.revision}</span>
            {' · '}
            当前仓 {warehouseLabelOf(resolvedWarehouse)}
            {historical ? ' · 历史版本（只读）' : ''}
          </p>
        </div>
        {canEdit && (
          <button
            type="button"
            className={styles.headerButton}
            aria-label={editing ? '收起编辑' : '编辑资料'}
            aria-pressed={editing}
            onClick={() => editingRequested(!editing)}
          >
            {editing ? '收起编辑' : '编辑资料'}
          </button>
        )}
      </div>
    </header>
  ) : null;

  const tabBar = (
    <DetailTabs
      tabs={SECTIONS}
      active={section}
      onSelect={(key) => changeSection(key as CatalogDetailSection)}
      ariaLabel="商品详情分区"
      idPrefix="catalog-tab"
      panelIdPrefix="catalog-panel"
      testIdPrefix="catalog-tab"
      sticky={!embedded}
    />
  );

  const leavePromptNode = leavePrompt ? (
    <div className={styles.leaveNotice} role="alert" data-testid="catalog-edit-leave-notice">
      <span>
        {leavePrompt.kind === 'section'
          ? '有尚未保存的资料修改；切换到其它分区会离开编辑。'
          : leavePrompt.kind === 'back'
            ? '浏览器后退被取消：有尚未保存的资料修改。'
            : '有尚未保存的资料修改，离开后输入会暂存，可再次进入编辑继续。'}
      </span>
      <button type="button" className={styles.headerButton} onClick={() => { setLeavePrompt(null); pendingHref.current = null; }}>继续编辑</button>
      <button
        type="button"
        className={styles.headerButton}
        onClick={() => {
          const prompt = leavePrompt;
          resolveLeave();
          if (prompt.kind === 'section') applySection(prompt.next);
          else if (prompt.kind === 'href') router.push(prompt.href);
        }}
      >
        {leavePrompt.kind === 'section' ? '放弃修改并切换' : '放弃修改并离开'}
      </button>
    </div>
  ) : null;

  const editingLeaveConfirm = editingConfirm ? (
    <div className={styles.leaveNotice} role="alert" style={{ padding: '10px 12px' }}>
      <span>有尚未保存的资料修改，收起后输入会暂存；再次进入编辑可继续。</span>
      <button type="button" className={styles.headerButton} onClick={() => setEditingConfirm(false)}>继续编辑</button>
      <button
        type="button"
        className={styles.headerButton}
        onClick={() => { setEditingConfirm(false); setDirtyState(false); applyEditing(false); }}
      >
        放弃修改并收起
      </button>
    </div>
  ) : null;

  const extraLegacyFields = ([
    { key: 'packaging', label: CATALOG_FIELD_LABELS.packaging, value: legacyFieldValue(item.fields.packaging) },
    { key: 'depth', label: CATALOG_FIELD_LABELS.depth, value: legacyFieldValue(item.fields.depth) },
    { key: 'weight', label: CATALOG_FIELD_LABELS.weight, value: legacyFieldValue(item.fields.weight) },
  ] as const).filter((entry) => entry.value !== null);

  const materialPanel = (
    <div role="tabpanel" id="catalog-panel-material" aria-labelledby="catalog-tab-material" className={`${styles.sectionStack} ${styles.panelFade}`} data-testid="catalog-tabpanel-material">
      {editing && canEdit && (
        <section className={styles.section} aria-label="编辑资料" data-testid="catalog-detail-edit">
          <div className={styles.sectionHead}>
            <div>
              <h2 className={styles.sectionTitle}>编辑资料</h2>
            </div>
          </div>
          {editingLeaveConfirm}
          <div style={{ marginTop: 12 }}>
            <DetailEditPanel
              core={core}
              principalKey={principalKey}
              onDirtyChange={setDirtyState}
              onSaved={() => {
                onRevisionSaved?.();
                setHistory([]);
                setHistoryEmptyConfirmed(false);
                /* V3-04.8：保存前已经打开的历史必须更新，不能继续显示旧记录。 */
                if (sectionRef.current === 'history') void loadHistory(true);
              }}
              registerDraftBridge={(bridge) => { dirtyBridge.current = bridge; }}
            />
          </div>
        </section>
      )}

      <section className={styles.section} aria-label="商品资料">
        <div className={styles.sectionHead}>
          <div>
            <h2 className={styles.sectionTitle}>商品资料</h2>
          </div>
        </div>
        <div className={styles.sectionBody}>
          {!historical && !writeAccess.canWrite && (
            <p data-testid="catalog-write-denied" className={styles.deniedNote}>
              当前账号仅可查看，不能编辑资料。
            </p>
          )}
          <dl className={styles.identityGrid} data-testid="catalog-material-details">
            <MaterialRow label="中文产品名称" testId="catalog-material-name">{item.nameCn}</MaterialRow>
            <MaterialRow label="公司货号（ICE）" testId="catalog-material-ice-code">{item.iceCode ?? '待补货号'}</MaterialRow>
            <MaterialRow label={CATALOG_FIELD_LABELS.barcode} testId="catalog-material-barcode"><span className={styles.codeCell}>{barcodeBusiness}</span></MaterialRow>
            {optionalFieldRow(item.fields.englishName).show && (
              <MaterialRow label="英文名称" testId="catalog-material-english-name">{optionalFieldRow(item.fields.englishName).value}</MaterialRow>
            )}
            <MaterialRow label="规格 / 单位" testId="catalog-material-spec">
              {catalogSpecFact(item).value}
              {catalogSpecFact(item).hint ? <span className={styles.fieldHint}>{catalogSpecFact(item).hint}</span> : null}
            </MaterialRow>
            {optionalFieldRow(item.fields.category).show && (
              <MaterialRow label="商品分类" testId="catalog-material-category">{optionalFieldRow(item.fields.category).value}</MaterialRow>
            )}
            {optionalFieldRow(item.fields.factory).show && (
              <MaterialRow label="生产工厂" testId="catalog-material-factory">{optionalFieldRow(item.fields.factory).value}</MaterialRow>
            )}
            {dimensionLine(item, SINGLE_SIZE_KEYS) && (
              <MaterialRow label="单产品尺寸" testId="catalog-material-single-size">{dimensionLine(item, SINGLE_SIZE_KEYS)}</MaterialRow>
            )}
            {optionalFieldRow(item.fields.unitWeight).show && (
              <MaterialRow label="单产品重量" testId="catalog-material-single-weight">
                {`${optionalFieldRow(item.fields.unitWeight).value} kg`}
              </MaterialRow>
            )}
            {optionalFieldRow(item.fields.cartonQuantity).show && (
              <MaterialRow label="装箱数量" testId="catalog-material-carton-quantity">{optionalFieldRow(item.fields.cartonQuantity).value}</MaterialRow>
            )}
            {dimensionLine(item, CARTON_SIZE_KEYS) && (
              <MaterialRow label="外箱尺寸" testId="catalog-material-carton-size">{dimensionLine(item, CARTON_SIZE_KEYS)}</MaterialRow>
            )}
            {optionalFieldRow(item.fields.cartonWeight).show && (
              <MaterialRow label="外箱重量" testId="catalog-material-carton-weight">
                {formatMeasureValue(optionalFieldRow(item.fields.cartonWeight).value)}
              </MaterialRow>
            )}
            {optionalFieldRow(item.fields.cartonVolume).show && (
              <MaterialRow label="单箱体积" testId="catalog-material-carton-volume">
                {formatMeasureValue(optionalFieldRow(item.fields.cartonVolume).value)}
              </MaterialRow>
            )}
            {optionalFieldRow(item.fields.unitVolume).show && (
              <MaterialRow label="单瓶体积" testId="catalog-material-unit-volume">
                {formatMeasureValue(optionalFieldRow(item.fields.unitVolume).value)}
              </MaterialRow>
            )}
            <MaterialRow label="图片引用" testId="catalog-material-image">{imageCaption(item)}</MaterialRow>
            <MaterialRow label="采用进货价" testId="catalog-material-unit-cost">
              <span data-testid="catalog-material-unit-cost-value">{overviewUnitCost.value}</span>
            </MaterialRow>
          </dl>
          {onOpenEvidence && (
            <p data-testid="catalog-material-source-link">
              <button type="button" className={`${surface.button} ${surface.buttonSmall}`} onClick={() => onOpenEvidence()}>查看数据来源</button>
            </p>
          )}
          {extraLegacyFields.length > 0 && (
            <details className={styles.subDetails} data-testid="catalog-material-extra">
              <summary>附加字段<ChevronDown className="ice-chevron" size={14} strokeWidth={1.5} aria-hidden /></summary>
              <div className={styles.subDetailsBody}>
                <dl className={styles.auditGrid}>
                  {extraLegacyFields.map((entry) => (
                    <div key={entry.key}>
                      <dt>{entry.label}</dt>
                      <dd data-testid={entry.key === 'packaging' ? 'catalog-material-packaging-legacy' : undefined}>{entry.value}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            </details>
          )}
          {!historical ? <CatalogItemPrices itemId={item.itemId} /> : null}
        </div>
      </section>
    </div>
  );

  const inventoryPanel = (
    <div role="tabpanel" id="catalog-panel-inventory" aria-labelledby="catalog-tab-inventory" className={`${styles.sectionStack} ${styles.panelFade}`} data-testid="catalog-tabpanel-inventory">
      <section className={styles.section} aria-label="库存明细">
        <div className={styles.sectionHead}>
          <div>
            <h2 className={styles.sectionTitle}>库存明细</h2>
          </div>
        </div>
        <div className={styles.sectionBody}>
          {showWarehouseSwitcher && (
            <div className={styles.controls} role="group" data-segments="" aria-label="仓库范围" data-testid="catalog-inventory-warehouse">
              <span className={styles.controlsLabel}>仓库范围</span>
              {[{ value: 'all', label: '全部仓库' }, ...warehouseChoices.filter((w) => w !== 'all').map((w) => ({ value: w, label: w }))].map((option) => (
                <button
                  key={option.value}
                  type="button"
                  className={styles.chip}
                  data-warehouse-option={option.value}
                  aria-pressed={(resolvedWarehouse ?? 'all') === option.value}
                  disabled={dirty}
                  onClick={() => switchWarehouse(option.value)}
                >
                  {option.label}
                </button>
              ))}
              {dirty && <span className={styles.fieldHint}>有未保存修改：保存或放弃后才能切换仓库。</span>}
            </div>
          )}
          {!historical && (
            <BsSampleBusinessBlock
              sample={bsSample}
              sampleError={bsSampleError ?? null}
              warehouse={resolvedWarehouse}
              onRetry={onRetry}
              onOpenEvidence={onOpenEvidence ? () => onOpenEvidence() : undefined}
              onShowAllWarehouses={showWarehouseSwitcher ? () => switchWarehouse('all') : undefined}
            />
          )}
          {historical && (
            <p data-testid="catalog-inventory-historical">
              历史版本不显示当前库存。
              {onBackToCurrent ? (
                <> {' '}
                  <button type="button" className={`${surface.button} ${surface.buttonSmall}`} onClick={onBackToCurrent}>返回当前资料</button>
                </>
              ) : null}
            </p>
          )}

          {hasProcessingIssue && !historical && (attachmentInitial || attachmentLoad) && (
            <section className={styles.processing} aria-label="相关处理入口" data-testid="catalog-processing-entry">
              <h3 className={styles.sectionTitle}>相关处理</h3>
              <p className={styles.sectionNote}>
                该商品有{brushPending ? '来源待确认' : ''}{brushPending && item.newProductConfirmed && !item.iceCode ? '、' : ''}
                {item.newProductConfirmed && !item.iceCode ? '新品待补货号' : ''}事项。
              </p>
              {attachmentInitial
                ? <DetailAttachments {...attachmentInitial} itemId={item.itemId} fromHref={attachmentFromHref} />
                : (
                  <details className={styles.subDetails} onToggle={(event) => {
                    if ((event.target as HTMLDetailsElement).open) void loadAttachments();
                  }}>
                    <summary>打开处理入口<ChevronDown className="ice-chevron" size={14} strokeWidth={1.5} aria-hidden /></summary>
                    <div className={styles.subDetailsBody}>
                      {attachmentsState === 'loading' && <p className={styles.sectionNote} role="status">正在读取处理入口…</p>}
                      {attachmentsState === 'error' && (
                        <p role="alert">
                          {attachmentsError ?? '处理入口读取失败。'}
                          {' '}
                          <button type="button" className={`${surface.button} ${surface.buttonSmall}`} onClick={() => void loadAttachments(true)}>重试</button>
                        </p>
                      )}
                      {attachmentsState === 'ready' && attachments && (
                        <DetailAttachments {...attachments} itemId={item.itemId} fromHref={attachmentFromHref} />
                      )}
                    </div>
                  </details>
                )}
            </section>
          )}
          {onOpenEvidence && (
            <p data-testid="catalog-inventory-source-link">
              <button type="button" className={`${surface.button} ${surface.buttonSmall}`} onClick={() => onOpenEvidence()}>查看数据来源</button>
            </p>
          )}
        </div>
      </section>

      {/* UI-1：仓库绑定就在“库存明细”内，不改原三页签，也不新增独立绑定管理页。 */}
      {!historical && (
        <WarehouseBindingsBlock
          itemId={item.itemId}
          itemLabel={`${item.iceCode ?? '待补货号'} · ${item.nameCn}`}
          canWrite={writeAccess.canWrite}
          onChanged={onBindingsChanged}
        />
      )}
    </div>
  );

  const shipmentsPanel = (
    <div role="tabpanel" id="catalog-panel-shipments" aria-labelledby="catalog-tab-shipments" className={`${styles.sectionStack} ${styles.panelFade}`} data-testid="catalog-tabpanel-shipments">
      <section className={styles.section} aria-label="关联货票">
        <div className={styles.sectionHead}>
          <div>
            <h2 className={styles.sectionTitle}>关联货票</h2>
          </div>
        </div>
        <div className={styles.sectionBody}>
          {historical ? (
            <p className={styles.sectionNote} data-testid="catalog-shipments-historical">
              历史资料版本不显示当前在途。
              {onBackToCurrent ? (
                <> {' '}
                  <button
                    type="button"
                    className={`${surface.button} ${surface.buttonSmall}`}
                    data-testid="catalog-shipments-historical-back"
                    onClick={onBackToCurrent}
                  >
                    返回当前资料
                  </button>
                </>
              ) : null}
            </p>
          ) : transitLoading && !transit ? (
            <p className={styles.sectionNote} role="status" data-testid="catalog-shipments-loading">读取中</p>
          ) : transitError ? (
            <p className={styles.sectionNote} role="alert" data-testid="catalog-shipments-error">
              读取失败：{transitError}
              {' '}
              <button
                type="button"
                className={`${surface.button} ${surface.buttonSmall}`}
                data-testid="catalog-shipments-retry"
                onClick={() => setTransitRetryToken((token) => token + 1)}
              >
                重试
              </button>
            </p>
          ) : !transit || transit.ticketCount === 0 ? (
            <p className={styles.sectionNote} data-testid="catalog-shipments-empty">
              无在途记录
            </p>
          ) : (
            <>
              <dl className={styles.transitSummary} data-testid="catalog-shipments-summary">
                <div>
                  <dt>已知剩余在途</dt>
                  <dd data-testid="catalog-shipments-total">
                    {transit.allPending ? '待核' : formatTransitQuantity(transit.knownRemaining)}
                  </dd>
                </div>
                <div>
                  <dt>待核明细</dt>
                  <dd data-testid="catalog-shipments-pending">
                    {transit.pendingItemCount} 条明细待核
                    {transit.conflictItemCount > 0 ? `（含 ${transit.conflictItemCount} 条待复核）` : ''}
                  </dd>
                </div>
                <div>
                  <dt>最近成功读取</dt>
                  <dd data-testid="catalog-shipments-read-at">{transitReadAtText(transit.latestReadAt)}</dd>
                </div>
              </dl>

              {transit.markets.map((market) => {
                const marketTickets = transit.tickets.filter((ticket) => ticket.market === market.market);
                const marketAllPending = marketTickets.length > 0 && marketTickets.every((ticket) => ticket.remainingState === 'pending');
                return (
                  <section
                    key={market.market ?? '__unknown__'}
                    className={styles.transitMarket}
                    data-testid="catalog-shipments-market"
                    data-market={market.market ?? ''}
                  >
                    <div className={styles.transitMarketHead}>
                      <h3 data-testid="catalog-shipments-market-name">{market.market ?? '未提供市场'}</h3>
                      <span className={styles.transitMarketMeta} data-testid="catalog-shipments-market-total">
                        已知剩余 {marketAllPending ? '待核' : formatTransitQuantity(market.knownRemaining)}
                      </span>
                      <span className={styles.transitMarketMeta}>{market.ticketCount} 票</span>
                      {market.pendingItemCount > 0 ? (
                        <span className={styles.transitMarketMeta}>
                          {market.pendingItemCount} 条待核
                          {market.conflictItemCount > 0 ? `（含 ${market.conflictItemCount} 条待复核）` : ''}
                        </span>
                      ) : null}
                      <span className={styles.transitMarketMeta} data-testid="catalog-shipments-market-orders">
                        采购单：{market.purchaseOrders.length > 0 ? market.purchaseOrders.join('、') : '无采购单号'}
                      </span>
                    </div>
                    <div className={styles.transitTableWrap}>
                      <table className={`${demoStyles.table} ${styles.detailTable} ${styles.transitTable}`} data-testid="catalog-shipments-table">
                        <thead>
                          <tr>
                            <th scope="col">采购单号</th>
                            <th scope="col">运单号</th>
                            <th scope="col">物流情况</th>
                            <th scope="col">发货量</th>
                            <th scope="col">累计已上架</th>
                            <th scope="col">剩余在途</th>
                          </tr>
                        </thead>
                        <tbody>
                          {marketTickets.map((ticket) => {
                            const openTicket = () => router.push(`/dashboard/in-transit?ticket=${ticket.shipmentId}`);
                            return (
                              <tr
                                key={ticket.shipmentId}
                                role="button"
                                tabIndex={0}
                                className={styles.transitRow}
                                data-testid="catalog-shipments-ticket"
                                data-ticket-no={ticket.ticketNo}
                                data-shipment-id={ticket.shipmentId}
                                aria-label={`打开原票 ${ticket.purchaseOrder ?? ticket.ticketNo}`}
                                onClick={openTicket}
                                onKeyDown={(event) => {
                                  if (event.key !== 'Enter' && event.key !== ' ') return;
                                  event.preventDefault();
                                  openTicket();
                                }}
                              >
                                <td data-label="采购单号" data-testid="catalog-shipments-order">
                                  <span>
                                    {ticket.purchaseOrder ?? '无采购单号'}
                                  </span>
                                  {!ticket.purchaseOrder ? <span className={styles.transitSub}>{ticket.ticketNo}</span> : null}
                                </td>
                                <td data-label="运单号" data-testid="catalog-shipments-waybills">
                                  <span className={styles.transitWaybills} title={ticket.waybillsText ?? ''}>
                                    {ticket.waybillsText?.trim() || '未提供'}
                                  </span>
                                  {ticket.waybillCount > 1 ? (
                                    <span className={styles.transitSub} data-testid="catalog-shipments-waybill-count">
                                      {ticket.waybillCount} 个运单，按整票计一次
                                    </span>
                                  ) : null}
                                </td>
                                <td data-label="物流情况"
                                  data-testid="catalog-shipments-transport"
                                  title={transitStatusText(ticket)}
                                >
                                  <span className={styles.transitStatusLabel}>{transitStatusLabel(ticket)}</span>
                                  <span className={styles.transitStatusText}>{transitStatusText(ticket)}</span>
                                </td>
                                <td data-label="发货量" className={styles.transitNum} data-testid="catalog-shipments-shipped">
                                  {formatTransitQuantity(ticket.shippedQuantity)}
                                </td>
                                <td data-label="累计已上架" className={styles.transitNum} data-testid="catalog-shipments-received">
                                  {ticket.receivedQuantity === null ? '待核' : formatTransitQuantity(ticket.receivedQuantity)}
                                </td>
                                <td data-label="剩余在途" className={styles.transitNum} data-testid="catalog-shipments-remaining">
                                  {transitRemainingText(ticket)}
                                  {ticket.pendingItemCount > 0 && ticket.remainingState === 'known' ? (
                                    <span className={styles.transitSub} data-testid="catalog-shipments-ticket-pending">
                                      {ticket.pendingItemCount} 条待核
                                      {ticket.conflictItemCount > 0 ? `（含 ${ticket.conflictItemCount} 条待复核）` : ''}
                                    </span>
                                  ) : null}
                                  {ticket.manualConflict ? <Pill tone="amber">待复核</Pill> : null}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </section>
                );
              })}
            </>
          )}
        </div>
      </section>
    </div>
  );

  const historyPanel = (
    <div role="tabpanel" id="catalog-panel-history" aria-labelledby="catalog-tab-history" className={`${styles.sectionStack} ${styles.panelFade}`} data-testid="catalog-tabpanel-history">
      <section className={styles.section} aria-label="变更记录">
        <div className={styles.sectionHead}>
          <div>
            <h2 className={styles.sectionTitle}>资料修改</h2>
          </div>
          {historical && onBackToCurrent && (
            <button type="button" className={actionButtonClassName} data-testid="catalog-history-back-current" onClick={onBackToCurrent}>
              返回当前资料
            </button>
          )}
        </div>
        <div className={styles.sectionBody}>
          <p className={styles.sectionNote}>
            当前查看：资料版本 <strong>{item.revision}</strong>{historical ? '（历史只读）' : '（当前）'}
          </p>
          {historyLoading && <p className={styles.sectionNote} role="status">加载变更记录…</p>}
          {historyError && (
            <p role="alert">
              {historyError}{' '}
              <button type="button" className={`${surface.button} ${surface.buttonSmall}`} onClick={() => { setHistory([]); setHistoryEmptyConfirmed(false); setHistoryRetryToken((n) => n + 1); void loadHistory(true); }}>重试</button>
            </p>
          )}
          {!historyLoading && historyEmptyConfirmed && history.length === 0 && (
            <p className={styles.sectionNote} data-testid="catalog-history-empty">暂无历史版本记录。</p>
          )}
          <ul className={styles.historyList} data-testid="catalog-history-list">
            {history.map((entry) => {
              const display = entry.display;
              return (
                <li
                  key={entry.revision}
                  data-testid={`revision-history-${entry.revision}`}
                  data-current={display.isCurrent ? 'true' : 'false'}
                  className={styles.historyItem}
                >
                  <div className={styles.historyRow}>
                    <strong className={styles.historyVersion}>版本 {entry.revision}</strong>
                    {display.isCurrent ? (
                      <span className={styles.historyCurrentBadge} data-testid="revision-current-badge">当前</span>
                    ) : onSelectRevision ? (
                      <button
                        type="button"
                        className={`${surface.button} ${surface.buttonSmall}`}
                        data-testid={`revision-switch-${entry.revision}`}
                        onClick={() => onSelectRevision(entry.revision)}
                      >
                        查看此版本
                      </button>
                    ) : null}
                  </div>
                  <p className={styles.historyMeta} data-testid="revision-summary">
                    {entry.iceCode ?? '待补货号'} · {entry.nameCn} · {display.kind === 'initial' ? '初始资料' : '人工修订'}
                  </p>
                  <p className={styles.historyMeta} data-testid="revision-reason">{display.reasonLabel}</p>
                  {display.changedFields.length > 0 && (
                    <ul className={styles.historyChanges} data-testid="revision-changed-fields">
                      {display.changedFields.map((change) => (
                        <li key={change.key}>{change.label}：{change.before || '（空）'} → {change.after || '（空）'}</li>
                      ))}
                    </ul>
                  )}
                  <p className={styles.historyMeta}>
                    记录时间 <span data-testid="revision-recorded-at">{display.recordedAtDisplay}</span>
                    {display.actorLabel ? (
                      <> {' · '}操作者 <span data-testid="revision-actor">{display.actorLabel}</span></>
                    ) : null}
                    {onOpenEvidence ? (
                      <> {' · '}
                        <button
                          type="button"
                          className={`${surface.button} ${surface.buttonSmall}`}
                          data-testid="revision-evidence-open"
                          data-evidence-revision={entry.revision}
                          onClick={() => onOpenEvidence(entry.revision)}
                        >
                          查看数据来源
                        </button>
                      </>
                    ) : null}
                  </p>
                </li>
              );
            })}
          </ul>
        </div>
      </section>

      <section className={styles.section} aria-label="库存变化">
        <div className={styles.sectionHead}>
          <div>
            <h2 className={styles.sectionTitle}>库存变化</h2>
          </div>
        </div>
        <div className={styles.sectionBody}>
          <p className={styles.sectionNote} data-testid="catalog-history-stock-note">暂无库存变化记录。</p>
        </div>
      </section>
    </div>
  );

  return (
    <div className={embedded ? styles.dialogFrame : styles.pageRoot}>
      {pageHeader}
      {tabBar}
      <div
        ref={activeBodyRef}
        className={styles.detailBody}
        data-detail-container={embedded ? 'dialog' : 'page'}
        data-testid="catalog-detail-body"
        role={embedded ? 'region' : undefined}
        aria-label={embedded ? '商品详情内容' : undefined}
        tabIndex={embedded ? 0 : undefined}
      >
        {notices}
        {leavePromptNode}
        {/* V4-03：概览只在商品资料首屏出现；库存/历史分区优先露出该分区实际业务内容。 */}
        {!historical && section === 'material' && overview}
        {section === 'material' && materialPanel}
        {section === 'inventory' && inventoryPanel}
        {section === 'shipments' && shipmentsPanel}
        {section === 'history' && historyPanel}
      </div>
    </div>
  );
}

/** 库存明细：BigSeller（海外）逐仓 × 来源编码；数量原值、同仓多编码逐行、合计未定不擅自相加。 */
function BsSampleBusinessBlock({
  sample,
  sampleError,
  warehouse,
  onRetry,
  onOpenEvidence,
  onShowAllWarehouses,
}: {
  sample: BsSampleDetail | null;
  sampleError: { code: string; message: string } | null;
  warehouse?: string;
  onRetry?: () => void;
  onOpenEvidence?: () => void;
  onShowAllWarehouses?: () => void;
}) {
  if (sampleError) {
    return (
      <section className={styles.statusLine} role="alert" data-testid="catalog-bs-sample-error">
        <span>
          <strong>BigSeller 库存读取失败：</strong>
          {sampleError.message}
          <span className={styles.overviewHint}>
            {sampleError.code === 'forbidden' ? '权限不足（不是 0）' : '可重试（不是 0）'}
          </span>
        </span>
        {onRetry
          ? <Button type="button" variant="outline" onClick={onRetry}>重试</Button>
          : <DetailRetryButton label="重试库存读取" />}
      </section>
    );
  }
  if (!sample) return null;
  if (sample.status === 'not_available') {
    return <p className={styles.sectionNote} data-testid="catalog-bs-sample-not-imported">库存模块未接入：{sample.message}</p>;
  }
  if (sample.status !== 'loaded') return null;
  const sourceLabel = sample.sourceLabel ?? 'BigSeller 自动导出';
  const observationText = sample.observationAt
    ? new Date(sample.observationAt).toLocaleString('zh-CN', { hour12: false })
    : null;
  const valuation = sample.valuation;
  const rows = sample.rows;
  const filtered = warehouse ? rows.filter((row) => row.warehouse === warehouse) : rows;
  const hasRows = filtered.length > 0;
  const pendingGroups = sample.totals.pendingTotalWarehouses.filter((group) => !warehouse || group.name === warehouse);
  const pendingTotal = pendingGroups.length > 0 || Boolean(valuation.pendingTotal);
  const knownTotalText = pendingTotal
    ? '合计待核对（逐行显示，未相加）'
    : valuation.confirmedOnHandTotal === '0'
      ? '0 个（来源明确为 0）'
      : valuation.confirmedOnHandTotal !== null
        ? `${valuation.confirmedOnHandTotal} 个${valuation.knownSubtotalComplete ? '' : '（不完整）'}`
        : (valuation.valuationReason ?? '库存不可确认');
  const scopedWarehouses = warehouse
    ? sample.warehouses.filter((entry) => entry.name === warehouse)
    : sample.warehouses;
  const pendingSources = scopedWarehouses.flatMap((entry) =>
    entry.pendingSourceRows.filter((row) => !row.mapped).map((row) => ({ ...row, warehouseName: entry.name })));
  const scopeReason = (() => {
    if (!warehouse) {
      if (sample.totals.hasCurrentData) return null;
      return '当前范围暂无已采用库存行';
    }
    const entry = scopedWarehouses[0];
    if (!entry) return '该仓库不在本次参与范围';
    if (entry.status === 'failed') {
      return `本仓同步失败${entry.lastErrorCode ? `（${entry.lastErrorCode}）` : ''} · 沿用上次成功值${entry.lastSuccessAt ? ` ${new Date(entry.lastSuccessAt).toLocaleString('zh-CN', { hour12: false })}` : ''}`;
    }
    if (entry.status === 'unseen') return '对应已确认，待下次同步';
    if (entry.status === 'not_mapped' && entry.reason === 'unmapped_source') return '本仓有来源行，未确认对应';
    if (entry.status === 'not_mapped' && entry.reason === 'no_source') return '本仓无来源记录';
    /* 正常有已采用行（含多码待合计/同仓待核）不显示“暂无采用”空态；待合计与待核由各自区块说明。 */
    if (entry.status === 'current' && entry.rows.length > 0) return null;
    return '本仓暂无已采用库存行';
  })();
  const coverage = sample.totals.coverage;
  const coverageText = coverage
    ? `${coverage.coveredWarehouses} / ${coverage.scopeWarehouses} 仓有当前库存`
    : '覆盖未读取（不是 0/0）';
  return (
    <section className={styles.sectionBody} aria-label="BigSeller库存" data-testid="catalog-bs-sample-panel" data-warehouse-scope={warehouse ?? 'all'}>
      <div className={styles.sectionHead} style={{ marginBottom: 0 }}>
        <div>
          <h3 className={styles.sectionTitle}>BigSeller 库存（海外）</h3>
          <p className={styles.sectionNote}>
            {sourceLabel}{observationText ? ` · ${observationText}` : ''}
          </p>
        </div>
        <p className={styles.sectionNote}>
          当前仓库：<strong>{warehouse ?? '全部仓库'}</strong>
          {warehouse && onShowAllWarehouses && (
            <>
              {' · '}
              <button type="button" className={`${surface.button} ${surface.buttonSmall}`} onClick={onShowAllWarehouses}>查看全部仓库</button>
            </>
          )}
        </p>
      </div>
      {scopeReason && (
        <p className={styles.sectionNote} data-testid="catalog-inventory-empty-reason">{scopeReason}</p>
      )}
      {hasRows && (
        <div className={demoStyles.tableScroll}>
          <table className={`${demoStyles.table} ${styles.detailTable}`} data-testid="catalog-bs-sample-inventory-table">
            <thead><tr>
              <th>仓库</th><th>来源编码</th><th>单位</th><th>现有</th><th>订单已锁</th><th>整仓可用</th><th>活动预留</th><th>在途</th><th>来源时间</th><th>状态</th>
            </tr></thead>
            <tbody>{filtered.map((r) => (
              <tr key={`${r.warehouseExternalId}-${r.externalSku}`} data-testid={`bs-row-${r.warehouse}-${r.externalSku}`}>
                <td data-label="仓库">{r.warehouse}</td><td data-label="来源编码">{r.externalSku}</td><td data-label="单位">{r.unit ?? '—'}</td><td data-label="现有" data-testid="bs-on-hand">{qtyCell(r.onHand)}</td>
                <td data-label="订单已锁" data-testid="bs-order-locked">{qtyCell(r.orderLocked)}</td>
                <td data-label="整仓可用" data-testid="bs-warehouse-available">{qtyCell(r.warehouseAvailable)}</td>
                <td data-label="活动预留" data-testid="bs-activity-reserved">{qtyCell(r.activityReserved)}</td>
                <td data-label="在途" data-testid="bs-in-transit">{qtyCell(r.inTransit)}</td>
                <td data-label="来源时间">{r.observedAt ? new Date(r.observedAt).toLocaleString('zh-CN', { hour12: false }) : '—'}</td>
                <td data-label="状态">已采用</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      {pendingTotal && (
        <p className={styles.sectionNote} data-testid="catalog-inventory-pending-total">
          合计待核对：{pendingGroups.map((group) => `${group.name}${group.unit ? `（${group.unit}）` : ''}：${group.rows.map((line) => `${line.externalSku}=${line.onHand ?? '未知'}`).join('、')}`).join('；')}
          （逐行显示，未相加）
        </p>
      )}
      {pendingSources.length > 0 && (
        <div data-testid="catalog-pending-sources">
          <p className={styles.sectionNote}>
            同仓待确认来源 {pendingSources.length} 行（未计入合计）
          </p>
          <div className={demoStyles.tableScroll}>
            <table className={`${demoStyles.table} ${styles.detailTable}`} data-testid="catalog-pending-sources-table">
              <thead><tr><th>仓库</th><th>来源编码</th><th>来源数量</th><th>原表行</th><th>状态</th></tr></thead>
              <tbody>{pendingSources.map((row) => (
                <tr key={`${row.warehouseName}-${row.externalSku}-${row.excelRow ?? ''}`} data-testid="catalog-pending-source-row">
                  <td data-label="仓库">{row.warehouseName}</td>
                  <td data-label="来源编码" data-testid="catalog-pending-source-sku">{row.externalSku}</td>
                  <td data-label="来源数量" data-testid="catalog-pending-source-qty">{qtyCell(row.onHand === null ? null : String(row.onHand))}</td>
                  <td data-label="原表行" data-testid="catalog-pending-source-row-number">{row.excelRow ?? '—'}</td>
                  <td data-label="状态">待确认归属 · 未计入合计</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        </div>
      )}
      <dl className={styles.facts}>
        <div>
          <dt>已采用来源行</dt>
          <dd>{filtered.length} 行</dd>
        </div>
        <div>
          <dt>本范围已知库存</dt>
          <dd data-testid="bs-known-total">{knownTotalText}</dd>
        </div>
        <div>
          <dt>当前货值</dt>
          <dd>暂未计算</dd>
        </div>
        <div>
          <dt>覆盖</dt>
          <dd data-testid="catalog-inventory-coverage">{coverageText}</dd>
        </div>
      </dl>
      {onOpenEvidence && (
        <p data-testid="catalog-inventory-source-link">
          <button type="button" className={`${surface.button} ${surface.buttonSmall}`} onClick={() => onOpenEvidence()}>查看数据来源</button>
        </p>
      )}
      {sample.warnings.length > 0 && (
        <ul className={styles.sectionNote} data-testid="catalog-inventory-warnings">
          {sample.warnings.map((warning) => <li key={warning}>{warning}</li>)}
        </ul>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * UI-1：库存明细内的“仓库绑定”（合同 §3 UI-1）
 *
 * 固定当前商品 A：逐仓列出现有绑定，同仓多个 SKU 逐行保留（零库存照常显示）。
 * 更换绑定固定仓库 W 与原 SKU S1，搜索 W 内完整 BS 来源（已绑定/未绑定/零库存），
 * 选中 S2 后一次保存完成“S1 退出 + S2 绑定 A”；S2 已绑定商品 C 时在同一编辑区
 * 明确显示“从 C 转到 A”。没有绑定的仓库可直接绑定或添加同仓另一条来源。
 * 写动作复用库存模块既有登记/回执/恢复链（executeBindingWrite），
 * 本组件不另建幂等、锁或第二套确认弹窗。
 * ------------------------------------------------------------------ */

type BindingsState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: ItemBindingsDto };

type BindingLine = ItemBindingsDto['bindings'][number];

type BindingGroup = {
  warehouseId: string;
  externalId: string | null;
  name: string;
  market: string | null;
  rowCount: number | null;
  bindings: BindingLine[];
};

type BindingEditorTarget = {
  mode: 'replace' | 'bind' | 'add';
  warehouseId: string;
  warehouseExternalId: string | null;
  warehouseName: string;
  market: string | null;
  oldBinding: BindingLine | null;
};

type BindingSearchState =
  | { status: 'idle' }
  | { status: 'searching' }
  | { status: 'error'; message: string }
  | { status: 'ok'; items: WarehouseSourceItemDto[]; message: string | null };

type BindingFeedback = { tone: 'ok' | 'warn' | 'error'; message: string };

const BINDING_REASON_LIMIT = 500;
const BINDING_NOTE_LIMIT = 500;

/** 数量缺失才显示“—”；真实 0 照常显示 0，不把未知写成 0。 */
function bindingQtyText(value: unknown): string {
  return value === null || value === undefined || value === '' ? '—' : String(value);
}

/** 采用口径沿用库存模块：绑定已确认与“已计入当前库存”分开，不先显示已计入。 */
function bindingAdoptionText(adoption: string | null | undefined): string {
  if (adoption === 'adopted') return '已计入当前库存';
  if (adoption === 'pending_adoption') return '绑定已确认，库存待同步';
  if (adoption === 'unseen') return '本批未见，库存待同步';
  if (adoption === 'inactive') return '对应已退出，当前不计入';
  return '采用状态未标注';
}

/** 搜索结果/绑定的“当前绑定商品”标签：不展示内部 UUID。 */
function bindingSourceItemLabel(item: WarehouseSourceItemDto): string {
  const code = (item.boundIceCode ?? '').trim();
  const name = (item.boundNameCn ?? '').trim();
  if (code && name) return `${code} · ${name}`;
  return code || name || '其他商品';
}

function bindingSourceBoundText(item: WarehouseSourceItemDto, currentItemId: string): string {
  if (!item.boundItemId) return '当前未绑定';
  if (item.boundItemId === currentItemId) return `已绑定当前商品（${bindingSourceItemLabel(item)}）`;
  return `当前绑定 ${bindingSourceItemLabel(item)}`;
}

/** 目标 S2 与当前商品 A / 原 SKU S1 的关系，决定编辑区文案与是否可保存。 */
function bindingTargetRelation(
  item: WarehouseSourceItemDto,
  currentItemId: string,
  oldBinding: BindingLine | null,
): 'same_as_old' | 'unbound' | 'bound_to_current' | 'bound_to_other' {
  if (oldBinding && item.externalSku === oldBinding.externalSku) return 'same_as_old';
  if (!item.boundItemId) return 'unbound';
  return item.boundItemId === currentItemId ? 'bound_to_current' : 'bound_to_other';
}

function WarehouseBindingsBlock({
  itemId,
  itemLabel,
  canWrite,
  onChanged,
}: {
  itemId: string;
  itemLabel: string;
  canWrite: boolean;
  onChanged?: () => void;
}) {
  const router = useRouter();
  const [state, setState] = useState<BindingsState>({ status: 'loading' });
  const [editor, setEditor] = useState<BindingEditorTarget | null>(null);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState<BindingSearchState>({ status: 'idle' });
  const [selected, setSelected] = useState<WarehouseSourceItemDto | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<BindingFeedback | null>(null);
  const searchSeq = useRef(0);
  const localUnknown = useSyncExternalStore(subscribeLocalUnknown, getLocalUnknownSnapshot, getLocalUnknownServerSnapshot);

  /** 读取仓库绑定：失败给明确错误与重试，不当作“没有绑定”。 */
  const loadBindings = useCallback(async () => {
    try {
      const result = await getItemBindingsAction({ itemId });
      if (!result.ok || !result.data) {
        setState({ status: 'error', message: result.message ?? '仓库绑定读取失败，可重试' });
        return;
      }
      setState({ status: 'ready', data: result.data });
    } catch {
      setState({ status: 'error', message: '仓库绑定读取失败（网络异常），可重试' });
    }
  }, [itemId]);

  useEffect(() => {
    /* 与详情历史读取一致：首帧后再发起读取，effect 内不直接 setState。 */
    const frame = window.requestAnimationFrame(() => { void loadBindings(); });
    return () => window.cancelAnimationFrame(frame);
  }, [loadBindings]);

  const data = state.status === 'ready' ? state.data : null;
  const viewer = data?.viewer ?? null;
  const localOwner = localUnknown
    ? localUnknownOwnerCheck(localUnknown, viewer ? { actorId: viewer.actorId, accountId: viewer.accountId ?? '' } : null)
    : { trusted: true, reason: null };
  const writeLocked = Boolean(data?.pendingLocked) || Boolean(localUnknown);
  const writeAllowed = canWrite && !writeLocked && !busy;
  const accountLabel = data?.viewer?.accountLabel?.trim() || '当前账号自动带入';

  const groups = useMemo<BindingGroup[]>(() => {
    if (!data) return [];
    const byId = new Map<string, BindingGroup>();
    for (const warehouse of data.warehouses) {
      byId.set(warehouse.warehouseId, {
        warehouseId: warehouse.warehouseId,
        externalId: warehouse.externalId ?? null,
        name: warehouse.name,
        market: warehouse.market ?? null,
        rowCount: warehouse.rowCount ?? null,
        bindings: [],
      });
    }
    for (const binding of data.bindings) {
      let group = byId.get(binding.warehouseId);
      if (!group) {
        group = {
          warehouseId: binding.warehouseId,
          externalId: binding.warehouseExternalId ?? null,
          name: binding.warehouseName,
          market: binding.market ?? null,
          rowCount: null,
          bindings: [],
        };
        byId.set(binding.warehouseId, group);
      }
      group.bindings.push(binding);
    }
    return [...byId.values()];
  }, [data]);

  const boundGroups = groups.filter((group) => group.bindings.length > 0);
  const unboundGroups = groups.filter((group) => group.bindings.length === 0);

  const openEditor = (target: BindingEditorTarget) => {
    if (!writeAllowed) return;
    searchSeq.current += 1;
    setEditor(target);
    setQuery('');
    setSearch({ status: 'idle' });
    setSelected(null);
    setNote('');
    setFeedback(null);
  };

  const closeEditor = () => {
    if (busy) return;
    searchSeq.current += 1;
    setEditor(null);
    setQuery('');
    setSearch({ status: 'idle' });
    setSelected(null);
    setNote('');
  };

  /** 搜索该仓完整可选来源：空关键词列出该仓最近完整批次全部来源（服务端有上限）。
   *  输入即搜：请求带序号，慢的旧响应回来时直接丢弃，不覆盖新结果。 */
  const runSearch = useCallback(async (target: BindingEditorTarget, term: string) => {
    const seq = ++searchSeq.current;
    setSearch({ status: 'searching' });
    setSelected(null);
    try {
      const result = await searchWarehouseSourceItemsAction({ warehouseId: target.warehouseId, search: term.trim() });
      if (seq !== searchSeq.current) return;
      if (!result.ok) {
        setSearch({ status: 'error', message: result.message ?? '搜索失败，可重试' });
        return;
      }
      setSearch({ status: 'ok', items: result.items, message: result.message });
    } catch {
      if (seq !== searchSeq.current) return;
      setSearch({ status: 'error', message: '搜索失败（网络异常），可重试' });
    }
  }, []);

  /* 输入即搜：300ms 防抖；关闭/换行时清理定时器并让旧请求序号失效。 */
  useEffect(() => {
    if (!editor) return;
    const timer = window.setTimeout(() => { void runSearch(editor, query); }, 300);
    return () => window.clearTimeout(timer);
  }, [editor, query, runSearch]);

  const relation = editor && selected ? bindingTargetRelation(selected, itemId, editor.oldBinding) : null;
  const blockedReason = (() => {
    if (!editor || !selected) return null;
    if (relation === 'same_as_old') return '选择的仍是原 SKU：保存不会写入，请选择其他 BS 单品。';
    if (editor.mode !== 'replace' && relation === 'bound_to_current') return '该来源已绑定当前商品，无需重复添加。';
    if (editor.mode !== 'replace' && !editor.warehouseExternalId) return '该仓库缺少来源身份，暂不能新增绑定；请刷新后重试。';
    if (editor.mode === 'replace' && !editor.oldBinding) return '缺少原绑定版本，请刷新后重试。';
    return null;
  })();

  const selectionSummary = (() => {
    if (!editor || !selected || !relation) return null;
    const target = `${selected.sourceName?.trim() || '未提供品名'} · ${selected.externalSku}`;
    if (relation === 'same_as_old' && editor.oldBinding) {
      return { text: `目标仍是原 SKU（${editor.oldBinding.externalSku}）：保存不会产生新版本。`, warn: true };
    }
    if (editor.mode === 'replace' && editor.oldBinding) {
      if (relation === 'bound_to_current') {
        return { text: `目标 S2 ${target} 已绑定当前商品：保存后只退出原 SKU ${editor.oldBinding.externalSku}，不重复建立绑定。`, warn: false };
      }
      if (relation === 'bound_to_other') {
        return { text: `从 ${bindingSourceItemLabel(selected)} 转到 ${itemLabel}：保存即完成这一次明确换绑（原 SKU ${editor.oldBinding.externalSku} 退出）。`, warn: true };
      }
      return { text: `目标 S2 ${target} 目前未绑定：保存后绑定到 ${itemLabel}，原 SKU ${editor.oldBinding.externalSku} 退出。`, warn: false };
    }
    if (relation === 'bound_to_current') {
      return { text: `该来源已绑定当前商品 ${itemLabel}，无需重复添加。`, warn: true };
    }
    if (relation === 'bound_to_other') {
      return { text: `从 ${bindingSourceItemLabel(selected)} 转到 ${itemLabel}：保存即把该来源从其他商品转给当前商品。`, warn: true };
    }
    return { text: `新增同仓来源：${target} → ${itemLabel}。`, warn: false };
  })();

  const applyOutcome = (outcome: { tone: 'ok' | 'warn' | 'error'; message: string; reload: boolean }, successMessage: string) => {
    if (outcome.reload) {
      /* 登记结果未知：保留本地记录后整页重载，由页面恢复入口核对同一 requestId。 */
      window.location.reload();
      return;
    }
    const serverMessage = outcome.message?.trim() ?? '';
    /* 成功只由 executeBindingWrite 的结构化 tone 决定，文案不参与业务判定
       （applied=0/被跳过/版本冲突由写入口返回非 ok；不再匹配中文“未绑定”子串）。 */
    if (outcome.tone === 'ok') {
      /* S2 已绑定当前商品时服务端只解除 S1：用它更准确的原话，不写成“已更换”。 */
      setFeedback({
        tone: 'ok',
        message: serverMessage.startsWith('已解除原绑定') ? serverMessage : successMessage,
      });
      setEditor(null);
      setQuery('');
      setSearch({ status: 'idle' });
      setSelected(null);
      setNote('');
      /* 绑定立即生效，库存等下一次完整同步采用：失效当前 detail 缓存并重取绑定/详情。 */
      invalidateDetailCacheItem(itemId);
      void loadBindings();
      if (onChanged) onChanged();
      else router.refresh();
      return;
    }
    /* 非成功：保留编辑器、当前选择与搜索结果，只显示服务端具体原因，可修改后重新提交。 */
    setFeedback({ tone: outcome.tone, message: serverMessage || '保存未完成；当前选择已保留，可修改后重试。' });
  };

  async function submitBinding() {
    if (!editor || !selected || busy || !data) return;
    if (blockedReason) {
      setFeedback({ tone: 'warn', message: blockedReason });
      return;
    }
    const target = editor;
    const picked = selected;
    // 本商品已确认的默认单位：新增/转移时优先沿用，避免与服务端单位约束冲突（不让用户反复填单位）。
    const itemUnit = data.bindings.map((binding) => binding.unit?.trim()).find(Boolean) ?? null;
    const requestId = crypto.randomUUID();
    const noteText = note.trim().slice(0, BINDING_NOTE_LIMIT);
    const itemLabelText = itemLabel.slice(0, 120);
    setBusy(true);
    setFeedback(null);
    try {
      if (target.mode === 'replace' && target.oldBinding) {
        const old = target.oldBinding;
        const unit = (old.unit ?? '').trim() || (itemUnit ?? '').trim() || (picked.unit ?? '').trim() || '件';
        const relationNote = relation === 'bound_to_other'
          ? `；S2 原绑定 ${bindingSourceItemLabel(picked)}`
          : relation === 'bound_to_current'
            ? '；S2 已绑定当前商品，本次只退出 S1'
            : '';
        const reason = `商品详情更换绑定：${target.warehouseName} ${old.externalSku}→${picked.externalSku}（固定商品 ${itemLabelText}${relationNote}）`.slice(0, BINDING_REASON_LIMIT);
        const payload = {
          oldMappingId: old.mappingId,
          expectedOldVersion: old.mappingVersion,
          itemId,
          newExternalSku: picked.externalSku,
          expectedNewVersion: picked.mappingId ? picked.mappingVersion : null,
          unit,
          reason,
          note: noteText || null,
        };
        const intent = buildReplaceMappingIntent(payload);
        const outcome = await executeBindingWrite({
          requestId,
          action: 'replace_inventory_mapping',
          intent,
          payload,
          viewer: data.viewer,
          execute: () => replaceInventoryMappingAction({ requestId, intent, ...payload }),
        });
        applyOutcome(outcome, '已更换绑定，库存待同步。');
        return;
      }
      const unit = (itemUnit ?? '').trim() || (picked.unit ?? '').trim() || '件';
      const reasonText = relation === 'bound_to_other'
        ? `商品详情转移绑定：${target.warehouseName} ${picked.externalSku} 从 ${bindingSourceItemLabel(picked)} 转到 ${itemLabelText}`
        : `商品详情新增绑定：${target.warehouseName} ${picked.externalSku}（固定商品 ${itemLabelText}）`;
      const entry = {
        externalSku: picked.externalSku,
        warehouseExternalId: target.warehouseExternalId ?? '',
        itemId,
        unit,
        reason: reasonText.slice(0, BINDING_REASON_LIMIT),
        note: noteText || null,
        expectedVersion: picked.mappingId ? picked.mappingVersion : null,
        verification: false,
      };
      const intent = buildConfirmMappingsIntent([entry]);
      const outcome = await executeBindingWrite({
        requestId,
        action: 'confirm_inventory_mapping',
        intent,
        payload: { mappings: [entry] },
        viewer: data.viewer,
        execute: () => confirmInventoryMappingsAction({ mappings: [entry], requestId, intent }),
      });
      applyOutcome(outcome, target.mode === 'add' ? '已添加绑定，库存待同步。' : '已绑定 BS 商品，库存待同步。');
    } catch {
      setFeedback({ tone: 'warn', message: '保存结果暂未确认；请刷新后在数据同步页核对原请求，不要重复提交。' });
    } finally {
      setBusy(false);
    }
  }

  /* 就地展开的编辑器行：点哪个仓库的绑定/更换，就插在该仓库行下面；保存/取消后收起。 */
  const editorRow = editor ? (
    <tr data-testid="catalog-binding-editor-row">
      <td colSpan={4} className={styles.bindingEditorCell}>
        <div className={styles.form} aria-label="仓库绑定编辑" data-testid="catalog-binding-editor" data-mode={editor.mode}>
          <div className={styles.bindingEditorMeta}>
            <strong>{editor.mode === 'replace' ? '更换绑定' : editor.mode === 'add' ? '添加同仓来源' : '绑定 BS 商品'}</strong>
            <span>商品 <strong>{itemLabel}</strong></span>
            <span>仓库 <strong>{editor.warehouseName}</strong>{editor.market ? `（${editor.market}）` : ''}</span>
            {editor.oldBinding ? <span>原 SKU <strong>{editor.oldBinding.externalSku}</strong></span> : null}
            <span>账号 <strong>{accountLabel}</strong></span>
          </div>
          <div className={styles.field}>
            <div className={styles.bindingSearchRow}>
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter') return;
                  event.preventDefault();
                  void runSearch(editor, query);
                }}
                placeholder="SKU / 原品名 / 69 编码"
                maxLength={120}
                aria-label="搜索该仓 BS 单品"
                data-testid="catalog-binding-search-input"
                disabled={busy || writeLocked}
              />
              {search.status === 'searching' ? <span className={styles.fieldHint} role="status">搜索中…</span> : null}
            </div>
          </div>
          {search.status === 'error' && (
            <p role="alert" className={styles.statusLine} data-testid="catalog-binding-search-error">
              {search.message}
              {' '}
              <button type="button" className={`${surface.button} ${surface.buttonSmall}`} onClick={() => void runSearch(editor, query)} disabled={busy}>重试搜索</button>
            </p>
          )}
          {search.status === 'ok' && search.items.length === 0 && (
            <p className={styles.sectionNote} data-testid="catalog-binding-search-empty">
              {search.message ?? '没有匹配的 BS 单品'}
            </p>
          )}
          {search.status === 'ok' && search.items.length > 0 && (
            <>
              <p className={styles.sectionNote} data-testid="catalog-binding-search-count">结果 {search.items.length} 条</p>
              <div className={styles.bindingResultList} data-testid="catalog-binding-search-results">
                {search.items.map((item) => (
                  <button
                    key={item.externalSku}
                    type="button"
                    className={styles.bindingResultButton}
                    aria-pressed={selected?.externalSku === item.externalSku}
                    data-testid="catalog-binding-search-result"
                    data-sku={item.externalSku}
                    disabled={busy || writeLocked}
                    onClick={() => setSelected(item)}
                  >
                    <span className={styles.bindingResultName}>
                      {item.sourceName?.trim() || '（来源未提供品名）'} · <span className={styles.codeCell}>{item.externalSku}</span>
                    </span>
                    <span className={styles.bindingResultQty}>
                      {bindingQtyText(item.onHand)}{item.unit ? ` ${item.unit}` : ''}
                    </span>
                    <span className={styles.bindingResultMeta}>
                      {bindingSourceBoundText(item, itemId)}
                      {item.mappingStatus ? ` · ${currentMappingStatusLabel(item.mappingStatus)}` : ''}
                    </span>
                  </button>
                ))}
              </div>
            </>
          )}
          {selectionSummary && (
            <div
              className={selectionSummary.warn ? `${styles.bindingSelection} ${styles.bindingSelectionWarn}` : styles.bindingSelection}
              data-testid="catalog-binding-selection"
            >
              {selectionSummary.text}
            </div>
          )}
          <label className={styles.field}>
            备注（选填）
            <Input
              value={note}
              onChange={(event) => setNote(event.target.value)}
              maxLength={BINDING_NOTE_LIMIT}
              aria-label="绑定备注"
              data-testid="catalog-binding-note"
              disabled={busy || writeLocked}
            />
          </label>
          <div className={styles.formActions}>
            <Button
              type="button"
              onClick={() => void submitBinding()}
              disabled={busy || writeLocked || !selected || Boolean(blockedReason)}
              data-testid="catalog-binding-save"
            >
              {busy ? '正在保存…' : editor.mode === 'replace' ? '保存更换' : '保存绑定'}
            </Button>
            <Button type="button" variant="outline" onClick={closeEditor} disabled={busy} data-testid="catalog-binding-cancel">取消</Button>
          </div>
        </div>
      </td>
    </tr>
  ) : null;

  return (
    <section className={styles.section} aria-label="仓库绑定" data-testid="catalog-warehouse-bindings">
      <div className={styles.sectionHead}>
        <div>
          <h2 className={styles.sectionTitle}>仓库绑定</h2>
        </div>
        <button
          type="button"
          className={styles.headerButton}
          data-testid="catalog-binding-refresh"
          disabled={state.status === 'loading'}
          onClick={() => {
            if (state.status === 'error') setState({ status: 'loading' });
            void loadBindings();
          }}
        >
          {state.status === 'loading' ? '读取中…' : '刷新绑定'}
        </button>
      </div>
      {state.status === 'loading' && <p className={styles.sectionNote} role="status">正在读取仓库绑定…</p>}
      {state.status === 'error' && (
        <p role="alert" className={styles.statusLine} data-testid="catalog-binding-load-error">
          {state.message}
          {' '}
          <button
            type="button"
            className={`${surface.button} ${surface.buttonSmall}`}
            onClick={() => { setState({ status: 'loading' }); void loadBindings(); }}
          >
            重试
          </button>
        </p>
      )}
      {state.status === 'ready' && (
        <>
          {!canWrite && <p className={styles.deniedNote} data-testid="catalog-binding-readonly">当前账号仅可查看仓库绑定，不能更换。</p>}
          {writeLocked && (
            <p className={styles.pendingBox} data-testid="catalog-binding-locked">
              {data?.pendingLocked
                ? '原请求待核对，暂不能更换绑定'
                : '结果未知的原请求待核对，暂锁定'}
              {localOwner.reason ? ` ${localOwner.reason}` : ''}
              {' '}请到数据同步页处理。
            </p>
          )}
          {groups.length === 0 ? (
            <p className={styles.sectionNote} data-testid="catalog-binding-empty">当前没有可用的 BS 来源仓库</p>
          ) : (
            <>
              {boundGroups.length > 0 && (
                <div className={demoStyles.tableScroll}>
                  <table className={`${demoStyles.table} ${styles.detailTable} ${styles.bindingTable}`} data-testid="catalog-binding-table">
                    <thead><tr><th>仓库</th><th>BS 品名与 SKU</th><th>现有库存</th><th>操作</th></tr></thead>
                    <tbody>
                      {boundGroups.map((group) => group.bindings.map((binding, index) => {
                        const replaceTarget = Boolean(editor && editor.mode === 'replace' && editor.oldBinding?.mappingId === binding.mappingId);
                        const addTarget = Boolean(editor && editor.mode === 'add' && editor.warehouseId === group.warehouseId && index === 0);
                        return (
                          <Fragment key={binding.mappingId}>
                            <tr data-testid="catalog-binding-row" data-warehouse={group.name} data-sku={binding.externalSku}>
                              <td data-label="仓库">
                                <strong>{group.name}</strong>
                                {group.market ? <span className={styles.fieldHint}>{group.market}</span> : null}
                              </td>
                              <td data-label="BS 品名与 SKU">
                                <strong data-testid="catalog-binding-source-name">{binding.sourceName?.trim() || 'BS 单品'}</strong>
                                <span className={styles.fieldHint} data-testid="catalog-binding-sku">
                                  SKU {binding.externalSku}
                                  {binding.unit ? ` · 单位 ${binding.unit}` : ''}
                                  {' · '}{currentMappingStatusLabel(binding.mappingStatus)}
                                  {' · '}{bindingAdoptionText(binding.adoption)}
                                </span>
                              </td>
                              <td data-label="现有库存">
                                <span data-testid="catalog-binding-on-hand">{bindingQtyText(binding.onHand)}</span>
                                <span className={styles.fieldHint}>
                                  {binding.observedAt ? `来源时间 ${new Date(binding.observedAt).toLocaleString('zh-CN', { hour12: false })}` : '来源时间未记录'}
                                </span>
                              </td>
                              <td data-label="操作">
                                <div className={styles.bindingRowOps}>
                                  {binding.mappingStatus === 'confirmed' ? (
                                    <button
                                      type="button"
                                      className={styles.headerButton}
                                      data-testid="catalog-binding-replace"
                                      disabled={!writeAllowed}
                                      onClick={() => openEditor({
                                        mode: 'replace',
                                        warehouseId: group.warehouseId,
                                        warehouseExternalId: group.externalId,
                                        warehouseName: group.name,
                                        market: group.market,
                                        oldBinding: binding,
                                      })}
                                    >
                                      更换绑定
                                    </button>
                                  ) : (
                                    <span className={styles.fieldHint}>非生效对应（{currentMappingStatusLabel(binding.mappingStatus)}），不可更换</span>
                                  )}
                                  {index === 0 && (
                                    <button
                                      type="button"
                                      className={styles.headerButton}
                                      data-testid="catalog-binding-add-source"
                                      disabled={!writeAllowed}
                                      onClick={() => openEditor({
                                        mode: 'add',
                                        warehouseId: group.warehouseId,
                                        warehouseExternalId: group.externalId,
                                        warehouseName: group.name,
                                        market: group.market,
                                        oldBinding: null,
                                      })}
                                    >
                                      添加同仓来源
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                            {replaceTarget || addTarget ? editorRow : null}
                          </Fragment>
                        );
                      }))}
                    </tbody>
                  </table>
                </div>
              )}
              {unboundGroups.length > 0 && (
                <details className={styles.unboundGroup} data-testid="catalog-binding-unbound-group">
                  <summary>未绑定仓库（{unboundGroups.length}）<ChevronDown className="ice-chevron" size={14} strokeWidth={1.5} aria-hidden /></summary>
                  <div className={demoStyles.tableScroll}>
                    <table className={`${demoStyles.table} ${styles.detailTable} ${styles.bindingTable}`} data-testid="catalog-binding-unbound-table">
                      <thead><tr><th>仓库</th><th>BS 品名与 SKU</th><th>现有库存</th><th>操作</th></tr></thead>
                      <tbody>
                        {unboundGroups.map((group) => (
                          <Fragment key={group.warehouseId}>
                            <tr data-testid="catalog-binding-row" data-warehouse={group.name} data-sku="">
                              <td data-label="仓库">
                                <strong>{group.name}</strong>
                                {group.market ? <span className={styles.fieldHint}>{group.market}</span> : null}
                                {group.rowCount !== null ? <span className={styles.fieldHint}>该仓来源 {group.rowCount} 行</span> : null}
                              </td>
                              <td data-label="BS 品名与 SKU" data-testid="catalog-binding-sku">未绑定 BS 单品</td>
                              <td data-label="现有库存" data-testid="catalog-binding-on-hand">未绑定</td>
                              <td data-label="操作">
                                <button
                                  type="button"
                                  className={styles.headerButton}
                                  data-testid="catalog-binding-bind"
                                  disabled={!writeAllowed}
                                  onClick={() => openEditor({
                                    mode: 'bind',
                                    warehouseId: group.warehouseId,
                                    warehouseExternalId: group.externalId,
                                    warehouseName: group.name,
                                    market: group.market,
                                    oldBinding: null,
                                  })}
                                >
                                  绑定 BS 商品
                                </button>
                              </td>
                            </tr>
                            {editor && editor.mode === 'bind' && editor.warehouseId === group.warehouseId ? editorRow : null}
                          </Fragment>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </details>
              )}
            </>
          )}
          {feedback && (
            <p className={styles.bindingFeedback} data-tone={feedback.tone} role="status" aria-live="polite" data-testid="catalog-binding-feedback">
              {feedback.message}
            </p>
          )}
        </>
      )}
    </section>
  );
}
