'use client';

import { Dialog, DialogClose, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { displayFact, PageSearch } from '@/ui/ice-v4/data-surface';
import shellStyles from '@/ui/ice-v4/shell.module.css';
import { ProductPicker } from '@/ui/ice-v4/product-picker';
import { Popover } from '@base-ui/react/popover';
import { ChevronDown, ChevronRight, Upload, X } from 'lucide-react';
import { SingleDayPicker } from '@/components/ui/single-day-picker';
import { ChoiceField } from '@/components/ui/choice-field';
import { useEffect, useEffectEvent, useState, useTransition, type ReactNode } from 'react';
import type { DispatchArchivedPage } from './server/reads';
import { useRouter, useSearchParams } from 'next/navigation';
import { invalidateWorkspaceReadViews } from '@/ui/ice-v4/workspace-read-view';
import { loadDispatchArchivedPageAction, searchDispatchProducts, updateDispatch, updateDispatchRoute, updateDispatchRouteOption } from './server/actions';
import type { AttachmentKind, Difference, DispatchData, DispatchOrder, OrderLine, Route, RouteOptionSetting } from './server/orders';
import styles from './dispatch-view.module.css';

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
  logistics_no: '物流单号', purchase_inbound_no: '采购入库单号',
};
for (const mark of marks) {
  fieldNames[mark.kind] = mark.label + '附件';
  fieldNames[mark.note] = mark.label + '说明';
}

const endpoint = '/api/domestic-dispatch/attachments';
const text = (value: Difference['old'] | undefined): string => {
  if (value == null || value === '') return '未提供';
  if (Array.isArray(value)) return value.map((entry) => entry.name).join('、');
  return String(value);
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
    start(async () => {
      for (const file of incoming) {
        const body = new FormData();
        body.set('order', order.id);
        body.set('kind', kind);
        body.set('file', file);
        if (!await change(endpoint, { method: 'POST', body })) break;
      }
      onRefresh();
    });
  }

  return <div className={styles.attachments}>
    {files.length === 0 && <span className={styles.muted}>暂无附件</span>}
    {files.map((file) => {
      const url = endpoint + '?id=' + file.id;
      return <div className={styles.attachment} key={file.id}>
        <span title={file.file_name}>{file.file_name}</span>
        <a href={url + '&download=1'}>下载</a>
        <a href={url} target="_blank" rel="noreferrer">打开打印</a>
        {editable && <button type="button" disabled={busy} onClick={() => start(async () => {
          if (await change(url, { method: 'DELETE' })) onRefresh();
        })}>移除</button>}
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
      <span>{busy ? '处理中…' : kind === 'delivery_slip' ? '粘贴送货单图片' : '粘贴图片或 PDF'}</span>
      <label className={styles.upload}>
        <Upload size={14} strokeWidth={1.5} aria-hidden />选择文件
        <input type="file" multiple aria-label="选择文件"
          accept={kind === 'delivery_slip' ? '.jpg,.jpeg,.png,.webp,.gif' : '.pdf,.jpg,.jpeg,.png,.webp,.gif'}
          disabled={busy} onChange={event => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = '';
            upload(files);
          }} />
      </label>
    </div>}
  </div>;
}

function OrderEditor({ order, routes, overseasWarehouses, domesticWarehouses, capabilities, onSaved, preview }: {
  preview?: boolean;
  order?: DispatchOrder; routes: Route[]; overseasWarehouses: DispatchData['overseasWarehouses']; domesticWarehouses: DispatchData['domesticWarehouses']; capabilities: DispatchData['capabilities'];
  onSaved: (intent: string, id: string) => void;
}) {
  const router = useRouter();
  const [route, setRoute] = useState<Route | null>(null);
  const [routeChanged, setRouteChanged] = useState(false);
  const [country, setCountry] = useState(order?.country ?? '');
  const [overseasWarehouse, setOverseasWarehouse] = useState(order?.overseas_warehouse ?? '');
  const warehouses = warehouseOptions(country, overseasWarehouses, routes);
  if (overseasWarehouse && !warehouses.includes(overseasWarehouse)) warehouses.push(overseasWarehouse);
  const [address, setAddress] = useState(order?.address ?? '');
  const [lines, setLines] = useState(order?.items ?? []);
  const [picker, setPicker] = useState(false);
  const [history, setHistory] = useState(false);
  const [error, setError] = useState('');
  const [busy, start] = useTransition();
  const stage = order?.stage;
  const { canManage, canWarehouseWork, canConfirmOutbound } = capabilities;
  const operator = canManage && stage !== 'archived';
  const warehouseName = domesticWarehouses.find(({ code }) => code === order?.warehouse_code)?.name;
  const targetWarehouses = domesticWarehouses.filter(({ isActive }) => isActive);
  const defaultWarehouse = targetWarehouses.find(({ code }) => code === 'xinlan') ?? targetWarehouses[0];
  const shipper = (canWarehouseWork || canConfirmOutbound) && stage === 'warehouse';
  const editWaybill = canConfirmOutbound && stage === 'archived' && Boolean(order?.synced_shipment_id);
  const orderId = order?.id;
  const changed = canWarehouseWork && order && stage === 'warehouse' && order.current_version !== order.warehouse_ack_version;
  const revisions = changed ? order.revisions.filter((revision) => revision.version > (order.warehouse_ack_version ?? 0)).reverse() : [];
  const diffs = revisions.flatMap((revision) => revision.diffs_json);
  const fieldDiff = (field: string, target = 'order') => {
    const matches = diffs.filter((diff) => diff.target === target && diff.field === field);
    const first = matches[0];
    return first ? { ...first, new: matches[matches.length - 1].new } : undefined;
  };
  const total = lines.reduce((sum, line) => sum + (line.boxes ?? 0) * (line.pack ?? 0), 0);

  function submit(value: unknown) {
    if (preview) { setError('本地预览，未提交。'); return; }
    setError('');
    start(async () => {
      const result = await updateDispatch(value);
      if (result.error) setError(result.error);
      if (result.id && value && typeof value === 'object' && 'intent' in value) onSaved(String(value.intent), result.id);
    });
  }

  function lineField(index: number, value: Partial<OrderLine>) {
    setLines((current) => current.map((item, i) => i === index ? { ...item, ...value } : item));
  }

  return <section className={styles.editor} aria-label={order?.ticket_no ?? '新建出货单'}>
    {changed && <div className={styles.notice}>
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
      if (editWaybill && intent === 'waybill') {
        submit({ intent, id: orderId, logistics_no: f.get('logistics_no') });
      } else if (shipper && (intent === 'warehouse' || intent === 'archive')) {
        submit({ intent, id: orderId, plate_no: f.get('plate_no'), pallets: f.get('pallets') ? Number(f.get('pallets')) : null,
          purchase_inbound_no: f.get('purchase_inbound_no'),
          logistics_no: f.get('logistics_no'), items: lines.map(({ id, actual_override }) => ({ id, actual_override })),
        });
      } else if (operator) {
        if (routeChanged && !route) { setError('请选择完整的货代路线。'); return; }
        submit({
          intent, id: orderId, route_id: route?.id ?? null, address, plan_date: f.get('plan_date'),
          warehouse_code: f.get('warehouse_code') ?? undefined, urgency: f.get('urgency'), cargo: f.get('cargo'), overseas_warehouse: overseasWarehouse || null,
          ...Object.fromEntries(marks.map(({ note }) => [note, f.get(note) ?? null])),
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
          setOverseasWarehouse(current => (country === nextCountry && options.includes(current) ? current : next?.overseas_warehouse ?? (options.length === 1 ? options[0] : '')));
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
            {operator ? <ChoiceField align="start" popupClassName={styles.fieldPopup} aria-label="海外仓" value={overseasWarehouse} onValueChange={setOverseasWarehouse} disabled={!warehouses.length}>
              <option value="">{warehouses.length ? '请选择' : '未配置'}</option>
              {warehouses.map(name => <option key={name}>{name}</option>)}
            </ChoiceField> : <strong>{displayFact(order?.overseas_warehouse ?? null)}</strong>}
          </Field>}
        </div>
      </section>

      {order && <section className={styles.card}><h3>箱唛与标签</h3><div className={styles.markGrid}>
        {marks.map(({ kind, note, label }) => <div key={kind} className={styles.mark}>
          <Field label={label} diff={fieldDiff(note)}>
            {operator ? <textarea name={note} aria-label={label + '说明'} defaultValue={order[note] ?? ''} rows={2} />
              : <span>{displayFact(order[note] || null)}</span>}
          </Field>
          <Change diff={fieldDiff(kind)} />
          <Attachments order={order} kind={kind} editable={operator} onError={setError} onRefresh={() => router.refresh()} />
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
              {stage && stage !== 'pending' && <><td data-label="实发件数">{shipper ?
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
          {(['plate_no', 'pallets', 'purchase_inbound_no', 'logistics_no', 'actual_ship_date'] as const).map((key) =>
            <Field key={key} label={fieldNames[key]}>
              {key === 'actual_ship_date' ? (
                <strong>{order[key] ?? '确认出库时记录'}</strong>
              ) : <input type={key === 'pallets' ? 'number' : 'text'}
                name={key} min={key === 'pallets' ? 0 : undefined} defaultValue={order[key] ?? ''} readOnly={!shipper && !(editWaybill && key === 'logistics_no')} />}
            </Field>)}
        </div>
        <h4>送货单</h4><Attachments order={order} kind="delivery_slip" editable={shipper && !preview} onError={setError} onRefresh={() => router.refresh()} />
      </section>}

      <div className={styles.footer} data-sticky={operator || shipper}>
        {error && !history && <p role="alert" className={styles.error}>{error}</p>}
        <strong>下单 {lines.length} 款 · {lines.some(line => line.boxes == null) ? '箱数待填' : lines.reduce((sum, line) => sum + (line.boxes ?? 0), 0) + ' 箱'} · {lines.some((line) => !line.pack || !line.boxes) ? '件数待填' : total + ' 件'} · 总重 {shipmentMeasure(lines, 'carton_weight')} · 总方数 {shipmentMeasure(lines, 'carton_volume')}</strong>
        <div className={styles.controls}>
          {operator && <button disabled={busy || !lines.length || (!order && !defaultWarehouse)} type="submit" value={order ? 'save' : 'create'} className={stage === 'warehouse' ? undefined : styles.primary}>
            {order ? '保存订单资料' : '提交订单'}</button>}
          {operator && stage === 'pending' && <button disabled={busy || !lines.length} type="submit" value="send" className={styles.primary}>{warehouseName ? `确认并下发${warehouseName}` : '确认并下发国内仓'}</button>}
          {shipper && <button disabled={busy} type="submit" value="warehouse">保存出库资料</button>}
          {editWaybill && <button disabled={busy} type="submit" value="waybill">保存物流单号</button>}
          {shipper && canConfirmOutbound &&
            <button disabled={busy} type="submit" value="archive" aria-label="确认出库并同步至物流在途" className={styles.primary}>确认出库并同步在途</button>}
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
        {[...routeFields, 'address' as const].map((field) => <td data-label={fieldNames[field]} key={field}>{entry[field]}</td>)}
        <td data-label="状态">{entry.enabled ? '已启用' : '已停用'}</td>
        <td data-label="操作"><button onClick={() => openRoute(entry)}>编辑路线</button> <button type="button" onClick={() => openRoute(entry, true)}>复制</button></td>
      </tr>)}</tbody>
    </table></div> : <p className={styles.muted}>{term ? <>暂无匹配路线 <button type="button" onClick={onClear}>清空筛选</button></> : '暂无路线'}</p>}
    {editing && <Dialog open onOpenChange={open => { if (!open && !busy) setEditing(null); }}>
      <DialogContent data-ice-write="" className={`${styles.workspace} ${styles.dialog}`} showCloseButton={false}>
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
          }
        });
      }}>
        <div className={styles.grid}>
          <RouteOption label="国家" name="country" initial={route?.country ?? ''} settings={routeOptions}
            options={[...routes.map(entry => entry.country), ...overseasWarehouses.map(entry => marketName(entry.country))]} />
          <RouteOption label="揽收商" name="carrier" initial={route?.carrier ?? ''} settings={routeOptions} options={routes.map(entry => entry.carrier)} />
          <Field label="报关方式" required><ChoiceField align="start" popupClassName={styles.fieldPopup} aria-label="报关方式" name="clearance" defaultValue={route?.clearance}><option>双清</option><option>正报</option></ChoiceField></Field>
          <RouteOption label="渠道" name="channel" initial={route?.channel ?? ''} settings={routeOptions} options={routes.map(entry => entry.channel)} />
          <Field label="入仓地址" required><input name="address" required defaultValue={route?.address ?? ''} /></Field>
        </div>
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
  const availableTabs = (Object.keys(tabs) as Tab[]).filter((key) => canManage || key === 'warehouse' || key === 'archived');
  const tab = availableTabs.find((key) => key === params.get('tab')) ?? availableTabs[0];
  const selected = params.get('order');
  const [query, setQuery] = useState(initialHistoryQuery);
  const [historyOverride, setHistoryOverride] = useState<DispatchArchivedPage | null>(null);
  const [historyError, setHistoryError] = useState('');
  const [historyPending, startHistory] = useTransition();
  const history = historyOverride ?? initialHistory;
  const historyQuery = params.get('q') ?? '';
  const historyPage = history ? Math.floor(history.offset / history.limit) + 1 : 1;
  const archived = tab === 'archived' && !preview;
  const orders = archived ? history?.orders ?? [] : data.orders.filter((order) => order.stage === tab);
  const order = orders.find((order) => order.id === selected)
    ?? (archived && history?.targetOrder?.id === selected ? history?.targetOrder : null);
  const editorKey = order && JSON.stringify([
    order.id, order.stage, order.plan_date, order.urgency, order.cargo,
    ...routeFields.map((field) => order[field]), order.address,
    ...marks.map(({ note }) => order[note]), order.items,
    order.plate_no, order.pallets, order.purchase_inbound_no, order.logistics_no, order.actual_ship_date,
  ]);
  const term = query.trim().toLowerCase();
  const visible = archived ? orders : orders.filter((order) => [order.ticket_no, order.country, order.logistics_no,
    ...order.items.flatMap((item) => [item.name, item.ice_code])].some((field) =>
    field?.toLowerCase().includes(term)));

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

  function loadHistory(q: string, page: number, orderId?: string) {
    setHistoryError('');
    startHistory(async () => {
      try {
        const result = await loadDispatchArchivedPageAction({ q, page, limit: 50, orderId });
        if ('error' in result) { setHistoryError(result.error ?? '历史发货单读取失败。'); return; }
        setHistoryOverride(result.data);
        show('archived', orderId, q, page);
      } catch {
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

  function saved(intent: string, id: string) {
    if (intent === 'archive' || intent === 'waybill') {
      invalidateWorkspaceReadViews('/dashboard/domestic-dispatch', '/dashboard/in-transit', '/dashboard/inventory', '/dashboard');
    } else {
      invalidateWorkspaceReadViews('/dashboard/domestic-dispatch');
    }
    const nextTab = intent === 'create' || intent === 'return' ? 'pending'
      : intent === 'send' ? 'warehouse' : intent === 'archive' ? 'archived' : tab;
    if (nextTab === 'archived' && (intent === 'archive' || intent === 'waybill')) {
      loadHistory(historyQuery, historyPage, id);
    } else if (nextTab !== tab || id !== selected) show(nextTab, id);
  }

  return <div data-ledger="" className={styles.workspace}>

    <div className={shellStyles.pageTools}>
      <nav data-segments="" aria-label="国内发货页签" className={styles.tabs}>
        {availableTabs.map((key) =>
          <button key={key} type="button" aria-current={key === tab ? 'page' : undefined} disabled={historyPending} onClick={() => {
            if (key === 'archived' && !preview && key !== tab) {
              loadHistory(query.trim(), 1);
            } else {
              setHistoryError('');
              show(key);
            }
          }}>{tabs[key]} {key !== 'new' && key !== 'routes' && <small>{key === 'archived'
            ? data.archivedCount ?? data.orders.filter((order) => order.stage === key).length
            : data.orders.filter((order) => order.stage === key).length}</small>}</button>)}
      </nav>
      {tab !== 'new' && <PageSearch
        label={tab === 'routes' ? '搜索货代与路线' : archived ? '搜索历史发货单' : '筛选发货单'}
        placeholder={tab === 'routes' ? '国家、揽收商、渠道或地址' : '票号、国家、商品或物流单号'}
        value={query} onChange={changeQuery} pending={archived && historyPending}
        onSearch={() => { if (archived && !historyPending) loadHistory(query.trim(), 1); }} />}
    </div>
    {!archived && historyError && <p className={styles.empty} role="alert">{historyError}</p>}
    {tab === 'routes' ? <RouteDirectory term={term} onClear={() => changeQuery('')} routes={data.routes} overseasWarehouses={data.overseasWarehouses} routeOptions={data.routeOptions} /> :
      tab === 'new' ? <OrderEditor key="new" routes={data.routes} overseasWarehouses={data.overseasWarehouses} domesticWarehouses={data.domesticWarehouses} capabilities={data.capabilities} onSaved={saved} /> :
      <div className={styles.queue}>
        {visible.length > 0 && <div className={styles.columns} aria-hidden="true">
          <span>票号</span><span>国家</span><span>商品明细</span><span>总重 / 总方数</span>
          <span>{tab === 'archived' ? '实际出库' : '计划出库'}</span><span>操作</span>
        </div>}
        {visible.map(ticket =>
          <div key={ticket.id}><div className={styles.ticket}>
            <strong>{ticket.ticket_no}</strong>
            <span>{ticket.country}</span>
            <span className={styles.goods}>{ticket.items.map(item =>
              <span key={item.id}><code>{item.ice_code ?? '未提供'}</code> {item.name}</span>)}</span>
            <span>{shipmentMeasure(ticket.items, 'carton_weight')}<br />{shipmentMeasure(ticket.items, 'carton_volume')}</span>
            <span>{tab === 'archived' ? ticket.actual_ship_date ?? '未提供' : ticket.plan_date}</span>
            <button type="button" aria-haspopup="dialog" onClick={() => show(tab, ticket.id)} className={styles.expand}>详情<ChevronRight size={14} strokeWidth={1.5} /></button>
          </div>
          <details className={styles.ticketPreview}>
            <summary><ChevronRight size={14} aria-hidden /> 商品明细 <small>{ticket.items.length} 款</small></summary>
            <dl className={styles.previewFacts}>{(['carrier', 'clearance', 'channel', 'cargo', 'address'] as const).map(key =>
              <div key={key}><dt>{fieldNames[key]}</dt><dd>{displayFact(ticket[key])}</dd></div>)}</dl>
            <div className={styles.tableWrap}><table className={styles.table}>
              <thead><tr><th>商品</th><th>箱数</th><th>每箱件数</th><th>总重</th><th>总方数</th><th>备注</th></tr></thead>
              <tbody>{ticket.items.map(item => <tr key={item.id}>
                <td><strong>{item.name}</strong><small className={styles.muted}>{item.ice_code}</small></td><td>{displayFact(item.boxes)}</td><td>{displayFact(item.pack)}</td>
                <td>{shipmentMeasure([item], 'carton_weight')}</td><td>{shipmentMeasure([item], 'carton_volume')}</td>
                <td>{displayFact(item.note || null)}</td>
              </tr>)}</tbody>
            </table></div>
          </details></div>
        )}
        {order && <Dialog open onOpenChange={open => { if (!open) show(tab); }}>
          <DialogContent data-ledger="" data-wide={tab === 'pending' || tab === 'warehouse'} className={styles.detailDialog} showCloseButton={false}>
            <header className={styles.detailHeader}>
              <DialogTitle>发货单详情 · {order.ticket_no}</DialogTitle>
              <DialogClose type="button">关闭</DialogClose>
            </header>
            <div className={styles.workspace}>
              <OrderEditor key={editorKey} order={order} preview={preview} routes={data.routes} overseasWarehouses={data.overseasWarehouses} domesticWarehouses={data.domesticWarehouses} capabilities={data.capabilities} onSaved={saved} />
            </div>
          </DialogContent>
        </Dialog>}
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
