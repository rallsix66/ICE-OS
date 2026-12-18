'use client';

import { Dialog, DialogClose, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { displayFact, PageSearch } from '@/ui/ice-v4/data-surface';
import shellStyles from '@/ui/ice-v4/shell.module.css';
import { ProductPicker } from '@/ui/ice-v4/product-picker';
import { Popover } from '@base-ui/react/popover';
import { AlertTriangle, ChevronDown, ChevronRight, Flame, Upload, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { SingleDayPicker } from '@/components/ui/single-day-picker';
import { ChoiceField } from '@/components/ui/choice-field';
import { useEffect, useEffectEvent, useRef, useState, useTransition, type ReactNode } from 'react';
import type { DispatchArchivedPage } from './server/reads';
import { useRouter, useSearchParams } from 'next/navigation';
import { invalidateWorkspaceReadViews } from '@/ui/ice-v4/workspace-read-view';
import { deleteDispatch, loadDispatchArchivedPageAction, searchDispatchProducts, updateDispatch, updateDispatchRoute, updateDispatchRouteOption, updateOverseasMark } from './server/actions';
import { outboundImageExtensions, type OutboundFilter } from './server/orders';
import type { AttachmentKind, Difference, DispatchData, DispatchOrder, OrderLine, OverseasMark, Route, RouteOptionSetting } from './server/orders';
import styles from './dispatch-view.module.css';
import { AttachmentPreview } from './attachment-preview';
import { TextLabelPrint } from './text-label-print';

const tabs = { new: '下单', pending: '待安排', warehouse: '仓库处理中', archived: '历史订单', routes: '货代与路线' } as const;
type Tab = keyof typeof tabs;
const marks = [
  { kind: 'head_mark', note: 'head_mark_text', label: '头程箱唛' },
  { kind: 'overseas_mark', note: 'overseas_mark_text', label: '海外仓箱唛' },
  { kind: 'product_label', note: 'product_label_note', label: '产品标签' },
  { kind: 'extra_mark', note: 'extra_mark_note', label: '额外箱唛' },
] as const;
const fieldNames: Record<string, string> = {
  plan_date: '计划出库', urgency: '紧急程度', cargo: '货物类型', country: '国家', carrier: '揽收商',
  clearance: '报关方式', channel: '渠道', site: '入仓点', address: '入仓地址', overseas_warehouse: '海外仓',
  inbound_system: '入仓系统', boxes: '箱数', pack: '每箱件数', label: '贴标', note: '备注',
  line_no: '行序', product_item_id: '商品', warehouse_code: '国内仓', actual_override: '实发件数',
  plate_no: '车牌号', pallets: '板数', actual_ship_date: '实际出库日期',
  contract_no: '合同号', hold_status: '放行状态', hold_reason: '异常原因',
  logistics_no: '物流单号', purchase_inbound_no: '采购入库单号', delivery_slip: '送货单',
  outbound_reg_status: '出库状态', outbound_reg_no: '出库单号', outbound_doc: '出库图片',
  outbound_reg_at: '登记时间', outbound_reg_by: '登记人',
};
for (const mark of marks) {
  fieldNames[mark.kind] = mark.label + '附件';
  fieldNames[mark.note] = mark.label + '说明';
}

const outboundLabels = { all: '全部', pending: '未出库', done: '已出库' } as const;
const registrationSummaries = ['登记出库资料', '修改出库资料', '退回未出库', '更新出库登记图片'];
function OutboundBadge({ status = 'pending' }: { status?: 'pending' | 'done' }) {
  return <Badge className={styles.statusBadge} data-tone={status === 'done' ? 'positive' : 'pending'}>{outboundLabels[status]}</Badge>;
}

const endpoint = '/api/domestic-dispatch/attachments';
const text = (value: Difference['old'] | undefined): string => {
  if (value == null || value === '') return '未提供';
  if (Array.isArray(value)) return value.map((entry) => entry.name).join('、');
  return value === 'pending' || value === 'done' ? outboundLabels[value] : value === 'normal' ? '正常可发' : value === 'abnormal' ? '异常暂停' : String(value);
};

function Change({ diff }: { diff?: Difference }) {
  return diff ? <small className={styles.change}><del>{text(diff.old)}</del> → <strong>{text(diff.new)}</strong></small> : null;
}

function Field({ label, children, diff, required }: { label: string; children: ReactNode; diff?: Difference; required?: boolean }) {
  return <label className={styles.field}><span className={required ? "required-label" : undefined}>{label}</span>{children}<Change diff={diff} /></label>;
}

const routeFields = ['country', 'carrier', 'clearance', 'channel'] as const;
const enabledRoutes = (routes: Route[], values: string[]) =>
  routes.filter(route => route.enabled && routeFields.every((field, index) => route[field] === values[index]));

const markets: Record<string, string> = { PH: '菲律宾', TH: '泰国', VN: '越南', MY: '马来西亚', ID: '印度尼西亚', SG: '新加坡', KH: '柬埔寨' };
const marketName = (value: string) => markets[value.toUpperCase()] ?? value;

function warehouseOptions(country: string, inventory: DispatchData['overseasWarehouses'], routes: Route[]) {
  return [...new Set([
    ...inventory.filter(entry => marketName(entry.country) === marketName(country)).map(entry => entry.name),
    ...routes.filter(entry => marketName(entry.country) === marketName(country)).flatMap(entry => entry.overseas_warehouse ? [entry.overseas_warehouse] : []),
  ])].sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

function shipmentMeasure(lines: OrderLine[], field: 'carton_weight' | 'carton_volume') {
  if (!lines.length || lines.some(line => line[field] == null || line.boxes == null)) return '未提供';
  const total = lines.reduce((sum, line) => sum + (line[field] ?? 0) * (line.boxes ?? 0), 0);
  return total.toLocaleString('zh-CN', { maximumFractionDigits: 6 }) + (field === 'carton_weight' ? ' kg' : ' m³');
}
function RouteFields({ routes, order, onChange, diffs }: {
  routes: Route[]; order?: DispatchOrder; onChange: (route: Route | null, country: string) => void; diffs: Difference[];
}) {
  const [values, setValues] = useState<string[]>(() => routeFields.map((field) => order?.[field] ?? ''));
  const active = routes.filter((route) => route.enabled);
  const matches = enabledRoutes(routes, values);
  return <div className={styles.grid}>{routeFields.map((field, index) => {
    const options = [...new Set(active.filter((route) => routeFields.slice(0, index)
      .every((key, i) => route[key] === values[i])).map((route) => route[field]))];
    const current = values[index];
    if (current && !options.includes(current)) options.unshift(current);
    return <Field key={field} label={fieldNames[field]} required diff={diffs.find((diff) => diff.field === field && diff.target === 'order')}>
      <ChoiceField align="start" popupClassName={styles.fieldPopup} aria-label={fieldNames[field]} required value={current} onValueChange={(choice) => {
        const next = [...values.slice(0, index), choice, ...Array<string>(routeFields.length - index - 1).fill('')];
        for (let i = index + 1; i < routeFields.length; i++) {
          const matches = [...new Set(active.filter((route) => routeFields.slice(0, i)
            .every((key, j) => route[key] === next[j])).map((route) => route[routeFields[i]]))];
          if (matches.length === 1) next[i] = matches[0];
        }
        setValues(next);
        const candidates = enabledRoutes(routes, next);
        onChange(candidates.length === 1 ? candidates[0] : null, next[0]);
      }}>
        <option value="">请选择</option>
        {options.map((option) => <option key={option}>{option}</option>)}
      </ChoiceField>
    </Field>;
  })}{matches.length > 1 && <Field label="交仓地址" required><ChoiceField align="start" popupClassName={styles.fieldPopup} key={JSON.stringify(values)} aria-label="交仓地址" required
    defaultValue={matches.find(route => route.site === order?.site)?.id ?? ''}
    onValueChange={id => onChange(matches.find(route => route.id === id) ?? null, values[0])}>
    <option value="">请选择</option>
    {matches.map(route => <option key={route.id} value={route.id}>{route.address}</option>)}
  </ChoiceField></Field>}</div>;
}

async function findProducts(term: string) {
  const response = await searchDispatchProducts(term);
  if ('error' in response) return response;
  return { products: response.products.map((product) => ({
    ...product, itemId: product.product_item_id, iceCode: product.ice_code, nameCn: product.name,
  })) };
}

function Attachments({ order, kind, editable, onError, onRefresh }: {
  order: DispatchOrder; kind: AttachmentKind; editable: boolean; onError: (error: string) => void; onRefresh: () => void;
}) {
  const [busy, start] = useTransition();
  const imageOnly = kind === 'delivery_slip' || kind === 'outbound_doc';
  const files = order.attachments.filter((file) => file.kind === kind);

  async function change(url: string, init: RequestInit) {
    const response = await fetch(url, init);
    if (response.ok) {
      invalidateWorkspaceReadViews('/dashboard/domestic-dispatch');
      return true;
    }
    const result = await response.json() as { error?: string };
    onError(result.error ?? '附件操作失败。');
    return false;
  }

  function upload(incoming: File[]) {
    if (imageOnly && incoming.some(file => !outboundImageExtensions.test(file.name))) {
      onError('请选择 JPG、PNG、WebP 或 GIF 图片。');
      return;
    }
    start(async () => {
      let uploaded = false;
      for (const file of incoming) {
        const body = new FormData();
        body.set('order', order.id);
        body.set('kind', kind);
        body.set('file', file);
        if (!await change(endpoint, { method: 'POST', body })) break;
        uploaded = true;
      }
      if (uploaded) { toast.success('已上传附件'); onRefresh(); }
    });
  }

  return <div className={styles.attachments}>
    {files.length === 0 && <span className={styles.muted}>暂无附件</span>}
    {files.map((file) => {
      const url = endpoint + '?id=' + file.id;
      return <div className={styles.attachment} key={file.id}>
        <AttachmentPreview filename={file.file_name} url={url} downloadUrl={url + '&download=1'} />
        {editable && <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => start(async () => {
          if (await change(url, { method: 'DELETE' })) { toast.success('已移除附件'); onRefresh(); }
        })}>移除</Button>}
      </div>;
    })}
    {editable && <div className={styles.pasteZone} role="group" aria-label="附件粘贴区域" tabIndex={0}
      onPaste={event => {
        if (busy) return;
        const files = Array.from(event.clipboardData.files);
        if (!files.length) return;
        event.preventDefault();
        upload(files);
      }}>
      <span>{busy ? '处理中…' : imageOnly ? '粘贴图片' : '粘贴图片或 PDF'}</span>
      <label className={styles.upload}>
        <Upload size={14} strokeWidth={1.5} aria-hidden />选择文件
        <input type="file" multiple aria-label="选择文件"
          accept={imageOnly ? '.jpg,.jpeg,.png,.webp,.gif' : '.pdf,.jpg,.jpeg,.png,.webp,.gif'}
          disabled={busy} onChange={event => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = '';
            upload(files);
          }} />
      </label>
    </div>}
  </div>;
}

function HoldButton({ order, onSaved }: { order: DispatchOrder; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('海关查验');
  const [busy, start] = useTransition();
  const held = order.hold_status === 'abnormal';
  function save(hold_status: 'normal' | 'abnormal', hold_reason: string | null) {
    start(async () => {
      const result = await updateDispatch({ intent: 'toggle_hold', id: order.id, hold_status, hold_reason });
      if ('error' in result) { toast.error(result.error); return; }
      setOpen(false);
      onSaved();
      toast.success(held ? '已恢复正常可发并通知仓库' : '已标记异常暂停并通知仓库');
    });
  }
  return <>
    <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => held ? save('normal', null) : setOpen(true)}>
      {held ? '恢复正常可发' : '标记异常暂停'}
    </Button>
    {open && <Dialog open onOpenChange={setOpen}>
      <DialogContent data-ice-write="" className={styles.workspace}>
        <DialogTitle>标记异常暂停</DialogTitle>
        <form onSubmit={event => {
          event.preventDefault();
          const custom = new FormData(event.currentTarget).get('reason');
          save('abnormal', reason === '自定义' ? String(custom ?? '') : reason);
        }}>
          <Field label="异常原因">
            <ChoiceField aria-label="异常原因" value={reason} onValueChange={setReason}>
              <option>海关查验</option><option>资料待补</option><option>自定义</option>
            </ChoiceField>
          </Field>
          {reason === '自定义' && <Field label="原因简注"><Input name="reason" maxLength={1000} /></Field>}
          <Button type="submit" disabled={busy}>确认暂停</Button>
        </form>
      </DialogContent>
    </Dialog>}
  </>;
}

function OrderEditor({ order, routes, overseasWarehouses, overseasWarehouseMarks, domesticWarehouses, capabilities, onSaved, onAttachmentChange, preview }: {
  preview?: boolean;
  overseasWarehouseMarks: OverseasMark[];
  order?: DispatchOrder; routes: Route[]; overseasWarehouses: DispatchData['overseasWarehouses']; domesticWarehouses: DispatchData['domesticWarehouses']; capabilities: DispatchData['capabilities'];
  onSaved: (intent: string, ticketNo?: string) => void;
  onAttachmentChange?: () => void;
}) {
  const router = useRouter();
  const [route, setRoute] = useState<Route | null>(null);
  const [routeChanged, setRouteChanged] = useState(false);
  const [country, setCountry] = useState(order?.country ?? '');
  const [overseasWarehouse, setOverseasWarehouse] = useState(order?.overseas_warehouse ?? '');
  const warehouses = warehouseOptions(country, overseasWarehouses, routes);
  if (overseasWarehouse && !warehouses.includes(overseasWarehouse)) warehouses.push(overseasWarehouse);
  const [overseasMark, setOverseasMark] = useState(() => order?.overseas_mark_text?.trim()
    ? order.overseas_mark_text
    : overseasWarehouseMarks.find(mark => mark.country === marketName(country)
      && mark.overseas_warehouse === overseasWarehouse)?.mark_text ?? '');
  const [holdStatus, setHoldStatus] = useState(order?.hold_status ?? 'normal');
  function chooseWarehouse(nextCountry: string, name: string) {
    setOverseasWarehouse(name);
    if (country !== nextCountry || overseasWarehouse !== name || !overseasMark.trim()) {
      setOverseasMark(overseasWarehouseMarks.find(mark => mark.country === marketName(nextCountry)
        && mark.overseas_warehouse === name)?.mark_text ?? '');
    }
  }
  const [address, setAddress] = useState(order?.address ?? '');
  const [lines, setLines] = useState(order?.items ?? []);
  const [picker, setPicker] = useState(false);
  const [history, setHistory] = useState(false);
  const [error, setError] = useState('');
  const [busy, start] = useTransition();
  const stage = order?.stage;
  const { canManage, canWarehouseWork, canConfirmOutbound } = capabilities;
  const adminHistory = Boolean(capabilities.isAdmin) && stage === 'archived';
  const operator = adminHistory || (canManage && stage !== 'archived');
  const canRegister = Boolean(capabilities.canOutboundRegister) && (stage === 'warehouse' || stage === 'archived');
  const [registrationStatus, setRegistrationStatus] = useState(order?.outbound_reg_status ?? 'pending');
  const refreshAttachments = onAttachmentChange ?? (() => router.refresh());
  const [markEdits, setMarkEdits] = useState<Partial<Record<typeof marks[number]['note'], string>>>({});
  const warehouseName = domesticWarehouses.find(({ code }) => code === order?.warehouse_code)?.name;
  const targetWarehouses = domesticWarehouses.filter(({ isActive }) => isActive);
  const defaultWarehouse = targetWarehouses.find(({ code }) => code === 'xinlan') ?? targetWarehouses[0];
  const shipper = (canWarehouseWork || canConfirmOutbound) && stage === 'warehouse';
  const editShipping = shipper || adminHistory;
  const held = order?.hold_status === 'abnormal' || holdStatus === 'abnormal';
  const orderId = order?.id;
  const revisions = canWarehouseWork && order && stage === 'warehouse'
    ? order.revisions.filter(revision => revision.version > (order.warehouse_ack_version ?? 0)
      && !registrationSummaries.includes(revision.summary)).reverse() : [];
  const changed = revisions.length > 0;
  const diffs = revisions.flatMap((revision) => revision.diffs_json);
  const fieldDiff = (field: string, target = 'order') => {
    const matches = diffs.filter((diff) => diff.target === target && diff.field === field);
    const first = matches[0];
    return first ? { ...first, new: matches[matches.length - 1].new } : undefined;
  };
  const total = lines.reduce((sum, line) => sum + (line.boxes ?? 0) * (line.pack ?? 0), 0);

  function submit(value: { intent: string; [key: string]: unknown }) {
    if (preview) { setError('本地预览，未提交。'); return; }
    setError('');
    start(async () => {
      const result = await updateDispatch(value);
      if ('error' in result) setError(result.error);
      else onSaved(value.intent, result.ticketNo);
    });
  }

  function lineField(index: number, value: Partial<OrderLine>) {
    setLines((current) => current.map((item, i) => i === index ? { ...item, ...value } : item));
  }

  return <section className={styles.editor} aria-label={order?.ticket_no ?? '新建出货单'}>
    {order && changed && <div className={styles.notice}>
      <div><strong>运营已修改此票 · v{order.current_version}</strong>
        <ul>{revisions.map((revision) => <li key={revision.version}>v{revision.version} · {revision.summary} · {revision.actor}</li>)}</ul>
        {diffs.some((diff) => !lines.some((line) => line.id === diff.target) && diff.target !== 'order') && <span>商品明细有删减</span>}
      </div>
      <button type="button" disabled={busy} onClick={() => submit({ intent: 'ack', id: orderId })}>已知悉本次修改</button>
    </div>}
    {order && <div className={styles.heading}>
      <span className={styles.muted}>{tabs[order.stage]} · v{order.current_version}</span>
      <div className={styles.controls}>
        {order.revisions.length > 0 && <button type="button" onClick={() => setHistory(true)}>历史版本</button>}
        {operator && stage === 'warehouse' && <button type="button" disabled={busy}
          onClick={() => submit({ intent: 'return', id: orderId })}>退回待安排</button>}
      </div>
    </div>}
    <form onSubmit={(event) => {
      event.preventDefault();
      const f = new FormData(event.currentTarget);
      const intent = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') ?? (order ? 'save' : 'create');
      const outbound = {
        plate_no: f.get('plate_no'), pallets: f.get('pallets') ? Number(f.get('pallets')) : null,
        purchase_inbound_no: f.get('purchase_inbound_no'),
      };
      if (intent === 'register_toggle' || intent === 'outbound_register') {
        submit({ intent: 'outbound_register', id: orderId, outbound_reg_no: f.get('outbound_reg_no'),
          outbound_reg_status: intent === 'register_toggle'
            ? registrationStatus === 'done' ? 'pending' : 'done'
            : registrationStatus });
      } else if (shipper && (intent === 'archive' || !operator)) {
        submit({ intent, id: orderId, ...outbound,
          logistics_no: f.get('logistics_no'), items: lines.map(({ id, actual_override }) => ({ id, actual_override })),
        });
      } else if (operator) {
        if (routeChanged && !route) { setError('请选择完整的货代路线。'); return; }
        submit({
          intent: adminHistory ? 'admin_edit_archived' : intent, id: orderId, route_id: route?.id ?? null, address, plan_date: f.get('plan_date'),
          warehouse_code: f.get('warehouse_code') ?? undefined, urgency: f.get('urgency'), cargo: f.get('cargo'), overseas_warehouse: overseasWarehouse || null,
          ...(order ? {
            contract_no: f.get('contract_no'), logistics_no: f.get('logistics_no'),
            hold_status: holdStatus, hold_reason: f.get('hold_reason'),
          } : {}),
          ...Object.fromEntries(marks.map(({ note }) => [note, f.get(note)])),
          ...(editShipping ? outbound : {}),
          ...(adminHistory ? { actual_ship_date: f.get('actual_ship_date') || null,
            outbound_reg_no: f.get('outbound_reg_no'), outbound_reg_status: registrationStatus } : {}),
          items: lines.map((line, index) => ({ ...line, line_no: index + 1 })),
        });
      }
    }}>
      <section className={styles.card}>
        <h3>{order ? '路线与交仓安排' : '发货要求'}</h3>
        {operator ? <RouteFields routes={routes} order={order} diffs={diffs} onChange={(next, nextCountry) => {
          setRouteChanged(true); setRoute(next); setAddress(next?.address ?? '');
          setCountry(nextCountry);
          const options = warehouseOptions(nextCountry, overseasWarehouses, routes);
          chooseWarehouse(nextCountry, country === nextCountry && options.includes(overseasWarehouse) ? overseasWarehouse : next?.overseas_warehouse ?? (options.length === 1 ? options[0] : ''));
        }} /> : order && <div className={styles.grid}>{routeFields.map((field) =>
          <Field key={field} label={fieldNames[field]} diff={fieldDiff(field)}><strong>{displayFact(text(order[field]))}</strong></Field>)}</div>}
        <div className={styles.grid}>
          <Field label="目标国内仓" required={!order}>
            {order ? <strong>{warehouseName ?? '未提供'}</strong> : <ChoiceField
              name="warehouse_code" aria-label="目标国内仓" align="start" popupClassName={styles.fieldPopup} required={!order} defaultValue={defaultWarehouse?.code}
              options={targetWarehouses.map(({ code, name }) => ({ value: code, label: name }))}
            />}
          </Field>
          <Field label="计划出库" required={operator} diff={fieldDiff('plan_date')}><SingleDayPicker label="计划出库" name="plan_date" required readOnly={!operator} defaultValue={order?.plan_date} /></Field>
          <Field label="紧急程度" required={operator} diff={fieldDiff('urgency')}>
            <ChoiceField align="start" popupClassName={styles.fieldPopup} aria-label="紧急程度" name="urgency" defaultValue={order?.urgency ?? '正常'} disabled={!operator}>
              <option>正常</option><option>加急</option><option>可延后</option>
            </ChoiceField>
          </Field>
          <Field label="货物类型" required={operator} diff={fieldDiff('cargo')}><ChoiceField align="start" popupClassName={styles.fieldPopup} aria-label="货物类型" name="cargo" disabled={!operator} defaultValue={order?.cargo ?? '普货'}>
            <option>普货</option><option>敏货</option>
            {order?.cargo && !['普货', '敏货'].includes(order.cargo) && <option>{order.cargo}</option>}
          </ChoiceField></Field>
          {order && <Field label="入仓地址" diff={fieldDiff('address')}>
            {operator ? <input value={address} onChange={(event) => setAddress(event.target.value)} />
              : <strong>{displayFact(address || null)}</strong>}
          </Field>}
          {(order || country) && <Field label="海外仓" diff={fieldDiff('overseas_warehouse')}>
            {operator ? <ChoiceField align="start" popupClassName={styles.fieldPopup} aria-label="海外仓" value={overseasWarehouse} onValueChange={name => chooseWarehouse(country, name)} disabled={!warehouses.length}>
              <option value="">{warehouses.length ? '请选择' : '未配置'}</option>
              {warehouses.map(name => <option key={name}>{name}</option>)}
            </ChoiceField> : <strong>{displayFact(order?.overseas_warehouse ?? null)}</strong>}
          </Field>}
        </div>
      </section>

      {order && <section className={styles.card}>
        <div className={styles.grid}>
          <Field label="合同号" diff={fieldDiff('contract_no')}>
            {operator ? <Input name="contract_no" defaultValue={order.contract_no ?? ''} placeholder="正报填写，双清亦可回补" />
              : <strong>{displayFact(order.contract_no || null)}</strong>}
          </Field>
          <Field label="物流单号" diff={fieldDiff('logistics_no')}>
            {operator || shipper ? <Input name="logistics_no" defaultValue={order.logistics_no ?? ''} />
              : <strong>{displayFact(order.logistics_no || null)}</strong>}
          </Field>
          {(stage !== 'archived' || adminHistory) && <Field label="放行状态" diff={fieldDiff('hold_status')}>
            {operator ? <ChoiceField aria-label="放行状态" value={holdStatus} onValueChange={value => setHoldStatus(value === 'abnormal' ? 'abnormal' : 'normal')}>
              <option value="normal">正常可发</option><option value="abnormal">异常暂停</option>
            </ChoiceField> : <strong>{text(holdStatus)}</strong>}
          </Field>}
          {holdStatus === 'abnormal' && <Field label="异常原因" diff={fieldDiff('hold_reason')}>
            {operator ? <Input name="hold_reason" defaultValue={order.hold_reason ?? ''} />
              : <strong>{displayFact(order.hold_reason || null)}</strong>}
          </Field>}
        </div>
      </section>}

      {order && <section className={styles.card}><h3>箱唛与标签</h3><div className={styles.markGrid}>
        {marks.map(({ kind, note, label }) => <div key={kind} className={styles.mark}>
          <Field label={label} diff={fieldDiff(note)}>
            {operator && note === 'overseas_mark_text' ? <Textarea name={note} aria-label={label} value={overseasMark} onChange={event => setOverseasMark(event.target.value)} rows={2} />
              : operator ? <Textarea name={note} aria-label={label + '说明'} defaultValue={order[note] ?? ''} rows={2}
                onChange={(event) => setMarkEdits({ ...markEdits, [note]: event.target.value })} />
              : <span className={styles.markText}>{displayFact(order[note] || null)}</span>}
          </Field>
          <TextLabelPrint title={label} text={(operator
            ? note === 'overseas_mark_text' ? overseasMark : markEdits[note]
            : undefined) ?? order[note] ?? ''} />
          <Change diff={fieldDiff(kind)} />
          <Attachments order={order} kind={kind} editable={operator && !preview} onError={setError} onRefresh={refreshAttachments} />
        </div>)}
      </div></section>}

      <section className={styles.card}>
        <div className={styles.heading}><h3>商品明细</h3>{operator && <button type="button" onClick={() => setPicker(true)}>＋ 搜索并选择商品</button>}</div>
        {lines.length ? <div className={styles.tableWrap}><table className={styles.table} aria-label="发货商品明细">
          <thead><tr><th><span className={operator ? "required-label" : undefined}>商品</span></th>
            <th><span className={operator ? "required-label" : undefined}>箱数</span></th>
            <th><span className={operator ? "required-label" : undefined}>每箱件数</span></th><th>下单件数</th>
            {stage && stage !== 'pending' && <><th>实发件数</th><th>差异</th></>}
            <th>总重</th><th>总方数</th><th>备注</th>{operator && <th>操作</th>}</tr></thead>
          <tbody>{lines.map((line, index) => {
            const plan = line.pack === null || line.boxes === null ? null : line.pack * line.boxes;
            const actual = line.actual_override ?? plan;
            return <tr key={line.id} data-pending={diffs.some(diff => diff.target === line.id)}>
              <td data-label="商品"><strong>{line.name}</strong><small className={styles.muted}>{line.ice_code}</small><Change diff={fieldDiff('product_item_id', line.id)} /></td>
              {(['boxes', 'pack'] as const).map((key) => <td data-label={fieldNames[key]} key={key}>
                {operator ? <input aria-label={fieldNames[key]} type="number" inputMode="numeric" min="1" step="1" required
                  value={line[key] ?? ''} onChange={(e) => lineField(index, { [key]: e.target.value ? e.target.valueAsNumber : null })} />
                  : displayFact(line[key])}
                <Change diff={fieldDiff(key, line.id)} />
              </td>)}
              <td data-label="下单件数">{displayFact(plan)}</td>
              {stage && stage !== 'pending' && <><td data-label="实发件数">{editShipping ?
                <input type="number" inputMode="numeric" aria-label="实发件数" min="0" step="1" placeholder={String(plan ?? '')}
                  value={line.actual_override ?? ''} onChange={(e) => lineField(index, { actual_override: e.target.value ? e.target.valueAsNumber : null })} />
                : displayFact(actual)}</td><td data-label="差异">{actual === null || plan === null ? displayFact(null)
                  : <span data-delta={Math.sign(actual - plan)}>{actual - plan}</span>}</td></>}
              <td data-label="总重">{shipmentMeasure([line], 'carton_weight')}</td>
              <td data-label="总方数">{shipmentMeasure([line], 'carton_volume')}</td>
              <td data-label="备注">
                {operator ? <input aria-label="备注" value={line.note}
                  onChange={e => lineField(index, { note: e.target.value })} /> : displayFact(line.note || null)}
                <Change diff={fieldDiff('note', line.id)} />
              </td>
              {operator && <td data-label="操作"><button type="button" onClick={() => setLines(lines.filter((candidate) => candidate.id !== line.id))}>移除</button></td>}
            </tr>;
          })}</tbody>
        </table></div> : <p className={styles.muted}>暂无商品</p>}
      </section>

      {order && stage !== 'pending' && <section className={styles.card}><h3>出库信息</h3>
        <div className={styles.grid}>
          {(['plate_no', 'pallets', 'purchase_inbound_no', 'actual_ship_date'] as const).map((key) =>
            <Field key={key} label={fieldNames[key]}>
              {key === 'actual_ship_date' ? (
                adminHistory ? <SingleDayPicker label="实际出库日期" name={key} defaultValue={order[key] ?? undefined} />
                  : <strong>{order[key] ?? '未提供'}</strong>
              ) : <input type={key === 'pallets' ? 'number' : 'text'}
                name={key} min={key === 'pallets' ? 0 : undefined} defaultValue={order[key] ?? ''} readOnly={!editShipping} />}
            </Field>)}
        </div>
        <h4>送货单</h4><Attachments order={order} kind="delivery_slip" editable={editShipping && !preview} onError={setError} onRefresh={refreshAttachments} />
      </section>}

      {order && stage !== 'pending' && <section className={styles.card}>
        <div className={styles.heading}><h3>出库登记（出库专员）</h3>
          <OutboundBadge status={order.outbound_reg_status} /></div>
        <div className={styles.grid}>
          <Field label="出库单号">{canRegister || adminHistory
            ? <Input name="outbound_reg_no" defaultValue={order.outbound_reg_no ?? ''} />
            : <strong>{displayFact(order.outbound_reg_no || null)}</strong>}</Field>
          {adminHistory && <Field label="出库状态">
            <ChoiceField aria-label="出库状态" value={registrationStatus}
              onValueChange={value => setRegistrationStatus(value === 'done' ? 'done' : 'pending')}>
              <option value="pending">未出库</option><option value="done">已出库</option>
            </ChoiceField>
          </Field>}
        </div>
        <h4>出库图片</h4>
        <Attachments order={order} kind="outbound_doc" editable={canRegister && !preview}
          onError={setError} onRefresh={refreshAttachments} />
        {canRegister && !adminHistory && <div className={styles.controls}>
          <Button type="submit" value="outbound_register" variant="outline" formNoValidate disabled={busy}>保存出库单号</Button>
          <Button type="submit" value="register_toggle" formNoValidate disabled={busy}>
            {registrationStatus === 'done' ? '改回未出库' : '标记已出库'}
          </Button>
        </div>}
      </section>}

      <div className={styles.footer} data-sticky={operator || shipper}>
        {error && !history && <p role="alert" className={styles.error}>{error}</p>}
        <strong>下单 {lines.length} 款 · {lines.some(line => line.boxes == null) ? '箱数待填' : lines.reduce((sum, line) => sum + (line.boxes ?? 0), 0) + ' 箱'} · {lines.some((line) => !line.pack || !line.boxes) ? '件数待填' : total + ' 件'} · 总重 {shipmentMeasure(lines, 'carton_weight')} · 总方数 {shipmentMeasure(lines, 'carton_volume')}</strong>
        <div className={styles.controls}>
          {(operator || shipper) && <button disabled={busy || !lines.length || (!order && !defaultWarehouse)} type="submit" value={order ? 'save' : 'create'} className={stage === 'warehouse' ? undefined : styles.primary}>
            {order ? '保存' : '提交订单'}</button>}
          {operator && stage === 'pending' && <button disabled={busy || !lines.length} type="submit" value="send" className={styles.primary}>{warehouseName ? `确认并下发${warehouseName}` : '确认并下发国内仓'}</button>}
          {shipper && canConfirmOutbound &&
            <button disabled={busy || held} type="submit" value="archive" aria-label="确认出库并同步至物流在途" className={styles.primary}>确认出库并同步在途</button>}
          {shipper && canConfirmOutbound && held && <span>异常暂停，恢复正常可发后才能出库</span>}
          {order?.synced_shipment_id && canManage && <a href={'/dashboard/in-transit?q=' + encodeURIComponent(order.ticket_no)}>查看物流在途</a>}
        </div>
      </div>
    </form>
    {picker && <Dialog open onOpenChange={setPicker}>
      <ProductPicker search={findProducts} existing={lines.map(line => line.product_item_id)} selected={[]}
        onClose={() => setPicker(false)} onConfirm={(products) => {
          setLines(current => [...current, ...products.map(({ product_item_id, ice_code, name, pack, carton_weight, carton_volume }) => ({
            product_item_id, ice_code, name, pack, carton_weight, carton_volume, id: crypto.randomUUID(), line_no: 0, boxes: 1,
            actual_override: null, label: '', note: '',
          }))]);
          setPicker(false);
        }} />
    </Dialog>}
    {history && order && <Sheet open modal={false} disablePointerDismissal={false} onOpenChange={setHistory}>
      <SheetContent data-ice-drawer="" className="overflow-y-auto p-3">
      <SheetTitle>历史版本</SheetTitle>
      <div className={styles.results}>{order.revisions.map((revision) => <section key={revision.version} className={styles.mark}>
        <strong>v{revision.version} · {revision.summary}</strong> <span className={styles.muted}>{revision.actor}</span>
        {revision.diffs_json.filter(diff => !['site', 'inbound_system'].includes(diff.field)).map((diff) => <div key={diff.target + diff.field}>{fieldNames[diff.field] ?? diff.field} <Change diff={diff} /></div>)}
        {operator && stage === 'warehouse' && revision.version !== order.current_version &&
          <button disabled={busy} type="button" onClick={() => submit({ intent: 'restore', id: orderId, version: revision.version })}>
            回档至 v{revision.version}
          </button>}
      </section>)}</div>
      {error && <p role="alert" className={styles.error}>{error}</p>}
    </SheetContent></Sheet> }
  </section>;
}

function RouteOption({ label, name, initial, options, settings }: {
  label: string; name: RouteOptionSetting['field']; initial: string; options: string[];
  settings: RouteOptionSetting[];
}) {
  const [value, setValue] = useState(initial);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<{ mode: 'add' | 'remove'; name: string } | null>(null);
  const [error, setError] = useState('');
  const [busy, start] = useTransition();
  const choices = new Map(options.map(option => [option, true]));
  for (const setting of settings) if (setting.field === name) choices.set(setting.value, setting.enabled);

  return <div className={styles.routeOption}>
    <span className="required-label">{label}</span>
    <input type="hidden" name={name} value={value} />
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger aria-label={label} className={styles.optionTrigger}>{value || '请选择'}<ChevronDown size={14} /></Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner align="start" sideOffset={4} className={styles.optionPosition}>
          <Popover.Popup className={styles.optionPopup} aria-label={label + '选项'}>
            {[...choices].filter(([, enabled]) => enabled).map(([option]) =>
              <div className={styles.optionRow} key={option}>
                <button type="button" aria-pressed={value === option} onClick={() => { setValue(option); setOpen(false); }}>{option}</button>
                <button type="button" aria-label={'删除' + label + ' ' + option}
                  onClick={() => { setOpen(false); setError(''); setEditing({ mode: 'remove', name: option }); }}><X size={14} /></button>
              </div>)}
            <button type="button" className={styles.optionAdd}
              onClick={() => { setOpen(false); setError(''); setEditing({ mode: 'add', name: '' }); }}>＋ 添加{label}</button>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
    {editing && <Dialog open onOpenChange={next => { if (!next && !busy) setEditing(null); }}>
      <DialogContent className={styles.workspace + ' ' + styles.dialog} showCloseButton={false}>
        <DialogTitle>{editing.mode === 'add' ? '添加' + label : '删除' + label + '选项？'}</DialogTitle>
        {editing.mode === 'add'
          ? <Field label={label} required><input autoFocus value={editing.name} onChange={e => setEditing({ ...editing, name: e.target.value })} /></Field>
          : <p>「{editing.name}」将从下拉选项移除，已有路线和发货单保留。</p>}
        {error && <p role="alert" className={styles.error}>{error}</p>}
        <div className={styles.controls}>
          <button type="button" onClick={() => setEditing(null)} disabled={busy}>取消</button>
          <button type="button" className={styles.primary} disabled={busy || !editing.name.trim()} onClick={() => {
            const option = editing.name.trim();
            const enabled = editing.mode === 'add';
            start(async () => {
              const result = await updateDispatchRouteOption({ field: name, value: option, enabled });
              if (result.error) { setError(result.error); return; }
              if (enabled) setValue(option);
              else if (value === option) setValue('');
              setEditing(null);
            });
          }}>{editing.mode === 'add' ? '添加' : '确认删除'}</button>
        </div>
      </DialogContent>
    </Dialog>}
  </div>;
}

function OverseasMarkDirectory({ routes, overseasWarehouses, configured, preview }: {
  routes: Route[]; overseasWarehouses: DispatchData['overseasWarehouses']; configured: OverseasMark[]; preview: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [busy, start] = useTransition();
  const countries = [...new Set([...routes.map(route => marketName(route.country)), ...overseasWarehouses.map(entry => marketName(entry.country)),
    ...configured.map(mark => mark.country)])].sort();
  const rows = countries.flatMap(country => [...new Set([
    ...warehouseOptions(country, overseasWarehouses, routes),
    ...configured.filter(mark => mark.country === country).map(mark => mark.overseas_warehouse),
  ])].map(warehouse => ({ country, warehouse,
    text: configured.find(mark => mark.country === country && mark.overseas_warehouse === warehouse)?.mark_text ?? '',
  })));
  return <section className={styles.card}>
    <div className={styles.heading}>
      <h2>海外仓固定箱唛 <small className={styles.muted}>{configured.filter(mark => mark.mark_text).length} 仓已配置</small></h2>
      <Button type="button" size="sm" variant="outline" aria-expanded={open}
        onClick={() => setOpen(current => !current)}>{open ? '收起' : '展开设置'}</Button>
    </div>
    {open && (rows.length ? <div className={styles.tableWrap}><table className={styles.table}>
      <thead><tr><th>国家</th><th>海外仓</th><th>固定箱唛文字</th><th>操作</th></tr></thead>
      <tbody>{rows.map(({ country, warehouse, text }) => {
        const formId = `mark-${country}-${warehouse}`;
        return <tr key={formId}>
          <td data-label="国家">{country}</td><td data-label="海外仓">{warehouse}</td>
          <td data-label="固定箱唛文字">
            <form id={formId} onSubmit={event => {
              event.preventDefault();
              const mark_text = new FormData(event.currentTarget).get('mark_text');
              start(async () => {
                const result = await updateOverseasMark({ country, overseas_warehouse: warehouse, mark_text });
                if (result.error) { toast.error(result.error); return; }
                invalidateWorkspaceReadViews('/dashboard/domestic-dispatch');
                toast.success('已保存固定箱唛');
              });
            }}>
              <Textarea name="mark_text" aria-label={`${warehouse}固定箱唛文字`} defaultValue={text} rows={2} maxLength={1000} />
            </form>
          </td>
          <td data-label="操作"><Button type="submit" form={formId} variant="outline" size="sm" disabled={busy || preview}>保存</Button></td>
        </tr>;
      })}</tbody>
    </table></div> : <p className={styles.muted}>暂无海外仓</p>)}
  </section>;
}

function RouteDirectory({ routes, overseasWarehouses, routeOptions = [], term, onClear }: Pick<DispatchData, 'routes' | 'overseasWarehouses' | 'routeOptions'> & { term: string; onClear: () => void }) {
  const visibleRoutes = routes.filter(entry => !term || [...routeFields, 'address' as const, 'overseas_warehouse' as const].some(field => entry[field]?.toLowerCase().includes(term)));
  const [editing, setEditing] = useState<Route | 'new' | null>(null);
  const [error, setError] = useState('');
  const [busy, start] = useTransition();
  const [copying, setCopying] = useState(false);
  const route = editing === 'new' ? undefined : editing;

  function openRoute(entry: Route | 'new', copy = false) {
    setEditing(entry);
    setCopying(copy);
    setError('');
  }
  return <section className={styles.card}>
    <div className={styles.heading}><h2>货代与路线</h2><button className={styles.primary} onClick={() => openRoute('new')}>新增路线</button></div>
    {visibleRoutes.length ? <div className={styles.tableWrap}><table className={styles.table}>
      <thead><tr>{[...routeFields, 'address'].map((field) => <th key={field}>{fieldNames[field]}</th>)}<th>状态</th><th>操作</th></tr></thead>
      <tbody>{visibleRoutes.map((entry) => <tr key={entry.id}>
        {[...routeFields, 'address' as const].map((field) => <td data-label={fieldNames[field]} key={field} className={field === 'address' ? styles.routeAddress : undefined}>{entry[field]}</td>)}
        <td data-label="状态">{entry.enabled ? '已启用' : '已停用'}</td>
        <td data-label="操作"><button onClick={() => openRoute(entry)}>编辑路线</button> <button type="button" onClick={() => openRoute(entry, true)}>复制</button></td>
      </tr>)}</tbody>
    </table></div> : <p className={styles.muted}>{term ? <>暂无匹配路线 <button type="button" onClick={onClear}>清空筛选</button></> : '暂无路线'}</p>}
    {editing && <Dialog open onOpenChange={open => { if (!open && !busy) setEditing(null); }}>
      <DialogContent data-ice-write="" className={`${styles.workspace} ${styles.dialog} ${styles.routeDialog}`} showCloseButton={false}>
      <div className={styles.heading}><DialogTitle>{copying ? '复制路线' : route ? '编辑路线' : '新增路线'}</DialogTitle><button onClick={() => setEditing(null)}>关闭</button></div>
      <form onSubmit={(event) => {
        event.preventDefault();
        const f = new FormData(event.currentTarget);
        start(async () => {
          const result = await updateDispatchRoute({
            ...Object.fromEntries(f), id: copying ? undefined : route?.id,
            site: route && f.get('address') === route.address ? route.site : f.get('address'),
            overseas_warehouse: route?.country === f.get('country') ? route?.overseas_warehouse ?? null : null,
            inbound_system: copying ? null : route?.inbound_system ?? null,
            enabled: f.has('enabled'), mark_rule_json: { text: f.get('mark') },
          });
          if (result.error) setError(result.error);
          else {
            invalidateWorkspaceReadViews('/dashboard/domestic-dispatch');
            setEditing(null);
            toast.success('已保存路线');
          }
        });
      }}>
        <div className={styles.grid}>
          <RouteOption label="国家" name="country" initial={route?.country ?? ''} settings={routeOptions}
            options={[...routes.map(entry => entry.country), ...overseasWarehouses.map(entry => marketName(entry.country))]} />
          <RouteOption label="揽收商" name="carrier" initial={route?.carrier ?? ''} settings={routeOptions} options={routes.map(entry => entry.carrier)} />
          <Field label="报关方式" required><ChoiceField align="start" popupClassName={styles.fieldPopup} aria-label="报关方式" name="clearance" defaultValue={route?.clearance}><option>双清</option><option>正报</option></ChoiceField></Field>
          <RouteOption label="渠道" name="channel" initial={route?.channel ?? ''} settings={routeOptions} options={routes.map(entry => entry.channel)} />
          </div>
        <Field label="入仓地址" required><Textarea name="address" required rows={4} defaultValue={route?.address ?? ''} /></Field>
        <Field label="默认头程箱唛"><textarea name="mark" defaultValue={route?.mark_rule_json.text ?? ''} /></Field>
        <div className={styles.routeFooter}><label className={styles.controls}><input type="checkbox" name="enabled" defaultChecked={route?.enabled ?? true} />启用路线</label>
        <button className={styles.primary} disabled={busy}>保存路线</button></div>
        {error && <p role="alert" className={styles.error}>{error}</p>}
      </form>
    </DialogContent></Dialog>}
  </section>;
}

export function DispatchView({ data, preview = false, initialHistory = null, initialHistoryQuery = '' }: {
  data: DispatchData & { archivedCount?: number };
  preview?: boolean;
  initialHistory?: DispatchArchivedPage | null;
  initialHistoryQuery?: string;
}) {
  const { canManage } = data.capabilities;
  const params = useSearchParams();
  const availableTabs = (Object.keys(tabs) as Tab[]).filter((key) => canManage || key === 'pending' || key === 'warehouse' || key === 'archived');
  const tab = availableTabs.find((key) => key === params.get('tab')) ?? (canManage ? 'new' : 'warehouse');
  const selected = params.get('order');
  const [draft, setDraft] = useState(0);
  const [filter, setFilter] = useState('all');
  const [outboundStatus, setOutboundStatus] = useState<OutboundFilter>('all');
  const [deleteTarget, setDeleteTarget] = useState<DispatchOrder | null>(null);
  const [deleteError, setDeleteError] = useState('');
  const [deleting, startDelete] = useTransition();
  const marksConfig = data.overseasWarehouseMarks ?? [];
  const [query, setQuery] = useState(initialHistoryQuery);
  const [historyOverride, setHistoryOverride] = useState<DispatchArchivedPage | null>(null);
  const [historyLoadedQuery, setHistoryLoadedQuery] = useState<string | null>(() => initialHistory ? initialHistoryQuery.trim() : null);
  const [historyStale, setHistoryStale] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [historyPending, startHistory] = useTransition();
  const historySeq = useRef(0);
  const history = historyOverride ?? initialHistory;
  const historyQuery = params.get('q') ?? '';
  const historyPage = history ? Math.floor(history.offset / history.limit) + 1 : 1;
  const archived = tab === 'archived' && !preview;
  const orders = archived ? history?.orders ?? [] : data.orders.filter((order) => order.stage === tab);
  const order = orders.find((order) => order.id === selected)
    ?? (archived && history?.targetOrder?.id === selected ? history?.targetOrder : null);
  const editorKey = order && JSON.stringify([
    order.id, order.stage, order.plan_date, order.urgency, order.cargo,
    ...routeFields.map((field) => order[field]), order.address, order.overseas_warehouse, order.contract_no, order.hold_status, order.hold_reason,
    ...marks.map(({ note }) => order[note]), order.items,
    order.plate_no, order.pallets, order.purchase_inbound_no, order.logistics_no, order.actual_ship_date, order.outbound_reg_no, order.outbound_reg_status,
  ]);
  const term = query.trim().toLowerCase();
  const searched = archived ? orders : orders.filter((order) => [order.ticket_no, order.country, order.logistics_no, order.contract_no, order.carrier,
    ...order.items.flatMap((item) => [item.name, item.ice_code])].some((field) =>
    field?.toLowerCase().includes(term)));

  const filters = tab === 'warehouse' ? [['all', '全部'], ['normal', '正常可发'], ['abnormal', '异常暂停'], ['urgent', '加急']]
    : tab === 'pending' ? [['all', '全部'], ['urgent', '加急']] : [];
  const matchesFilter = (ticket: DispatchOrder, value: string) => value === 'all'
    || (value === 'urgent' ? ticket.urgency === '加急' : (ticket.hold_status ?? 'normal') === value);
  const visible = filters.length ? searched.filter(ticket => matchesFilter(ticket, filter)) : searched;

  function show(nextTab: Tab, id?: string, q?: string, page?: number) {
    const url = new URL(window.location.href);
    url.searchParams.set('tab', nextTab);
    if (id) url.searchParams.set('order', id);
    else url.searchParams.delete('order');
    if (nextTab !== 'archived' || q === '') url.searchParams.delete('q');
    else if (q !== undefined) url.searchParams.set('q', q);
    if (nextTab !== 'archived' || page === 1) url.searchParams.delete('page');
    else if (page !== undefined) url.searchParams.set('page', String(page));
    window.history.replaceState(null, '', url);
  }

  function loadHistory(q: string, page: number, orderId?: string, status = outboundStatus) {
    const seq = ++historySeq.current;
    setHistoryError('');
    setOutboundStatus(status);
    show('archived', orderId, q, page);
    startHistory(async () => {
      try {
        const result = await loadDispatchArchivedPageAction({ q, page, limit: 50, orderId, outboundStatus: status });
        if (seq !== historySeq.current) return;
        if ('error' in result) { setHistoryError(result.error ?? '历史发货单读取失败。'); return; }
        setHistoryOverride(result.data);
        setHistoryLoadedQuery(q);
        setHistoryStale(false);
      } catch {
        if (seq !== historySeq.current) return;
        setHistoryError('历史发货单读取失败。');
      }
    });
  }

  const searchHistory = useEffectEvent((q: string) => loadHistory(q, 1));
  useEffect(() => {
    const q = query.trim();
    if (!archived || historyPending || historyError || q === historyQuery) return;
    const timer = window.setTimeout(() => searchHistory(q), q ? 300 : 0);
    return () => window.clearTimeout(timer);
  }, [archived, historyPending, historyError, historyQuery, query]);

  function changeQuery(value: string) {
    setQuery(value);
    setHistoryError('');
    if (!value && archived && !historyPending && !historyQuery && historyPage > 1) loadHistory('', 1);
  }

  function saved(intent: string, ticketNo?: string) {
    if (['archive', 'admin_edit_archived', 'delete'].includes(intent)) {
      invalidateWorkspaceReadViews('/dashboard/domestic-dispatch', '/dashboard/in-transit', '/dashboard/inventory', '/dashboard');
    } else {
      invalidateWorkspaceReadViews('/dashboard/domestic-dispatch');
    }
    const messages: Record<string, string> = {
      create: `已提交发货单 ${ticketNo ?? ''}`, send: '已下发仓库',
      archive: '已确认出库并同步至物流在途', ack: '已确认知悉',
      delete: '已删除订单', outbound_register: '已保存出库登记',
      return: '已退回待安排', restore: '已回档并通知仓库',
    };
    toast.success(messages[intent] ?? '已保存');
    if (intent === 'create') setDraft(current => current + 1);
    if (intent === 'archive') setHistoryStale(true);
    if (['send', 'archive', 'return', 'delete'].includes(intent)) show(tab);
    if (archived && intent !== 'delete') loadHistory(historyQuery, historyPage, selected ?? undefined);
  }

  function removeOrder(target: DispatchOrder) {
    setDeleteError('');
    startDelete(async () => {
      try {
        const result = await deleteDispatch(target.id);
        if ('error' in result) { setDeleteError(result.error ?? '删除失败'); return; }
        setDeleteTarget(null);
        if (archived) {
          const base = historyOverride ?? initialHistory;
          if (base && (base.orders.some(item => item.id === target.id) || base.targetOrder?.id === target.id)) {
            const remaining = base.orders.filter(item => item.id !== target.id);
            const wasDone = target.outbound_reg_status === 'done';
            setHistoryOverride({
              ...base,
              total: Math.max(0, base.total - 1),
              pendingOutboundCount: Math.max(0, base.pendingOutboundCount - (wasDone ? 0 : 1)),
              doneOutboundCount: Math.max(0, base.doneOutboundCount - (wasDone ? 1 : 0)),
              orders: remaining,
              targetOrder: base.targetOrder?.id === target.id ? null : base.targetOrder,
            });
            if (remaining.length === 0 && historyPage > 1) {
              loadHistory(historyQuery, historyPage - 1);
            }
          }
        }
        saved('delete');
      } catch {
        setDeleteError('删除失败，请刷新后重试。');
      }
    });
  }

  return <div data-ledger="" className={styles.workspace}>

    <div className={shellStyles.pageTools}>
      <nav data-segments="" aria-label="国内发货页签" className={styles.tabs}>
        {availableTabs.map((key) =>
          <button key={key} type="button" aria-current={key === tab ? 'page' : undefined} onClick={() => {
            setFilter('all');
            if (key === 'archived' && !preview && key !== tab) {
              const q = query.trim();
              if (!history || historyLoadedQuery !== q || historyStale) {
                loadHistory(q, 1);
              } else {
                setHistoryError('');
                show('archived', undefined, q, historyPage);
              }
            } else {
              setHistoryError('');
              show(key);
            }
          }}>{tabs[key]} {key !== 'new' && key !== 'routes' && <small>{key === 'archived'
            ? (history && !historyQuery && outboundStatus === 'all' ? history.total : data.archivedCount ?? data.orders.filter((order) => order.stage === key).length)
            : data.orders.filter((order) => order.stage === key).length}</small>}</button>)}
      </nav>
      {tab !== 'new' && <PageSearch
        label={tab === 'routes' ? '搜索货代与路线' : archived ? '搜索历史发货单' : '筛选发货单'}
        placeholder={tab === 'routes' ? '国家、揽收商、渠道或地址' : '票号、合同号、物流单号、国家、揽收商或商品'}
        value={query} onChange={changeQuery} pending={archived && historyPending}
        onSearch={() => { if (archived && !historyPending) loadHistory(query.trim(), 1); }} />}
    </div>
    {!archived && historyError && <p className={styles.empty} role="alert">{historyError}</p>}
    {tab === 'routes' ? <>
      <OverseasMarkDirectory routes={data.routes} overseasWarehouses={data.overseasWarehouses} configured={marksConfig} preview={preview} />
      <RouteDirectory term={term} onClear={() => changeQuery('')} routes={data.routes} overseasWarehouses={data.overseasWarehouses} routeOptions={data.routeOptions} /></> :
      tab === 'new' ? <OrderEditor key={draft} preview={preview} routes={data.routes} overseasWarehouses={data.overseasWarehouses} overseasWarehouseMarks={marksConfig} domesticWarehouses={data.domesticWarehouses} capabilities={data.capabilities} onSaved={saved} /> :
      <div className={styles.queue}>
        {archived && <nav data-segments="" aria-label="出库状态">
          {(['all', 'pending', 'done'] as const).map(status => {
            const pending = history?.pendingOutboundCount ?? 0;
            const done = history?.doneOutboundCount ?? 0;
            return <button key={status} type="button" disabled={historyPending}
              aria-current={outboundStatus === status ? 'page' : undefined}
              onClick={() => loadHistory(historyQuery, 1, undefined, status)}>
              {outboundLabels[status]} <small>{status === 'all' ? pending + done : status === 'pending' ? pending : done}</small>
            </button>;
          })}
        </nav>}
        {filters.length > 0 && <nav data-segments="" aria-label="发货单状态">
          {filters.map(([value, label]) => <button key={value} type="button" aria-current={filter === value ? 'page' : undefined}
            onClick={() => setFilter(value)}>{label} <small>{searched.filter(ticket => matchesFilter(ticket, value)).length}</small></button>)}
        </nav>}
        {visible.length > 0 && <div className={styles.tableWrap}><table className={styles.table} aria-label={tabs[tab]}>
          <thead><tr><th>{tab === 'archived' ? '出库状态' : tab === 'warehouse' ? '放行状态' : '标记'}</th>
            <th>票号</th><th>国家</th><th>合同号</th><th>物流单号</th><th>揽收商</th>
            <th>箱数</th><th>总重</th><th>总方数</th><th>{tab === 'archived' ? '实际出库' : '计划出库'}</th><th>操作</th>
          </tr></thead>
          <tbody>{visible.map(ticket => {
            const held = ticket.hold_status === 'abnormal';
            const urgent = ticket.urgency === '加急';
            const updated = tab === 'warehouse' && ticket.revisions.find(revision =>
              revision.version > (ticket.warehouse_ack_version ?? 0) && !registrationSummaries.includes(revision.summary));
            return <tr key={ticket.id} data-hold={tab === 'warehouse' && held} data-urgent={urgent}>
              {tab === 'archived' && <td data-label="出库状态"><OutboundBadge status={ticket.outbound_reg_status} /></td>}
              {tab !== 'archived' && <td data-label={tab === 'warehouse' ? '放行状态' : '标记'}>
                <div className={styles.statusMarks}>
                  {tab === 'warehouse' && <Badge className={styles.statusBadge} data-tone={held ? 'pending' : 'positive'}>
                    {held && <AlertTriangle aria-hidden />}{held ? '异常暂停' : '正常可发'}
                  </Badge>}
                  {held && tab === 'warehouse' && ticket.hold_reason && <small>{ticket.hold_reason}</small>}
                  {urgent && <Badge className={styles.statusBadge} data-tone="danger"><Flame aria-hidden />加急</Badge>}
                </div>
              </td>}
              <td data-label="票号"><strong>{ticket.ticket_no}</strong>
                {updated && <Badge className={styles.statusBadge} data-tone="pending">运营改单 v{updated.version}</Badge>}
              </td>
              <td data-label="国家">{ticket.country}</td>
              <td data-label="合同号">{displayFact(ticket.contract_no || null)}</td>
              <td data-label="物流单号">{displayFact(ticket.logistics_no || null)}</td>
              <td data-label="揽收商">{displayFact(ticket.carrier || null)}</td>
              <td data-label="箱数">{displayFact(!ticket.items.length || ticket.items.some(item => item.boxes == null)
                ? null : ticket.items.reduce((sum, item) => sum + (item.boxes ?? 0), 0))}</td>
              <td data-label="总重">{shipmentMeasure(ticket.items, 'carton_weight')}</td>
              <td data-label="总方数">{shipmentMeasure(ticket.items, 'carton_volume')}</td>
              <td data-label={tab === 'archived' ? '实际出库' : '计划出库'}>{displayFact(tab === 'archived' ? ticket.actual_ship_date : ticket.plan_date)}</td>
              <td data-label="操作"><div className={styles.statusMarks}>
                <Button type="button" size="sm" variant="outline" aria-haspopup="dialog" onClick={() => show(tab, ticket.id)}>详情<ChevronRight size={14} /></Button>
              </div></td>
            </tr>;
          })}</tbody>
        </table></div>}
        <Dialog open={Boolean(order) && deleteTarget === null} onOpenChange={open => { if (!open && !deleting) show(tab); }}>
          {order && <DialogContent data-ledger="" data-wide={true} className={styles.detailDialog} showCloseButton={false}>
            <header className={styles.detailHeader}>
              <DialogTitle>发货单详情 · {order.ticket_no}</DialogTitle>
              {!preview && canManage && tab === 'warehouse' && <HoldButton order={order}
                onSaved={() => invalidateWorkspaceReadViews('/dashboard/domestic-dispatch')} />}
              {!preview && data.capabilities.isAdmin && <Button type="button" variant="destructive"
                onClick={() => { setDeleteError(''); setDeleteTarget(order); }}>删除订单</Button>}
              <DialogClose type="button">关闭</DialogClose>
            </header>
            <div className={styles.workspace}>
              <OrderEditor key={editorKey} order={order} preview={preview} routes={data.routes} overseasWarehouses={data.overseasWarehouses} overseasWarehouseMarks={marksConfig} domesticWarehouses={data.domesticWarehouses} capabilities={data.capabilities} onSaved={saved}
                onAttachmentChange={archived ? () => loadHistory(historyQuery, historyPage, order.id) : undefined} />
            </div>
          </DialogContent>}
        </Dialog>
        <Dialog open={deleteTarget !== null} onOpenChange={open => { if (!open && !deleting) setDeleteTarget(null); }}>
          {deleteTarget && <DialogContent>
            <DialogTitle>删除订单 {deleteTarget.ticket_no}</DialogTitle>
            <p>{deleteTarget.synced_shipment_id ? '关联的物流在途测试记录将一并清理。' : '订单及其附件将被删除。'}</p>
            {deleteError && <p role="alert" className={styles.error}>{deleteError}</p>}
            <div className={styles.controls}>
              <Button type="button" variant="outline" disabled={deleting} onClick={() => setDeleteTarget(null)}>取消</Button>
              <Button type="button" variant="destructive" disabled={deleting} onClick={() => removeOrder(deleteTarget)}>
                {deleting ? '删除中…' : '确认删除'}
              </Button>
            </div>
          </DialogContent>}
        </Dialog>
        {archived && historyError && <p className={styles.empty} role="alert">{historyError}</p>}
        {archived && historyPending && <p className={styles.empty} role="status">读取中</p>}
        {archived && history && history.total > history.limit && <nav aria-label="历史发货单分页">
          <button type="button" disabled={historyPending || historyPage === 1} onClick={() => loadHistory(historyQuery, historyPage - 1)}>上一页</button>
          <span>第 {historyPage} 页，共 {history.total} 单</span>
          <button type="button" disabled={historyPending || history.offset + history.limit >= history.total}
            onClick={() => loadHistory(historyQuery, historyPage + 1)}>下一页</button>
        </nav>}
        {!visible.length && (!archived || (!historyPending && !historyError)) && <p className={styles.empty}>{(archived ? historyQuery : query) ? <>无匹配发货单 <button type="button" onClick={() => changeQuery('')}>清空筛选</button></> : '此页签暂无发货单'}</p>}
      </div>}
  </div>;
}
