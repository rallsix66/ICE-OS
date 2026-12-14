'use client';

import { useId, useState, type ComponentProps } from 'react';
import { ActionLink } from '@/ui/ice-v4/action-link';
import { PendingItem } from '@/ui/ice-v4/pending-entry';
import surface from '@/ui/ice-v4/data-surface.module.css';
import type { HomeGapItem } from '../aggregate';
import { formatHomeQuantity, type HomePendingItem } from '../model';
import styles from './business-overview.module.css';

/**
 * 「需要处理」里的缺价商品动作：按钮就在本条事项上，清单在本区块就地展开，不跳转、不新开页。
 *
 * 每款只显示货号、品名与已知数量（库存+在途，来自 aggregate.valuation.missingCostProducts），
 * 「查看」进入既有商品库存详情；数量未知的商品不会出现在这里（不补 0）。
 */
export function HomeMissingCost({
  item,
  items,
  rowProps,
}: {
  item: HomePendingItem;
  items: HomeGapItem[];
  rowProps: ComponentProps<typeof PendingItem>['rowProps'];
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  return (
    <PendingItem
      title={item.title}
      detail={item.detail}
      rowProps={rowProps}
      action={(
        <button
          type="button"
          className={`${surface.button} ${surface.buttonSmall}`}
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          onClick={() => setOpen((current) => !current)}
          data-testid="home-missing-cost-toggle"
        >
          {open ? '收起缺价商品' : item.actionLabel}
        </button>
      )}
    >
      {open ? (
        <div data-inline-reveal="" className={styles.missingCostList} id={listId} data-testid="home-missing-cost-list">
          <ul>
            {items.map((item) => (
              <li key={item.itemId} data-item-id={item.itemId}>
                <span className={styles.missingCostName}>
                  {item.iceCode ?? '缺货号'} · {item.nameCn ?? '未命名商品'}
                </span>
                <span className={styles.missingCostQty}>
                  {formatHomeQuantity(item.quantity)} 件
                </span>
                <ActionLink href={`/dashboard/inventory?view=product&item=${item.itemId}`}>
                  查看
                </ActionLink>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </PendingItem>
  );
}
