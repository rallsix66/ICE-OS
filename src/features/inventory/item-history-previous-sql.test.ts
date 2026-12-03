import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '../../..');

function read(relative: string): string {
  return fs.readFileSync(path.join(root, relative), 'utf8');
}

function extractFunction(sql: string, name: string): string {
  const marker = `CREATE OR REPLACE FUNCTION ${name}`;
  const start = sql.indexOf(marker);
  if (start < 0) throw new Error(`missing ${name}`);
  const next = sql.indexOf('CREATE OR REPLACE FUNCTION', start + marker.length);
  return sql.slice(start, next < 0 ? sql.length : next);
}

function extractDollar(sql: string, tag: string): string {
  const open = `$${tag}$`;
  const start = sql.indexOf(open);
  if (start < 0) throw new Error(`missing ${open}`);
  const end = sql.indexOf(open, start + open.length);
  if (end < 0) throw new Error(`unclosed ${open}`);
  return sql.slice(start + open.length, end);
}

describe('inventory item history previous-batch query', () => {
  const functionsSql = read('db/catalog/016_inventory_sync_functions.sql');
  const patchSql = read('db/catalog/059_inventory_item_history_previous.sql');
  const detail = extractFunction(functionsSql, 'catalog.read_inventory_item');
  const historyStart = detail.indexOf('-- F2: previousOnHand is derived');
  const historyEnd = detail.indexOf('pb ON true) t;', historyStart);
  const history = detail.slice(historyStart, historyEnd + 'pb ON true) t;'.length);

  it('selects the latest 50 rows before computing previous-batch quantity', () => {
    expect(history).toContain('history-limit-before-previous');
    expect(history).toContain('WITH recent AS MATERIALIZED');
    const limitAt = history.indexOf('LIMIT 50');
    const previousAt = history.indexOf('catalog.inventory_previous_batch_row');
    expect(limitAt).toBeGreaterThan(0);
    expect(previousAt).toBeGreaterThan(limitAt);
    const cte = history.slice(history.indexOf('WITH recent AS MATERIALIZED'), history.indexOf('LIMIT 50') + 'LIMIT 50'.length);
    expect(cte).not.toContain('inventory_previous_batch_row');
    expect(cte).toContain('ORDER BY b.observation_at DESC,b.published_at DESC,b.id DESC,br.excel_row');
    expect(history).toContain('ORDER BY t.observation_at DESC,t.published_at DESC,t.batch_id DESC,t.excel_row');
  });

  it('keeps the permission-patch anchors in read_inventory_item', () => {
    expect(detail.match(/PERFORM catalog\.require_admin\(\);/g)).toHaveLength(1);
    expect(detail.match(/IF NOT EXISTS\(SELECT 1 FROM catalog\.inventory_warehouse w WHERE w\.id=v_filter_wh AND w\.account_id=v_aid\) THEN/g)).toHaveLength(1);
    expect(detail.match(/IF v_all THEN/g)).toHaveLength(1);
    expect(detail.match(/WHERE m\.account_id=v_aid AND m\.item_id=p_item;/g)).toHaveLength(1);
    expect(detail.match(/WHERE c\.account_id=v_aid AND c\.suggested_item_id=p_item;/g)).toHaveLength(1);
  });

  it('ships the same query as an idempotent increment and installs it after 016', () => {
    const oldSql = extractDollar(patchSql, 'old');
    const newSql = extractDollar(patchSql, 'new');
    expect(oldSql.indexOf('catalog.inventory_previous_batch_row')).toBeLessThan(oldSql.indexOf('LIMIT 50'));
    expect(newSql.trim()).toBe(history.trim());
    expect(patchSql).toContain('history-limit-before-previous');
    expect(patchSql).toContain('ITEM_HISTORY_PATCH_COUNT');
    expect(read('scripts/inventory/prepare-instance.mjs')).toContain('db/catalog/059_inventory_item_history_previous.sql');
    expect(read('scripts/catalog/prepare-local-preview.mjs')).toContain('db/catalog/059_inventory_item_history_previous.sql');
  });
});
