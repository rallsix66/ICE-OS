'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { invalidateWorkspaceReadViews } from '@/ui/ice-v4/workspace-read-view';

export function InventoryImportDialog() {
  const router = useRouter();
  const domesticFile = useRef<HTMLInputElement>(null);
  const bigSellerFile = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<'domestic' | 'bigseller' | null>(null);
  const [missingCodes, setMissingCodes] = useState<string[]>([]);
  const [message, setMessage] = useState('');

  async function upload(input: HTMLInputElement, source: 'domestic' | 'bigseller') {
    const files = Array.from(input.files ?? []);
    if (!files.length) return;
    input.value = '';
    const bigSeller = source === 'bigseller';
    const values = new FormData();
    for (const file of files) values.append('file', file);
    setBusy(source);
    setMessage('');
    setMissingCodes([]);
    try {
      const response = await fetch(bigSeller ? '/api/inventory/bigseller-import' : '/api/inventory/domestic-import', {
        method: 'POST',
        headers: { [bigSeller ? 'x-bigseller-import' : 'x-domestic-import']: '1' },
        body: values,
      });
      const result = await response.json();
      if (!response.ok) {
        setMessage(result.error ?? '导入失败，请重试。');
        return;
      }
      if (bigSeller) {
        const batches: { warehouse: string; rowCount: number; unmapped: number; observationStale: boolean }[] = result.published;
        setMessage(batches.map((batch) => `${batch.warehouse} · ${batch.rowCount} 行，${batch.unmapped} 行待对应${batch.observationStale ? '（已存为历史批次）' : ''}`).join('；'));
        invalidateWorkspaceReadViews('/dashboard/inventory', '/dashboard/catalog', '/dashboard/sync', '/dashboard');
      } else {
        setMessage(`已导入 ${result.imported} 款，忽略 ${result.skipped} 行非商品库记录，新增 ${result.alerts} 条变动通知。`);
        setMissingCodes(result.missingCodes);
        invalidateWorkspaceReadViews('/dashboard/inventory', '/dashboard/sync', '/dashboard');
      }
      router.refresh();
    } catch {
      setMessage('导入结果未确认，请查看历史快照。');
    } finally {
      setBusy(null);
    }
  }

  return (
    <Dialog>
      <DialogTrigger render={<Button type="button">导入库存表</Button>} />
      <DialogContent>
        <DialogTitle>导入库存表</DialogTitle>
        <div className="grid grid-cols-2 gap-3">
          <Button variant="outline" type="button" disabled={busy !== null} onClick={() => domesticFile.current?.click()}>
            {busy === 'domestic' ? '导入中…' : '上传聚水潭'}
          </Button>
          <Button variant="outline" type="button" disabled={busy !== null} onClick={() => bigSellerFile.current?.click()}>
            {busy === 'bigseller' ? '导入中…' : '上传 BigSeller'}
          </Button>
        </div>
        <input hidden ref={domesticFile} type="file" multiple accept=".xlsx,.xls,.csv" onChange={(event) => void upload(event.currentTarget, 'domestic')} />
        <input hidden ref={bigSellerFile} type="file" accept=".xlsx" onChange={(event) => void upload(event.currentTarget, 'bigseller')} />
        {message ? <p className="text-sm text-muted-foreground" role="status">{message}</p> : null}
        {missingCodes.length > 0 ? (
          <details className="text-sm">
            <summary>本次未覆盖的 ICE 货号（{missingCodes.length}）</summary>
            <ul className="max-h-48 overflow-y-auto">
              {missingCodes.map((code) => <li key={code}>{code}</li>)}
            </ul>
          </details>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
