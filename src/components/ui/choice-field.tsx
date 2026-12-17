'use client';

import { Children, isValidElement, type ReactNode, type ComponentProps } from 'react';
import { Select, SelectContent, SelectItem, SelectLabel, SelectGroup, SelectTrigger, SelectValue } from '@/components/ui/select';
export type SelectMenuOption = { value: string; label: string; disabled?: boolean; group?: string };

type Props = Pick<ComponentProps<'button'>, 'className' | 'aria-label' | 'children' | 'disabled' | 'name'> & {
  required?: boolean;
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  options?: SelectMenuOption[];
  align?: 'start' | 'end';
  popupClassName?: string;
  'data-testid'?: string;
};

export function ChoiceField({ children, options, value, defaultValue, onValueChange, name, required, disabled, align, popupClassName, ...trigger }: Props) {
  const items = options ?? Children.toArray(children).flatMap((child): SelectMenuOption[] => {
    if (!isValidElement<{ value?: string | number; children: ReactNode; disabled?: boolean }>(child)) return [];
    const label = Children.toArray(child.props.children).join('');
    return [{ label, value: String(child.props.value ?? label), disabled: child.props.disabled }];
  });
  const groups = Map.groupBy(items, item => item.group);
  return (
    <Select items={items} value={value} name={name} disabled={disabled} required={required}
      defaultValue={defaultValue ?? items.find(item => !item.disabled)?.value}
      onValueChange={next => { if (next !== null) onValueChange?.(next); }}>
      <SelectTrigger {...trigger} data-value={value}>
        <SelectValue>{(selected: string | null) => items.find(item => item.value === selected)?.label
          ?? items.find(item => item.value === '')?.label ?? '请选择'}</SelectValue>
      </SelectTrigger>
      <SelectContent align={align} className={popupClassName}>
        {Array.from(groups, ([group, entries]) => (
          <SelectGroup key={group ?? ''}>
            {group && <SelectLabel>{group}</SelectLabel>}
            {entries.map(item => <SelectItem key={item.value} value={item.value} disabled={item.disabled}>{item.label}</SelectItem>)}
          </SelectGroup>
        ))}
      </SelectContent>
    </Select>
  );
}
