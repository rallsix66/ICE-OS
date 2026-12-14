import { Suspense, type ReactNode } from 'react';
import Link from 'next/link';
import { ActionLink } from '@/ui/ice-v4/action-link';
import { ArrowRight, Boxes, Ship, Warehouse, ShieldAlert } from 'lucide-react';
import { EmptyState, LoadingRows } from '@/ui/ice-v4/data-surface';
import surface from '@/ui/ice-v4/data-surface.module.css';
import { formatHomeQuantity } from '@/features/overview/model';
import { HomeInventoryRisks } from '@/features/overview/components/home-inventory-risks';
import { HomeRiskPanel, DomesticRiskLink } from '@/features/overview/components/home-risk-panel';
import { buildDomesticMonitor } from '@/features/overview/domestic-monitor';
import { formatTimestamp } from '@/features/inventory/model';
import type { InventoryDomesticSnapshotDto } from '@/features/inventory/types';
import { marketLabel } from '@/features/access/types';
import type {
  MemberPendingProductDto,
} from '../types';
import type { MemberOverviewSections } from '../server/reads';
import styles from './member-overview.module.css';

function quantity(value: number | null) {
  return value === null ? <span data-unknown="true">未提供</span> : formatHomeQuantity(value);
}

function time(value: string | null): string {
  return formatTimestamp(value) || '尚无成功数据';
}

function PendingUnitBreakdown({
  product,
  field,
}: {
  product: MemberPendingProductDto;
  field: 'onHand' | 'available';
}) {
  return (
    <span className={styles.unitBreakdown}>
      {product.unitGroups.map((group) => {
        const value = field === 'onHand' ? group.pendingOnHand : group.pendingAvailable;
        return (
          <span
            key={`${group.warehouseId}-${group.unit ?? ''}`}
            className={styles.unitLine}
            data-testid="member-pending-unit"
            data-warehouse-id={group.warehouseId}
            data-unit={group.unit ?? ''}
          >
            {group.warehouseName} · {group.unit ?? '未标单位'} {quantity(value)}
          </span>
        );
      })}
    </span>
  );
}

function pendingUnitLabel(product: MemberPendingProductDto): string {
  return product.unitGroups.length === 1 && product.unitGroups[0]?.unit
    ? ` ${product.unitGroups[0].unit}`
    : '';
}

async function InventorySection({ result }: { result: NonNullable<MemberOverviewSections['inventory']> }) {
  const { data: summary, error } = await result;
  return (
    <section className={styles.section} data-testid="member-inventory-section" aria-label="我的海外库存">
      <header className={styles.sectionHead}>
        <span className={styles.sectionIcon}><Boxes size={17} aria-hidden /></span>
        <h2 className={styles.sectionTitle}>海外库存</h2>
        <Link className={`${surface.button} ${styles.sectionLink}`} href="/dashboard/inventory?source=overseas">
          查看商品库存 <ArrowRight size={14} aria-hidden />
        </Link>
      </header>

      {error ? (
        <div className={styles.error} role="status">{error} <a href="/dashboard">重试</a></div>
      ) : summary ? (
        <>
          <div className={styles.metrics}>
            <div className={styles.metric}>
              <span>实物数量</span>
              <strong data-testid="member-inventory-onhand">{quantity(summary.onHand)}</strong>
            </div>
            <div className={styles.metric}>
              <span>可售数量</span>
              <strong data-testid="member-inventory-available">{quantity(summary.available)}</strong>
              {summary.availableUnknownRows > 0 ? (
                <small>{summary.availableUnknownRows} 条可售缺失未计入</small>
              ) : null}
            </div>
            <div className={styles.metric}>
              <span>数据时间</span>
              <strong className={styles.timeValue} data-testid="member-inventory-time">
                {time(summary.dataTime)}
              </strong>
              <small>{summary.contributingWarehouseCount} 仓参与汇总</small>
            </div>
            {summary.canViewAmount ? (
              <div className={styles.metric}>
                <span>已知估算货值</span>
                <strong data-testid="member-inventory-value">
                  {summary.amountError ? '读取失败' : (summary.estimatedValueCny ?? <span data-unknown="true">未提供</span>)}
                </strong>
                {summary.amountError || summary.missingCostProducts > 0 ? (
                  <small data-testid="member-inventory-missing-cost">
                    {summary.amountError || `${summary.missingCostProducts} 款缺价未计入`}
                  </small>
                ) : null}
              </div>
            ) : null}
          </div>

          {summary.warehouses.length === 0 ? (
            <EmptyState title="暂无授权仓库" hint="当前账号还没有库存仓库范围，请联系管理员分配。" />
          ) : (
            <div className={styles.tableWrap}>
              <table className={styles.table} data-testid="member-inventory-table">
                <thead>
                  <tr>
                    <th scope="col">仓库</th>
                    <th scope="col">市场</th>
                    <th scope="col" className={styles.num}>实物</th>
                    <th scope="col" className={styles.num}>可售</th>
                    <th scope="col">数据时间</th>
                    {summary.canViewAmount ? <th scope="col" className={styles.num}>估算货值</th> : null}
                    <th scope="col">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.warehouses.map((row) => (
                    <tr key={row.warehouseId} data-testid="member-inventory-row" data-warehouse-id={row.warehouseId}>
                      <td>
                        <ActionLink
                          href={`/dashboard/inventory?source=overseas&view=warehouse&warehouse=${encodeURIComponent(row.warehouseId)}`}
                        >
                          {row.name}
                        </ActionLink>
                        {row.unmappedRows > 0 ? <small className={styles.cellSub}>{row.unmappedRows} 条未对应未计入</small> : null}
                      </td>
                      <td>{row.market ? marketLabel(row.market) : <span className={styles.muted}>市场待确认</span>}</td>
                      <td className={styles.num} data-label="实物" data-field="onHand">
                        {quantity(row.onHand)}
                        {row.pendingProductCount > 0
                          ? (
                            <small className={styles.cellSub}>
                              {row.pendingUnitConflictCount > 0
                                ? `已排除 ${row.pendingUnitConflictCount} 款多单位`
                                : `已排除 ${row.pendingProductCount} 款待核`}
                            </small>
                          )
                          : null}
                      </td>
                      <td className={styles.num} data-label="可售" data-field="available">
                        {quantity(row.available)}
                        {row.pendingProductCount > 0
                          ? (
                            <small className={styles.cellSub}>
                              {row.pendingUnitConflictCount > 0
                                ? `已排除 ${row.pendingUnitConflictCount} 款多单位`
                                : row.pendingAvailable === null
                                  ? `待核 ${row.pendingProductCount} 款（数量缺失）`
                                  : `待核可售 ${formatHomeQuantity(row.pendingAvailable)}`}
                            </small>
                          )
                          : row.availableUnknownRows > 0
                            ? <small className={styles.cellSub}>{row.availableUnknownRows} 条缺失</small>
                            : null}
                      </td>
                      <td data-label="数据时间" data-field="dataTime">{time(row.dataTime)}</td>
                      {summary.canViewAmount ? (
                        <td className={styles.num} data-label="估算货值" data-field="value">
                          {row.estimatedValueCny ?? <span data-unknown="true">未提供</span>}
                          {row.pendingUnitConflictCount > 0
                            ? <small className={styles.cellSub}>已排除多单位</small>
                            : row.missingCostProducts > 0
                              ? <small className={styles.cellSub}>{row.missingCostProducts} 款缺价</small>
                              : null}
                        </td>
                      ) : null}
                      <td>
                        <ActionLink
                          href={`/dashboard/inventory?source=overseas&view=warehouse&warehouse=${encodeURIComponent(row.warehouseId)}`}
                        >
                          查看 <ArrowRight size={13} aria-hidden />
                        </ActionLink>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {summary.pendingProductCount > 0 ? (
            <section className={styles.pendingBox} data-testid="member-inventory-pending">
              <header className={styles.pendingHead}>
                <strong>待核商品 {summary.pendingProductCount} 款（未计入首页合计）</strong>
                <span>
                  {summary.pendingUnitConflictProductCount > 0 ? (
                    <>
                      {summary.pendingProductCount > summary.pendingUnitConflictProductCount
                        ? `单单位待核实物 ${formatHomeQuantity(summary.pendingOnHand)} · 可售 ${formatHomeQuantity(summary.pendingAvailable)}；`
                        : ''}
                      {summary.pendingUnitConflictProductCount} 款多单位不合计
                    </>
                  ) : (
                    <>
                      原始待核：实物 {formatHomeQuantity(summary.pendingOnHand)}
                      {' · '}可售 {formatHomeQuantity(summary.pendingAvailable)}
                    </>
                  )}
                </span>
              </header>
              <div className={styles.tableWrap}>
                <table className={styles.table} data-testid="member-inventory-pending-table">
                  <thead>
                    <tr>
                      <th scope="col">商品</th>
                      <th scope="col">授权仓</th>
                      <th scope="col">待核原因</th>
                      <th scope="col" className={styles.num}>待核实</th>
                      <th scope="col" className={styles.num}>待核可售</th>
                    </tr>
                  </thead>
                  <tbody>
                    {summary.pendingProducts.map((product) => (
                      <tr
                        key={product.itemId}
                        data-testid="member-pending-product"
                        data-item-id={product.itemId}
                        data-unit-conflict={product.unitConflict ? 'true' : 'false'}
                      >
                        <td>
                          <span className={styles.productCode}>{product.iceCode ?? '缺货号'}</span>
                          <small className={styles.cellSub}>{product.nameCn ?? '未命名商品'}</small>
                        </td>
                        <td>{product.warehouseNames.join('、')}</td>
                        <td>{product.reasons.join(' · ')}</td>
                        <td data-label="待核实物" className={styles.num}>
                          {product.unitConflict ? (
                            <>
                              <span className={styles.pendingText}>多单位，不合计</span>
                              <PendingUnitBreakdown product={product} field="onHand" />
                            </>
                          ) : (
                            <>
                              {formatHomeQuantity(product.pendingOnHand)}
                              {pendingUnitLabel(product)}
                            </>
                          )}
                        </td>
                        <td data-label="待核可售" className={styles.num}>
                          {product.unitConflict ? (
                            <>
                              <span className={styles.pendingText}>多单位，不合计</span>
                              <PendingUnitBreakdown product={product} field="available" />
                            </>
                          ) : (
                            <>
                              {formatHomeQuantity(product.pendingAvailable)}
                              {pendingUnitLabel(product)}
                            </>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

async function ShipmentSection({ result }: { result: NonNullable<MemberOverviewSections['shipment']> }) {
  const { data: summary, error } = await result;
  return (
    <section className={styles.section} data-testid="member-shipment-section" aria-label="我的物流在途">
      <header className={styles.sectionHead}>
        <span className={styles.sectionIcon}><Ship size={17} aria-hidden /></span>
        <h2 className={styles.sectionTitle}>物流在途</h2>
        <Link className={`${surface.button} ${styles.sectionLink}`} href="/dashboard/in-transit">
          查看物流在途 <ArrowRight size={14} aria-hidden />
        </Link>
      </header>

      {error ? (
        <div className={styles.error} role="status">{error} <a href="/dashboard">重试</a></div>
      ) : summary ? (
        <>
          <div className={styles.metrics}>
            <div className={styles.metric}>
              <span>当前货票</span>
              <strong data-testid="member-shipment-tickets">{formatHomeQuantity(summary.ticketCount)}</strong>
            </div>
            <div className={styles.metric}>
              <span>已知剩余在途</span>
              <strong data-testid="member-shipment-remaining">
                {summary.ticketCount === 0 ? 0 : (summary.knownRemaining === null ? '待核' : formatHomeQuantity(summary.knownRemaining))}
              </strong>
            </div>
            <div className={styles.metric}>
              <span>待核明细</span>
              <strong data-testid="member-shipment-pending">{formatHomeQuantity(summary.pendingItemCount)}</strong>
            </div>
            <div className={styles.metric}>
              <span>最近成功读取</span>
              <strong className={styles.timeValue} data-testid="member-shipment-time">
                {time(summary.latestReadAt)}
              </strong>
            </div>
          </div>

          {summary.markets.length === 0 ? (
            <EmptyState title="暂无授权物流市场" hint="当前账号还没有物流市场范围，请联系管理员分配。" />
          ) : (
            <div className={styles.tableWrap}>
              <table className={styles.table} data-testid="member-shipment-table">
                <thead>
                  <tr>
                    <th scope="col">市场</th>
                    <th scope="col" className={styles.num}>当前货票</th>
                    <th scope="col" className={styles.num}>已知剩余在途</th>
                    <th scope="col" className={styles.num}>待核明细</th>
                    <th scope="col">最近成功读取</th>
                    <th scope="col">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.markets.map((row) => (
                    <tr key={row.market} data-testid="member-shipment-row" data-market={row.market}>
                      <td>
                        <ActionLink href={`/dashboard/in-transit?market=${encodeURIComponent(row.market)}`}>
                          {row.market}
                        </ActionLink>
                        <small className={styles.cellSub}>{row.itemCount} 条明细</small>
                      </td>
                      <td className={styles.num} data-label="当前货票" data-field="tickets">{formatHomeQuantity(row.ticketCount)}</td>
                      <td className={styles.num} data-label="已知剩余在途" data-field="remaining">
                        {row.ticketCount === 0 ? 0 : (row.knownRemaining === null ? <span data-unknown="true">待核</span> : formatHomeQuantity(row.knownRemaining))}
                      </td>
                      <td className={styles.num} data-label="待核明细" data-field="pending">
                        {row.pendingItemCount > 0
                          ? <span className={styles.pendingText}>{formatHomeQuantity(row.pendingItemCount)}</span>
                          : 0}
                      </td>
                      <td data-label="最近成功读取" data-field="latestReadAt">{time(row.latestReadAt)}</td>
                      <td>
                        <ActionLink href={`/dashboard/in-transit?market=${encodeURIComponent(row.market)}`}>
                          查看货票 <ArrowRight size={13} aria-hidden />
                        </ActionLink>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      ) : null}
    </section>
  );
}

type DomesticRead = Promise<{ snapshot: InventoryDomesticSnapshotDto; monitor: ReturnType<typeof buildDomesticMonitor> } | null>;

async function MemberDomesticSection({ result }: { result: DomesticRead }) {
  const data = await result;
  return (
    <section className={styles.section} data-testid="member-domestic-inventory-section" aria-label="我的国内库存">
      <header className={styles.sectionHead}>
        <span className={styles.sectionIcon}><Warehouse size={17} aria-hidden /></span>
        <h2 className={styles.sectionTitle}>国内库存</h2>
        <Link className={`${surface.button} ${styles.sectionLink}`} href="/dashboard/inventory?source=domestic">
          查看国内库存 <ArrowRight size={14} aria-hidden />
        </Link>
      </header>
      {data?.snapshot.available ? (
        <span>聚水潭快照 · 已关联 {formatHomeQuantity(data.snapshot.linkedItemCount)} 款商品 · 文件日期 {data.snapshot.fileDates.map(({ fileDate }) => fileDate).join('、')}</span>
      ) : (
        <div className={styles.error} role="status">{data?.snapshot.reason ?? '国内库存快照读取失败'} <a href="/dashboard">重试</a></div>
      )}
      {data?.monitor.available ? <DomesticRiskLink count={data.monitor.rows.length} /> : null}
    </section>
  );
}

async function MemberOverviewRisks({
  domestic,
  risks,
}: {
  domestic: DomesticRead | null;
  risks: MemberOverviewSections['risks'];
}) {
  const [domesticData, overseas] = await Promise.all([domestic, risks]);
  return (
    <HomeRiskPanel domestic={domesticData?.monitor ?? null}>
      {risks ? <HomeInventoryRisks risks={overseas?.rows ?? null} valuationAvailable={overseas?.valuationAvailable ?? false} member /> : null}
    </HomeRiskPanel>
  );
}

function SectionLoading({ label }: { label: string }) {
  return <section className={styles.section} aria-label={label}><LoadingRows /></section>;
}

export function MemberOverviewPage({
  canViewInventory,
  canViewShipment,
  domestic = null,
  domesticAlerts,
  sections,
  accessError = null,
}: {
  canViewInventory: boolean;
  canViewShipment: boolean;
  domestic?: Promise<InventoryDomesticSnapshotDto> | null;
  domesticAlerts?: ReactNode;
  sections?: MemberOverviewSections;
  accessError?: string | null;
}) {
  const hasAny = domestic || canViewInventory || canViewShipment;
  const domesticRead = domestic?.then((snapshot) => ({ snapshot, monitor: buildDomesticMonitor(snapshot) })).catch(() => null) ?? null;
  return (
    <div className={styles.page} data-testid="member-overview-page">


      {accessError ? (
        <section className={styles.error} role="status" data-testid="member-overview-access-error">
          {accessError} <a href="/dashboard">重试</a>
        </section>
      ) : !hasAny ? (
        <section className={styles.emptyState} data-testid="member-overview-empty">
          <span className={styles.emptyIcon}><ShieldAlert size={24} aria-hidden /></span>
          <h2>暂无库存或物流授权</h2>
          <p>请联系管理员分配国内库存、海外仓库或物流市场。</p>
        </section>
      ) : (
        <>
          {domesticAlerts}
          {domesticRead ? (
            <Suspense fallback={<SectionLoading label="国内库存" />}>
              <MemberDomesticSection result={domesticRead} />
            </Suspense>
          ) : null}
          {sections?.inventory ? (
            <Suspense fallback={<SectionLoading label="海外库存" />}>
              <InventorySection result={sections.inventory} />
            </Suspense>
          ) : (
            <section className={styles.notGranted} data-testid="member-inventory-not-granted">
              <Warehouse size={16} aria-hidden />
              <span>当前账号未获授库存仓库，暂不显示海外库存。</span>
            </section>
          )}
          {sections?.shipment ? (
            <Suspense fallback={<SectionLoading label="物流在途" />}>
              <ShipmentSection result={sections.shipment} />
            </Suspense>
          ) : (
            <section className={styles.notGranted} data-testid="member-shipment-not-granted">
              <Ship size={16} aria-hidden />
              <span>当前账号未获授物流市场，暂不显示物流在途。</span>
            </section>
          )}
          {sections?.risks || domesticRead ? (
            <Suspense fallback={<SectionLoading label="库存风险" />}>
              <MemberOverviewRisks domestic={domesticRead} risks={sections?.risks ?? null} />
            </Suspense>
          ) : null}
        </>
      )}
    </div>
  );
}
