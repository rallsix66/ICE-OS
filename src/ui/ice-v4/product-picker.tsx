'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Checkbox, LoadingRows, SearchField } from './data-surface';
import styles from './product-picker.module.css';

type PickerItem = {
  itemId: string;
  iceCode: string | null;
  nameCn: string;
  specification: string | null;
  barcode: string | null;
  pack?: number | null;
};

export function ProductPicker<T extends PickerItem>({ selected, onConfirm, onClose, previewProducts, search, existing }: {
  previewProducts?: T[];
  existing?: string[];
  search: (term: string) => Promise<{ products: T[] } | { error: string }>;
  selected: T[];
  onConfirm: (products: T[]) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState(selected);
  const [result, setResult] = useState<{
    query: string;
    response: { products: T[] } | { error: string };
  }>();
  const [retry, setRetry] = useState(0);
  const term = query.trim();
  const response = term === result?.query ? result.response : undefined;

  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(async () => {
      try {
        const response = previewProducts
          ? { products: previewProducts.filter(item => [item.iceCode, item.nameCn].some(value => value?.includes(term))) }
          : await search(term);
        if (active) setResult({ query: term, response });
      } catch {
        if (active) setResult({ query: term, response: { error: '商品读取失败。' } });
      }
    }, term ? 200 : 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [term, previewProducts, retry, search]);

  return (
    <DialogContent data-ledger="" data-ice-write="" className={styles.pickerDialog} showCloseButton={false}
      initialFocus={() => searchRef.current?.querySelector<HTMLInputElement>('input[type="search"]')}>
      <header className={styles.pickerHeader}>
        <DialogTitle className={styles.dialogTitle}>搜索并选择商品</DialogTitle>
        <Button type="button" variant="outline" size="sm" onClick={onClose}>关闭</Button>
      </header>
      <div ref={searchRef}>
        <SearchField value={query} onChange={setQuery} ariaLabel="搜索商品"
          placeholder="搜索 ICEOS 商品货号、品名、规格或 69 条码" pending={!response} />
      </div>
      <div className={styles.results} role="group" aria-label="商品搜索结果" aria-busy={!response}>
        {!response ? <LoadingRows /> : 'error' in response ? (
          <p role="alert">{response.error} <button type="button" onClick={() => { setResult(undefined); setRetry(n => n + 1); }}>重试</button></p>
        ) : response.products.length ? response.products.map((product) => (
          <Checkbox key={product.itemId} disabled={existing?.includes(product.itemId)}
            checked={existing?.includes(product.itemId) || selection.some((item) => item.itemId === product.itemId)}
            onChange={(checked) => setSelection((current) => checked
              ? [...current, product]
              : current.filter((item) => item.itemId !== product.itemId))}
            label={<>
              <strong>{product.iceCode}</strong> {product.nameCn} {existing?.includes(product.itemId) && '（已加入）'}
              <small>{[product.specification, product.barcode, product.pack === undefined ? null : product.pack === null ? '箱规未提供' : product.pack + ' 件/箱'].filter(Boolean).join(' · ')}</small>
            </>} />
        )) : <p role="status">未找到商品</p>}
      </div>
      <div className={styles.footer}>
        <Button type="button" variant="outline" onClick={onClose}>取消</Button>
        <Button type="button" disabled={!!existing && !selection.length} onClick={() => onConfirm(selection)}>确认加入已选商品（{selection.length} 款）</Button>
      </div>
    </DialogContent>
  );
}
