import type { ReactNode } from 'react';
import styles from './page-transition.module.css';

/** 新页面内容挂载时淡入，布局壳和同页筛选状态由路由维护。 */
export function PageTransition({ children }: { children: ReactNode }) {
  return <div className={styles.surface} data-workspace-transition>{children}</div>;
}
