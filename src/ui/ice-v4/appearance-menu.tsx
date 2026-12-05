'use client';

import { ChevronDown, Monitor, Moon, Sun } from 'lucide-react';
import { useTheme } from 'next-themes';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import styles from './shell.module.css';

const modes = [
  { value: 'light', label: '日间模式', icon: Sun },
  { value: 'dark', label: '夜间模式', icon: Moon },
  { value: 'system', label: '跟随系统', icon: Monitor },
] as const;

export function AppearanceMenu({ location }: { location: 'sidebar' | 'header' }) {
  const { theme, setTheme } = useTheme();
  const sidebar = location === 'sidebar';
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        className={sidebar ? `${styles.utilityButton} ${styles.appearanceTrigger}` : styles.utilityButton}
        aria-label="外观设置"
        title="外观设置"
      >
        <Sun className={styles.lightIcon} size={17} strokeWidth={1.65} aria-hidden />
        <Moon className={styles.darkIcon} size={17} strokeWidth={1.65} aria-hidden />
        {sidebar ? (
          <>
            <span>外观</span>
            <ChevronDown className={styles.appearanceChevron} size={13} aria-hidden />
          </>
        ) : null}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        className={styles.appearanceMenu}
        side={sidebar ? 'top' : 'bottom'}
        align={sidebar ? 'start' : 'end'}
        sideOffset={8}
        aria-label="选择外观模式"
      >
        <DropdownMenuRadioGroup value={theme ?? 'system'} onValueChange={setTheme}>
          {modes.map(({ value, label, icon: Icon }) => (
            <DropdownMenuRadioItem key={value} value={value} className={styles.appearanceOption}>
              <Icon size={16} strokeWidth={1.7} aria-hidden />
              {label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
