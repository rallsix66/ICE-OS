import { SupplyPreview, previewPaths } from './supply-preview';
import { MemberCatalogView } from '@/features/catalog/components/member-catalog-view';
import { DEFAULT_CATALOG_URL_STATE } from '@/features/catalog/shell/catalog-url-params';
import { DomesticSnapshotHistory } from '@/features/inventory/components/domestic-snapshot-history';
import { DateRangeFields } from '@/components/ui/single-day-picker';
import { ShipmentPreview } from './shipment-preview';
import { notFound } from 'next/navigation';
import { IceV4WorkspaceShell } from '@/ui/ice-v4/workspace-shell';
import { BusinessOverviewPage } from '@/features/overview/components/business-overview-page';
import { DomesticAlertList } from '@/features/overview/components/domestic-inventory-alerts';
import type { HomePageData } from '@/features/overview/server/reads';

const warehouses = [
  ['TH', '龙仔厝仓', 498210], ['TH', '曼谷二仓', 142300], ['TH', '林查班仓', 41890],
  ['VN', '胡志明仓', 218440], ['VN', '河内仓', 112980], ['VN', '岘港仓', 18110],
  ['PH', '马尼拉仓', 38994],
] as const;
const samples = [
  ['WM0094', '海茴香焕肤水 200ml', 0, 1220, 186, 6.6, 12000],
  ['WM0043', '烟酰胺亮肤精华 30ml', 3, 2295, 241, 9.5, null],
  ['WM0035', '积雪草修护霜 50g', 6, 3840, 312, 12.3, 6000],
  ['WM0075', '玻尿酸补水面膜 5 片', 1, 4108, 312, 13.2, 20000],
  ['LS101274', '氨基酸洁面乳 120g', 4, 5962, 298, 20, null],
  ['WM0060', '神经酰胺保湿乳 100ml', 0, 7410, 305, 24.3, 8400],
  ['WM0046', '维C亮采精华 15ml', 6, 9360, 344, 27.2, null],
  ['WM10012', '水杨酸净痘凝胶 20g', 3, 9360, 201, 46.6, null],
] as const;

export default async function Preview({ searchParams }: { searchParams: Promise<{ amounts?: string; view?: string; q?: string; detail?: string; domesticBatch?: string; domesticCompare?: string }> }) {
  if (process.env.NODE_ENV !== 'development') notFound();
  const params = await searchParams;
  const amountsVisible = params.amounts !== 'off';
  const view = params.view;
  const supply = previewPaths.find(entry => entry.view === view);
  const q = params.q ?? '';
  const items = samples.map(([iceCode, nameCn], index) => ({
    iceCode, nameCn, itemId: iceCode, englishName: null, barcode: index ? '697467495733' + index : null, specification: '件', cartonQuantity: null, packaging: null, factoryName: null,
  })).filter(item => [item.iceCode, item.nameCn, item.barcode].some(value => value?.includes(q)));
  const batches = [14, 13].map(day => ({
    id: String(day), fileName: '聚水潭.xlsx', createdAt: `2026-12-${day}T10:00:00+08:00`, fileSha256: '',
    rows: samples.map(([iceCode, nameCn, , amount], index) => ({
      itemId: iceCode, sku: iceCode, iceCode, nameCn, line: index + 1,
      actual: index === 3 ? null : amount + (day === 14 ? 0 : (index % 3 - 1) * 120), available: amount - 200,
    })),
  }));
  const rows = samples.map(([itemId, productName, index, onHand, forecastDailySales, estimatedSellableDays, transitRemaining]) => ({
    itemId, productName, market: warehouses[index][0], warehouseName: warehouses[index][1],
    warehouseId: String(index), externalSku: itemId, onHand, unit: '件', forecastDailySales, estimatedSellableDays,
    domesticOnHand: itemId === 'WM0035' ? null : 2600, transitRemaining, valueCny: amountsVisible ? '18560' : null,
  }));
  const stage = { pricedQuantity: 0, unpricedQuantity: 0, unknownItems: 0, pendingTotalProducts: 0, excludedItems: 0 };
  const data: HomePageData = {
    aggregate: {
      stages: {
        domestic: { ...stage, quantity: 1284310, valueCny: amountsVisible ? '2846000' : null },
        transit: { ...stage, quantity: 466684, valueCny: amountsVisible ? '1124500' : null, unknownItems: 11 },
        overseas: { ...stage, quantity: 1070924, valueCny: amountsVisible ? '3112000' : null, pendingTotalProducts: 3 },
      },
      markets: [
        { market: 'TH', label: '泰国', onHand: 682400, onHandValueCny: '1432000', transitRemaining: 235000 },
        { market: 'VN', label: '越南', onHand: 349530, onHandValueCny: '1027000', transitRemaining: 156684 },
        { market: 'PH', label: '菲律宾', onHand: 38994, onHandValueCny: '653000', transitRemaining: 75000 },
      ].map(row => ({ ...row, onHandValueCny: amountsVisible ? row.onHandValueCny : null,
        transitValueCny: null, transitTickets: 0, unknownProducts: 0 })),
      products: rows.map(row => ({ itemId: row.itemId, iceCode: row.itemId, nameCn: row.productName,
        gtin: null, unit: row.unit, domesticOnHand: row.domesticOnHand, overseasOnHand: row.onHand,
        transitRemaining: row.transitRemaining, transitPending: false, pendingTotal: row.itemId === 'WM0035',
        costCny: null, inventoryValueCny: null, valueIncomplete: false })),
      valuation: {
        missingCostProducts: rows.slice(0, 2).map(row => ({ itemId: row.itemId, iceCode: row.itemId, nameCn: row.productName, quantity: row.onHand })),
        missingCostQuantity: 3515, pendingTotalProducts: 3, pendingTotalItems: [], unknownQuantityProducts: 0,
        unmappedSourceRows: 141, unknownMarketProducts: 0, costUnavailable: false,
        transitExclusions: { unbound: 0, quantityPending: 0, priceMissing: 0, reviewPending: 0 },
      },
      times: { domestic: '2026-12-13', overseas: '2026-12-14T10:22:00+08:00', transit: '2026-12-14T10:16:00+08:00' },
      productCount: rows.length,
    },
    details: {
      risks: Promise.resolve({ shortage: rows, excess: amountsVisible ? rows.slice(-2).reverse() : [] }),
      pending: Promise.resolve({
        items: [
          { key: 'inventory', title: '待绑定 SKU · 141', href: '/dashboard/inventory', actionLabel: '绑定商品' },
          { key: 'shipment', title: '待核货票 · 11', href: '/dashboard/in-transit', actionLabel: '复核货票' },
          { key: 'missing', title: '缺进货价 · 2', href: '/dashboard/catalog', actionLabel: '查看清单' },
          { key: 'catalog', title: '商品资料待核 · 1', href: '/dashboard/catalog', actionLabel: '查看商品' },
          { key: 'dispatch', title: '发货待出库 · 3', href: '/dashboard/domestic-dispatch', actionLabel: '查看单据' },
        ].filter(item => amountsVisible || item.key !== 'missing').map(item => ({
          ...item, category: item.key, action: item.key === 'missing' ? 'missing-cost' as const : 'link' as const,
        })),
        groupingReviews: null, groupingReviewsError: null,
      }),
    },
    amountsVisible, costReadFailed: false, domesticAvailable: true, domesticReason: null, domesticFileDate: '2026-12-13',
    domesticMonitor: { available: true, reason: null, fileDates: ['2026-12-13'], unknownAvailableProducts: 0,
      rows: rows.slice(0, 6).map(row => ({ itemId: row.itemId, iceCode: row.itemId, productName: row.productName,
        onHand: 0, available: 0, fileDates: ['2026-12-13'] })) },
    transitAvailable: true, transitError: null, transitTicketCount: 7, transitItemCount: 13, excludedWarehouseUnmappedRows: 0,
  };
  const alerts = [24000, -6480, -1200, 30000, 12000].map((delta, index) => ({
    id: String(index), iceCode: rows[index].itemId, nameCn: rows[index].productName, delta,
    previous: delta < 0 ? -delta : 0, current: delta > 0 ? delta : 0,
    isRead: true, reconciled: false, orders: null, createdAt: '2026-12-13T18:00:00+08:00',
  }));
  return (
    <IceV4WorkspaceShell previewPage={supply?.path ?? (view === 'inventory' ? '/dashboard/inventory' : view === 'shipment' ? '/dashboard/in-transit' : view === 'catalog' ? '/dashboard/catalog' : '/dashboard')} displayName={view === "procurement" ? "明新" : "本地预览"} roleName={view === "procurement" ? "采购负责人 · 虚构数据" : "虚构数据"} isAdmin={view !== "procurement"} initialSidebarCollapsed={false}
      readScope={null} menus={{ overview: true, inventory: true, catalog: true, shipment: view !== "procurement",
        procurement: true, domesticDispatch: view !== "procurement", operations: view !== "procurement", sync: view !== "procurement" }}>
      {supply ? <SupplyPreview view={supply.view} /> : view === 'inventory' ? (
        <div data-ledger="">
          <DomesticSnapshotHistory preview history={{ batches, selectionMissing: false,
            batch: batches.find(b => b.id === params.domesticBatch) ?? batches[0],
            compare: batches.find(b => b.id === (params.domesticCompare ?? '13')) ?? null }} />
        </div>
      ) : view === 'shipment' ? (
        amountsVisible ? <ShipmentPreview /> : <p>当前预览未显示货值。</p>
      ) : view === 'catalog' ? (
        <MemberCatalogView preview query={{ ...DEFAULT_CATALOG_URL_STATE, q, detail: params.detail ?? '' }}
          page={{ rows: items, page: 1, total: items.length }} />
      ) : view === 'calendar' ? (
        <div className="flex gap-2"><DateRangeFields from="" to="" /></div>
      ) : <BusinessOverviewPage data={data} domesticAlerts={<DomesticAlertList alerts={alerts} admin={false} />}
        warehouses={Promise.resolve(warehouses.map(([market, name, onHand], index) => ({
          market, name, onHand, warehouseId: String(index), pendingProductCount: 0, onHandUnknownRows: 0,
        })))} />}
      <p className="mt-2 text-[11px] text-muted-foreground">本地预览 · 虚构数据 · 业务操作需登录</p>
    </IceV4WorkspaceShell>
  );
}
