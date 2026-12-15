import Link from 'next/link';
import { INTEGRATION_CALLS_HREF } from '../integration-calls-query';
import styles from './operations.module.css';

export function OperationsSections({ current }: { current: 'business' | 'calls' }) {
  return (
    <nav className={styles.tabs} data-segments="" aria-label="操作记录分类">
      <Link
        className={current === 'business' ? `${styles.tab} ${styles.tabActive}` : styles.tab}
        href="/dashboard/operations"
        aria-current={current === 'business' ? 'page' : undefined}
      >
        业务记录
      </Link>
      <Link
        className={current === 'calls' ? `${styles.tab} ${styles.tabActive}` : styles.tab}
        href={INTEGRATION_CALLS_HREF}
        aria-current={current === 'calls' ? 'page' : undefined}
      >
        接口调用
      </Link>
    </nav>
  );
}
