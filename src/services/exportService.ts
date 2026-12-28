import { customKeys } from '@calculations/tradeLists.js';
import type { EnrichedTrade } from '@calculations/tradeCalc.js';

// ─── Types ───────────────────────────────────────────────────

export interface ExportOptions {
  /** 'all' or a specific account ID */
  accountId: string;
  accounts?: { id: string; name: string }[];
  lists?: Record<string, string[]>;
}

// ─── Column headers — ──────────────────────────

const EXPORT_HEADERS = [
  '#', 'Date', 'Symbol', 'Market', 'Direction', 'Size', 'Entry', 'SL', 'Target', 'Exit',
  'R', 'P/L', 'Net P/L', 'Points/Pips', 'Outcome', 'Setup', 'Type', 'Session',
  'Broker', 'Account', 'Duration', 'Commission', 'Notes',
];

// ─── Row builder — ─────────────────────────────

const additional = {
  'Account ID': 'accountId', 'Day/Swing': 'daySwing', 'Daily Setup': 'dailySetup',
  Liquidity: 'liquidity', 'Intraday Setup': 'intraDaySetup', 'Intraday TF': 'intraDayTF',
  'Link to Chart': 'linkToChart', 'Entry Time': 'entryTime', 'Exit Time': 'exitTime',
  Rating: 'personalRating', 'Plan Followed': 'planFollowed', Emotions: 'emotions', Error: 'error',
  'Be SL': 'beSL', 'Af SL': 'afSL', SL1: 'sl1', SL2: 'sl2', SL3: 'sl3',
  TM1: 'tm1', TM2: 'tm2', TM3: 'tm3', TM4: 'tm4', TM5: 'tm5', TM6: 'tm6',
} as const;

function buildRow(t: EnrichedTrade, keys: string[], names: Map<string, string>): (string | number)[] {
  return [
    t._i, t.date ?? '', t.symbol ?? '', t.market ?? '', t.direction ?? '', t.positionSize ?? '',
    t.entryPrice ?? '', t.stopLoss ?? '', t.target ?? '', t.exitPrice ?? '',
    t._r !== null ? t._r.toFixed(3) : '',
    t._pl !== null ? t._pl.toFixed(2) : '',
    t._netPL !== null ? t._netPL.toFixed(2) : '',
    t._pts !== null ? t._pts.toFixed(2) : '',
    t._outcome, t.entrySetup ?? '', t.setupType ?? '', t.session ?? '',
    t.broker ?? '', t.account ?? '', t._dur ?? '', t.commission ?? '', t.notes ?? '',
    ...Object.values(additional).map(field => t[field] ?? ''),
    names.get(t.accountId ?? '') ?? '', t.listValues?.direction ?? t.direction ?? '',
    t.legs?.length ? JSON.stringify(t.legs) : '',
    ...keys.map(k => t.listValues?.[k] ?? ''),
  ];
}

// ─── CSV serialization — ───────────────────────

export function buildExportCSV(trades: EnrichedTrade[], options: Partial<ExportOptions> = {}): string {
  const keys = customKeys(options.lists ?? {}, trades);
  const names = new Map(options.accounts?.map(a => [a.id, a.name]));
  const quote = (v: string | number) => '"' + String(v).replace(/"/g, '""') + '"';
  const headers = [...EXPORT_HEADERS, ...Object.keys(additional), 'Account Name', 'Direction Label',
    'Scale Legs', ...keys.map(k => quote('Custom: ' + k.slice(7)))];
  const lines = [headers.join(','), ...trades.map(t => buildRow(t, keys, names).map(quote).join(','))];
  return '\ufeff' + lines.join('\n');
}

/**
 * Trigger a browser download of the given trades as a CSV file.
 * FORMULA: Filters trades by accountId ('all' = no filter), builds the
 *          CSV, and triggers a download via an in-memory Blob URL.
 * SOURCE:  Migrated verbatim from the original app's exportCSV(accId).
 * Filename convention preserved exactly:
 *   trades_{accountId|"all"}_{YYYY-MM-DD}.csv
 */
export function exportTradesAsCSV(trades: EnrichedTrade[], options: ExportOptions): void {
  const filtered = options.accountId === 'all'
    ? trades
    : trades.filter((t) => t.accountId === options.accountId);

  const csv = buildExportCSV(filtered, options);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `trades_${options.accountId === 'all' ? 'all' : options.accountId}_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}
