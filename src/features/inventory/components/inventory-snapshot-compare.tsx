'use client';

import Link from 'next/link';
import { useContext, useEffect, useMemo, useRef, useState, useTransition } from 'react';
import { ArrowRightLeft, Loader2 } from 'lucide-react';
import { LoadingRows, EmptyState, SearchField, SelectMenu } from '@/ui/ice-v4/data-surface';
import surface from '@/ui/ice-v4/data-surface.module.css';
import { marketLabel } from '@/features/overview/markets';
import { verifyWorkspaceReadScope, WorkspaceReadRegistry } from '@/ui/ice-v4/workspace-read-view';
import {
  buildInventorySnapshotHref,
  formatTimestamp,
  inventoryPageNumbers,
  inventoryPageRange,
  type InventoryQueryState,
} from '../model';
import type {
  InventorySnapshotBatchDto,
  InventorySnapshotBatchesDto,
  InventorySnapshotCompareDto,
  InventorySnapshotCompareSideDto,
  InventoryWarehouseDto,
} from '../types';
import { compareInventorySnapshotsAction, listSnapshotCompareBatchesAction } from '../server/actions';
import styles from './inventory.module.css';

function quantity(value: number | null): string {
  return value === null ? '未提供' : value.toLocaleString('zh-CN');
}

function diffText(value: number | null | undefined) {
  if (value == null) return <span data-unknown="true">未提供</span>;
  return <span data-delta={Math.sign(value)}>{value === 0 ? '0' :
    value > 0 ? `+${value.toLocaleString('zh-CN')}` : `−${Math.abs(value).toLocaleString('zh-CN')}`}</span>;
}

function skuText(side: InventorySnapshotCompareSideDto): string {
  if (!side.seen || side.rows.length === 0) return '本批未见';
  return [...new Set(side.rows.map((row) => row.externalSku))].join('、');
}

function unitTotals(side: InventorySnapshotCompareSideDto, key: 'onHand' | 'available'): string {
  if (!side.seen || side.units.length === 0) return '—';
  return side.units
    .map((unit) => `${unit.unit ?? '单位未提供'} ${quantity(unit[key])}`)
    .join('；');
}

function stateLabel(state: InventorySnapshotCompareDto['state']): string {
  if (state === 'ok') return '可直接比较';
  if (state === 'missing') return '一侧未见';
  if (state === 'attribution_changed') return '归属改变';
  if (state === 'unit_mismatch') return '单位不一致';
  if (state === 'multiple_sku') return '同仓多 SKU 待核';
  if (state === 'quantity_missing') return '数量缺失';
  return '不可比较';
}

export type SnapshotCompareCache = Map<string, {
  until: number;
  scope: string;
  warehouseId: string;
  code: string;
  page: number;
  batchPage: InventorySnapshotBatchesDto;
  batchA: InventorySnapshotBatchDto;
  batchB: InventorySnapshotBatchDto;
  result: InventorySnapshotCompareDto;
}>;

export function InventorySnapshotCompare({
  query,
  warehouses,
  initialWarehouseId,
  cache,
  onOpenBatch,
}: {
  query: InventoryQueryState;
  warehouses: InventoryWarehouseDto[];
  initialWarehouseId: string;
  cache: SnapshotCompareCache;
  onOpenBatch: () => void;
}) {
  const confirmed = useMemo(() => warehouses.filter((warehouse) => warehouse.status === 'confirmed'), [warehouses]);
  const scope = useContext(WorkspaceReadRegistry)?.scope ?? null;
  const cacheAvailable = useRef(true);
  const activeBatchPage = useRef<{ warehouseId: string; page: number } | null>(null);
  const [warehouseId, setWarehouseId] = useState(initialWarehouseId || confirmed[0]?.id || '');
  const [code, setCode] = useState('');
  const [page, setPage] = useState(1);
  const [batchPage, setBatchPage] = useState<InventorySnapshotBatchesDto | null>(null);
  const [batchA, setBatchA] = useState<InventorySnapshotBatchDto | null>(null);
  const [batchB, setBatchB] = useState<InventorySnapshotBatchDto | null>(null);
  const [result, setResult] = useState<InventorySnapshotCompareDto | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [batchRetry, setBatchRetry] = useState(0);
  const [loading, startLoading] = useTransition();
  const [comparing, startCompare] = useTransition();

  useEffect(() => {
    if (!warehouseId) return;
    if (activeBatchPage.current?.warehouseId === warehouseId && activeBatchPage.current.page === page) return;
    let cancelled = false;
    const controller = new AbortController();
    startLoading(async () => {
      const saved = cacheAvailable.current ? cache.get(initialWarehouseId) : undefined;
      if (saved && scope && saved.scope === scope && saved.until > Date.now()
        && confirmed.some((warehouse) => warehouse.id === saved.warehouseId)
        && await verifyWorkspaceReadScope(scope, controller.signal)) {
        if (cancelled) return;
        cacheAvailable.current = false;
        activeBatchPage.current = { warehouseId: saved.warehouseId, page: saved.page };
        setWarehouseId(saved.warehouseId);
        setPage(saved.page);
        setCode(saved.code);
        setBatchPage(saved.batchPage);
        setBatchA(saved.batchA);
        setBatchB(saved.batchB);
        setResult(saved.result);
        return;
      }
      if (cancelled) return;
      cacheAvailable.current = false;
      const response = await listSnapshotCompareBatchesAction({ warehouseId, page });
      if (cancelled) return;
      if (!response.ok) {
        setBatchPage(null);
        setResult(null);
        setMessage(response.message);
        return;
      }
      activeBatchPage.current = { warehouseId, page };
      setBatchPage(response.data);
      setBatchA((current) => current ?? response.data.batches[0] ?? null);
      setBatchB((current) => current ?? response.data.batches[1] ?? null);
      setMessage(null);
    });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [batchRetry, cache, confirmed, initialWarehouseId, page, scope, warehouseId]);

  const warehouseOptions = confirmed.map((warehouse) => ({
    value: warehouse.id,
    label: `${warehouse.name}${warehouse.market ? `（${marketLabel(warehouse.market)}）` : ''}`,
  }));
  const batchChoices = [...(batchPage?.batches ?? [])];
  // 保留已选批次作为显示选项，可跨任意两页比较。
  for (const batch of [batchA, batchB]) {
    if (batch && !batchChoices.some((entry) => entry.batchId === batch.batchId)) batchChoices.push(batch);
  }
  const batchOptions = batchChoices.map((batch) => ({
    value: batch.batchId,
    label: `${formatTimestamp(batch.observationAt) || '时间未提供'} · ${batch.rowCount} 行`,
  }));
  const range = batchPage
    ? inventoryPageRange(batchPage.batchTotal, batchPage.limit, Math.floor(batchPage.offset / Math.max(1, batchPage.limit)) + 1)
    : null;

  function selectWarehouse(next: string) {
    if (next === warehouseId) return;
    setWarehouseId(next);
    setPage(1);
    setBatchPage(null);
    setBatchA(null);
    setBatchB(null);
    setResult(null);
    setMessage(null);
  }

  function selectBatch(id: string, setBatch: (batch: InventorySnapshotBatchDto | null) => void) {
    setBatch(batchChoices.find((batch) => batch.batchId === id) ?? null);
    setResult(null);
    setMessage(null);
  }

  function submit() {
    if (!batchA || !batchB) return;
    setMessage(null);
    startCompare(async () => {
      const saved = cache.get(initialWarehouseId);
      if (scope && saved?.scope === scope && saved.until > Date.now() && saved.warehouseId === warehouseId
        && saved.code === code.trim().toUpperCase() && saved.batchA.batchId === batchA.batchId && saved.batchB.batchId === batchB.batchId
        && await verifyWorkspaceReadScope(scope)) {
        setResult(saved.result);
        return;
      }
      const response = await compareInventorySnapshotsAction({ warehouseId, code, batchA: batchA.batchId, batchB: batchB.batchId });
      if (!response.ok || !response.data) {
        setResult(null);
        setMessage(response.message ?? '对比读取失败');
        return;
      }
      setResult(response.data);
      if (response.data.ok && scope && batchPage) {
        cache.clear();
        cache.set(initialWarehouseId, {
          until: Date.now() + 30_000, scope, warehouseId, code: code.trim().toUpperCase(), page, batchPage, batchA, batchB,
          result: response.data,
        });
      }
      if (!response.data.ok) setMessage(response.message ?? response.data.reasons[0] ?? '没有读到可对比的批次事实。');
    });
  }

  function batchHref(batchId: string): string {
    return buildInventorySnapshotHref(
      { ...query, snapWarehouse: warehouseId },
      { snapWarehouse: warehouseId, snapBatch: batchId, snapQ: '', snapPage: 1, snapBPage: 0 },
    );
  }

  return (
    <section className={styles.panel} data-testid="inventory-snapshot-compare">
      <div className={styles.panelBar}>
        <strong>两次快照对比</strong>
        <span className={styles.pageStatus}>按批次当时保存的商品归属与单位比较</span>
      </div>

      <div className={styles.compareForm}>
        <div className="required-control"><span className="required-label">仓库</span>
        <SelectMenu
          value={warehouseId}
          onChange={selectWarehouse}
          options={warehouseOptions}
          ariaLabel="选择对比仓库"
          testId="inventory-compare-warehouse"
          disabled={warehouseOptions.length === 0 || comparing}
        />
        </div>
        <div className="required-control"><span className="required-label">ICE 货号</span>
        <SearchField
          value={code}
          onChange={setCode}
          placeholder="输入 ICE 货号，如 WM0094"
          ariaLabel="输入 ICE 货号"
          testId="inventory-compare-code"
          pending={comparing}
        />
        </div>
        <div className="required-control"><span className="required-label">第一次观测批次</span>
        <SelectMenu
          value={batchA?.batchId ?? ''}
          onChange={(id) => selectBatch(id, setBatchA)}
          options={batchOptions}
          ariaLabel="选择第一次观测批次"
          testId="inventory-compare-batch-a"
          disabled={batchOptions.length === 0 || loading || comparing}
        />
        </div>
        <div className="required-control"><span className="required-label">第二次观测批次</span>
        <SelectMenu
          value={batchB?.batchId ?? ''}
          onChange={(id) => selectBatch(id, setBatchB)}
          options={batchOptions}
          ariaLabel="选择第二次观测批次"
          testId="inventory-compare-batch-b"
          disabled={batchOptions.length === 0 || loading || comparing}
        />
        </div>
        <button
          type="button"
          className={`${surface.button} ${surface.buttonPrimary}`}
          onClick={submit}
          disabled={comparing || loading || !warehouseId || !code.trim() || !batchA || !batchB}
          data-testid="inventory-compare-submit"
        >
          {comparing ? <Loader2 size={16} strokeWidth={1.8} className={styles.refreshSpinning} aria-hidden /> : <ArrowRightLeft size={16} strokeWidth={1.8} aria-hidden />}
          对比两次观测
        </button>
      </div>

      {range && range.pageCount > 1 ? (
        <div className={styles.pagerBar}>
          <div className={surface.pager} data-testid="inventory-compare-pagination">
            <span className={surface.pagerInfo} aria-live="polite">
              批次第 {range.from}–{range.to} 个 · 共 {range.total} 批
            </span>
            <nav className={surface.pagerNav} aria-label="对比可选批次分页">
              {inventoryPageNumbers(range.page, range.pageCount).map((value, index) => value === 'gap' ? (
                <span key={`gap-${index}`} className={surface.pageGap}>…</span>
              ) : value === range.page ? (
                <span key={value} className={`${surface.pageBtn} ${surface.pageBtnCurrent}`} aria-current="page">{value}</span>
              ) : (
                <button
                  key={value}
                  type="button"
                  className={surface.pageBtn}
                  aria-label={`批次第 ${value} 页`}
                  disabled={loading || comparing}
                  onClick={() => setPage(value)}
                >
                  {value}
                </button>
              ))}
            </nav>
          </div>
        </div>
      ) : null}

      {message ? (
        <p className={styles.inlineError} role="alert" data-testid="inventory-compare-message">
          {message}
          {!result && <button type="button" onClick={() => {
            if (batchPage) submit();
            else setBatchRetry(count => count + 1);
          }}>重试</button>}
        </p>
      ) : null}

      {loading || comparing ? (
        <LoadingRows />
      ) : result?.ok && result.a && result.b ? (
        <div className={styles.compareResult} data-testid="inventory-compare-result">
          <div className={styles.compareSummary}>
            <div>
              <strong data-testid="inventory-compare-item">
                {result.item?.iceCode} · {result.item?.nameCn || '名称未提供'}
              </strong>
              <small>
                {result.warehouse?.warehouseName}
                {result.warehouse?.market ? `（${marketLabel(result.warehouse.market)}）` : ''}
                {' · '}
                {stateLabel(result.state)}
              </small>
            </div>
            <code className={styles.compareCode}>{result.code}</code>
          </div>

          <div className={styles.tableScroll} tabIndex={0} data-testid="inventory-compare-table-scroll">
            <table className={`${styles.table} ${styles.compareTable}`}>
              <thead>
                <tr>
                  <th>项目</th>
                  <th>基准批次（A）</th>
                  <th>对比批次（B）</th>
                  <th>差额（B − A）</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">观测时间</th>
                  <td data-label="基准批次" data-testid="inventory-compare-a-time">{formatTimestamp(result.a.observationAt) || '未提供'}</td>
                  <td data-label="对比批次" data-testid="inventory-compare-b-time">{formatTimestamp(result.b.observationAt) || '未提供'}</td>
                  <td data-label="差额">—</td>
                </tr>
                <tr>
                  <th scope="row">来源 SKU</th>
                  <td data-label="基准批次" data-testid="inventory-compare-a-sku">{skuText(result.a)}</td>
                  <td data-label="对比批次" data-testid="inventory-compare-b-sku">{skuText(result.b)}</td>
                  <td data-label="差额">—</td>
                </tr>
                <tr>
                  <th scope="row">实物库存</th>
                  <td data-label="基准批次" data-testid="inventory-compare-a-onhand">{unitTotals(result.a, 'onHand')}</td>
                  <td data-label="对比批次" data-testid="inventory-compare-b-onhand">{unitTotals(result.b, 'onHand')}</td>
                  <td data-label="差额" data-testid="inventory-compare-diff-onhand">{diffText(result.diff?.onHand)}</td>
                </tr>
                <tr>
                  <th scope="row">可售库存</th>
                  <td data-label="基准批次" data-testid="inventory-compare-a-available">{unitTotals(result.a, 'available')}</td>
                  <td data-label="对比批次" data-testid="inventory-compare-b-available">{unitTotals(result.b, 'available')}</td>
                  <td data-label="差额" data-testid="inventory-compare-diff-available">{diffText(result.diff?.available)}</td>
                </tr>
                <tr>
                  <th scope="row">单位</th>
                  <td data-label="基准批次">{result.a.seen ? (result.a.units.map((unit) => unit.unit ?? '未提供').join(' / ') || '未提供') : '—'}</td>
                  <td data-label="对比批次">{result.b.seen ? (result.b.units.map((unit) => unit.unit ?? '未提供').join(' / ') || '未提供') : '—'}</td>
                  <td data-label="差额">{result.unit ?? '不可相减'}</td>
                </tr>
              </tbody>
            </table>
          </div>

          {result.reasons.length > 0 ? (
            <div className={styles.compareReasons} data-testid="inventory-compare-reasons">
              <strong>为什么不能直接相减或需要待核</strong>
              <ul>
                {result.reasons.map((reason) => <li key={reason}>{reason}</li>)}
              </ul>
            </div>
          ) : null}

          <div className={styles.compareLinks}>
            <Link className={surface.button} href={batchHref(result.a.batchId)} onNavigate={onOpenBatch} data-testid="inventory-compare-open-a">
              打开第一次观测批次
            </Link>
            <Link className={surface.button} href={batchHref(result.b.batchId)} onNavigate={onOpenBatch} data-testid="inventory-compare-open-b">
              打开第二次观测批次
            </Link>
          </div>

          {result.a.rows.length > 0 || result.b.rows.length > 0 ? (
            <div className={styles.tableScroll} tabIndex={0}>
              <table className={`${styles.table} ${styles.compareTable}`} data-testid="inventory-compare-rows">
                <thead>
                  <tr>
                    <th>批次</th>
                    <th>来源 SKU</th>
                    <th>单位</th>
                    <th>实物</th>
                    <th>可售</th>
                    <th>原文件行</th>
                  </tr>
                </thead>
                <tbody>
                  {[result.a, result.b].flatMap((side, sideIndex) => side.rows.map((row) => (
                    <tr key={`${sideIndex}-${row.externalSku}`}>
                      <td data-label="批次">{sideIndex === 0 ? 'A' : 'B'}</td>
                      <td data-label="来源SKU"><strong className={styles.rowTitle}>{row.externalSku}</strong></td>
                      <td data-label="单位">{row.unit ?? '未提供'}</td>
                      <td data-label="实物">{quantity(row.onHand)}</td>
                      <td data-label="可售">{quantity(row.warehouseAvailable)}</td>
                      <td data-label="原表行">{row.excelRow ?? '未提供'}</td>
                    </tr>
                  )))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      ) : result && !result.ok ? (
        <div className={styles.snapshotEmpty} data-testid="inventory-compare-unavailable">
          <EmptyState title="这次对比读不到完整事实" hint={result.reasons.join('；') || '请检查货号与批次后重试。'} />
        </div>
      ) : (
        <div className={styles.snapshotEmpty} data-testid="inventory-compare-empty">
          <EmptyState
            title="选择仓库、输入 ICE 货号、选两个批次"
            hint="对比只读已发布的历史快照，不会改写当前库存。一侧未见或单位不一致时会保留原数并说明原因。"
          />
        </div>
      )}
    </section>
  );
}
