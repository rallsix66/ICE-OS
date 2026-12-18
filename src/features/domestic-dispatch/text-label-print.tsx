'use client';

import { useState } from 'react';
import { Printer, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';

const storageKey = 'iceos:text-label-print';
const defaults = { width: '100', height: '100', font: '24' };
const presets = [
  { label: '100×100 mm', width: '100', height: '100' },
  { label: '100×150 mm', width: '100', height: '150' },
  { label: '70×50 mm', width: '70', height: '50' },
  { label: 'A4', width: '210', height: '297' },
];
const fields = [
  { key: 'width', label: '宽 (mm)', max: 1000 },
  { key: 'height', label: '高 (mm)', max: 1000 },
  { key: 'font', label: '字号 (pt)', max: 300 },
] as const;

export function TextLabelPrint({ title, text }: { title: string; text: string }) {
  const [settings, setSettings] = useState(defaults);
  const [border, setBorder] = useState(false);
  const valid = fields.every(({ key, max }) => Number(settings[key]) >= 1 && Number(settings[key]) <= max);
  const width = Number(settings.width);
  const height = Number(settings.height);
  const font = Number(settings.font);

  function update(next: typeof defaults) {
    setSettings(next);
    if (fields.every(({ key, max }) => Number(next[key]) >= 1 && Number(next[key]) <= max)) {
      localStorage.setItem(storageKey, fields.map(({ key }) => next[key]).join(','));
    }
  }

  function print() {
    const printWindow = window.open('', '_blank', 'popup');
    if (!printWindow) {
      toast.error('请允许弹出窗口后再打印。');
      return;
    }
    printWindow.opener = null;
    const { document } = printWindow;
    document.title = title;
    const css = document.createElement('style');
    css.textContent = `
      @page { size: ${width}mm ${height}mm; margin: 0; }
      body { margin: 0; }
      main {
        box-sizing: border-box; width: ${width}mm; height: ${height}mm; padding: 3mm;
        display: grid; place-items: center; overflow: hidden;
        border: ${border ? '0.25mm solid' : 'none'};
        font: bold ${font}pt/1.2 sans-serif; text-align: center;
      }
      div { min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
    `;
    document.head.append(css);
    const page = document.createElement('main');
    const label = document.createElement('div');
    label.textContent = text;
    page.append(label);
    document.body.append(page);
    printWindow.addEventListener('afterprint', () => printWindow.close(), { once: true });
    printWindow.print();
  }

  if (!text.trim()) return null;

  return <Dialog onOpenChange={(open) => {
    if (!open) return;
    const saved = localStorage.getItem(storageKey)?.split(',');
    setSettings({
      width: saved?.[0] || defaults.width,
      height: saved?.[1] || defaults.height,
      font: saved?.[2] || defaults.font,
    });
  }}>
    <DialogTrigger render={<Button type="button" variant="outline" size="sm" className="mt-2" />}>
      <Printer aria-hidden />预览 / 打印标签
    </DialogTrigger>
    <DialogContent className="max-h-[90dvh] overflow-auto sm:max-w-lg" showCloseButton={false}>
      <div className="flex items-center justify-between gap-2">
        <DialogTitle>{title}</DialogTitle>
        <DialogClose render={<Button type="button" variant="ghost" size="icon-sm" aria-label="关闭" />}><X aria-hidden /></DialogClose>
      </div>
      <div className="flex flex-wrap gap-2">
        {presets.map(({ label, width, height }) => <Button key={label} type="button" size="sm"
          variant={settings.width === width && settings.height === height ? 'secondary' : 'outline'}
          aria-pressed={settings.width === width && settings.height === height}
          onClick={() => update({ ...settings, width, height })}>{label}</Button>)}
      </div>
      <div className="grid grid-cols-3 gap-2">
        {fields.map(({ key, label, max }) => <label key={key} className="grid gap-1">
          {label}
          <Input type="number" min={1} max={max} step="any" value={settings[key]}
            aria-invalid={settings[key] !== '' && !(Number(settings[key]) >= 1 && Number(settings[key]) <= max)}
            onChange={(event) => update({ ...settings, [key]: event.target.value })} />
        </label>)}
      </div>
      <label className="flex items-center gap-2">
        <input type="checkbox" className="accent-primary" checked={border} onChange={(event) => setBorder(event.target.checked)} />
        显示边框
      </label>
      <div className="grid h-[min(324px,42dvh)] place-items-center overflow-hidden rounded-lg border bg-muted p-3 [container-type:size]">
        {valid ? <div className="grid place-items-center overflow-hidden bg-background text-foreground"
          style={{ width: `min(100%, ${width * 3}px, ${100 * width / height}cqh)`, aspectRatio: width / height, containerType: 'inline-size',
            outline: border ? '1px solid currentColor' : undefined }}>
          <div className="w-full whitespace-pre-wrap text-center font-bold [overflow-wrap:anywhere]"
            style={{ font: `bold ${font * 25.4 / 72 / width * 100}cqw/1.2 sans-serif`, padding: `0 ${300 / width}cqw` }}>{text}</div>
        </div> : <span className="text-muted-foreground">请输入有效的尺寸和字号</span>}
      </div>
      <Button type="button" className="justify-self-end" disabled={!valid} onClick={print}><Printer aria-hidden />打印标签</Button>
    </DialogContent>
  </Dialog>;
}
