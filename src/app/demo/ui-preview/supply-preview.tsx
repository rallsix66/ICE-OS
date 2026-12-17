import { DispatchView } from '@/features/domestic-dispatch/dispatch-view';
import { ProcurementView } from '@/features/procurement/procurement-view';
import { IntegrationPanel } from '@/features/integrations/components/integration-panel';
import { SyncStatusTable } from '@/features/inventory/components/member-sync-view';
import { AccountManager } from '@/features/access/components/account-manager';
import { OperationRecord } from '@/features/operations/components/operations-view';
import operations from '@/features/operations/components/operations.module.css';

export const previewPaths = [
  { view: 'domesticDispatch', path: '/dashboard/domestic-dispatch' },
  { view: 'procurement', path: '/dashboard/procurement' },
  { view: 'operations', path: '/dashboard/operations' },
  { view: 'sync', path: '/dashboard/sync' },
  { view: 'integrations', path: '/dashboard/integrations' },
  { view: 'permissions', path: '/dashboard/permissions' },
] as const;

const products = ['海茴香焕肤水 200ml', '烟酰胺亮肤精华 30ml', '积雪草修护霜 50g', '玻尿酸补水面膜'].map((name, index) => ({
  name, code: ['WM0094', 'WM0043', 'WM0035', 'WM0075'][index],
}));

export function SupplyPreview({ view }: { view: typeof previewPaths[number]['view'] }) {
  switch (view) {
    case 'domesticDispatch':
      return <DispatchView preview data={{ warehouse: 'xinlan', isAdmin: false, capabilities: { canManage: false, canWarehouseWork: true, canConfirmOutbound: false },
        domesticWarehouses: [{ code: 'xinlan', name: '广州昕兰仓', isActive: true }], overseasWarehouses: [], routes: [], orders: [{
        id: 'sample', ticket_no: 'XL-20261214-003', stage: 'warehouse', warehouse_code: 'xinlan', country: '泰国', carrier: '联运',
        clearance: '双清', channel: '海运', site: '曼谷', overseas_warehouse: '龙仔厝仓', inbound_system: 'BigSeller',
        address: '广州集运中心 3 号库', plan_date: '2026-12-14', urgency: '加急', cargo: '普货',
        head_mark_text: 'TH-003', overseas_mark_text: '曼谷仓', product_label_note: '中文标签朝外', extra_mark_note: null,
        plate_no: '', pallets: null, purchase_inbound_no: '', logistics_no: '', actual_ship_date: null,
        current_version: 2, warehouse_ack_version: 1, synced_shipment_id: null, attachments: [],
        items: products.slice(0, 2).map(({ name, code }, index) => ({
          name, id: code, ice_code: code, line_no: index + 1, product_item_id: code, boxes: index ? 5 : 12,
          pack: 100, label: '单品标', note: '', actual_override: null, carton_weight: 12.5, carton_volume: 0.07,
        })),
        revisions: [{ version: 2, summary: '调整箱数', actor: '运营', created_at: '2026-12-14T10:08:00+08:00',
          diffs_json: [{ target: 'WM0094', field: 'boxes', old: 10, new: 12 }] }],
      }] }} />;
    case 'procurement':
      return <ProcurementView previewProducts={products.map(({name, code}) => ({
        itemId: code, iceCode: code, nameCn: name, specification: null, barcode: null,
      }))} data={{ role: 'admin', capabilities: { canCreate: true, canFillDate: true, canInvoice: true, canViewPrice: true }, buyers: [{id: '1', name: '明新'}, {id: '2', name: '大胡'}], orders: products.map(({ name, code }, index) => ({
        id: code, orderNo: 'CG-1214-00' + (index + 1), batchNo: index ? 'B-12' : null, createdDate: '2026-12-12',
        assigneeName: index ? '明新' : '大胡', nameCn: name, iceCode: code, specification: null, barcode: null,
        qty: 12000, receivedQty: index ? 3000 : 0, factoryName: '日化一厂', remark: null,
        expectedDate: [null, '2026-12-13', '2026-12-16', '2026-12-25'][index],
        deadline: index === 1 ? 'overdue' : index === 2 ? 'due_soon' : null,
        status: index ? 'producing' : 'wait_buyer', invoiceStatus: 'pending',
      })) }} />;
    case 'integrations':
      return <IntegrationPanel protocol="rest" origin="https://iceos.example.com" access={null} />;
    case 'sync':
      return <SyncStatusTable rows={['海外库存','国内库存快照','物流在途','商品库更新','成本价格与图片'].map((title,index) => ({
        title, date: index ? '2026-12-14 10:08' : '', status: index ? { label: '已读取', tone: 'neutral' } : { label: '待核', tone: 'amber' },
      }))} />;
    case 'permissions':
      return <div inert><AccountManager roles={[]} warehouses={[]} domesticWarehouses={[]} filters={{ q: '', role: '' }}
        total={2} accounts={['仓库主管','采购员'].map((roleName,index) => ({
          profileId: String(index), displayName: '示例成员 ' + (index + 1), email: null, phone: null,
          domesticWarehouseCode: null, isActive: true, isSystemAdmin: false, roleId: String(index), roleName,
          canViewInventory: true, canViewAmount: false, canSuggestInventoryMapping: false,
          canViewShipmentValue: false, markets: ['TH'], logisticsMarkets: [], warehouseCount: 1,
        }))} /></div>;
    case 'operations':
      return <section className={operations.panel} data-ledger="">
        {products.map(({ name, code }) => <OperationRecord key={code} record={{
          id: code, at: '2026-12-14T10:08:00+08:00', category: 'inventory', action: 'inventory_confirm',
          actorId: null, actorName: '示例运营', objectKind: '商品', objectTitle: name, objectRef: code, itemId: null,
          ticketId: null, batchId: null, iceCode: code, externalSku: 'TH-' + code, ticketNo: null, market: 'TH',
          detail: { applied: 1, items: [{ iceCode: code, nameCn: name, version: 1, unit: '件',
            warehouseName: '龙仔厝仓', externalSku: 'TH-' + code }] },
        }} />)}
      </section>;
  }
}
