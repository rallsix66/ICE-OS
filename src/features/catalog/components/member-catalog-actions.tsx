'use client';

import surface from '@/ui/ice-v4/data-surface.module.css';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { invalidateWorkspaceReadViews } from '@/ui/ice-v4/workspace-read-view';
import type { MemberCatalogItem } from '@/features/access/server/member-menu-reads';
import { appendNonPriceRevisionAction, assignInitialCodeAction, getCatalogEditItemAction } from '../actions';
import { getItemPriceHistoryAction } from '../price-source/actions';
import type { ItemPriceHistory } from '../price-source/reads';
import { getProductSourcePanelAction } from '../product-source/actions';
import type { ProductSourcePanelDto } from '../product-source/panel-types';
import { ProductSourcePanel } from './product-source-panel';

const itemFields = [
  ['nameCn', '品名'], ['englishName', '英文品名'], ['specification', '规格'],
  ['barcode', '条码'], ['cartonQuantity', '每箱件数'], ['packaging', '包装'], ['factoryName', '生产工厂'],
] as const;

export function MemberCatalogItemActions({ item, canEdit, canViewCost }: {
  item: MemberCatalogItem; canEdit: boolean; canViewCost: boolean;
}) {
  const router = useRouter();
  const [mode, setMode] = useState<'edit' | 'code' | 'cost' | null>(null);
  const [revision, setRevision] = useState<number | null>(null);
  const [history, setHistory] = useState<ItemPriceHistory | null>(null);
  const [error, setError] = useState('');
  const [pending, start] = useTransition();

  function open(next: 'edit' | 'code' | 'cost') {
    setError(''); setRevision(null); setHistory(null); setMode(next);
    start(async () => {
      if (next === 'cost') {
        const result = await getItemPriceHistoryAction({ itemId: item.itemId });
        if (result.ok && result.data) setHistory(result.data);
        else setError(result.message ?? '成本历史读取失败');
        return;
      }
      const result = await getCatalogEditItemAction(item.itemId);
      if (result.success && result.data) setRevision(result.data.revision);
      else setError(result.error ?? '商品资料读取失败');
    });
  }

  return <>
    <div className="flex flex-wrap gap-2">
      {canEdit && <Button variant="outline" onClick={() => open('edit')}>编辑资料</Button>}
      {canEdit && !item.iceCode && <Button variant="outline" onClick={() => open('code')}>补录货号</Button>}
      {canViewCost && <Button variant="outline" onClick={() => open('cost')}>查看成本历史</Button>}
    </div>
    <Dialog open={mode !== null} onOpenChange={(open) => { if (!open && !pending) setMode(null); }}>
      <DialogContent className="max-h-[85dvh] overflow-auto">
        <DialogTitle>{mode === 'cost' ? '成本历史' : mode === 'code' ? '补录货号' : '编辑商品资料'}</DialogTitle>
        {error && <p className={surface.failure} role="alert">{error}</p>}
        {pending && revision === null && <p role="status">读取中</p>}
        {mode === 'cost' && history && (history.prices.length > 0 ? <ul className="grid gap-2">
          {history.prices.map((price) => <li key={price.priceId}>¥{price.unitPrice} · {price.effectiveAt.slice(0, 10)}</li>)}
        </ul> : <p>暂无成本历史</p>)}
        {(mode === 'edit' || mode === 'code') && revision !== null && <form className="grid gap-3" onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          const reason = String(data.get('reason')).trim();
          const bytes = crypto.getRandomValues(new Uint8Array(16));
          bytes[6] = (bytes[6] & 15) | 64;
          bytes[8] = (bytes[8] & 63) | 128;
          const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
          const requestId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
          const base = { itemId: item.itemId, expectedRevision: revision, requestId, reason };
          const fields = Object.fromEntries(itemFields.flatMap(([key]) => {
            const raw = String(data.get(key) ?? '').trim();
            if (raw === (item[key] ?? '')) return [];
            return [[key === 'factoryName' ? 'factory' : key, {
              state: 'observed', meaning: raw ? 'value' : 'explicit_empty', raw,
              evidenceRef: `catalog-edit:${requestId}`,
            }]];
          }));
          if (mode === 'edit' && Object.keys(fields).length === 0) { setError('请先修改商品资料。'); return; }
          setError('');
          start(async () => {
            const result = mode === 'code'
              ? await assignInitialCodeAction({ ...base, code: String(data.get('code')).trim() })
              : await appendNonPriceRevisionAction({ ...base, fields });
            if (!result.success) { setError(result.error ?? '商品资料保存失败'); return; }
            invalidateWorkspaceReadViews('/dashboard/catalog');
            setMode(null); router.refresh();
          });
        }}>
          {mode === 'code' ? <label className="grid gap-1"><span className="required-label">货号</span><Input name="code" required maxLength={50} /></label>
            : itemFields.map(([key, label]) => <label className="grid gap-1" key={key}><span className={key === 'nameCn' ? 'required-label' : undefined}>{label}</span>
              <Input name={key} defaultValue={item[key] ?? ''} required={key === 'nameCn'} />
            </label>)}
          <label className="grid gap-1"><span className="required-label">修改原因</span><Input name="reason" required maxLength={1000} /></label>
          <div className="mt-2 flex justify-end"><Button type="submit" disabled={pending}>保存</Button></div>
        </form>}
      </DialogContent>
    </Dialog>
  </>;
}

export function MemberCatalogSourceActions() {
  const [open, setOpen] = useState(false);
  const [panel, setPanel] = useState<ProductSourcePanelDto | null>(null);
  const [error, setError] = useState('');
  const [pending, start] = useTransition();
  return <>
    <Button variant="outline" onClick={() => {
      setOpen(true); setError(''); setPanel(null);
      start(async () => {
        const result = await getProductSourcePanelAction();
        if (result.success && result.data) setPanel(result.data);
        else setError(result.error ?? '来源读取失败');
      });
    }}>飞书商品来源</Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[85dvh] overflow-auto sm:max-w-4xl">
        <DialogTitle>飞书商品来源</DialogTitle>
        {pending && <p role="status">读取中</p>}
        {error && <p className={surface.failure} role="alert">{error}</p>}
        {panel && <ProductSourcePanel dto={panel} />}
      </DialogContent>
    </Dialog>
  </>;
}
