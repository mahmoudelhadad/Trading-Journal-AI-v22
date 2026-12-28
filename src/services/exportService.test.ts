import { describe, expect, it } from 'vitest';
import type { EnrichedTrade } from '@calculations/tradeCalc.js';
import { buildExportCSV } from './exportService.js';
import { isProcessError, parseFileContent, processRows } from './importService.js';

function trade(overrides: Partial<EnrichedTrade> = {}): EnrichedTrade {
  return {
    _tid: 1,
    _i: 1,
    _r: 2,
    _pts: 10,
    _pl: 100,
    _netPL: 98,
    _rv: 50,
    _rPct: 1,
    _plannedR: 2,
    _outcome: 'Green',
    _capital: 10_000,
    _durMins: 60,
    _dur: '1h',
    _isFutures: false,
    _ptLabel: 'Pips',
    date: '2026-08-09',
    symbol: 'EURUSD',
    market: 'forex',
    direction: 'Long',
    positionSize: '1',
    entryPrice: '1.1000',
    stopLoss: '1.0950',
    target: '1.1100',
    exitPrice: '1.1100',
    notes: 'Test note',
    ...overrides,
  };
}

describe('buildExportCSV', () => {
  it('starts with a UTF-8 BOM', () => {
    expect(buildExportCSV([trade()]).startsWith('\ufeff')).toBe(true);
  });

  it('round-trips through import with an identical column map', () => {
    const csvWithBom = buildExportCSV([trade()]);
    const withBom = processRows(parseFileContent(csvWithBom));
    const withoutBom = processRows(parseFileContent(csvWithBom.slice(1)));

    expect(isProcessError(withBom)).toBe(false);
    expect(isProcessError(withoutBom)).toBe(false);
    if (isProcessError(withBom) || isProcessError(withoutBom)) return;

    expect(withBom.colMap).toEqual(withoutBom.colMap);
    expect(withBom.colMap.date).toBe('Date');
  });

  it('preserves Arabic notes through export and parsing', () => {
    const notes = 'صفقة ناجحة مع إدارة مخاطر جيدة';
    const processed = processRows(parseFileContent(buildExportCSV([trade({ notes })])));

    expect(isProcessError(processed)).toBe(false);
    if (isProcessError(processed)) return;
    expect(processed.rows[0].Notes).toBe(notes);
  });

  it('exports a legless historical trade with the original 23 columns first and no undefined strings', () => {
    const historicalTrade = trade({
      _tid: 2,
      notes: 'Historical trade',
    });
    const csv = buildExportCSV([historicalTrade]);
    const rows = parseFileContent(csv);

    expect(rows[0].slice(0, 23).join(',')).toBe('#,Date,Symbol,Market,Direction,Size,Entry,SL,Target,Exit,R,P/L,Net P/L,Points/Pips,Outcome,Setup,Type,Session,Broker,Account,Duration,Commission,Notes');
    expect(rows[0]).toHaveLength(50);
    expect(rows[1]).toHaveLength(50);
    expect(csv).not.toContain('undefined');
  });
});

it('exports every study, zero, scale and custom columns with escaped names', () => {
  const rows = parseFileContent(buildExportCSV([trade({
    sl1: '0', sl2: '-1', sl3: '2', tm1: '1', tm2: '2', tm3: '3', tm4: '4', tm5: '5', tm6: '6',
    intraDayTF: '5M', legs: [{ kind: 'entry', quantity: '1', price: '5', date: '2026-08-09', time: '10:02:03' }],
    listValues: { 'custom:Zone, X': 'North' },
  }), trade()]));
  for (const [i, key] of ['SL1','SL2','SL3','TM1','TM2','TM3','TM4','TM5','TM6','Intraday TF','Custom: Zone, X'].entries()) {
    expect(rows[1][rows[0].indexOf(key)]).toBe(['0','-1','2','1','2','3','4','5','6','5M','North'][i]);
  }
  expect(rows[1][rows[0].indexOf('Scale Legs')]).toContain('10:02:03');
  expect(rows[2]).toHaveLength(rows[0].length);
});
