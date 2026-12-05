'use client';

import { Popover } from '@base-ui/react/popover';
import { Info, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { actionButtonClassName } from '@/ui/ice-v4/action-link';
import styles from './home-interactions.module.css';

export function HomeInfoPopover({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Popover.Root>
      <Popover.Trigger className={`${actionButtonClassName} ${styles.infoTrigger}`}>
        <Info size={16} aria-hidden="true" /> {title}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner className={styles.infoPositioner} align="end" sideOffset={8}>
          <Popover.Popup className={styles.infoPopup}>
            <div className={styles.infoHeader}>
              <Popover.Title className={styles.infoTitle}>{title}</Popover.Title>
              <Popover.Close className={styles.infoClose} aria-label={`关闭${title}`}>
                <X size={17} aria-hidden="true" />
              </Popover.Close>
            </div>
            <div className={styles.infoContent}>{children}</div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
