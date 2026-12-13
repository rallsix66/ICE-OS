'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { SingleDayPicker } from '@/features/operations/components/single-day-picker';
import { invalidateWorkspaceReadViews } from '@/ui/ice-v4/workspace-read-view';
import { Checkbox, PageHeading, SearchField } from '@/ui/ice-v4/data-surface';
import { saveProcurement, searchProcurementProducts } from './server/actions';
import type { InvoiceStatus, ProcurementData, ProcurementOrder, ProcurementProduct } from './server/reads';
import styles from './procurement-view.module.css';

const invoiceLabels: Record<InvoiceStatus, string> = {
  pending: '待财务确认', need_invoice: '需开票', invoiced: '已开票', no_invoice: '不开票',
};
const statusLabels = { wait_buyer: '待采购接单', producing: '工厂生产中', done: '已全部入库' };
const deadlineLabels = { overdue: '已超期', due_soon: '临期' };
const filters = [
  { id: 'all', label: '全部', matches: () => true },
  { id: 'wait_buyer', label: '待采购接单', matches: (order: ProcurementOrder) => order.status === 'wait_buyer' },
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
      <SelectContent align="start" alignItemWithTrigger={false}>
        {options.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}

function ProductPicker({ selected, onConfirm, onClose }: {
  selected: ProcurementProduct[];
  onConfirm: (products: ProcurementProduct[]) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState(selected);
  const [result, setResult] = useState<{
    query: string;
    response: Awaited<ReturnType<typeof searchProcurementProducts>>;
  }>();
  const term = query.trim();
  const response = term === result?.query ? result.response : undefined;

  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(async () => {
      try {
        const response = await searchProcurementProducts(term);
        if (active) setResult({ query: term, response });
      } catch {
        if (active) setResult({ query: term, response: { error: '商品读取失败。' } });
      }
    }, term ? 200 : 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [term]);

  return (
    <DialogContent className={styles.pickerDialog} showCloseButton={false}
      initialFocus={() => searchRef.current?.querySelector<HTMLInputElement>('input[type="search"]')}>
      <header className={styles.pickerHeader}>
        <DialogTitle className={styles.dialogTitle}>搜索并选择商品</DialogTitle>
        <Button type="button" variant="outline" size="sm" onClick={onClose}>关闭</Button>
      </header>
      <div ref={searchRef}>
        <SearchField value={query} onChange={setQuery} ariaLabel="搜索商品"
          placeholder="搜索 ICEOS 商品货号、品名、规格或 69 条码" pending={!response} />
      </div>
      <div className={styles.results} role="group" aria-label="商品搜索结果" aria-busy={!response}>
        {!response ? <p role="status">读取中</p> : 'error' in response ? (
          <p role="alert">{response.error}</p>
        ) : response.products.length ? response.products.map((product) => (
          <Checkbox key={product.itemId} checked={selection.some((item) => item.itemId === product.itemId)}
            onChange={(checked) => setSelection((current) => checked
              ? [...current, product]
              : current.filter((item) => item.itemId !== product.itemId))}
            label={<>
              <strong>{product.iceCode}</strong> {product.nameCn}
              <small>{[product.specification, product.barcode].filter(Boolean).join(' · ')}</small>
            </>} />
        )) : <p role="status">未找到商品</p>}
      </div>
      <div className={styles.footer}>
        <Button type="button" variant="outline" onClick={onClose}>取消</Button>
        <Button type="button" onClick={() => onConfirm(selection)}>确认加入已选商品（{selection.length} 款）</Button>
      </div>
    </DialogContent>
  );
}

function ProductLines() {
  const [selection, setSelection] = useState<ProcurementProduct[]>([]);
  const [picking, setPicking] = useState(false);

  return (
    <section className={styles.wide} aria-label="采购商品明细">
      <div className={styles.pickerHeader}>
        <h3>商品明细</h3>
        <Dialog open={picking} onOpenChange={setPicking}>
          <DialogTrigger render={<Button type="button" variant="outline" size="sm" />}>
            ＋ 搜索并选择商品
          </DialogTrigger>
          {picking && <ProductPicker selected={selection} onClose={() => setPicking(false)}
            onConfirm={(products) => { setSelection(products); setPicking(false); }} />}
        </Dialog>
      </div>
      {selection.length > 0 && (
        <table className={styles.selectedProducts} aria-label="已选商品">
          <thead><tr><th>已选商品（{selection.length} 款）</th><th>需求数量</th><th>操作</th></tr></thead>
          <tbody>
            {selection.map((product) => (
              <tr key={product.itemId}>
                <td>
                  <input type="hidden" name="productId" value={product.itemId} />
                  <strong>{product.iceCode}</strong> {product.nameCn}
                  <small>{[product.specification, product.barcode].filter(Boolean).join(' · ')}</small>
                </td>
                <td><Input className={styles.quantityInput} name="qty" inputMode="numeric" maxLength={10}
                  aria-label={`需求数量 ${product.iceCode ?? product.nameCn}`} /></td>
                <td><Button type="button" variant="outline" size="sm"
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
        {date && date !== (order.expectedDate ?? '') && (
          <Button type="submit" size="sm">保存</Button>
        )}
      </fieldset>
    </form>
  );
}

export function ProcurementView({ data: initialData }: { data: ProcurementData }) {
  const [data, setData] = useState(initialData);
  const [filter, setFilter] = useState(filters[0]);
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState('');
  const [tableError, setTableError] = useState('');
  const [saving, startSave] = useTransition();
  const canCreate = data.role === 'admin';
  const canFill = data.role !== 'finance';
  const canInvoice = data.role !== 'buyer';
  const orders = data.orders.filter(filter.matches);

  function save(form: FormData) {
    const isCreate = form.get('intent') === 'create';
    if (isCreate && !form.has('productId')) {
      setFormError('请选择商品。');
      return;
    }
    const setError = isCreate ? setFormError : setTableError;
    setError('');
    startSave(async () => {
      try {
        const result = await saveProcurement(form);
        if ('error' in result) setError(result.error);
        else {
          invalidateWorkspaceReadViews('/dashboard/procurement');
          setData(result.data);
          if (isCreate) {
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
    <div className={styles.page}>
      <PageHeading title="采购下单" actions={canCreate ? (
        <Button onClick={() => { setFormError(''); setCreating(true); }}>新建采购单</Button>
      ) : undefined} />
      <div className={styles.filters} role="group" aria-label="采购单筛选">
        {filters.map((option) => (
          <button key={option.id} type="button" data-tone={option.id} aria-pressed={filter.id === option.id}
            onClick={() => setFilter(option)}>
            <span>{option.label}</span><strong>{data.orders.filter(option.matches).length}</strong>
          </button>
        ))}
      </div>
      {tableError && <p role="alert" className={styles.error}>{tableError}</p>}
      <div className={styles.tableWrap}>
        <table className={styles.table} aria-label="采购单">
          <thead>
            <tr>
              <th>采购单号</th><th>批次号</th><th>指派人</th><th>对接工厂</th><th>商品</th><th>需求 / 已入库</th>
              <th>预计交期</th><th>状态</th><th>财务开票</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((order) => (
              <tr key={order.id}>
                <td><strong>{order.orderNo}</strong><small>{order.createdDate}</small></td>
                <td className={styles.batchNo}>{order.batchNo ?? '未提供'}</td>
                <td>{order.assigneeName}</td>
                <td>{order.factoryName ?? '未提供'}</td>
                <td>
                  <strong>{order.iceCode}</strong> {order.nameCn ?? '未提供'}
                  <small>{[order.specification, order.barcode].filter(Boolean).join(' · ')}</small>
                  {order.remark && <small>{order.remark}</small>}
                </td>
                <td>{quantity.format(order.qty)}<small>已入 {quantity.format(order.receivedQty)}</small></td>
                <td data-deadline={order.deadline}>{canFill ? (
                  <ExpectedDateField key={order.expectedDate} order={order} saving={saving} onSave={save} />
                ) : order.expectedDate ?? '待填'}</td>
                <td><span className={styles.badge} data-deadline={order.deadline}>
                  {order.deadline ? deadlineLabels[order.deadline] : statusLabels[order.status]}
                </span></td>
                <td>{canInvoice ? (
                  <ProcurementSelect label={`财务开票 ${order.orderNo}`} disabled={saving}
                    options={invoiceOptions} value={order.invoiceStatus} onChange={(value) => {
                      const form = new FormData();
                      form.set('intent', 'invoice');
                      form.set('orderId', order.id);
                      form.set('invoiceStatus', value);
                      save(form);
                    }} />
                ) : invoiceLabels[order.invoiceStatus]}</td>
              </tr>
            ))}
            {!orders.length && <tr><td className={styles.empty} colSpan={9}>无采购单</td></tr>}
          </tbody>
        </table>
      </div>
      <Dialog open={creating} onOpenChange={(open) => { if (!open && !saving) setCreating(false); }}>
        {creating && (
          <DialogContent className={styles.dialog} showCloseButton={false}>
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
                  <div className={styles.field}><span>采购负责人</span>
                    <ProcurementSelect label="采购负责人" name="assigneeId"
                      options={data.buyers.map((buyer) => ({ value: buyer.id, label: buyer.name }))} />
                  </div>
                  <div className={styles.field}><span>开票初始状态</span>
                    <ProcurementSelect label="开票初始状态" name="invoiceStatus" defaultValue="pending" options={invoiceOptions} />
                  </div>
                  <label className={styles.wide}>批次号
                    <Textarea className={styles.batchInput} name="batchNo" maxLength={120} rows={2}
                      placeholder={'LOT:151226E1\nEXP:14/12/2029'} />
                  </label>
                  <ProductLines />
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
