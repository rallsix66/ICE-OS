import styles from './loading.module.css';

export default function DashboardLoading() {
  return (
    <div className={styles.skeleton} data-workspace-loading>
      <p className={styles.status} role="status">正在加载页面</p>
      <div className={styles.panel} aria-hidden="true">
        {Array.from({ length: 5 }, (_, index) => <div key={index} className={styles.row} />)}
      </div>
    </div>
  );
}
