'use client';

import { Dialog } from '@base-ui/react/dialog';
import { X } from 'lucide-react';
import { useCallback, useContext, useRef, useState } from 'react';
import dialogStyles from '@/ui/ice-v4/ice-v4.module.css';
import { WorkspaceReadRegistry } from '@/ui/ice-v4/workspace-read-view';
import syncStyles from '@/features/inventory/components/sync-view.module.css';
import type { ImportPriceResult } from '../price-source/actions';
import { FEISHU_PRODUCT_SOURCE } from '../product-source/feishu-source-location';
import styles from './product-library-update.module.css';

export function PriceImportIssues({ issues }: { issues: ImportPriceResult['issues'] }) {
  const [open, setOpen] = useState(false);
  const scrollTop = useRef(0);
  const restoreScroll = useCallback((node: HTMLDivElement | null) => {
    if (node) node.scrollTop = scrollTop.current;
  }, []);
  const visible = useContext(WorkspaceReadRegistry)?.showingSyncView ?? true;
  if (issues.length === 0) return null;

  const groups = new Map<string, typeof issues>();
  for (const issue of issues) {
    const group = groups.get(issue.code);
    if (group) group.push(issue);
    else groups.set(issue.code, [issue]);
  }

  return (
    <Dialog.Root open={open && visible} onOpenChange={(next) => { if (visible) setOpen(next); }}>
      <Dialog.Trigger className={syncStyles.secondaryButton}>
        查看价格和图片问题（{issues.length} 项）
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className={styles.priceIssuesBackdrop} />
        <Dialog.Popup className={`${dialogStyles.detailDialog} ${styles.priceIssuesDialog}`}>
          <header className={dialogStyles.detailHeader}>
            <div>
              <Dialog.Title data-slot="dialog-title">价格和图片问题</Dialog.Title>
              <Dialog.Description data-slot="dialog-description">{groups.size} 个货号 · {issues.length} 项待核对</Dialog.Description>
            </div>
            <Dialog.Close className={dialogStyles.iconButton} aria-label="关闭价格和图片问题">
              <X size={18} aria-hidden />
            </Dialog.Close>
          </header>
          <div className={`${dialogStyles.detailBody} ${dialogStyles.detailContent} ${styles.priceIssuesBody}`}
            ref={restoreScroll} onScroll={(event) => { scrollTop.current = event.currentTarget.scrollTop; }}>
            {[...groups].map(([code, group]) => (
              <section key={code} className={styles.priceIssueGroup}>
                <h3>{code}</h3>
                <ul>
                  {group.map(({ row, reason }, index) => (
                    <li key={`${row}-${index}`}>
                      {row !== null && <span>飞书第 {row} 行</span>}
                      <p>{reason}</p>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
          <footer className={styles.priceIssuesFooter}>
            <a className={syncStyles.secondaryButton} href={FEISHU_PRODUCT_SOURCE.url} target="_blank" rel="noreferrer">打开飞书原表</a>
            <Dialog.Close className={syncStyles.secondaryButton}>关闭</Dialog.Close>
          </footer>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
