'use client';

import dynamic from 'next/dynamic';

import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'next/navigation';
import {
  buildInventoryListHref,
  buildInventoryRowDetailHref,
  marketCellQuantity,
  parseInventorySearchParams,
  productOverseasTotalText,
  UNKNOWN_MARKET_TOKEN,
  type InventoryQueryState,
} from '../model';
import type { ProductSummaryMergeResult, WarehouseRowsPageResult } from '../dual-view';
import type {
  InventoryDomesticRowDto,
  InventoryItemDetailDto,
  InventoryWarehouseDto,
  InventoryWarehouseRowDto,
  SourceBindingDto,
} from '../types';
import type { InventoryDetailTarget } from './detail-context';
import { InventoryDetailContext } from './detail-context';
import { lockPageScroll } from '@/ui/ice-v4/scroll-lock';
import { verifyWorkspaceReadScope, WorkspaceReadRegistry } from '@/ui/ice-v4/workspace-read-view';
import type { InventoryForecastRow } from '../server/forecast';
import type { InventoryProductTransit } from '@/features/shipment/types';
import { readInventoryProductDetailAction } from '../server/product-detail-action';
import { getSourceBindingAction } from '../server/actions';

const InventoryDetailPanel = dynamic(
  () => import('./inventory-detail-panel').then((mod) => mod.InventoryDetailPanel),
);

type ProductResult = Awaited<ReturnType<typeof readInventoryProductDetailAction>>;
type ProductPayload = Extract<ProductResult, { ok: true }>['payload'];
type DetailCache = Map<string, { data: ProductPayload; expiresAt: number }>;

// Tied to the authorized list result. A freshly loaded list (e.g. a new batch or permission
// change) can't see details read under the preceding result.
const detailsByList = new WeakMap<WarehouseRowsPageResult | ProductSummaryMergeResult, DetailCache>();

/**
 * 库存唯一详情入口的客户端外壳：
 * - 点击行/商品即打开右侧可见详情层（无需滚到主表下方）；
 * - URL 记录 item/row，刷新与直接打开可还原；Esc/关闭/浏览器后退回到原列表；
 * - 仓库行直接用行内事实渲染；同页详情导航仅补该目标的数据，直接访问仍使用服务端页面。
 */
export function InventoryDetailLayer({
  query,
  warehousePage,
  summaryPage,
  detailRow,
  itemDetail,
  itemError,
  domesticRows,
  domesticIncluded,
  warehouses,
  sourceBinding,
  sourceBindingError,
  bindingReady,
  forecastRows,
  productTransit,
  showTransit,
  showTransitValue,
  productUnitCost,
  viewer,
  pendingLocked,
  children,
}: {
  query: InventoryQueryState;
  warehousePage: WarehouseRowsPageResult | null;
  summaryPage: ProductSummaryMergeResult | null;
  detailRow: InventoryWarehouseRowDto | null;
  itemDetail: InventoryItemDetailDto | null;
  itemError: string | null;
  /** 当前商品的国内冻结记录（仅国内/全部来源时由页面传入；仅海外为空）。 */
  domesticRows: InventoryDomesticRowDto[];
  /** 列表有效范围是否包含国内（与列/计数同一判断；失败仓/明确仓市场下钻不带国内）。 */
  domesticIncluded: boolean;
  /** 页面已读的参与仓清单（overview.warehouses），供汇总详情列全参与仓。 */
  warehouses: InventoryWarehouseDto[];
  /** 当前打开仓库行的固定来源绑定（服务端读取；用于详情内直接绑定/更换商品）。 */
  sourceBinding: SourceBindingDto | null;
  sourceBindingError: string | null;
  /** 服务端已针对当前行尝试读取绑定（false = 页面读取尚未返回）。 */
  bindingReady: boolean;
  forecastRows: InventoryForecastRow[];
  productTransit: InventoryProductTransit | null;
  showTransit: boolean;
  showTransitValue: boolean;
  productUnitCost: string | null;
  /** 当前会话身份（绑定写入登记与本地恢复记录归属校验用）。 */
  viewer: { actorId: string; accountId: string | null } | null;
  /** 服务端存在未完成原请求时禁止发起新写。 */
  pendingLocked: boolean;
  children: ReactNode;
}) {
  const searchParams = useSearchParams();
  const scope = useContext(WorkspaceReadRegistry)?.scope ?? null;
  const search = searchParams.toString();
  const address = parseInventorySearchParams(searchParams);
  const triggerRef = useRef<HTMLElement | null>(null);
  const listResult = summaryPage ?? warehousePage;
  const [product, setProduct] = useState<{ key: string; list: typeof listResult; result: ProductResult } | null>(null);
  const [binding, setBinding] = useState<{ rowKey: string; result: Awaited<ReturnType<typeof getSourceBindingAction>> } | null>(null);
  const [retry, setRetry] = useState(0);
  const matchesServer = address.item === query.item && address.row === query.row && address.detailMarket === query.detailMarket;
  const targetRow = matchesServer && detailRow ? detailRow
    : address.row ? warehousePage?.rows.find((row) => row.rowKey === address.row) : null;
  const summaryRow = summaryPage?.rows.find((row) => row.itemId === address.item);
  const target: InventoryDetailTarget | null = targetRow ? { kind: 'row', row: targetRow }
    : address.item ? {
      kind: 'product',
      itemId: address.item,
      label: summaryRow?.nameCn ?? null,
      sublabel: summaryRow?.iceCode ?? null,
    } : null;
  const market = address.detailMarket ?? query.market;
  const cacheKey = `${address.item}:${market}`;
  const detailQuery = { ...query, item: address.item, row: address.row, detailMarket: address.detailMarket };
  const clientProduct = target?.kind === 'product' && (!matchesServer || retry > 0);
  const clientProductResult = product?.key === cacheKey && product.list === listResult ? product.result : null;
  const activeProduct = clientProduct && clientProductResult?.ok ? clientProductResult.payload : null;
  const activeError = clientProduct && clientProductResult?.ok === false ? clientProductResult.error : null;
  const bindingWarehouseId = viewer && targetRow?.source === 'bigseller' && !matchesServer ? targetRow.warehouseId : null;
  const bindingSku = bindingWarehouseId ? targetRow?.externalSku : null;
  const bindingRowKey = bindingWarehouseId ? targetRow?.rowKey : null;

  useEffect(() => {
    if (!clientProduct) return;
    let cancelled = false;
    let settled = false;
    const controller = new AbortController();
    const cache = listResult ? detailsByList.get(listResult) ?? new Map<string, { data: ProductPayload; expiresAt: number }>() : null;
    if (listResult && cache) detailsByList.set(listResult, cache);
    const cached = cache?.get(cacheKey);
    if (scope && cached && cached.expiresAt > Date.now()) {
      void verifyWorkspaceReadScope(scope, controller.signal).then((canReuse) => {
        if (!cancelled && !settled && canReuse) {
          setProduct({ key: cacheKey, list: listResult, result: { ok: true, payload: cached.data } });
        }
      });
    }
    readInventoryProductDetailAction(search).then((result) => {
      if (cancelled) return;
      settled = true;
      controller.abort();
      if (result.ok && cache) {
        cache.delete(cacheKey);
        cache.set(cacheKey, { data: result.payload, expiresAt: Date.now() + 60_000 });
        const first = cache.keys().next();
        if (cache.size > 12 && !first.done) cache.delete(first.value);
      } else {
        cache?.delete(cacheKey);
      }
      setProduct({ key: cacheKey, list: listResult, result });
    }, () => {
      settled = true;
      controller.abort();
      if (!cancelled) setProduct({ key: cacheKey, list: listResult, result: { ok: false, error: '库存详情读取失败' } });
    });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [cacheKey, clientProduct, listResult, retry, scope, search]);

  useEffect(() => {
    if (!bindingWarehouseId || !bindingSku || !bindingRowKey) return;
    let cancelled = false;
    getSourceBindingAction({ warehouseId: bindingWarehouseId, externalSku: bindingSku }).then((result) => {
      if (!cancelled) setBinding({ rowKey: bindingRowKey, result });
    }, () => {
      if (!cancelled) setBinding({ rowKey: bindingRowKey, result: { ok: false, data: null, message: '绑定信息读取失败' } });
    });
    return () => { cancelled = true; };
  }, [bindingRowKey, bindingSku, bindingWarehouseId]);

  const close = useCallback(() => {
    if (window.history.state?.iceInventoryDetail === true) window.history.back();
    else window.history.replaceState(null, '', buildInventoryListHref(query));
  }, [query]);

  useEffect(() => {
    const clearActiveRead = () => {
      setProduct(null);
      setBinding(null);
      setRetry(0);
    };
    window.addEventListener('popstate', clearActiveRead);
    return () => window.removeEventListener('popstate', clearActiveRead);
  }, []);

  function openDetail(next: { rowKey: string; itemId?: string | null; market?: string }) {
    triggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setProduct(null);
    setBinding(null);
    setRetry(0);
    window.history.pushState({ iceInventoryDetail: true }, '', buildInventoryRowDetailHref(query, next));
  }
  const api = {
    openRow: (row: InventoryWarehouseRowDto) => openDetail({ rowKey: row.rowKey, itemId: row.itemId }),
    openProduct: (next: { itemId: string; market?: string }) => openDetail({ rowKey: '', ...next }),
  };

  const open = Boolean(target);

  useEffect(() => {
    if (open || !triggerRef.current) return;
    triggerRef.current.focus({ preventScroll: true });
    triggerRef.current = null;
  }, [open]);

  // Esc 关闭 + 打开时锁背景滚动（统一 lockPageScroll：补滚动条宽度，关闭后回原滚动位置）。
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    const releaseScroll = lockPageScroll();
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      releaseScroll();
    };
  }, [open, close]);

  const marketCell = summaryRow?.marketCells.find((cell) => (cell.market ?? UNKNOWN_MARKET_TOKEN) === market);
  const preview = summaryRow ? {
    domestic: summaryRow.domestic,
    overseas: query.warehouse !== 'all' || (market === 'all' && query.market !== 'all') ? undefined
      : market === 'all' ? productOverseasTotalText(summaryRow)
      : marketCell ? marketCellQuantity(marketCell) : undefined,
  } : null;
  const activeBinding = binding && binding.rowKey === bindingRowKey ? binding.result : null;

  return (
    <InventoryDetailContext.Provider value={api}>
      {children}
      {target ? (
        <InventoryDetailPanel
          target={target}
          query={detailQuery}
          itemDetail={clientProduct ? activeProduct?.itemDetail ?? null : itemDetail}
          itemError={clientProduct ? activeError : itemError}
          domesticRows={clientProduct ? activeProduct?.domesticRows ?? [] : domesticRows}
          domesticIncluded={domesticIncluded}
          warehouses={warehouses}
          sourceBinding={matchesServer ? sourceBinding : activeBinding?.data ?? null}
          sourceBindingError={matchesServer ? sourceBindingError : activeBinding?.message ?? null}
          bindingReady={matchesServer ? bindingReady : activeBinding !== null}
          forecastRows={clientProduct ? activeProduct?.forecastRows ?? forecastRows : forecastRows}
          productTransit={clientProduct
            ? activeProduct ? activeProduct.productTransit : !activeError && productTransit ? { ...productTransit, tickets: [] } : null
            : productTransit}
          showTransit={showTransit}
          showTransitValue={showTransitValue}
          productUnitCost={clientProduct ? activeProduct?.productUnitCost ?? null : productUnitCost}
          detailSearch={search}
          preview={clientProduct && !activeProduct && !activeError ? preview : null}
          detailLoading={clientProduct && !activeProduct && !activeError}
          onRetry={clientProduct ? () => { setProduct(null); setRetry((attempt) => attempt + 1); } : undefined}
          viewer={viewer}
          pendingLocked={pendingLocked}
          onClose={close}
        />
      ) : null}
    </InventoryDetailContext.Provider>
  );
}
