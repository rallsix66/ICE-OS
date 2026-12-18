'use client';

import { useEffect, useEffectEvent, useState, useTransition } from 'react';
import { Lock, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { AttachmentPreview } from '@/features/domestic-dispatch/attachment-preview';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { SingleDayPicker } from '@/components/ui/single-day-picker';
import { invalidateWorkspaceReadViews } from '@/ui/ice-v4/workspace-read-view';
import { ProductPicker } from '@/ui/ice-v4/product-picker';
import { PageHeading, PageSearch } from '@/ui/ice-v4/data-surface';
import shellStyles from '@/ui/ice-v4/shell.module.css';
import { createProcurementProduct, loadProcurementHistory, saveProcurement, searchProcurementProducts } from './server/actions';
import type { InvoiceStatus, ProcurementData, ProcurementOrder, ProcurementPageData, ProcurementProduct } from './server/reads';
import styles from './procurement-view.module.css';

const invoiceLabels: Record<InvoiceStatus, string> = {
  pending: '待财务确认', need_invoice: '需开票', invoiced: '已开票', no_invoice: '不开票',
};
const statusLabels = { wait_buyer: '待采购接单', producing: '工厂生产中', done: '已全部入库' };
const deadlineLabels = { overdue: '已超期', due_soon: '临期' };
const filters = [
  { id: 'all', label: '未到齐', matches: () => true },
  { id: 'wait_buyer', label: '待采购接单', matches: (order: ProcurementOrder) => order.status === 'wait_buyer' },
  { id: 'producing', label: '工厂生产中', matches: (order: ProcurementOrder) => order.status === 'producing' },
  { id: 'overdue', label: '已超期', matches: (order: ProcurementOrder) => order.deadline === 'overdue' },
  { id: 'due_soon', label: '临期（≤3天）', matches: (order: ProcurementOrder) => order.deadline === 'due_soon' },
  { id: 'pending_invoice', label: '待财务定开票', matches: (order: ProcurementOrder) => order.invoiceStatus === 'pending' },
];
const quantity = new Intl.NumberFormat('zh-CN');
const invoiceOptions = Object.entries(invoiceLabels).map(([value, label]) => ({ value, label }));

function ProcurementSelect({ label, options, name, value, defaultValue, disabled, onChange }: {
  label: string;
  options: { value: string; label: string }[];
  name?: string;
  value?: string;
  defaultValue?: string;
  disabled?: boolean;
  onChange?: (value: string) => void;
}) {
  return (
    <Select name={name} items={options} value={value} defaultValue={defaultValue} disabled={disabled}
      onValueChange={(next) => { if (next !== null) onChange?.(next); }}>
      <SelectTrigger className={styles.selectTrigger} aria-label={label}>
        <SelectValue placeholder="请选择" />
      </SelectTrigger>
      <SelectContent align="start" alignItemWithTrigger={false} className={styles.selectPopup}>
        {options.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}

function ProductLines({ previewProducts, canViewPrice }: { previewProducts?: ProcurementProduct[]; canViewPrice: boolean }) {
  const [selection, setSelection] = useState<ProcurementProduct[]>([]);
  const [picking, setPicking] = useState(false);
  const [creating, setCreating] = useState(false);
  const [pending, startCreate] = useTransition();

  return (
    <section className={styles.wide} aria-label="采购商品明细">
      <div className={styles.pickerHeader}>
        <h3>商品明细</h3>
        <Dialog open={picking} onOpenChange={setPicking}>
          <DialogTrigger render={<Button type="button" variant="outline" size="sm" />}>
            <Plus aria-hidden />搜索并选择商品
          </DialogTrigger>
          {picking && <ProductPicker search={searchProcurementProducts} previewProducts={previewProducts} selected={selection} onClose={() => setPicking(false)}
            onConfirm={(products) => { setSelection(products); setPicking(false); }} />}
        </Dialog>
        <Dialog open={creating} onOpenChange={(open) => { if (!pending) setCreating(open); }}>
          <DialogTrigger render={<Button type="button" variant="outline" size="sm" />}>
            <Plus aria-hidden />快速新建新品
          </DialogTrigger>
          <DialogContent data-ledger="" data-ice-write="">
            <DialogTitle>快速新建新品</DialogTitle>
            <form className="grid gap-3" onSubmit={(event) => {
              event.preventDefault();
              event.stopPropagation();
              if (previewProducts) { toast.error('本地预览，未提交。'); return; }
              const form = new FormData(event.currentTarget);
              startCreate(async () => {
                try {
                  const result = await createProcurementProduct(form);
                  if ('error' in result) { toast.error(result.error); return; }
                  setSelection((current) => [...current, result.product]);
                  setCreating(false);
                  toast.success('已新建新品');
                } catch {
                  toast.error('新品保存失败。');
                }
              });
            }}>
              <label>品名<Input name="nameCn" required maxLength={200} /></label>
              <label>货号<Input name="iceCode" placeholder="待编货号" maxLength={50} /></label>
              <label>规格<Input name="specification" maxLength={200} /></label>
              <label>工厂<Input name="factory" maxLength={200} /></label>
              <Button type="submit" disabled={pending}>新建并加入采购单</Button>
            </form>
          </DialogContent>
        </Dialog>
      </div>
      {selection.length > 0 && (
        <table className={styles.selectedProducts} aria-label="已选商品">
          <thead><tr><th><span className="required-label">已选商品（{selection.length} 款）</span></th><th><span className="required-label">需求数量</span></th>{canViewPrice && <th>采购单价</th>}<th>操作</th></tr></thead>
          <tbody>
            {selection.map((product) => (
              <tr key={product.itemId}>
                <td data-label="商品">
                  <input type="hidden" name="productId" value={product.itemId} />
                  <strong>{product.iceCode ?? '待编货号'}</strong> {product.nameCn}
                  <small>{[product.specification, product.barcode].filter(Boolean).join(' · ')}</small>
                </td>
                <td data-label="需求数量"><Input className={styles.quantityInput} name="qty" inputMode="numeric" maxLength={10}
                  aria-label={`需求数量 ${product.iceCode ?? product.nameCn}`} /></td>
                {canViewPrice && <td data-label="采购单价"><Input name="unitPrice" type="number"
                  aria-label={`采购单价 ${product.nameCn}`} min={0} max={99999999.9999} step="0.0001"
                  defaultValue={product.defaultUnitPrice ?? ''} placeholder="未提供" /></td>}
                <td data-label="操作"><Button type="button" variant="outline" size="sm"
                  aria-label={`移除 ${product.iceCode ?? product.nameCn}`}
                  onClick={() => setSelection((current) => current.filter((item) => item.itemId !== product.itemId))}>
                  移除
                </Button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function ExpectedDateField({ order, saving, onSave }: {
  order: ProcurementOrder;
  saving: boolean;
  onSave: (form: FormData) => void;
}) {
  const [date, setDate] = useState(order.expectedDate ?? '');

  return (
    <form onSubmit={(event) => {
      event.preventDefault();
      onSave(new FormData(event.currentTarget));
    }}>
      <input type="hidden" name="intent" value="date" />
      <input type="hidden" name="orderId" value={order.id} />
      <input type="hidden" name="expectedDate" value={date} />
      <fieldset className={styles.dateField} disabled={saving}>
        <SingleDayPicker label="预计交期" value={date} onChange={setDate}
          testId={`procurement-date-${order.id}`} clearable={false} />
        {date && (
          <Button type="submit" size="sm">确认接单</Button>
        )}
      </fieldset>
    </form>
  );
}

export function ProcurementView({ data: initialData, previewProducts }: { data: ProcurementPageData | ProcurementData; previewProducts?: ProcurementProduct[] }) {
  const [data, setData] = useState<ProcurementPageData>(() => 'activeOrders' in initialData ? initialData : {
    ...initialData,
    activeOrders: initialData.orders.filter((order) => order.receivedQty < order.qty),
    doneOrders: initialData.orders.filter((order) => order.receivedQty >= order.qty),
    doneTotal: initialData.orders.filter((order) => order.receivedQty >= order.qty).length,
    doneLimit: initialData.orders.length,
  });
  const [history, setHistory] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const [historyQuery, setHistoryQuery] = useState('');
  const [historyPage, setHistoryPage] = useState(1);
  const [paging, startPage] = useTransition();
  const [filter, setFilter] = useState(filters[0]);
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState('');
  const [tableError, setTableError] = useState('');
  const [saving, startSave] = useTransition();
  const [detail, setDetail] = useState<{ id: string; intent: OrderIntent }>();
  const detailOrder = [...data.activeOrders, ...data.doneOrders].find((order) => order.id === detail?.id);
  const { isAdmin, canCreate, canFillDate: canFill, canInvoice, canViewPrice } = data.capabilities;
  const term = searchInput.trim().toLowerCase();
  const orders = (history ? data.doneOrders : data.activeOrders.filter(filter.matches)).filter(order =>
    (history && !previewProducts) || !term ||
    [order.orderNo, order.batchNo, order.nameCn, order.iceCode, order.factoryName].some(value => value?.toLowerCase().includes(term)));

  function loadHistory(q: string, page: number) {
    if (paging || saving) return;
    setTableError('');
    startPage(async () => {
      try {
        const result = await loadProcurementHistory({ q, page });
        if ('error' in result) { setTableError(result.error ?? '采购历史单读取失败。'); return; }
        setData(result.data);
        setHistoryPage(page);
        setHistoryQuery(q);
      } catch {
        setTableError('采购历史单读取失败。');
      }
    });
  }

  const searchHistory = useEffectEvent((q: string) => loadHistory(q, 1));
  useEffect(() => {
    const q = searchInput.trim();
    if (!history || previewProducts || paging || saving || tableError || q === historyQuery) return;
    const timer = window.setTimeout(() => searchHistory(q), q ? 300 : 0);
    return () => window.clearTimeout(timer);
  }, [history, previewProducts, paging, saving, tableError, searchInput, historyQuery]);

  function changeSearch(value: string) {
    setSearchInput(value);
    setTableError('');
    if (!value && history && !previewProducts && !historyQuery && historyPage > 1) loadHistory('', 1);
  }

  function save(form: FormData, closeDetail?: () => void) {
    if (paging || saving) return;
    const isCreate = form.get('intent') === 'create';
    if (isCreate && !form.has('productId')) {
      setFormError('请选择商品。');
      return;
    }
    const setError = isCreate ? setFormError : setTableError;
    if (previewProducts) { setError('本地预览，未提交。'); return; }
    setError('');
    form.set('historyPage', String(historyPage));
    form.set('historyQuery', historyQuery);
    startSave(async () => {
      try {
        let result;
        if (form.get('intent') === 'receive') {
          const upload = await fetch('/api/procurement/receipts', { method: 'POST', body: form });
          if (!upload.ok) {
            const message = upload.status < 500 ? (await upload.json()).error : '入库登记失败。';
            toast.error(message);
            return;
          }
          result = await loadProcurementHistory({ page: historyPage, q: historyQuery });
          if ('error' in result) {
            closeDetail?.();
            toast.success('已登记入库');
            setTableError('采购单刷新失败。');
            return;
          }
        } else {
          result = await saveProcurement(form);
        }
        if ('error' in result) {
          if (closeDetail) toast.error(result.error ?? '采购单保存失败。');
          else setError(result.error ?? '采购单保存失败。');
        }
        else {
          const isDelete = form.get('intent') === 'delete';
          if (isDelete) invalidateWorkspaceReadViews('/dashboard/procurement', '/dashboard');
          else invalidateWorkspaceReadViews('/dashboard/procurement');
          setData(result.data);
          closeDetail?.();
          toast.success(isCreate ? '已下达采购单' : isDelete ? '已删除采购单' : form.get('intent') === 'receive' ? '已登记入库' : '已保存');
          if (isCreate) {
            setHistory(false);
            setFilter(filters[0]);
            setCreating(false);
          }
        }
      } catch {
        setError('采购单保存失败。');
      }
    });
  }

  return (
    <div data-ledger="" className={styles.page}>
      <PageHeading title="采购下单" actions={canCreate ? (
        <Button onClick={() => { setFormError(''); setCreating(true); }}>新建采购单</Button>
      ) : undefined} />
      <div className={shellStyles.pageTools}>
        <div className={styles.filters} role="group" data-segments="" aria-label="采购单筛选">
          {filters.map((option) => (
            <button key={option.id} type="button" data-tone={option.id} aria-pressed={!history && filter.id === option.id}
              onClick={() => { setHistory(false); setFilter(option); }}>
              <span>{option.label}</span><strong>{data.activeOrders.filter(option.matches).length}</strong>
            </button>
          ))}
          <button type="button" aria-pressed={history} disabled={paging || saving} onClick={() => {
            if (history) return;
            setHistory(true);
            setTableError('');
            if (!previewProducts && (searchInput.trim() !== historyQuery || historyPage !== 1)) loadHistory(searchInput.trim(), 1);
          }}>已全部入库</button>
        </div>
        <PageSearch label={history ? '搜索采购历史单' : '搜索采购单'} placeholder="采购单号、批次、商品或工厂"
          value={searchInput} onChange={changeSearch} pending={history && paging}
          onSearch={() => { if (history && !previewProducts) loadHistory(searchInput.trim(), 1); }} />
      </div>
      {tableError && <p role="alert" className={styles.error}>{tableError}</p>}
      <div className={styles.tableWrap}>
        <table className={styles.table} aria-label="采购单">
          <thead>
            <tr>
              <th>采购单号 / 批次</th><th>指派采购</th><th>商品</th><th>对接工厂</th><th>需求 / 已入库</th>
              {canViewPrice && <th>采购单价</th>}<th>预计交期</th><th>状态</th><th>财务开票</th><th>操作</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((order) => (
              <tr key={order.id} data-pending={order.status === 'wait_buyer'}>
                <td data-label="采购单号 / 批次"><strong>{order.orderNo}</strong><small>{order.createdDate}</small>
                  <small className={styles.batchNo}>{order.batchNo ?? '未提供'}</small></td>
                <td data-label="指派采购">{order.assigneeName}</td>
                <td data-label="商品">
                  <strong>{order.iceCode ?? <Badge variant="outline">待编货号</Badge>}</strong>
                  {!order.iceCode && (canFill || isAdmin) && <Button type="button" variant="outline" size="sm"
                    onClick={() => setDetail({ id: order.id, intent: 'code' })}>补编货号</Button>} {order.nameCn ?? <span data-unknown="true">未提供</span>}
                  <small>{[order.specification, order.barcode].filter(Boolean).join(' · ')}</small>
                  {order.remark && <small>{order.remark}</small>}
                </td>
                <td data-label="对接工厂">{order.factoryName ?? <span data-unknown="true">未提供</span>}</td>
                <td data-label="需求与已入库">{quantity.format(order.qty)}<small>已入 {quantity.format(order.receivedQty)}</small></td>
                {canViewPrice && <td data-label="采购单价">{canCreate ? (
                  <form key={order.unitPrice ?? 'empty'} onSubmit={(event) => { event.preventDefault(); save(new FormData(event.currentTarget)); }}>
                    <input type="hidden" name="intent" value="price" />
                    <input type="hidden" name="orderId" value={order.id} />
                    <fieldset className={styles.priceField} disabled={saving || paging}>
                      <Input aria-label={`采购单价 ${order.orderNo}`} name="unitPrice" type="number" min={0} max={99999999.9999}
                        step="0.0001" defaultValue={order.unitPrice ?? ''} placeholder="未提供" />
                      <Button type="submit" size="sm" variant="outline">保存单价</Button>
                    </fieldset>
                  </form>
                ) : order.unitPrice ?? '未提供'}</td>}
                <td data-label="预计交期" data-deadline={order.deadline}>{canFill && !order.expectedDateLocked && order.status === 'wait_buyer' ? (
                  <ExpectedDateField key={order.expectedDate} order={order} saving={saving || paging} onSave={save} />
                ) : <>
                  {order.expectedDate ?? '待填'}
                  {order.expectedDateLocked && <small><span className="inline-flex items-center gap-1"><Lock className="size-3" aria-hidden />已锁定</span></small>}
                  {isAdmin && order.expectedDateLocked && <Button type="button" variant="outline" size="sm"
                    onClick={() => setDetail({ id: order.id, intent: 'date' })}>修改交期</Button>}
                </>}
                  {order.progressNote && <small>{order.progressNote}</small>}
                </td>
                <td data-label="状态"><span className={styles.badge} data-deadline={order.deadline}>
                  {order.closedManually ? '已结单' : order.deadline ? deadlineLabels[order.deadline] : statusLabels[order.status]}
                </span></td>
                <td data-label="财务开票">{canInvoice ? (
                  <ProcurementSelect label={`财务开票 ${order.orderNo}`} disabled={saving || paging}
                    options={invoiceOptions} value={order.invoiceStatus} onChange={(value) => {
                      const form = new FormData();
                      form.set('intent', 'invoice');
                      form.set('orderId', order.id);
                      form.set('invoiceStatus', value);
                      save(form);
                    }} />
                ) : invoiceLabels[order.invoiceStatus]}</td>
                <td data-label="操作">
                  <div className="flex flex-wrap gap-1">
                    {(canFill || isAdmin) && !order.closedManually && order.status !== 'done' && order.receivedQty < order.qty &&
                      <Button type="button" size="sm" onClick={() => setDetail({ id: order.id, intent: 'receive' })}>登记入库</Button>}
                    <Button type="button" size="sm" variant="outline"
                      onClick={() => setDetail({ id: order.id, intent: 'details' })}>详情</Button>
                  </div>
                </td>
              </tr>
            ))}
            {!orders.length && <tr><td className={styles.empty} colSpan={canViewPrice ? 10 : 9}>
              {paging ? '读取中' : (history && !previewProducts ? historyQuery : term) ? <>暂无匹配的采购单 <Button variant="outline" onClick={() => changeSearch('')}>清空搜索</Button></> : history ? '暂无已全部入库采购单' : filter.id === 'all' ? '暂无未到齐采购单' : <>{filter.label} · 无记录 <Button variant="outline" onClick={() => setFilter(filters[0])}>清空筛选</Button></>}
            </td></tr>}
          </tbody>
        </table>
      </div>
      {history && !previewProducts && data.doneTotal > 0 && <nav aria-label="采购历史单分页">
        <Button variant="outline" disabled={paging || saving || historyPage === 1}
          onClick={() => loadHistory(historyQuery, historyPage - 1)}>上一页</Button>
        <span>第 {historyPage} 页，共 {data.doneTotal} 单</span>
        <Button variant="outline" disabled={paging || saving || historyPage * data.doneLimit >= data.doneTotal}
          onClick={() => loadHistory(historyQuery, historyPage + 1)}>下一页</Button>
      </nav>}
      {detail && detailOrder && <OrderDetails key={detail.id + detail.intent} order={detailOrder}
        intent={detail.intent} canFill={canFill} isAdmin={!!isAdmin} saving={saving}
        onIntent={(intent) => setDetail({ id: detail.id, intent })}
        onClose={() => setDetail(undefined)} onSave={save} />}
      <Dialog open={creating} onOpenChange={(open) => { if (!open && !saving) setCreating(false); }}>
        {creating && (
          <DialogContent data-ledger="" data-ice-write="" className={styles.dialog} showCloseButton={false}>
            <DialogTitle className={styles.dialogTitle}>新建采购单</DialogTitle>
            {!data.buyers.length ? (
              <>
                <p>暂无启用的采购负责人。</p>
                <Button variant="outline" onClick={() => setCreating(false)}>关闭</Button>
              </>
            ) : (
              <form className={styles.form} noValidate onSubmit={(event) => {
                event.preventDefault();
                save(new FormData(event.currentTarget));
              }}>
                <fieldset disabled={saving} className={styles.formFields}>
                  <input type="hidden" name="intent" value="create" />
                  <div className={styles.field}><span className="required-label">采购负责人</span>
                    <ProcurementSelect label="采购负责人" name="assigneeId"
                      options={data.buyers.map((buyer) => ({ value: buyer.id, label: buyer.name }))} />
                  </div>
                  {canInvoice ? <div className={styles.field}><span className="required-label">开票初始状态</span>
                    <ProcurementSelect label="开票初始状态" name="invoiceStatus" defaultValue="pending" options={invoiceOptions} />
                  </div> : <input type="hidden" name="invoiceStatus" value="pending" />}
                  <label className={styles.wide}><span className="required-label">批次号</span>
                    <Textarea className={styles.batchInput} name="batchNo" maxLength={120} rows={2}
                      placeholder={'LOT:151226E1\nEXP:14/12/2029'} />
                  </label>
                  <ProductLines previewProducts={previewProducts} canViewPrice={canViewPrice} />
                  <label className={styles.wide}>备注<Textarea name="remark" maxLength={1000} rows={2} /></label>
                </fieldset>
                {formError && <p role="alert" className={styles.error}>{formError}</p>}
                <div className={styles.footer}>
                  <Button type="button" variant="outline" disabled={saving} onClick={() => setCreating(false)}>取消</Button>
                  <Button type="submit" disabled={saving}>{saving ? '保存中' : '下达采购单'}</Button>
                </div>
              </form>
            )}
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}

const detailLabels = {
  details: '采购单详情', date: '修改交期', code: '补编货号', progress: '跟进备注',
  receive: '登记入库', adjust: '修正入库数（冲红）', close: '手动结单', reopen: '重开采购单',
  delete: '删除采购单',
};
type OrderIntent = keyof typeof detailLabels;

const logLabels: Record<string, string> = {
  accept_date: '确认接单', admin_change_date: '修改交期', assign_code: '补编货号',
  receive: '登记入库', admin_adjust_receive: '修正入库数', manual_close: '结单状态变更',
};

function OrderDetails({ order, intent, canFill, isAdmin, saving, onIntent, onClose, onSave }: {
  order: ProcurementOrder;
  intent: OrderIntent;
  canFill: boolean;
  isAdmin: boolean;
  saving: boolean;
  onIntent: (intent: OrderIntent) => void;
  onClose: () => void;
  onSave: (form: FormData, onClose: () => void) => void;
}) {
  const [date, setDate] = useState(order.expectedDate ?? '');
  const [file, setFile] = useState<File>();
  return <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
    <DialogContent data-ledger="" data-ice-write="" className="max-h-[90dvh] overflow-auto sm:max-w-2xl">
      <DialogTitle>{detailLabels[intent]} · {order.orderNo}</DialogTitle>
      {intent === 'details' ? <>
        <div className="flex flex-wrap gap-2">
          {(canFill || isAdmin) && <Button variant="outline" onClick={() => onIntent('progress')}>跟进备注</Button>}
          {isAdmin && order.receivedQty > 0 && <Button variant="outline" onClick={() => onIntent('adjust')}>修正入库数（冲红）</Button>}
          {isAdmin && order.closedManually && <Button variant="outline" onClick={() => onIntent('reopen')}>重开采购单</Button>}
          {isAdmin && !order.closedManually && order.receivedQty < order.qty &&
            <Button variant="outline" onClick={() => onIntent('close')}>手动结单</Button>}
          {isAdmin && <Button variant="destructive" onClick={() => onIntent('delete')}>删除采购单</Button>}
        </div>
        {order.progressNote && <p className="whitespace-pre-wrap">{order.progressNote}</p>}
        <section className="grid gap-2">
          <h3 className="font-semibold">入库记录</h3>
          {!order.receipts?.length && <p>暂无入库记录</p>}
          {order.receipts?.map((receipt) => {
            const url = '/api/procurement/receipts?id=' + receipt.id;
            return <div key={receipt.id} className="flex items-center gap-3 rounded-md border p-2">
              {receipt.fileName && <AttachmentPreview filename={receipt.fileName} url={url} downloadUrl={url + '&download'} />}
              <div>
                <strong>{receipt.qty > 0 ? '+' : ''}{quantity.format(receipt.qty)} 件</strong>
                <p>{new Date(receipt.createdAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}</p>
                {receipt.note && <p>{receipt.note}</p>}
              </div>
            </div>;
          })}
        </section>
        <section className="grid gap-2">
          <h3 className="font-semibold">修改记录</h3>
          {!order.logs?.length && <p>暂无修改记录</p>}
          {order.logs?.map((log, index) => <div key={index} className="rounded-md border p-2">
            <strong>{logLabels[log.action] ?? log.action}</strong> · {log.actorName} · {new Date(log.createdAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}
            <p>{typeof log.detail.new === 'boolean' ? (log.detail.new ? '已结单' : '已重开') :
              [log.detail.old, log.detail.new].filter((value) => value != null).join(' → ')}</p>
            {log.detail.reason && <p>{log.detail.reason}</p>}
          </div>)}
        </section>
      </> : <form className="grid gap-3" onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        if (file) form.set('file', file);
        onSave(form, onClose);
      }}>
        <input type="hidden" name="intent" value={intent} />
        <input type="hidden" name="orderId" value={order.id} />
        {intent === 'date' && <>
          <SingleDayPicker label="预计交期" value={date} onChange={setDate} clearable={false} />
          <input type="hidden" name="expectedDate" value={date} />
        </>}
        {intent === 'code' && <label>正式货号<Input name="iceCode" required maxLength={50} /></label>}
        {intent === 'progress' && <label>跟进备注<Textarea name="note" defaultValue={order.progressNote ?? ''} maxLength={1000} /></label>}
        {intent === 'receive' && <>
          <label>本次到货数量<Input name="qty" type="number" min={1} max={2147483647} required /></label>
          <label>备注<Textarea name="note" maxLength={1000} /></label>
          <div tabIndex={0} aria-label="粘贴送货单或入库单图片" className="grid gap-2 rounded-md border p-3"
            onPaste={(event) => {
              const image = Array.from(event.clipboardData.files).find((item) => item.type.startsWith('image/'));
              if (image) { event.preventDefault(); setFile(image); }
            }}>
            <label>粘贴或上传单据图片<Input type="file" accept="image/jpeg,image/png,image/webp,image/gif"
              onChange={(event) => setFile(event.target.files?.[0])} /></label>
            {file && <div className="flex items-center gap-2"><span>{file.name}</span>
              <Button type="button" variant="ghost" size="sm" onClick={() => setFile(undefined)}>移除</Button></div>}
          </div>
        </>}
        {intent === 'adjust' && <label>冲红数量（负数）<Input name="qty" type="number" min={-order.receivedQty} max={-1} required /></label>}
        {intent === 'delete' && <p>删除后将清除此采购单及关联的入库记录、单据图片与修改记录；若曾关联首页国内库存变动核销，仅解除关联、不会删除原库存变动通知。</p>}
        {['date', 'adjust', 'close', 'reopen'].includes(intent) && <label>原因<Textarea name="reason" required maxLength={1000} /></label>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>取消</Button>
          <Button type="submit" variant={intent === 'delete' ? 'destructive' : undefined} disabled={saving}>
            {saving ? (intent === 'delete' ? '删除中' : '保存中') : (intent === 'delete' ? '确认删除' : '确认')}
          </Button>
        </div>
      </form>}
    </DialogContent>
  </Dialog>;
}
