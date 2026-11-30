import Link from 'next/link';
import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';
import styles from './data-surface.module.css';

export const actionButtonClassName = `${styles.button} ${styles.buttonSmall} ${styles.actionButton}`;

export function ActionLink({ className, ...props }: ComponentProps<typeof Link>) {
  return <Link {...props} className={cn(actionButtonClassName, className)} />;
}
