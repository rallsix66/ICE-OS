import { execFile, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveFeishuCliRunner, type FeishuCapturedGrid } from '../product-source/feishu-capture';

/**
 * 飞书「商品库」成本价格 + 产品图片读取（2026-11-26 确认）。
 *
 * 只用本机 lark-cli 的只读接口，按单元格展示值（FormattedValue）读取；不写飞书原表。
 * 外部输入在这一层完成一次解析与校验，产出明确类型；应用层/脚本共用同一份实现。
 */

export const PRICE_SOURCE_URL = 'https://ygr1tb7cyf.feishu.cn/sheets/A7KlsLNTzhMBOKtXlhScmPpCn1e?sheet=dISDJF';
export const PRICE_SOURCE_KEY = 'feishu_cost_sheet';
export const PRICE_SHEET_ID = 'dISDJF';
const execFileAsync = promisify(execFile);

export interface PriceSheetRow {
  code: string;
  price: string | null;
  effectiveAt: string | null;
  effectiveSource: 'explicit' | 'first_seen';
  sourceRow: number;
  imageToken: string | null;
  imageStatus: 'available' | 'ambiguous' | 'missing';
  imageWidth: number | null;
  imageHeight: number | null;
}

export interface PriceSheetRead {
  readAt: string;
  revision: number | null;
  docTitle: string | null;
  rawSha256: string;
  rows: PriceSheetRow[];
  duplicateCodes: string[];
  ambiguousCodes: string[];
  invalidPrices: Array<{ code: string; row: number }>;
  gridRows: number;
  gridColumns: number;
}

export class PriceSheetError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'PriceSheetError';
    this.code = code;
  }
}

function text(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  return '';
}

function integerOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** 成本价格：允许 ¥、千分位、小数；其它文本不猜，按缺失处理。 */
export function parseCostPrice(value: unknown): string | null {
  const raw = text(value).replace(/[¥￥,\s]/g, '');
  if (!raw || raw === '--' || raw === '-') return null;
  if (!/^\d+(\.\d+)?$/.test(raw)) return null;
  return raw;
}

/** 明确的调价/生效时间：支持 2026-11-01、2026/11/01 10:30、2026年11月1日；按北京时间理解。 */
export function parseEffectiveTime(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  const normalized = raw
    .replace(/[年/.]/g, '-')
    .replace(/月/g, '-')
    .replace(/日/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const match = normalized.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2}))?/);
  if (!match) return null;
  const [, year, month, day, hour, minute] = match;
  const date = new Date(Number(year), Number(month) - 1, Number(day), Number(hour ?? 0), Number(minute ?? 0), 0, 0);
  if (Number.isNaN(date.getTime())) return null;
  if (date.getFullYear() !== Number(year) || date.getMonth() !== Number(month) - 1 || date.getDate() !== Number(day)) return null;
  return date.toISOString();
}

function imageOf(value: unknown): { token: string | null; width: number | null; height: number | null } {
  const cell = record(value);
  const token = typeof cell.fileToken === 'string' && cell.fileToken.trim() !== '' ? cell.fileToken.trim() : null;
  if (!token) return { token: null, width: null, height: null };
  return {
    token,
    width: integerOrNull(cell.width),
    height: integerOrNull(cell.height),
  };
}

function runLark(runner: string, args: string[]): { stdout: string } {
  const res = spawnSync(process.execPath, [runner, ...args], {
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  if (res.error) throw new PriceSheetError('PRICE_CLI_FAILED', `飞书 CLI 启动失败：${res.error.message}`);
  if (res.status !== 0) {
    throw new PriceSheetError('PRICE_CLI_FAILED', `飞书 CLI 退出码 ${String(res.status)}：${(res.stderr ?? '').trim().slice(0, 300) || '无输出'}`);
  }
  const stdout = res.stdout ?? '';
  if (!stdout.trim()) throw new PriceSheetError('PRICE_CLI_EMPTY', '飞书 CLI 没有返回内容');
  return { stdout };
}

function parseJson(stdout: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new PriceSheetError('PRICE_CLI_BAD_JSON', '飞书 CLI 返回的不是 JSON');
  }
  const payload = record(parsed);
  if (payload.ok !== true) {
    const error = record(payload.error);
    throw new PriceSheetError('PRICE_CLI_REJECTED', text(error.message) || '飞书接口返回 ok=false');
  }
  return record(payload.data);
}

function columnName(index: number): string {
  let value = index;
  let name = '';
  while (value > 0) {
    const remainder = (value - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    value = Math.floor((value - 1) / 26);
  }
  return name;
}

function headerIndex(headers: string[], labels: string[]): number {
  for (const label of labels) {
    const index = headers.indexOf(label);
    if (index >= 0) return index;
  }
  return -1;
}

/**
 * 读取成本价格表。重复「聚水潭内部货号」：
 * - 价格相同：只保留一行；
 * - 价格不同：列入 ambiguousCodes，不应用该商品的成本价。
 * - 图片独立判定：图不同标 ambiguous，只有一份图时可用。
 */
export function buildPriceRows(cellValues: unknown[][], gridColumns: number): {
  rows: PriceSheetRow[];
  duplicateCodes: string[];
  ambiguousCodes: string[];
  invalidPrices: PriceSheetRead['invalidPrices'];
} {
  if (cellValues.length < 2) throw new PriceSheetError('PRICE_SHEET_EMPTY', '成本价格表只有表头，没有数据行');
  const headers = (cellValues[0] ?? []).map((cell) => text(cell));
  const codeIndex = headerIndex(headers, ['聚水潭内部货号']);
  const priceIndex = headerIndex(headers, ['成本价格']);
  const imageIndex = headerIndex(headers, ['产品图片']);
  const effectiveIndex = headerIndex(headers, ['调价时间', '价格生效时间', '成本价格生效时间', '生效时间']);
  if (codeIndex < 0 || priceIndex < 0) {
    throw new PriceSheetError('PRICE_HEADER_MISSING', '成本价格表缺少「聚水潭内部货号」或「成本价格」列');
  }
  void gridColumns;

  const grouped = new Map<string, Array<PriceSheetRow>>();
  const invalidPrices: PriceSheetRead['invalidPrices'] = [];
  for (let index = 1; index < cellValues.length; index += 1) {
    const raw = (cellValues[index] ?? []) as unknown[];
    const code = text(raw[codeIndex]).toUpperCase();
    if (!code) continue;
    const image = imageOf(imageIndex >= 0 ? raw[imageIndex] : null);
    const price = parseCostPrice(raw[priceIndex]);
    const rawPrice = text(raw[priceIndex]);
    if (price === null && rawPrice && rawPrice !== '-' && rawPrice !== '--') {
      invalidPrices.push({ code, row: index + 1 });
    }
    const effectiveAt = effectiveIndex >= 0 ? parseEffectiveTime(raw[effectiveIndex]) : null;
    const row: PriceSheetRow = {
      code,
      price,
      effectiveAt,
      effectiveSource: effectiveAt ? 'explicit' : 'first_seen',
      sourceRow: index + 1,
      imageToken: image.token,
      imageStatus: image.token ? 'available' : 'missing',
      imageWidth: image.width,
      imageHeight: image.height,
    };
    const bucket = grouped.get(code) ?? [];
    bucket.push(row);
    grouped.set(code, bucket);
  }

  const rows: PriceSheetRow[] = [];
  const duplicateCodes: string[] = [];
  const ambiguousCodes: string[] = [];
  for (const [code, bucket] of grouped) {
    if (bucket.length > 1) duplicateCodes.push(code);
    const prices = new Set(bucket.map((row) => row.price).filter((price): price is string => price !== null));
    if (prices.size > 1) ambiguousCodes.push(code);
    const imageTokens = new Set(bucket.map((row) => row.imageToken).filter((token): token is string => token !== null));
    const imageStatus: PriceSheetRow['imageStatus'] = imageTokens.size > 1
      ? 'ambiguous'
      : (imageTokens.size === 1 ? 'available' : 'missing');
    const token = imageTokens.size === 1 ? [...imageTokens][0] : null;
    const source = bucket[0];
    const image = token ? bucket.find((row) => row.imageToken === token) : undefined;
    rows.push({
      ...source,
      price: prices.size === 1 ? [...prices][0] : null,
      effectiveAt: prices.size === 1 ? source.effectiveAt : null,
      effectiveSource: prices.size === 1 ? source.effectiveSource : 'first_seen',
      imageToken: token,
      imageStatus,
      imageWidth: image?.imageWidth ?? null,
      imageHeight: image?.imageHeight ?? null,
    });
  }
  rows.sort((a, b) => a.sourceRow - b.sourceRow);
  duplicateCodes.sort();
  ambiguousCodes.sort();
  return { rows, duplicateCodes, ambiguousCodes, invalidPrices };
}

export function priceSheetFromGrid({ values, ...grid }: FeishuCapturedGrid, readAt: string): PriceSheetRead {
  return { ...grid, readAt, ...buildPriceRows(values, grid.gridColumns) };
}

function resolveRunner(options: { cliRunnerPath?: string }): string {
  try {
    return resolveFeishuCliRunner({ cliRunnerPath: options.cliRunnerPath }).runnerPath;
  } catch (error) {
    throw new PriceSheetError('FEISHU_CLI_MISSING', error instanceof Error ? error.message : '本机未找到可用的飞书 CLI（lark-cli）');
  }
}

/** 读取 + 解析成本价格表；任何结构不符都抛 PriceSheetError。 */
export function readPriceSheet(options: { cliRunnerPath?: string } = {}): PriceSheetRead {
  const runner = resolveRunner(options);
  const infoRun = runLark(runner, ['sheets', '+info', '--url', PRICE_SOURCE_URL]);
  const infoData = parseJson(infoRun.stdout);
  const sheetsBox = record(infoData.sheets);
  const entries = Array.isArray(sheetsBox.sheets) ? sheetsBox.sheets.map(record) : [];
  const target = entries.find((entry) => text(entry.sheet_id) === PRICE_SHEET_ID);
  if (!target) throw new PriceSheetError('PRICE_SHEET_MISSING', '未找到登记的飞书商品库工作表');
  const grid = record(target.grid_properties);
  const gridRows = integerOrNull(grid.row_count);
  const gridColumns = integerOrNull(grid.column_count);
  if (!gridRows || gridRows < 2 || !gridColumns || gridColumns < 2) {
    throw new PriceSheetError('PRICE_GRID_INVALID', '成本价格表网格异常');
  }
  const range = `${PRICE_SHEET_ID}!A1:${columnName(gridColumns)}${gridRows}`;
  const readRun = runLark(runner, [
    'sheets', '+read', '--url', PRICE_SOURCE_URL, '--range', range,
    '--value-render-option', 'FormattedValue',
  ]);
  const readData = parseJson(readRun.stdout);
  const valueRange = record(readData.valueRange);
  if (!Array.isArray(valueRange.values)) throw new PriceSheetError('PRICE_GRID_INVALID', '成本价格表读取响应缺少 values');
  const cellValues = (valueRange.values as unknown[]).map((row, index) => {
    if (!Array.isArray(row)) throw new PriceSheetError('PRICE_GRID_INVALID', `第 ${index + 1} 行不是数组`);
    return row;
  });
  return priceSheetFromGrid({
    values: cellValues,
    revision: integerOrNull(readData.revision) ?? integerOrNull(valueRange.revision),
    docTitle: text(record(infoData.properties).title) || '飞书商品库',
    rawSha256: crypto.createHash('sha256').update(readRun.stdout).digest('hex'),
    gridRows,
    gridColumns,
  }, new Date().toISOString());
}

/** 按 fileToken 下载图片（飞书媒体接口），返回字节与内容类型；失败抛 PriceSheetError。 */
export async function downloadPriceImage(fileToken: string, options: { cliRunnerPath?: string } = {}): Promise<{
  bytes: Buffer;
  contentType: string;
}> {
  const token = fileToken.trim();
  if (!token) throw new PriceSheetError('IMAGE_TOKEN_REQUIRED', '图片缺少 fileToken');
  const runner = resolveRunner(options);
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'iceos-price-image-'));
  const outFile = path.join(workDir, 'image.bin');
  try {
    let bytes: Buffer;
    try {
      await execFileAsync(process.execPath, [
        runner, 'api', 'GET', `/open-apis/drive/v1/medias/${token}/download`, '--output', './image.bin',
      ], {
        cwd: workDir,
        encoding: 'utf8',
        timeout: 120_000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      });
      bytes = await readFile(outFile);
    } catch (error) {
      const detail = error instanceof Error && 'stderr' in error && typeof error.stderr === 'string' ? error.stderr.trim() : '';
      throw new PriceSheetError('IMAGE_DOWNLOAD_FAILED', `图片下载失败：${detail.slice(0, 200) || '没有收到图片'}`);
    }
    if (bytes.length === 0) throw new PriceSheetError('IMAGE_DOWNLOAD_EMPTY', '图片下载为空');
    const head = bytes.subarray(0, 12);
    const contentType = head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47
      ? 'image/png'
      : head[0] === 0xff && head[1] === 0xd8
        ? 'image/jpeg'
        : head.subarray(0, 4).toString('ascii') === 'GIF8'
          ? 'image/gif'
          : head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WEBP'
            ? 'image/webp'
            : 'application/octet-stream';
    return { bytes, contentType };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
