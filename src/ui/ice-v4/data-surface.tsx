'use client';

import { ChoiceField, type SelectMenuOption } from '@/components/ui/choice-field';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { ChevronDown, Loader2, Search, X } from 'lucide-react';
import styles from './data-surface.module.css';

export type SurfaceTone = 'green' | 'amber' | 'red' | 'blue' | 'neutral';

/** 页面主标题：一页只出现一次，替代原来外壳里的 eyebrow + 副标题。 */
export function PageHeading({
  title,
  meta,
  actions,
}: {
  title: string;
  meta?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className={styles.pageHeading}>
      <div>
        <h1 className={styles.pageTitle}>{title}</h1>
        {meta ? <p className={styles.pageMeta}>{meta}</p> : null}
      </div>
      {actions ? <div className={styles.pageActions}>{actions}</div> : null}
    </header>
  );
}

/** 统一搜索框：输入即回调，可清空；pending 时只显示转圈图标，不写“搜索中”小字。 */
export function SearchField({
  value,
  onChange,
  onClear,
  placeholder,
  ariaLabel,
  testId,
  name,
  submit = false,
  pending = false,
}: {
  value: string;
  onChange: (value: string) => void;
  onClear?: () => void;
  placeholder: string;
  ariaLabel: string;
  testId?: string;
  name?: string;
  submit?: boolean;
  pending?: boolean;
}) {
  const Container = submit ? 'div' : 'label';
  return (
    <Container className={styles.search} data-testid={testId}
      onPointerDown={submit ? event => {
        if (event.target === event.currentTarget && event.button === 0) {
          event.preventDefault();
          event.currentTarget.querySelector('input')?.focus();
        }
      } : undefined}>
      {submit ? (
        <button type="submit" className={styles.searchSubmit} data-search-button="" aria-label={`提交${ariaLabel}`} disabled={pending}>
          <Search size={16} strokeWidth={1.7} aria-hidden />
        </button>
      ) : <Search size={16} strokeWidth={1.7} aria-hidden />}
      <input
        className={styles.searchInput}
        type="search"
        name={name}
        value={value}
        placeholder={placeholder}
        aria-label={ariaLabel}
        maxLength={120}
        autoComplete="off"
        onChange={(event) => onChange(event.target.value)}
      />
      {pending ? <Loader2 className={styles.searchBusy} size={14} strokeWidth={2} aria-hidden /> : null}
      {value ? (
        <button
          type="button"
          className={styles.searchClear}
          data-search-button=""
          aria-label="清空搜索"
          onClick={() => { onChange(''); onClear?.(); }}
        >
          <X size={14} strokeWidth={2} aria-hidden />
        </button>
      ) : null}
    </Container>
  );
}

export function PageSearch({ value, onChange, onSearch, placeholder, label, pending = false }: {
  value: string;
  onChange: (value: string) => void;
  onSearch: () => void;
  placeholder: string;
  label: string;
  pending?: boolean;
}) {
  return (
    <form role="search" aria-label={label} className={styles.pageSearch}
      onSubmit={event => { event.preventDefault(); onSearch(); }}>
      <SearchField value={value} onChange={onChange} placeholder={placeholder} ariaLabel={label} pending={pending} submit />
    </form>
  );
}

export type { SelectMenuOption } from '@/components/ui/choice-field';

export function SelectMenu({
  value,
  onChange,
  options,
  ariaLabel,
  testId,
  disabled = false,
  align = 'start',
}: {
  value: string;
  onChange: (value: string) => void;
  options: SelectMenuOption[];
  ariaLabel: string;
  testId?: string;
  disabled?: boolean;
  align?: 'start' | 'end';
}) {
  return (
    <ChoiceField value={value} onValueChange={onChange} options={options} align={align}
      aria-label={ariaLabel} data-testid={testId} disabled={disabled} />
  );
}

export function Checkbox({
  checked,
  indeterminate = false,
  onChange,
  label,
  ariaLabel,
  testId,
  disabled = false,
}: {
  checked: boolean;
  indeterminate?: boolean;
  onChange: (checked: boolean) => void;
  label?: ReactNode;
  ariaLabel?: string;
  testId?: string;
  disabled?: boolean;
}) {
  return (
    <label className={styles.checkboxLine} data-disabled={disabled ? 'true' : undefined}>
      <input
        type="checkbox"
        className={styles.checkboxInput}
        checked={checked}
        ref={(input) => { if (input) input.indeterminate = indeterminate; }}
        disabled={disabled}
        aria-label={ariaLabel}
        data-testid={testId}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className={styles.checkboxBox} aria-hidden />
      {label ? <span className={styles.checkboxLabel}>{label}</span> : null}
    </label>
  );
}

/** 折叠区：原生 details 语义 + 自绘箭头，不再出现系统三角和说明句。 */
export function Disclosure({
  summary,
  count,
  children,
  defaultOpen = false,
  testId,
  tone = 'neutral',
}: {
  summary: ReactNode;
  count?: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  testId?: string;
  tone?: 'neutral' | 'warn';
}) {
  return (
    <details className={styles.disclosure} data-tone={tone} open={defaultOpen} data-testid={testId}>
      <summary className={styles.disclosureSummary}>
        <ChevronDown className={styles.disclosureChevron} size={14} strokeWidth={1.5} aria-hidden />
        <span className={styles.disclosureLabel}>{summary}</span>
        {count !== undefined ? <span className={styles.disclosureCount}>{count}</span> : null}
      </summary>
      <div className={styles.disclosureBody}>{children}</div>
    </details>
  );
}

/** 状态点 + 短状态文字；状态只用词，不用句子解释。 */
export function StatusDot({ tone = 'neutral', children }: { tone?: SurfaceTone; children: ReactNode }) {
  return (
    <span className={styles.statusLine}>
      <span className={styles.statusDot} data-tone={tone} aria-hidden />
      <span>{children}</span>
    </span>
  );
}

/** 空态：一句标题 + 一句短提示，不放长解释。 */
export function displayFact(value: ReactNode) {
  if (value == null || value === '—' || value === '未提供') return <span data-unknown="true">未提供</span>;
  if (value === '待核' || value === '缺进货价' || value === '未上传') return <span data-unknown="true">{value}</span>;
  return value;
}

export function LoadingRows() {
  return (
    <div role="status" aria-label="读取中" className={styles.loading}>
      <span /><span /><span /><span />
    </div>
  );
}

export function ReadFailure({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role="alert" className={styles.failure}>
      {message}
      <button type="button" className={styles.button} onClick={onRetry}>重试</button>
    </div>
  );
}

export function EmptyState({
  title,
  hint,
  action,
}: {
  title: string;
  hint?: string;
  action?: ReactNode;
}) {
  return (
    <div className={styles.empty} role="status">
      <strong>{title}</strong>
      {hint ? <p>{hint}</p> : null}
      {action}
    </div>
  );
}

/** 简单筛选标签（可点击清除）；各页面自己拼 href。 */
export function FilterChip({ href, children, testId }: { href: string; children: ReactNode; testId?: string }) {
  return (
    <Link className={styles.chip} href={href} data-testid={testId}>
      {children}
      <X className={styles.chipClear} size={12} strokeWidth={2} aria-hidden />
    </Link>
  );
}
