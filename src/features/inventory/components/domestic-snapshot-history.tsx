import { ChoiceField } from '@/components/ui/choice-field';
import type { readDomesticHistory } from '../server/domestic-reads';
import styles from './inventory.module.css';

const dateTime = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Shanghai',
});

export function DomesticSnapshotHistory({ history, preview = false }: {
  preview?: boolean;
  history: Awaited<ReturnType<typeof readDomesticHistory>> | null;
}) {
  if (!history) return <p className={styles.inlineError} role="alert">国内库存批次读取失败。</p>;
  const { batches, batch, compare, selectionMissing } = history;
  if (!batches.length) return <p className={styles.panelNote}>暂无国内库存导入批次。</p>;
  const comparisonRows = new Map(compare?.rows.map((row) => [row.itemId, row]));
  const selectedIds = new Set(batch?.rows.map((row) => row.itemId));
  const rows = [
    ...(batch?.rows.map((current) => ({ current, previous: comparisonRows.get(current.itemId) })) ?? []),
    ...(batch && compare ? compare.rows.filter((row) => !selectedIds.has(row.itemId))
      .map((previous) => ({ current: undefined, previous })) : []),
  ];

  return (
    <section className={styles.panel} aria-label="国内库存历史快照">
      <form className={styles.panelBar} action={preview ? '/demo/ui-preview' : '/dashboard/inventory'}>
        {preview && <input type="hidden" name="view" value="inventory" />}
        <input type="hidden" name="snap" value="1" />
        <input type="hidden" name="source" value="domestic" />
        <strong>国内历史快照</strong>
        <label>查看批次 <ChoiceField aria-label="查看批次" name="domesticBatch" defaultValue={batch?.id ?? batches[0].id}>
          {batches.map((item) => (
            <option key={item.id} value={item.id}>{dateTime.format(new Date(item.createdAt))} · {item.fileName}</option>
          ))}
        </ChoiceField></label>
        <label>对比批次 <ChoiceField aria-label="对比批次" name="domesticCompare" defaultValue={compare?.id ?? ''}>
          <option value="">仅查看单批</option>
          {batches.map((item) => (
            <option key={item.id} value={item.id}>{dateTime.format(new Date(item.createdAt))} · {item.fileName}</option>
          ))}
        </ChoiceField></label>
        <button className={styles.primaryButton} type="submit">查看</button>
      </form>
      {selectionMissing ? <p className={styles.inlineError} role="alert">所选批次不存在。</p> : null}
      {batch ? (
        <div className={styles.tableWrap}>
          <table className={`${styles.table} ${styles.domesticCompare}`}>
            <thead><tr>
              <th scope="col">标准货号</th><th scope="col">品名</th>
              {compare ? <th scope="col">对比批次实物库存</th> : null}
              <th scope="col">实物库存</th><th scope="col">可用库存</th>
              {compare ? <th scope="col">实物变动</th> : null}
            </tr></thead>
            <tbody>{rows.map(({ current, previous }) => {
              const item = current ?? previous;
              const diff = current?.actual != null && previous?.actual != null ? current.actual - previous.actual : null;
              return (
                <tr key={item?.itemId} data-pending={Boolean(compare && diff === null)}>
                  <td data-label="标准货号"><code>{item?.iceCode}</code></td><td data-label="品名">{item?.nameCn ?? <span data-unknown="true">未提供</span>}</td>
                  {compare ? <td data-label="对比批次实物库存">{previous?.actual ?? <span data-unknown="true">未提供</span>}</td> : null}
                  <td data-label="实物库存">{current?.actual ?? <span data-unknown="true">未提供</span>}</td><td data-label="可用库存">{current?.available ?? <span data-unknown="true">未提供</span>}</td>
                  {compare ? <td data-label="实物变动">{diff === null ? <span data-unknown="true">未提供</span> : <span data-delta={Math.sign(diff)}>{diff > 0 ? `+${diff}` : diff}</span>}</td> : null}
                </tr>
              );
            })}</tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}
