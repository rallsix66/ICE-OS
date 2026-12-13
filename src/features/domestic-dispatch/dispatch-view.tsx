'use client';

import { useState, useTransition, type ReactNode } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { invalidateWorkspaceReadViews } from '@/ui/ice-v4/workspace-read-view';
import { PageHeading } from '@/ui/ice-v4/data-surface';
import { searchDispatchProducts, updateDispatch, updateDispatchRoute } from './server/actions';
import type { AttachmentKind, Difference, DispatchData, DispatchOrder, OrderLine, Product, Route } from './server/orders';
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
  return diff ? <small className={styles.change}>{text(diff.old)} → {text(diff.new)}</small> : null;
}

function Field({ label, children, diff }: { label: string; children: ReactNode; diff?: Difference }) {
  return <label className={styles.field}><span>{label}</span>{children}<Change diff={diff} /></label>;
}

const routeFields = ['country', 'carrier', 'clearance', 'channel', 'site'] as const;
function RouteFields({ routes, order, onChange, diffs }: {
  routes: Route[]; order?: DispatchOrder; onChange: (route: Route | null) => void; diffs: Difference[];
}) {
  const [values, setValues] = useState<string[]>(() => routeFields.map((field) => order?.[field] ?? ''));
  const active = routes.filter((route) => route.enabled);
  return <div className={styles.grid}>{routeFields.map((field, index) => {
    const options = [...new Set(active.filter((route) => routeFields.slice(0, index)
      .every((key, i) => route[key] === values[i])).map((route) => route[field]))];
    const current = values[index];
    if (current && !options.includes(current)) options.unshift(current);
    return <Field key={field} label={fieldNames[field]} diff={diffs.find((diff) => diff.field === field && diff.target === 'order')}>
      <select aria-label={fieldNames[field]} required value={current} onChange={(event) => {
        const next = [...values.slice(0, index), event.target.value, ...Array<string>(4 - index).fill('')];
        for (let i = index + 1; i < routeFields.length; i++) {
          const matches = [...new Set(active.filter((route) => routeFields.slice(0, i)
            .every((key, j) => route[key] === next[j])).map((route) => route[routeFields[i]]))];
          if (matches.length === 1) next[i] = matches[0];
        }
        setValues(next);
        onChange(active.find((route) => routeFields.every((key, i) => route[key] === next[i])) ?? null);
      }}>
        <option value="">请选择</option>
        {options.map((option) => <option key={option}>{option}</option>)}
      </select>
    </Field>;
  })}</div>;
}

function ProductPicker({ onSelect, onClose }: { onSelect: (products: Product[]) => void; onClose: () => void }) {
  const [products, setProducts] = useState<Product[]>([]);
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState<Record<string, Product>>({});
  const [status, setStatus] = useState('输入货号、品名、条码或规格');
  const [busy, start] = useTransition();
  return <dialog open className={styles.dialog} aria-label="搜索商品">
    <div className={styles.heading}><h2>搜索商品</h2><button type="button" onClick={onClose}>关闭</button></div>
    <form className={styles.controls} onSubmit={(event) => {
      event.preventDefault();
      start(async () => {
        const result = await searchDispatchProducts(query);
        if ('error' in result) { setStatus(result.error); return; }
        setProducts(result.products);
        setStatus('无匹配商品');
      });
    }}>
      <input aria-label="商品搜索词" placeholder="货号、品名、69 条码、规格" value={query} onChange={(e) => setQuery(e.target.value)} />
      <button type="submit" disabled={busy}>搜索</button>
    </form>
    <div className={styles.results}>
      {busy ? <p>读取中…</p> : products.length ? products.map((product) =>
        <label className={styles.product} key={product.product_item_id}>
          <input type="checkbox" checked={Boolean(chosen[product.product_item_id])} onChange={(event) => {
            const next = { ...chosen };
            if (event.target.checked) next[product.product_item_id] = product;
            else delete next[product.product_item_id];
            setChosen(next);
          }} />
          <span><strong>{product.name}</strong><small>{[product.ice_code, product.barcode, product.specification].filter(Boolean).join(' · ')}</small></span>
          <span>{product.pack === null ? '箱规未提供' : product.pack + ' 件/箱'}</span>
        </label>) : <p>{status}</p>}
    </div>
    <button type="button" className={styles.primary} disabled={!Object.keys(chosen).length}
      onClick={() => onSelect(Object.values(chosen))}>加入所选商品（{Object.keys(chosen).length}）</button>
  </dialog>;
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
    {editable && <label className={styles.upload}>
      {busy ? '处理中…' : '上传附件'}
      <input type="file" multiple aria-label="上传附件"
        accept={kind === 'delivery_slip' ? '.jpg,.jpeg,.png,.webp,.gif' : '.pdf,.jpg,.jpeg,.png,.webp,.gif'}
        disabled={busy} onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          start(async () => {
            for (const file of files) {
              const body = new FormData();
              body.set('order', order.id);
              body.set('kind', kind);
              body.set('file', file);
              if (!await change(endpoint, { method: 'POST', body })) break;
            }
            onRefresh();
          });
        }} />
    </label>}
  </div>;
}

function OrderEditor({ order, routes, warehouse, onSaved }: {
  order?: DispatchOrder; routes: Route[]; warehouse: boolean;
  onSaved: (intent: string, id: string) => void;
}) {
  const router = useRouter();
  const [route, setRoute] = useState<Route | null>(null);
  const [routeChanged, setRouteChanged] = useState(false);
  const [address, setAddress] = useState(order?.address ?? '');
  const [lines, setLines] = useState(order?.items ?? []);
  const [picker, setPicker] = useState(false);
  const [history, setHistory] = useState(false);
  const [error, setError] = useState('');
  const [busy, start] = useTransition();
  const stage = order?.stage;
  const operator = !warehouse && stage !== 'archived';
  const shipper = warehouse && stage === 'warehouse';
  const orderId = order?.id;
  const changed = warehouse && order && stage === 'warehouse' && order.current_version !== order.warehouse_ack_version;
  const revisions = changed ? order.revisions.filter((revision) => revision.version > (order.warehouse_ack_version ?? 0)).reverse() : [];
  const diffs = revisions.flatMap((revision) => revision.diffs_json);
  const fieldDiff = (field: string, target = 'order') => {
    const matches = diffs.filter((diff) => diff.target === target && diff.field === field);
    const first = matches[0];
    return first ? { ...first, new: matches[matches.length - 1].new } : undefined;
  };
  const total = lines.reduce((sum, line) => sum + (line.boxes ?? 0) * (line.pack ?? 0), 0);

  function submit(value: unknown) {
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
      <button type="button" className={styles.primary} disabled={busy} onClick={() => submit({ intent: 'ack', id: orderId })}>已知悉本次修改</button>
    </div>}
    {order && <div className={styles.heading}>
      <div><h2>{order.ticket_no}</h2><span className={styles.muted}>{tabs[order.stage]} · v{order.current_version}</span></div>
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
      if (shipper) {
        submit({ intent, id: orderId, plate_no: f.get('plate_no'), pallets: f.get('pallets') ? Number(f.get('pallets')) : null,
          actual_ship_date: f.get('actual_ship_date') || null, purchase_inbound_no: f.get('purchase_inbound_no'),
          logistics_no: f.get('logistics_no'), items: lines.map(({ id, actual_override }) => ({ id, actual_override })),
        });
      } else if (operator) {
        if (routeChanged && !route) { setError('请选择完整的货代路线。'); return; }
        submit({
          intent, id: orderId, route_id: route?.id ?? null, address, plan_date: f.get('plan_date'),
          urgency: f.get('urgency'), cargo: f.get('cargo'),
          ...Object.fromEntries(marks.map(({ note }) => [note, f.get(note) ?? null])),
          items: lines.map((line, index) => ({ ...line, line_no: index + 1 })),
        });
      }
    }}>
      <section className={styles.card}>
        <h3>{order ? '路线与交仓安排' : '发货要求'}</h3>
        {operator ? <RouteFields routes={routes} order={order} diffs={diffs} onChange={(next) => {
          setRouteChanged(true); setRoute(next); setAddress(next?.address ?? '');
        }} /> : order && <div className={styles.grid}>{routeFields.map((field) =>
          <Field key={field} label={fieldNames[field]} diff={fieldDiff(field)}><strong>{text(order[field])}</strong></Field>)}</div>}
        <div className={styles.grid}>
          <Field label="计划出库" diff={fieldDiff('plan_date')}><input type="date" name="plan_date" required readOnly={!operator} defaultValue={order?.plan_date} /></Field>
          <Field label="紧急程度" diff={fieldDiff('urgency')}>
            <select aria-label="紧急程度" name="urgency" defaultValue={order?.urgency ?? '正常'} disabled={!operator}>
              <option>正常</option><option>加急</option><option>可延后</option>
            </select>
          </Field>
          <Field label="货物类型" diff={fieldDiff('cargo')}><input name="cargo" required readOnly={!operator} defaultValue={order?.cargo ?? '普货'} /></Field>
          {order && <Field label="入仓地址" diff={fieldDiff('address')}>
            <input value={address} readOnly={!operator} onChange={(event) => setAddress(event.target.value)} />
          </Field>}
          {order && <Field label="海外仓" diff={fieldDiff('overseas_warehouse')}><strong>{text(route ? route.overseas_warehouse : order.overseas_warehouse)}</strong></Field>}
          {order && <Field label="入仓系统" diff={fieldDiff('inbound_system')}><strong>{text(route ? route.inbound_system : order.inbound_system)}</strong></Field>}
        </div>
      </section>

      {order && <section className={styles.card}><h3>箱唛与标签</h3><div className={styles.markGrid}>
        {marks.map(({ kind, note, label }) => <div key={kind} className={styles.mark}>
          <Field label={label} diff={fieldDiff(note)}>
            <textarea name={note} aria-label={label + '说明'} defaultValue={order[note] ?? ''} readOnly={!operator} rows={2} />
          </Field>
          <Change diff={fieldDiff(kind)} />
          <Attachments order={order} kind={kind} editable={operator} onError={setError} onRefresh={() => router.refresh()} />
        </div>)}
      </div></section>}

      <section className={styles.card}>
        <div className={styles.heading}><h3>商品明细</h3>{operator && <button type="button" onClick={() => setPicker(true)}>搜索添加商品</button>}</div>
        {lines.length ? <div className={styles.tableWrap}><table className={styles.table}>
          <thead><tr><th>商品</th><th>箱数</th><th>每箱件数</th><th>下单件数</th>
            {stage && stage !== 'pending' && <><th>实发件数</th><th>差异</th></>}
            <th>贴标</th><th>备注</th>{operator && <th>操作</th>}</tr></thead>
          <tbody>{lines.map((line, index) => {
            const plan = line.pack === null || line.boxes === null ? null : line.pack * line.boxes;
            const actual = line.actual_override ?? plan;
            return <tr key={line.id}>
              <td><strong>{line.name}</strong><small className={styles.muted}>{line.ice_code}</small><Change diff={fieldDiff('product_item_id', line.id)} /></td>
              {(['boxes', 'pack'] as const).map((key) => <td key={key}>
                <input aria-label={fieldNames[key]} type="number" min="1" step="1" required readOnly={!operator}
                  value={line[key] ?? ''} onChange={(e) => lineField(index, { [key]: e.target.value ? e.target.valueAsNumber : null })} />
                <Change diff={fieldDiff(key, line.id)} />
              </td>)}
              <td>{plan ?? '未提供'}</td>
              {stage && stage !== 'pending' && <><td>{shipper ?
                <input type="number" aria-label="实发件数" min="0" step="1" placeholder={String(plan ?? '')}
                  value={line.actual_override ?? ''} onChange={(e) => lineField(index, { actual_override: e.target.value ? e.target.valueAsNumber : null })} />
                : actual ?? '未提供'}</td><td>{actual === null || plan === null ? '未提供' : actual - plan}</td></>}
              {(['label', 'note'] as const).map((key) => <td key={key}><input aria-label={fieldNames[key]}
                value={line[key]} readOnly={!operator} onChange={(e) => lineField(index, { [key]: e.target.value })} />
                <Change diff={fieldDiff(key, line.id)} /></td>)}
              {operator && <td><button type="button" onClick={() => setLines(lines.filter((candidate) => candidate.id !== line.id))}>移除</button></td>}
            </tr>;
          })}</tbody>
        </table></div> : <p className={styles.muted}>暂无商品</p>}
      </section>

      {order && stage !== 'pending' && <section className={styles.card}><h3>出库信息</h3>
        <div className={styles.grid}>
          {(['plate_no', 'pallets', 'purchase_inbound_no', 'logistics_no', 'actual_ship_date'] as const).map((key) =>
            <Field key={key} label={fieldNames[key]}>
              <input type={key === 'pallets' ? 'number' : key === 'actual_ship_date' ? 'date' : 'text'}
                name={key} min={key === 'pallets' ? 0 : undefined} defaultValue={order[key] ?? ''} readOnly={!shipper} />
            </Field>)}
        </div>
        <h4>送货单</h4><Attachments order={order} kind="delivery_slip" editable={shipper} onError={setError} onRefresh={() => router.refresh()} />
      </section>}

      {error && <p role="alert" className={styles.error}>{error}</p>}
      <div className={styles.footer}>
        <strong>{lines.length} 款 · {lines.reduce((sum, line) => sum + (line.boxes ?? 0), 0)} 箱 · {lines.some((line) => !line.pack || !line.boxes) ? '件数待填' : total + ' 件'}</strong>
        <div className={styles.controls}>
          {operator && <button disabled={busy || !lines.length} type="submit" value={order ? 'save' : 'create'} className={styles.primary}>
            {order ? '保存全部修改' : '提交订单'}</button>}
          {operator && stage === 'pending' && <button disabled={busy || !lines.length} type="submit" value="send" className={styles.primary}>确认并下发昕兰仓</button>}
          {shipper && <><button disabled={busy} type="submit" value="warehouse">保存出库信息</button>
            <button disabled={busy} type="submit" value="archive" className={styles.primary}>确认出库并同步至物流在途</button></>}
          {order?.synced_shipment_id && !warehouse && <a href={'/dashboard/in-transit?q=' + encodeURIComponent(order.ticket_no)}>查看物流在途</a>}
        </div>
      </div>
    </form>
    {picker && <ProductPicker onClose={() => setPicker(false)} onSelect={(products) => {
      setLines((current) => [...current, ...products.filter((product) =>
        !current.some((line) => line.product_item_id === product.product_item_id)).map((product) => ({
        ...product, id: crypto.randomUUID(), line_no: 0, boxes: 1, actual_override: null, label: '', note: '',
      }))]);
      setPicker(false);
    }} />}
    {history && order && <dialog open className={styles.dialog} aria-label="历史版本">
      <div className={styles.heading}><h2>历史版本</h2><button onClick={() => setHistory(false)}>关闭</button></div>
      <div className={styles.results}>{order.revisions.map((revision) => <section key={revision.version} className={styles.mark}>
        <strong>v{revision.version} · {revision.summary}</strong> <span className={styles.muted}>{revision.actor}</span>
        {revision.diffs_json.map((diff) => <div key={diff.target + diff.field}>{fieldNames[diff.field] ?? diff.field} <Change diff={diff} /></div>)}
        {operator && stage === 'warehouse' && revision.version !== order.current_version &&
          <button disabled={busy} type="button" onClick={() => submit({ intent: 'restore', id: orderId, version: revision.version })}>
            回档至 v{revision.version}
          </button>}
      </section>)}</div>
      {error && <p role="alert" className={styles.error}>{error}</p>}
    </dialog>}
  </section>;
}

function RouteDirectory({ routes }: { routes: Route[] }) {
  const [editing, setEditing] = useState<Route | 'new' | null>(null);
  const [error, setError] = useState('');
  const [busy, start] = useTransition();
  const route = editing === 'new' ? undefined : editing;
  return <section className={styles.card}>
    <div className={styles.heading}><h2>货代与路线</h2><button className={styles.primary} onClick={() => { setEditing('new'); setError(''); }}>新增路线</button></div>
    {routes.length ? <div className={styles.tableWrap}><table className={styles.table}>
      <thead><tr>{[...routeFields, 'address'].map((field) => <th key={field}>{fieldNames[field]}</th>)}<th>状态</th><th>操作</th></tr></thead>
      <tbody>{routes.map((entry) => <tr key={entry.id}>
        {[...routeFields, 'address' as const].map((field) => <td key={field}>{entry[field]}</td>)}
        <td>{entry.enabled ? '已启用' : '已停用'}</td>
        <td><button onClick={() => { setEditing(entry); setError(''); }}>编辑路线</button></td>
      </tr>)}</tbody>
    </table></div> : <p className={styles.muted}>暂无路线</p>}
    {editing && <dialog open className={styles.dialog} aria-label={route ? '编辑路线' : '新增路线'}>
      <div className={styles.heading}><h2>{route ? '编辑路线' : '新增路线'}</h2><button onClick={() => setEditing(null)}>关闭</button></div>
      <form onSubmit={(event) => {
        event.preventDefault();
        const f = new FormData(event.currentTarget);
        start(async () => {
          const result = await updateDispatchRoute({
            ...Object.fromEntries(f), id: route?.id, enabled: f.has('enabled'), mark_rule_json: { text: f.get('mark') },
          });
          if (result.error) setError(result.error);
          else {
            invalidateWorkspaceReadViews('/dashboard/domestic-dispatch');
            setEditing(null);
          }
        });
      }}>
        <div className={styles.grid}>
          {(['country','carrier','clearance','channel','site','address','overseas_warehouse','inbound_system'] as const).map((field) =>
            <Field key={field} label={fieldNames[field]}>{field === 'clearance' ?
              <select aria-label={fieldNames[field]} name={field} defaultValue={route?.[field]}><option>双清</option><option>正报</option></select>
              : <input name={field} required={field !== 'overseas_warehouse' && field !== 'inbound_system'} defaultValue={route?.[field] ?? ''} />}</Field>)}
        </div>
        <Field label="默认头程箱唛"><textarea name="mark" defaultValue={route?.mark_rule_json.text ?? ''} /></Field>
        <label className={styles.controls}><input type="checkbox" name="enabled" defaultChecked={route?.enabled ?? true} />启用路线</label>
        {error && <p role="alert" className={styles.error}>{error}</p>}
        <button className={styles.primary} disabled={busy}>保存路线</button>
      </form>
    </dialog>}
  </section>;
}

export function DispatchView({ data }: { data: DispatchData }) {
  const warehouse = data.warehouse !== null;
  const params = useSearchParams();
  const availableTabs = (Object.keys(tabs) as Tab[]).filter((key) => !warehouse || key === 'warehouse' || key === 'archived');
  const tab = availableTabs.find((key) => key === params.get('tab')) ?? availableTabs[0];
  const selected = params.get('order');
  const [query, setQuery] = useState('');
  const orders = data.orders.filter((order) => order.stage === tab);
  const order = orders.find((order) => order.id === selected);
  const editorKey = order && JSON.stringify([
    order.id, order.stage, order.plan_date, order.urgency, order.cargo,
    ...routeFields.map((field) => order[field]), order.address,
    ...marks.map(({ note }) => order[note]), order.items,
    order.plate_no, order.pallets, order.purchase_inbound_no, order.logistics_no, order.actual_ship_date,
  ]);
  const visible = orders.filter((order) => [order.ticket_no, order.country, order.logistics_no,
    ...order.items.flatMap((item) => [item.name, item.ice_code])].some((field) =>
    field?.toLowerCase().includes(query.trim().toLowerCase())));

  function show(nextTab: Tab, id?: string) {
    const url = new URL(window.location.href);
    url.searchParams.set('tab', nextTab);
    if (id) url.searchParams.set('order', id);
    else url.searchParams.delete('order');
    window.history.replaceState(null, '', url);
  }

  function saved(intent: string, id: string) {
    if (intent === 'archive') {
      invalidateWorkspaceReadViews('/dashboard/domestic-dispatch', '/dashboard/in-transit', '/dashboard/inventory', '/dashboard');
    } else {
      invalidateWorkspaceReadViews('/dashboard/domestic-dispatch');
    }
    const nextTab = intent === 'create' || intent === 'return' ? 'pending'
      : intent === 'send' ? 'warehouse' : intent === 'archive' ? 'archived' : tab;
    if (nextTab !== tab || id !== selected) show(nextTab, id);
  }

  return <div className={styles.workspace}>
    <PageHeading title="国内发货" />
    <nav aria-label="国内发货页签" className={styles.tabs}>
      {availableTabs.map((key) =>
        <button key={key} type="button" aria-current={key === tab ? 'page' : undefined} onClick={() => {
          show(key); setQuery('');
        }}>{tabs[key]} {key !== 'new' && key !== 'routes' && <small>{data.orders.filter((order) => order.stage === key).length}</small>}</button>)}
    </nav>
    {tab === 'routes' ? <RouteDirectory routes={data.routes} /> :
      tab === 'new' ? <OrderEditor key="new" routes={data.routes} warehouse={false} onSaved={saved} /> :
      <div className={styles.queue}>
        <aside className={styles.card}>
          <input aria-label="筛选发货单" placeholder="票号、国家、商品" value={query} onChange={(e) => setQuery(e.target.value)} />
          {visible.length ? visible.map((ticket) => <button type="button" key={ticket.id}
            aria-pressed={selected === ticket.id} onClick={() => show(tab, ticket.id)} className={styles.ticket}>
            <strong>{ticket.ticket_no}</strong><span>{ticket.country} · {ticket.items.length} 款 · {ticket.actual_ship_date ?? ticket.plan_date}</span>
          </button>) : <p className={styles.muted}>无记录</p>}
        </aside>
        {order ? <OrderEditor key={editorKey} order={order} routes={data.routes} warehouse={warehouse} onSaved={saved} />
          : <p className={styles.muted}>{orders.length ? '请选择发货单' : '此页签暂无发货单'}</p>}
      </div>}
  </div>;
}
