'use client';

import { useState } from 'react';
import Link from 'next/link';
import { ReadFailure } from '@/ui/ice-v4/data-surface';
import { DetailTabs } from '@/ui/ice-v4/detail-tabs';
import { marketLabel } from '../markets';
import { formatCnyAmount, formatHomeQuantity } from '../model';
import type { OverviewRisks } from '../risks';
import { HomeInfoPopover } from './home-info-popover';
import styles from './business-overview.module.css';
import interactions from './home-interactions.module.css';

const tabs = [
  { key: 'shortage', label: '缺货风险' },
  { key: 'excess', label: '积压风险' },
];
const forecastNumber = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 4 });


export function HomeInventoryRisks({
  risks,
  valuationAvailable,
  member = false,
  productLabels = {},
}: {
  risks: OverviewRisks | null;
  valuationAvailable: boolean;
  member?: boolean;
  productLabels?: Record<string, { code?: string | null; pending?: boolean }>;
}) {
  const [active, setActive] = useState('shortage');
  const shortage = active === 'shortage';
  const showExtra = shortage ? !member : valuationAvailable;
  if (!risks) return <ReadFailure message="销售预测读取失败" onRetry={() => location.reload()} />;
  const visibleRows = shortage ? risks.shortage : risks.excess;
  const emptyMessage = !member && !shortage && !valuationAvailable
    ? '库存货值暂不可用。' : '暂无符合条件的仓库 SKU。';

  return (
    <>
      <div className={interactions.riskToolbar}>
        <DetailTabs
          tabs={tabs}
          active={active}
          onSelect={(key) => {
            if (key === active) return;
            setActive(key);
          }}
          ariaLabel="库存风险类型"
          idPrefix="home-risk-tab"
          panelIdPrefix="home-risk-panel"
        />
        <div className={interactions.riskTools}>
          <HomeInfoPopover title="筛选规则">
            <dl>
              <div>
                <dt>缺货风险</dt>
                <dd>预测日销量大于零的仓库 SKU，按预计可售天数从短到长排序。同天数时，预测日销量较高的优先。</dd>
              </div>
              <div>
                <dt>积压风险</dt>
                <dd>
                  有实物且预测日销量大于零的仓库 SKU 中，取可售天数最长的四分之一，
                  {member && !valuationAvailable ? '按可售天数从长到短排序。' : '再按本仓已知货值从高到低排序。'}
                </dd>
              </div>
            </dl>
            <p className={interactions.valueNote}>
              {member ? '排行只统计当前账号获授的海外仓库。' : null}
              每类最多 10 款商品，同一商品只展示排名最高的仓库 SKU。
            </p>
          </HomeInfoPopover>
        </div>
      </div>
      <div
        role="tabpanel"
        id={`home-risk-panel-${active}`}
        aria-labelledby={`home-risk-tab-${active}`}
        className={styles.tableWrap}
        tabIndex={0}
      >
        {visibleRows.length > 0 ? (
          <table className={`${styles.table} ${styles.riskTable}`}>
            <thead>
              <tr>
                <th scope="col">{member ? 'SKU' : '货号'}</th>
                <th scope="col">商品</th>
                <th scope="col">仓库</th>
                <th scope="col" className={styles.num}>实物</th>
                {!member && shortage && <th scope="col" className={styles.num}>国内实物</th>}
                <th scope="col" className={styles.num}>预测日销</th>
                <th scope="col" className={styles.num}>可售天</th>
                {showExtra && <th scope="col" className={styles.num}>{shortage ? '市场在途' : '库存估值'}</th>}
              </tr>
            </thead>
            <tbody>
              {visibleRows.map((row) => {
                const pending = row.onHand === null || productLabels[row.itemId]?.pending;
                const query = new URLSearchParams({
                  view: 'product',
                  item: row.itemId,
                  detailMarket: row.market ?? '__unknown__',
                  detailWarehouse: row.warehouseId,
                  detailSku: row.externalSku,
                });
                return (
                  <tr key={`${row.warehouseId}:${row.externalSku}`} data-pending={pending}>
                    <td>
                      <Link href={`/dashboard/inventory?${query}`} prefetch={false} className={styles.code}
                        aria-label={`查看 ${row.productName} ${row.warehouseName} 明细`}>
                        {member ? row.externalSku : productLabels[row.itemId]?.code ?? <span data-unknown="true">待核</span>}
                      </Link>
                    </td>
                    <th scope="row" className={styles.rowName}>
                      {row.productName}{pending && <span className={styles.flag}>待核</span>}
                    </th>
                    <td>{marketLabel(row.market)} · {row.warehouseName}</td>
                    <td data-label="实物" className={styles.num}>
                      {row.onHand === null ? <span data-unknown="true">未提供</span> : formatHomeQuantity(row.onHand)}
                    </td>
                    {!member && shortage && (
                      <td data-label="国内实物" className={styles.num}>
                        {row.domesticOnHand === null ? <span data-unknown="true">未提供</span> : formatHomeQuantity(row.domesticOnHand)}
                      </td>
                    )}
                    <td data-label="预测日销" className={styles.num}>{forecastNumber.format(row.forecastDailySales)}</td>
                    <td data-label="可售天" className={`${styles.num} ${shortage ? styles.shortDays : styles.longDays}`}>
                      {forecastNumber.format(row.estimatedSellableDays)}
                    </td>
                    {showExtra && (
                      <td data-label={shortage ? '市场在途' : '库存估值'} className={styles.num}>
                        {(shortage ? row.transitRemaining : row.valueCny) === null
                          ? <span data-unknown="true">未提供</span>
                          : shortage ? formatHomeQuantity(row.transitRemaining) : formatCnyAmount(row.valueCny)}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : <p className={styles.riskEmpty}>{emptyMessage}</p>}
      </div>
    </>
  );
}
