'use client';

import { useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { DayPicker } from 'react-day-picker';
import { zhCN } from 'react-day-picker/locale';
import { addMonths, endOfMonth, startOfMonth, subDays, setMonth, setYear } from 'date-fns';
import { Calendar, ChevronLeft, ChevronRight } from 'lucide-react';
import { ChoiceField } from '@/components/ui/choice-field';
import { beijingTodayIso, dateToIso, isoToDate } from '@/features/operations/calendar-date';

type Range = { from: string; to: string };

export function DateRangeFields({ from, to }: Range) {
  const [dates, setDates] = useState({ from, to });
  return <>
    {(['from', 'to'] as const).map(key => (
      <SingleDayPicker key={key} label={key === 'from' ? '开始日期' : '结束日期'} name={key}
        value={dates[key]} onChange={day => setDates({ ...dates, [key]: day })} onRange={setDates} />
    ))}
  </>;
}

export function SingleDayPicker({ label, value, defaultValue = '', onChange, onRange, testId, fallback = '',
  clearable = true, name, required, readOnly, popupClassName }: {
  label: string; value?: string; defaultValue?: string; onChange?: (iso: string) => void;
  onRange?: (range: Range) => void; testId?: string; fallback?: string; clearable?: boolean;
  name?: string; required?: boolean; readOnly?: boolean; popupClassName?: string;
}) {
  const [local, setLocal] = useState(defaultValue);
  const selected = value ?? local;
  const today = isoToDate(beijingTodayIso());
  const [open, setOpen] = useState(false);
  const [month, setView] = useState(today);
  const [direction, setDirection] = useState<number>();
  function move(next: Date) {
    setDirection(next > month ? 1 : -1);
    setView(next);
  }
  function choose(day: string) {
    setLocal(day);
    onChange?.(day);
    setOpen(false);
  }
  const last = addMonths(today, -1);
  const presets: [string, Date, Date][] = [
    ['今天', today, today], ['近 7 天', subDays(today, 6), today], ['近 30 天', subDays(today, 29), today],
    ['本月', startOfMonth(today), endOfMonth(today)], ['上月', startOfMonth(last), endOfMonth(last)],
  ];
  return (
    <Popover.Root open={open} onOpenChange={next => {
      if (next) {
        setView(selected || fallback ? isoToDate(selected || fallback) : today);
        setDirection(undefined);
      }
      setOpen(next);
    }}>
      {name && <input className="sr-only" tabIndex={-1} aria-label={label} name={name} value={selected}
        required={required} readOnly={readOnly} onInvalid={() => setOpen(true)} onChange={() => {}} />}
      <Popover.Trigger className="ice-date" disabled={readOnly} data-testid={testId} aria-label={label}>
        <Calendar />{selected || label}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner sideOffset={4} className="ice-calendar-position">
          <Popover.Popup className={['ice-calendar', popupClassName].filter(Boolean).join(' ')} aria-label={label}>
            {onRange && <aside>{presets.map(([text, start, end]) => (
              <button type="button" key={text} onClick={() => {
                onRange({ from: dateToIso(start), to: dateToIso(end) });
                setOpen(false);
              }}>{text}</button>
            ))}</aside>}
            <div>
              <header>
                <button type="button" aria-label="上一月" onClick={() => move(addMonths(month, -1))}><ChevronLeft /></button>
                <ChoiceField aria-label="年份" value={String(month.getFullYear())} onValueChange={v => move(setYear(month, Number(v)))}
                  options={Array.from({length: 21}, (_, i) => String(month.getFullYear() - 10 + i)).map(y => ({ value: y, label: y + '年' }))} />
                <ChoiceField aria-label="月份" value={String(month.getMonth())} onValueChange={v => move(setMonth(month, Number(v)))}
                  options={Array.from({length: 12}, (_, i) => ({value: String(i), label: (i + 1) + '月'}))} />
                <button type="button" aria-label="下一月" onClick={() => move(addMonths(month, 1))}><ChevronRight /></button>
              </header>
              <div key={dateToIso(month)} data-calendar-slide={direction}>
                <DayPicker locale={zhCN} today={today} weekStartsOn={1} mode="single" month={month} hideNavigation
                  components={{ MonthCaption: () => <></> }} onMonthChange={move}
                  selected={selected ? isoToDate(selected) : undefined} onSelect={day => day && choose(dateToIso(day))} />
              </div>
              <footer>
                {clearable && !required && <button type="button" onClick={() => choose('')}>清空</button>}
                <button type="button" onClick={() => choose(dateToIso(today))}>今天</button>
              </footer>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
