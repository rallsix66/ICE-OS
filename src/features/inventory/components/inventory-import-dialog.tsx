'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog';

export function InventoryImportDialog() {
  const router = useRouter();
  const domesticFile = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  async function upload(input: HTMLInputElement) {
    const file = input.files?.[0];
    if (!file) return;
    input.value = '';
    const values = new FormData();
    values.set('file', file);
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/inventory/domestic-import', {
        method: 'POST',
        headers: { 'x-domestic-import': '1' },
        body: values,
      });
      const result = await response.json();
      if (!response.ok) {
        setMessage(result.error ?? '导入失败，请重试。');
        return;
      }
      setMessage(`已导入 ${result.imported} 款，新增 ${result.alerts} 条变动通知。`);
      router.refresh();
    } catch {
      setMessage('导入结果未确认，请查看历史快照。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog>
      <DialogTrigger render={<Button type="button">导入库存表</Button>} />
      <DialogContent>
        <DialogTitle>导入库存表</DialogTitle>
        <Button variant="outline" type="button" disabled={busy} onClick={() => domesticFile.current?.click()}>
          {busy ? '导入中…' : '上传聚水潭'}
        </Button>
        <input hidden ref={domesticFile} type="file" accept=".xlsx,.xls,.csv" onChange={(event) => void upload(event.currentTarget)} />
        {message ? <p className="text-sm text-muted-foreground" role="status">{message}</p> : null}
      </DialogContent>
    </Dialog>
  );
}
