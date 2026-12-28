/** Generic journal CSV and workbook conversion. NinjaTrader shares only the comma parser. */
import { createEmptyTrade } from '@apptypes/trade.js';
import { isFutures } from '@constants/pipValues.js';
import type { RawTrade, RawTradeContent } from '@apptypes/trade.js';
import type { Account } from '@apptypes/account.js';
import { activeAccounts } from './tradeValidation.js';

// ─── Types ───────────────────────────────────────────────────

export type ColumnMap = Partial<Record<string, string>>;
export type ParsedRow = Record<string, string>;

// ─── Column alias table — ──────────────────────

export const COL_ALIASES: Record<string, string[]> = {
  symbol: ['symbol', 'sym', 'instrument', 'pair', 'ticker', 'asset', 'product', 'contract'],
  date: ['date', 'trade date', 'open date', 'close date', 'open_date', 'tradedate', 'entry date'],
  // account = account TYPE (EVAL/Funded/Demo), broker = the firm name (FTMO/TTP)
  account: ['account type', 'account_type', 'acc type', 'acct type', 'type of account', 'acc_type'],
  broker: ['broker', 'platform', 'source', 'firm', 'company'],
  sourceId: ['account id'], sourceName: ['account name', 'account'],
  directionLabel: ['direction label'], legs: ['scale legs'], liquidity: ['liquidity'], error: ['error'],
  session: ['session'],
  daySwing: ['day/ swing', 'day/swing', 'day swing', 'swing'],
  dailySetup: ['daily setup', 'daily_setup', 'daily bias', 'bias'],
  entrySetup: ['setup', 'entry setup', 'entry_setup', 'entry pattern'],
  intraDaySetup: ['intraday setup', 'intraday_setup', 'mss msb ifvg', 'id setup', 'intra day setup'],
  intraDayTF: ['intraday tf', 'intraday_tf', 'timeframe', 'time frame'],
  direction: ['direction', 'long/ short', 'long/short', 'side', 'buy/sell', 'trade direction', 'long_short'],
  positionSize: ['lots', 'position size', 'size', 'volume', 'qty', 'quantity', 'contracts', 'lot size', 'lot', 'pos size'],
  entryTime: ['entry time', ' entry time', 'open time', 'entry_time', 'time open', 'time in'],
  exitTime: ['exit time', ' exit  time', 'exit   time', 'close time', 'exit_time', 'time close', 'time out'],
  entryPrice: ['entry price', 'entry_price', 'open price', 'price open', 'entry'],
  exitPrice: ['exit   price', 'exit price', 'exit_price', 'close price', 'price close', 'exit'],
  stopLoss: ['stop  loss', 'stop loss', 'sl', 'stop_loss', 'stoploss', 'stop'],
  target: ['target', 'tp', 'take profit', 'take_profit'],
  commission: ['commission', 'comm', 'fee', 'swap', 'charges'],
  notes: ['notes', 'note', 'comment', 'comments', 'remark', 'remarks'],
  beSL: ['be sl', ' be sl', 'besl', 'before sl'],
  afSL: ['af sl', 'afsl', 'after sl'],
  sl1: ['sl 1', 'sl1'], sl2: ['sl 2', 'sl2'], sl3: ['sl 3', 'sl3'],
  tm1: ['tm 1', 'tm1'], tm2: ['tm 2', 'tm2'], tm3: ['tm 3', 'tm3'],
  tm4: ['tm 4', 'tm4'], tm5: ['tm 5', 'tm5'], tm6: ['tm 6', 'tm6'],
  personalRating: ['personal rating', 'rating', 'score'],
  planFollowed: ['plan followed', 'plan_followed', 'followed plan'],
  emotions: ['emotions', 'emotion', 'psychology'],
  setupType: ['setup type', 'setup_type', 'grade', 'quality'],
  linkToChart: ['link to chart', 'chart link', 'chart url', 'screenshot'],
};

// ─── Smart column auto-mapping — ────────────────

/**
 * Auto-map source CSV/Excel headers to internal trade field names.
 * FORMULA: Two passes — (1) exact match against any alias (whitespace-
 *          normalised), (2) partial match (header CONTAINS a >=5-char
 *          alias), only for fields not already mapped by pass 1.
 * ASSUMPTIONS: First-match-wins per field; once a field is mapped in
 *          pass 1, pass 2 never overwrites it. Headers are matched
 *          case-insensitively with whitespace collapsed.
 * EDGE CASES: Returns {} if no header matches any alias.
 */
export function smartAutoMap(headers: string[]): ColumnMap {
  const mapped: ColumnMap = {};

  const has = (name: string) => headers.some(h => h.trim().toLowerCase() === name);
  const hasAccountName = has('account name');
  const journal = has('setup') && (has('points/pips') || (has('type') && has('broker') && !has('account type')));
  headers.forEach((csvH) => {
    const custom = /^custom:\s*(.+)$/i.exec(csvH.trim());
    if (custom) { mapped['custom:' + custom[1]] = csvH; return; }
    if ((journal || hasAccountName) && /^account$/i.test(csvH)) { mapped.account = csvH; return; }
    if (journal && /^type$/i.test(csvH)) { mapped.setupType = csvH; return; }
    const low = csvH.toLowerCase().trim().replace(/\s+/g, ' ');
    Object.keys(COL_ALIASES).forEach((field) => {
      if (mapped[field]) return;
      const aliases = COL_ALIASES[field];
      for (const a0 of aliases) {
        const a = a0.toLowerCase().trim();
        if (low === a || low.replace(/\s+/g, '') === a.replace(/\s+/g, '')) {
          mapped[field] = csvH;
          return;
        }
      }
    });
  });

  headers.forEach((csvH) => {
    if (Object.values(mapped).includes(csvH) || /^(custom:|account\b|direction label|scale legs)/i.test(csvH)) return;
    const low = csvH.toLowerCase().trim().replace(/\s+/g, ' ');
    Object.keys(COL_ALIASES).forEach((field) => {
      if (mapped[field]) return;
      const aliases = COL_ALIASES[field];
      for (const a0 of aliases) {
        const a = a0.toLowerCase().trim();
        if (!['setup', 'account', 'source', 'entry', 'error'].includes(a) && a.length >= 5 && low.indexOf(a) >= 0) {
          mapped[field] = csvH;
          return;
        }
      }
    });
  });

  return mapped;
}

// ─── Value cleaning helpers — ───────────────────

export function cleanVal(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = String(v).replace(/\r/g, '').replace(/\n/g, ' ').trim();
  if (s.charAt(0) === '"' && s.charAt(s.length - 1) === '"') s = s.slice(1, -1).trim();
  return s;
}

/** Preserve decimal commas without mistaking grouped prices for fractions. */
export function cleanNum(v: unknown): string {
  const value = cleanVal(v);
  if (/^[+-]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(value)) return value.replace(/,/g, '');
  if (/^[+-]?(\d+|\d{1,3}(\.\d{3})+),\d+$/.test(value)) return value.replace(/\./g, '').replace(',', '.');
  return value;
}

/**
 * Parse an unambiguous date string into 'YYYY-MM-DD' format.
 * Ambiguous and unsupported strings remain unchanged so validation
 * rejects them instead of relying on locale/browser interpretation.
 * SOURCE:  Migrated verbatim.
 * ASSUMPTIONS: When the first slash-separated number is <= 12, it is
 *          assumed to be the MONTH (M/D/YYYY, the common US broker
 *          export convention) — this is a heuristic, not a guarantee.
 * EDGE CASES: Returns the cleaned-but-unparsed string if no pattern
 *          matches and Date() parsing also fails (isNaN date).
 */
export function parseDate(v: unknown): string {
  const s = cleanVal(v);
  if (!s) return '';

  const m1 = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m1) {
    let mo = +m1[1], dy = +m1[2];
    const yr = +m1[3];
    if (mo <= 12 && dy <= 12) return s;
    if (mo > 12 && dy <= 12) { const t = mo; mo = dy; dy = t; }
    if (mo > 12 || dy > 31) return s;
    return `${yr}-${mo < 10 ? '0' + mo : mo}-${dy < 10 ? '0' + dy : dy}`;
  }

  if (s.match(/^\d{4}-\d{2}-\d{2}$/)) return s;

  return s;
}

export function parseTime(v: unknown): string {
  const s = cleanVal(v);
  if (!s) return '';
  const m = s.match(/^(\d{1,2}):(\d{2})(?::[0-5]\d)?(?:\s*(AM|PM))?$/i);
  if (m) {
    let h = +m[1];
    const mi = +m[2];
    const meridiem = m[3]?.toUpperCase();
    if (meridiem) {
      if (h < 1 || h > 12) return s;
      if (meridiem === 'AM') h = h === 12 ? 0 : h;
      else h = h === 12 ? 12 : h + 12;
    }
    return `${h < 10 ? '0' + h : h}:${mi < 10 ? '0' + mi : mi}`;
  }
  return s;
}

// ─── RFC 4180 CSV parser — ──────────────────────

/**
 * Parse raw CSV text into rows of string cells, per RFC 4180 —
 * handles quoted fields containing commas, newlines, and escaped
 * double-quotes ("").
 * SOURCE: Migrated verbatim from the original app's parseFileContent().
 * EDGE CASES: A trailing row with no terminating newline is still
 *          captured. Fully empty rows (all-empty cells) are dropped.
 */
/**
 * Parse an Excel workbook (.xlsx/.xls) into the SAME `string[][]` shape
 * `parseFileContent()` produces for CSV, so both feed `processRows()`
 * identically.
 *
 * v1.1 (H-XLSX): before this, components/import/ImportWizard.tsx declared
 * `declare const XLSX: any` and tested a bare GLOBAL that never existed in
 * the migrated app — the original single-file app loaded XLSX from a CDN
 * <script> tag, which index.html does not have. The ambient declaration kept
 * `tsc` green, so the defect was invisible to typecheck, and every Excel
 * upload fell into the "Excel library not loaded. Use CSV." branch. Vite
 * reported the same fact as `Generated an empty chunk: "xlsx"`.
 *
 * The `xlsx` package was already a declared dependency and already had a
 * manualChunks entry, so the repair needs no new dependency: it is loaded
 * DYNAMICALLY here, keeping it out of the initial bundle and fetching it
 * only when a user actually imports a workbook.
 *
 * Numeric cells are read at stored precision and date cells use the workbook epoch.
 */
export async function parseWorkbookRows(data: ArrayBuffer): Promise<string[][]> {
  const XLSX = await import('xlsx');
  const wb = XLSX.read(data, { type: 'array', cellDates: false, cellNF: true, raw: false });
  const sheetName = wb.SheetNames[0];
  if (!sheetName) throw new Error('The workbook contains no sheets.');
  const ws = wb.Sheets[sheetName];
  // Decode real date cells from numeric serials, never guess ambiguous text dates.
  for (const key of Object.keys(ws)) {
    if (key.startsWith('!')) continue;
    const cell = ws[key];
    if (cell.t !== 'n') continue;
    if (!cell.z || !XLSX.SSF.is_date(cell.z)) { cell.w = String(cell.v); continue; }
    const date1904 = !!wb.Workbook?.WBProps?.date1904;
    cell.w = XLSX.SSF.format(/[yd]/i.test(cell.z) ? 'yyyy-mm-dd' : 'hh:mm', cell.v, { date1904 });
  }
  return XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false }) as string[][];
}

export function parseFileContent(text: string, delimiter = ',', strict = false): string[][] {
  const result: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQ = false;
  let i = 0;
  const n = text.length;

  while (i < n) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; }
        else { inQ = false; i++; }
      } else { field += c; i++; }
    } else {
      if (c === '"') { inQ = true; i++; }
      else if (c === delimiter) { row.push(field.trim()); field = ''; i++; }
      else if (c === '\r' && text[i + 1] === '\n') { row.push(field.trim()); result.push(row); row = []; field = ''; i += 2; }
      else if (c === '\n' || c === '\r') { row.push(field.trim()); result.push(row); row = []; field = ''; i++; }
      else { field += c; i++; }
    }
  }
  if (strict && inQ) throw new Error('Unclosed CSV quote. Check the file before importing.');
  if (field || row.length > 0) {
    row.push(field.trim());
    if (row.some((v) => v)) result.push(row);
  }
  return result;
}

// ─── Row -> Trade conversion — (with centralized deps) ──

export interface AccountResolution {
  accountId: string | null;
  error?: string;
}

export function resolveImportAccount(matchValue: string, accounts: Account[]): AccountResolution {
  const candidates = activeAccounts(accounts);
  const normalized = cleanVal(matchValue).toLowerCase();
  if (!normalized) {
    if (candidates.length === 1) return { accountId: candidates[0].id };
    return candidates.length > 1
      ? { accountId: null, error: 'Account is missing and more than one active account exists.' }
      : { accountId: null, error: 'Account does not exactly match an active account.' };
  }
  const matches = candidates.filter((account) => account.name.toLowerCase() === normalized);
  if (matches.length === 1) return { accountId: matches[0].id };
  if (matches.length > 1) return { accountId: null, error: 'Account name matches more than one active account.' };
  return { accountId: null, error: 'Account does not exactly match an active account.' };
}

export function parseGenericCsv(text: string): string[][] {
  const source = text.replace(/^\uFEFF/, '');
  const directive = /^sep=([,;\t])\r?\n/i.exec(source);
  if (directive) return parseFileContent(source.slice(directive[0].length), directive[1], true);
  const lines = source.split(/\r\n|\r|\n/, 10);
  const score = (delimiter: string) => Math.max(...lines.map(line => {
    const cells = parseFileContent(line, delimiter)[0] ?? [];
    return cells.length < 2 ? 0 : Object.keys(smartAutoMap(cells)).length;
  }));
  const delimiter = [',', ';', '\t'].sort((a, b) => score(b) - score(a))[0];
  return parseFileContent(source, delimiter, true);
}

export function importSourceFor(row: ParsedRow, map: ColumnMap, accounts: Account[]) {
  const get = (k: string) => map[k] ? cleanVal(row[map[k]]) : '';
  const id = get('sourceId');
  const name = get('sourceName');
  const broker = get('broker');
  const type = get('account');
  const key = JSON.stringify([id, name, id || name ? '' : broker, id || name ? '' : type]);
  const label = (id || name ? [name, id] : [broker, type]).filter(Boolean).join(' / ') || 'Unspecified';
  const match = id ? activeAccounts(accounts).find(a => a.id === id)?.id
    : resolveImportAccount(name || broker, accounts).accountId;
  return { key, label, accountId: match ?? '' };
}

export function convertRow(row: ParsedRow, colMap: ColumnMap, accounts: Account[]): RawTradeContent {
  const t = createEmptyTrade('') as RawTradeContent;
  t.date = '';
  t._tid = Date.now() + Math.random();

  Object.keys(colMap).forEach((field) => {
    const csvCol = colMap[field];
    if (!csvCol) return;
    if (field === 'sourceId' || field === 'sourceName') return;
    let val = ['notes', 'error'].includes(field) ? row[csvCol] : cleanVal(row[csvCol]);
    if (field === 'legs' && val) {
      try {
        const legs: unknown = JSON.parse(val);
        if (!Array.isArray(legs)) throw new Error();
        t.legs = legs;
      } catch { throw new Error('Scale Legs must contain a valid JSON array.'); }
      return;
    }
    if (field === 'directionLabel' || field.startsWith('custom:')) {
      if (val && (field !== 'directionLabel' || val !== cleanVal(row[colMap.direction ?? '']))) {
        (t.listValues ??= {})[field === 'directionLabel' ? 'direction' : field] = val;
      }
      return;
    }
    if (field === 'direction') {
      if (/^(buy|long)$/i.test(val)) val = 'Long';
      if (/^(sell|short)$/i.test(val)) val = 'Short';
    }
    if (!val) return;
    if (field === 'symbol') val = val.toUpperCase();
    if (field === 'date') val = parseDate(val);
    else if (field === 'entryTime' || field === 'exitTime') val = parseTime(val);
    else if (['beSL', 'afSL', 'sl1', 'sl2', 'sl3', 'tm1', 'tm2', 'tm3', 'tm4', 'tm5', 'tm6'].includes(field)) {
      val = cleanNum(val);
      if (!Number.isFinite(Number(val))) throw new Error(csvCol + ' must be numeric.');
    }
    else if (['entryPrice', 'exitPrice', 'stopLoss', 'target', 'positionSize', 'commission'].indexOf(field) >= 0) val = cleanNum(val);
    (t as unknown as Record<string, string>)[field] = val;
  });

  t.accountId = importSourceFor(row, colMap, accounts).accountId;

  t.market = isFutures(t.symbol) ? 'futures' : 'forex';

  return t;
}

// ─── Header detection — from processRows() ──────

export interface ProcessedFile {
  headers:  string[];
  rows:     ParsedRow[];
  colMap:   ColumnMap;
}

export interface ProcessFileError {
  error: string;
}

/**
 * Prefer a header with a date and symbol, falling back to four populated cells (scanning
 * up to the first 10 rows), convert remaining rows to objects, and
 * auto-map columns.
 * SOURCE: Migrated verbatim from the original app's processRows().
 * EDGE CASES: Returns a ProcessFileError if no header row is found in
 *           the first 10 rows, or if no data rows remain after the
 *           header.
 */
export function processRows(rows: string[][]): ProcessedFile | ProcessFileError {
  let hdrIdx = -1;
  for (let i = 0; i < Math.min(10, rows.length); i++) {
    const map = smartAutoMap(rows[i].map(cleanVal));
    if (map.date && map.symbol) { hdrIdx = i; break; }
    if (hdrIdx < 0 && rows[i].filter((v) => cleanVal(v)).length > 3) hdrIdx = i;
  }
  if (hdrIdx < 0) return { error: 'Could not detect headers.' };

  const headers = rows[hdrIdx].map((h) => cleanVal(h).replace(/[\r\n]/g, ' ').trim());
  const names = headers.filter(Boolean).map(h => h.toLowerCase());
  if (new Set(names).size !== names.length) return { error: 'Duplicate column names. Rename them before importing.' };
  const dataRows = rows.slice(hdrIdx + 1).filter((r) => r.some((v) => cleanVal(v)));
  if (!dataRows.length) return { error: 'No data rows found.' };

  if (dataRows.some(row => row.slice(headers.length).some(v => cleanVal(v)))) return { error: 'Extra columns detected. Check separators and quoted values.' };
  const objs: ParsedRow[] = dataRows.map((row) => {
    const obj: ParsedRow = {};
    headers.forEach((h, i) => { obj[h] = row[i] || ''; });
    return obj;
  });

  const colMap = smartAutoMap(headers);

  return { headers, rows: objs, colMap };
}

export function isProcessError(x: ProcessedFile | ProcessFileError): x is ProcessFileError {
  return 'error' in x;
}

// ─── NEW in Phase 13: Duplicate Detection ────────────────────────
// Pre-approved scope — see components/import/ImportWizard.tsx header
// for the exact quote from the originally-approved migration plan.

export interface DuplicateCheckResult {
  isDuplicate: boolean;
  /** The existing trade this row appears to match, if any */
  matchedTrade?: RawTrade;
}

/** Likely duplicates are scoped to the chosen destination. */
export function duplicateKey(t: RawTradeContent) {
  if (!t.date || !t.symbol) return '';
  if (!t.entryPrice || !t.direction) {
    // Incomplete journal entries need a full content match, including study values.
    const content = Object.keys(createEmptyTrade('')) as (keyof RawTradeContent)[];
    return JSON.stringify(['partial', ...content.map(k => t[k] ?? ''),
      Object.entries(t.listValues ?? {}).sort(), t.legs ?? []]);
  }
  if (!Number.isFinite(Number(t.entryPrice))) return '';
  return JSON.stringify([t.accountId, t.date, t.symbol, Number(t.entryPrice), t.direction]);
}

export function detectDuplicate(candidate: RawTradeContent, existingTrades: RawTrade[]): DuplicateCheckResult {
  const key = duplicateKey(candidate);
  const match = key && existingTrades.find(t => duplicateKey(t) === key);
  return match ? { isDuplicate: true, matchedTrade: match } : { isDuplicate: false };
}

/**
 * Run detectDuplicate() over a full batch of candidate trades.
 * Returns the same array with each item's duplicate status attached.
 */
export function detectDuplicates(
  candidates: RawTradeContent[],
  existingTrades: RawTrade[],
): Array<RawTradeContent & { _isDuplicate: boolean }> {
  return candidates.map((c) => ({ ...c, _isDuplicate: detectDuplicate(c, existingTrades).isDuplicate }));
}
