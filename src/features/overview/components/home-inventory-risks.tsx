'use client';

import { useState } from 'react';
import { ActionLink, actionButtonClassName } from '@/ui/ice-v4/action-link';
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
const PAGE_SIZE = 5;

export function HomeInventoryRisks({
  risks,
  valuationAvailable,
  member = false,
}: {
  risks: OverviewRisks | null;
  valuationAvailable: boolean;
  member?: boolean;
}) {
  const [active, setActive] = useState('shortage');
  const [page, setPage] = useState(0);
  const shortage = active === 'shortage';
  const showDomestic = shortage && !member;
  const showExtra = !member || (!shortage && valuationAvailable);
  const rows = (shortage ? risks?.shortage : risks?.excess) ?? [];
  const hasSecondPage = rows.length > PAGE_SIZE;
  const currentPage = hasSecondPage ? page : 0;
  const start = currentPage * PAGE_SIZE;
  const visibleRows = rows.slice(start, start + PAGE_SIZE);
  const emptyMessage = risks === null
    ? '销售预测读取失败，请刷新重试。'
    : !member && !shortage && !valuationAvailable
      ? '库存货值暂不可用。'
      : '暂无符合条件的仓库 SKU。';

  return (
    <section aria-labelledby="home-risk-title" className={styles.panel}>
      <header className={styles.panelHead}>
        <h2 id="home-risk-title">库存风险监测</h2>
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
      </header>
      <div className={interactions.riskToolbar}>
        <DetailTabs
          tabs={tabs}
          active={active}
          onSelect={(key) => {
            if (key === active) return;
            setActive(key);
            setPage(0);
          }}
          ariaLabel="库存风险类型"
          idPrefix="home-risk-tab"
          panelIdPrefix="home-risk-panel"
        />
        {hasSecondPage ? (
          <nav className={interactions.riskPages} aria-label="库存风险榜排名">
            <button
              className={actionButtonClassName}
              type="button"
              aria-current={currentPage === 0 ? 'page' : undefined}
              onClick={() => setPage(0)}
            >
              第 1–5 名
            </button>
            <button
              className={actionButtonClassName}
              type="button"
              aria-current={currentPage === 1 ? 'page' : undefined}
              onClick={() => setPage(1)}
            >
              第 6–{rows.length} 名
            </button>
          </nav>
        ) : null}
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
                <th scope="col">商品</th>
                <th scope="col">市场 / 仓库</th>
                <th scope="col" className={styles.num}>可售天数</th>
                <th scope="col" className={styles.num}>预测日销</th>
                <th scope="col" className={styles.num}>{showDomestic ? '国内实物' : '本仓实物'}</th>
                {showExtra ? <th scope="col" className={styles.num}>{shortage ? '市场已知在途' : '库存估值'}</th> : null}
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {visibleRows.map((row) => {
                const query = new URLSearchParams({
                  view: 'product',
                  item: row.itemId,
                  detailMarket: row.market ?? '__unknown__',
                  detailWarehouse: row.warehouseId,
                  detailSku: row.externalSku,
                });
                return (
                  <tr key={`${row.warehouseId}:${row.externalSku}`}>
                    <th scope="row" className={styles.rowName}>{row.productName}</th>
                    <td>{marketLabel(row.market)}<span className={styles.warehouseName}>{row.warehouseName}</span></td>
                    <td className={`${styles.num} ${shortage ? styles.shortDays : styles.longDays}`}>
                      {forecastNumber.format(row.estimatedSellableDays)} 天
                    </td>
                    <td className={styles.num}>{forecastNumber.format(row.forecastDailySales)}</td>
                    <td className={styles.num}>{formatHomeQuantity(showDomestic ? row.domesticOnHand : row.onHand)}</td>
                    {showExtra ? (
                      <td className={styles.num}>
                        {shortage ? formatHomeQuantity(row.transitRemaining) : formatCnyAmount(row.valueCny)}
                      </td>
                    ) : null}
                    <td>
                      <ActionLink href={`/dashboard/inventory?${query}`} prefetch={false} className={styles.tableAction} aria-label={`查看 ${row.productName} ${row.warehouseName} 明细`}>
                        明细
                      </ActionLink>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : <p className={styles.riskEmpty}>{emptyMessage}</p>}
      </div>
    </section>
  );
}
