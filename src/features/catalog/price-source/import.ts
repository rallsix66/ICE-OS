import 'server-only';

import { callAppRpc, withAppDb, withReadOnlyAppDb, type DbIdentity } from '@/lib/database/app-db';
import { downloadPriceImage, PriceSheetError, type PriceSheetRead } from './feishu-price-reader';
import { listThumbnailJobs, prepareCatalogThumbnails } from './thumbnail-preparation.mjs';
import { getItemCodeIndex } from './reads';

export interface ImportPriceResult {
  ok: boolean;
  message: string;
  counts: Record<string, unknown> | null;
  unmatchedCodes: string[];
  ambiguousCodes: string[];
  duplicateCodes: string[];
  lastReadAt: string | null;
  issues: Array<{ code: string; row: number | null; reason: string }>;
}

export async function importPriceSheet(actor: DbIdentity, read: () => PriceSheetRead): Promise<ImportPriceResult> {
  try {
    const sheet = read();
    const codes = await getItemCodeIndex(actor);
    const byCode = new Map(codes.map((row) => [row.iceCode.toUpperCase(), row]));
    const unmatched = new Set<string>();
    const issues: ImportPriceResult['issues'] = sheet.invalidPrices.map(({ code, row }) => ({
      code, row, reason: '成本价格格式有误。请在飞书填写有效数字后重试。',
    }));
    const ambiguousPrices = new Set(sheet.ambiguousCodes);
    const invalidPriceCodes = new Set(sheet.invalidPrices.map(({ code }) => code));
    const rows = [];
    for (const row of sheet.rows) {
      const item = byCode.get(row.code);
      if (!item) {
        unmatched.add(row.code);
        issues.push({ code: row.code, row: row.sourceRow, reason: '未匹配到商品。请先核对商品库里的货号。' });
        continue;
      }
      if (ambiguousPrices.has(row.code)) {
        issues.push({ code: row.code, row: row.sourceRow, reason: '同一货号有多个成本价格。请在飞书核对价格后重试。' });
      } else if (row.price === null && !invalidPriceCodes.has(row.code)) {
        issues.push({ code: row.code, row: row.sourceRow, reason: '飞书还没有填写成本价格。补填后可重新检查更新。' });
      }
      if (row.imageStatus === 'ambiguous') {
        issues.push({ code: row.code, row: row.sourceRow, reason: '同一货号有多张不同的图片。请在飞书核对图片后重试。' });
      } else if (row.imageStatus === 'missing') {
        issues.push({ code: row.code, row: row.sourceRow, reason: '这一行没有可用图片。请在飞书核对「产品图片」单元格后重试。' });
      }
      rows.push({
        itemId: item.itemId,
        code: row.code,
        price: row.price,
        effectiveAt: row.effectiveAt,
        effectiveSource: row.effectiveSource,
        sourceRow: row.sourceRow,
        imageToken: row.imageToken,
        imageStatus: row.imageStatus,
        imageWidth: row.imageWidth,
        imageHeight: row.imageHeight,
      });
    }
    const payload = {
      readAt: sheet.readAt,
      revision: sheet.revision,
      docTitle: sheet.docTitle,
      rawSha256: sheet.rawSha256,
      rows,
      unmatchedCodes: [...unmatched].sort(),
      ambiguousCodes: sheet.ambiguousCodes,
      duplicateCodes: sheet.duplicateCodes,
    };
    const applied = await callAppRpc<{ ok: boolean; cutoffAt: string; counts: Record<string, unknown> }>(
      actor,
      'catalog.apply_item_price_import',
      [payload],
    );
    if (applied?.ok !== true) throw new Error('价格和图片引用未能保存，请重试。');
    let thumbnailMessage = '';
    if (applied?.ok) {
      try {
        const imageIds = rows.filter((row) => row.imageStatus === 'available').map((row) => row.itemId);
        if (imageIds.length) {
          const jobs = await withReadOnlyAppDb(actor, (client) => listThumbnailJobs(client, imageIds, false));
          const counts = await prepareCatalogThumbnails(jobs, {
            readClient: (read) => withReadOnlyAppDb(actor, read),
            writeClient: (write) => withAppDb(actor, write),
            cachedOnly: false,
            download: downloadPriceImage,
          });
          if (counts.pending) {
            const unfinished = counts.failed + counts.skipped;
            const unfinishedItems = new Set(counts.unfinishedItemIds);
            for (const row of rows) {
              if (unfinishedItems.has(row.itemId)) {
                issues.push({ code: row.code, row: row.sourceRow, reason: '图片缩略图准备失败。可再次读取价格与图片重试。' });
              }
            }
            thumbnailMessage = ` 已生成 ${counts.generated} 张缩略图。`
              + (unfinished ? ` ${unfinished} 张待下次读取时重试。` : '');
          }
        }
      } catch {
        thumbnailMessage = ' 本次缩略图准备失败，可再次读取重试。';
      }
    }
    const inserted = Number(applied?.counts?.inserted ?? 0);
    const effectiveUpdated = Number(applied?.counts?.effectiveUpdated ?? 0);
    const unchanged = Number(applied?.counts?.unchanged ?? 0);
    const legacy = Number(applied?.counts?.legacySeeded ?? 0);
    const images = Number(applied?.counts?.images ?? 0);
    return {
      ok: applied?.ok === true,
      message: `已读取 ${sheet.rows.length} 个货号；新价格 ${inserted} 条、未变化 ${unchanged} 条`
        + (effectiveUpdated > 0 ? `，补填或更新调价时间 ${effectiveUpdated} 条` : '')
        + (legacy > 0 ? `，新增旧票历史价 ${legacy} 条` : '')
        + (images > 0 ? `，图片引用更新 ${images} 个` : '')
        + '。'
        + (unmatched.size > 0 ? ` 未匹配 ICE 商品 ${unmatched.size} 个货号（未写入）。` : '')
        + (sheet.ambiguousCodes.length > 0 ? ` 同号多价 ${sheet.ambiguousCodes.length} 个（未猜选）。` : '')
        + thumbnailMessage,
      counts: applied?.counts ?? null,
      unmatchedCodes: [...unmatched].sort(),
      ambiguousCodes: sheet.ambiguousCodes,
      duplicateCodes: sheet.duplicateCodes,
      lastReadAt: sheet.readAt,
      issues,
    };
  } catch (error) {
    const code = error instanceof PriceSheetError ? error.code : null;
    return {
      ok: false,
      message: code ? `${code}：${error instanceof Error ? error.message : '飞书成本表读取失败'}` : (error instanceof Error ? error.message : '飞书成本表读取失败'),
      counts: null,
      unmatchedCodes: [],
      ambiguousCodes: [],
      duplicateCodes: [],
      lastReadAt: null,
      issues: [],
    };
  }
}
