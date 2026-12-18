'use client';

import { useRef, useState } from 'react';
import { Download, ExternalLink, Eye, FileText, Printer, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog';

export function AttachmentPreview({ filename, url, downloadUrl }: {
  filename: string;
  url: string;
  downloadUrl: string;
}) {
  const pdf = /\.pdf$/i.test(filename);
  const frame = useRef<HTMLIFrameElement>(null);
  const [loaded, setLoaded] = useState(false);

  async function print() {
    if (pdf) {
      try {
        frame.current?.contentWindow?.print();
      } catch {
        toast.error('当前浏览器无法从小窗打印，请在新标签页打开后打印。');
      }
      return;
    }

    const printWindow = window.open('', '_blank', 'popup');
    if (!printWindow) {
      toast.error('请允许弹出窗口后再打印。');
      return;
    }
    printWindow.opener = null;
    const { document } = printWindow;
    document.title = filename;
    document.body.style.margin = '0';
    const image = document.createElement('img');
    image.style.maxWidth = '100%';
    image.style.maxHeight = '100vh';
    image.style.display = 'block';
    image.style.marginInline = 'auto';
    image.src = url;
    document.body.append(image);
    try {
      await image.decode();
    } catch {
      printWindow.close();
      toast.error('图片读取失败。');
      return;
    }
    printWindow.addEventListener('afterprint', () => printWindow.close(), { once: true });
    printWindow.print();
  }

  return <Dialog onOpenChange={(open) => { if (!open) setLoaded(false); }}>
    {pdf
      ? <DialogTrigger render={<Button type="button" variant="outline" size="sm" />}>
          <FileText aria-hidden /><span className="truncate" title={filename}>{filename}</span>
        </DialogTrigger>
      : <DialogTrigger render={<Button type="button" variant="outline" className="relative size-16 overflow-hidden p-0" />}
          title={filename} aria-label={`预览 ${filename}`}>
          {/* Private attachments use the authenticated URL directly. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={url} alt="" className="size-full object-cover" loading="lazy" />
          <span className="absolute inset-0 grid place-items-center">
            <span className="rounded-md border bg-popover p-1 text-popover-foreground"><Eye aria-hidden /></span>
          </span>
        </DialogTrigger>}
    <DialogContent className="sm:max-w-3xl" showCloseButton={false}>
      <div className="flex flex-wrap items-center gap-2">
        <DialogTitle className="min-w-0 flex-1 truncate" title={filename}>{filename}</DialogTitle>
        <Button nativeButton={false} variant="ghost" size="sm" render={<a href={url} target="_blank" rel="noreferrer" />}>
          <ExternalLink aria-hidden />{pdf ? '新标签页打开' : '查看原图'}
        </Button>
        <Button type="button" variant="outline" size="sm" disabled={!loaded} onClick={print}>
          <Printer aria-hidden />打印
        </Button>
        <Button nativeButton={false} variant="outline" size="sm" render={<a href={downloadUrl} />}>
          <Download aria-hidden />下载
        </Button>
        <DialogClose render={<Button type="button" variant="ghost" size="icon-sm" aria-label="关闭" />}><X aria-hidden /></DialogClose>
      </div>
      {pdf
        ? <iframe ref={frame} src={url} title={filename} onLoad={() => setLoaded(true)} className="h-[65dvh] w-full rounded-lg border" />
        // eslint-disable-next-line @next/next/no-img-element
        : <img src={url} alt={filename} onLoad={() => setLoaded(true)} className="mx-auto max-h-[75dvh] max-w-full object-contain" />}
    </DialogContent>
  </Dialog>;
}
