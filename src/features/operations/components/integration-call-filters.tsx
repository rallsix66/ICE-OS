'use client';

import { useOptimistic, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { SelectMenu } from '@/ui/ice-v4/data-surface';
import surface from '@/ui/ice-v4/data-surface.module.css';
import { callsHref, type CallsQuery } from '../integration-calls-query';
import styles from './operations.module.css';

const protocols = [
  { value: '', label: '全部接口' },
  { value: 'rest', label: 'REST API' },
  { value: 'mcp', label: 'MCP' },
];
const outcomes = [
  { value: '', label: '全部结果' },
  { value: 'success', label: '成功' },
  { value: 'failure', label: '失败' },
];

export function IntegrationCallFilters({ query }: { query: CallsQuery }) {
  const router = useRouter();
  const [selection, setSelection] = useOptimistic(query);
  const [pending, startTransition] = useTransition();

  function navigate(next: CallsQuery) {
    startTransition(() => {
      setSelection(next);
      router.replace(callsHref(next), { scroll: false });
    });
  }

  return (
    <div className={styles.callFilters} role="group" aria-label="筛选接口调用" aria-busy={pending}>
      <SelectMenu
        value={selection.protocol ?? ''}
        options={protocols}
        ariaLabel="接口类型"
        onChange={(value) => navigate({
          ...selection, protocol: value === 'rest' || value === 'mcp' ? value : undefined, page: 1,
        })}
      />
      <SelectMenu
        value={selection.outcome ?? ''}
        options={outcomes}
        ariaLabel="调用结果"
        onChange={(value) => navigate({
          ...selection, outcome: value === 'success' || value === 'failure' ? value : undefined, page: 1,
        })}
      />
      {selection.protocol || selection.outcome ? (
        <button type="button" className={surface.button} onClick={() => navigate({ page: 1 })}>清空</button>
      ) : null}
    </div>
  );
}
