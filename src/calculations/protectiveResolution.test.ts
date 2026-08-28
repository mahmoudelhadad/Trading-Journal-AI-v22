import { describe, expect, it } from 'vitest';
import { MINUTE_MS, type HistoricalBar } from '@apptypes/marketData.js';
import {
  isCanonicalProtectiveBar, resolveProtectiveTriggerAtBar, type ProtectiveResolutionLeg,
} from './protectiveResolution.js';

const S = Date.UTC(2026, 7, 20, 14);
const D = S + MINUTE_MS;

function bar(overrides: Partial<HistoricalBar> = {}): HistoricalBar {
  return { t: S, o: 100, h: 100, l: 100, c: 100, v: 1, ...overrides };
}

function leg(overrides: Partial<ProtectiveResolutionLeg> = {}): ProtectiveResolutionLeg {
  return {
    protectiveOrderId: 'stop', tradeId: 'trade', type: 'stop_loss', triggerPrice: 99,
    side: 'long', createdUtcMs: S - 1, terminalUtcMs: null, ...overrides,
  };
}

function pair(side: 'long' | 'short'): ProtectiveResolutionLeg[] {
  return side === 'long'
    ? [leg(), leg({ protectiveOrderId: 'take', type: 'take_profit', triggerPrice: 101 })]
    : [
        leg({ side, triggerPrice: 101 }),
        leg({ protectiveOrderId: 'take', side, type: 'take_profit', triggerPrice: 99 }),
      ];
}

describe('protective SL/TP trigger and fill arithmetic', () => {
  it.each([
    ['long', { l: 99 }, 99],
    ['short', { h: 101 }, 101],
  ] as const)('%s SL exact touch triggers', (side, prices, expected) => {
    const candidate = leg({ side, triggerPrice: expected });
    expect(resolveProtectiveTriggerAtBar([candidate], bar(prices))?.fillPrice).toBe(expected);
  });

  it.each([
    ['long', { o: 97, l: 96 }, 99, 97],
    ['short', { o: 103, h: 104 }, 101, 103],
  ] as const)('%s adverse SL gap fills at the canonical open', (side, prices, triggerPrice, fillPrice) => {
    expect(resolveProtectiveTriggerAtBar([leg({ side, triggerPrice })], bar(prices))?.fillPrice).toBe(fillPrice);
  });

  it.each([
    ['long', { h: 101 }, 101],
    ['short', { l: 99 }, 99],
  ] as const)('%s TP exact touch does not trigger', (side, prices, triggerPrice) => {
    expect(resolveProtectiveTriggerAtBar([
      leg({ side, type: 'take_profit', triggerPrice }),
    ], bar(prices))).toBeNull();
  });

  it.each([
    ['long', { h: 101.25 }, 101],
    ['short', { l: 98.75 }, 99],
  ] as const)('%s TP strict penetration fills at target', (side, prices, triggerPrice) => {
    expect(resolveProtectiveTriggerAtBar([
      leg({ side, type: 'take_profit', triggerPrice }),
    ], bar(prices))?.fillPrice).toBe(triggerPrice);
  });

  it.each([
    ['long', { o: 105, h: 106 }, 101],
    ['short', { o: 95, l: 94 }, 99],
  ] as const)('%s favorable TP gap receives no improvement', (side, prices, triggerPrice) => {
    expect(resolveProtectiveTriggerAtBar([
      leg({ side, type: 'take_profit', triggerPrice }),
    ], bar(prices))?.fillPrice).toBe(triggerPrice);
  });

  it('does not tick-snap an adverse stop fill candidate', () => {
    expect(resolveProtectiveTriggerAtBar([leg()], bar({ o: 98.13, l: 98 }))?.fillPrice).toBe(98.13);
  });
});

describe.each(['long', 'short'] as const)('%s same-bar arbitration', (side) => {
  const both = side === 'long'
    ? { h: 102, l: 98 }
    : { h: 102, l: 98 };

  it('chooses an open-established SL', () => {
    const prices = side === 'long' ? { ...both, o: 98 } : { ...both, o: 102 };
    expect(resolveProtectiveTriggerAtBar(pair(side), bar(prices))?.type).toBe('stop_loss');
  });

  it('chooses an open-established TP', () => {
    const prices = side === 'long' ? { ...both, o: 102 } : { ...both, o: 98 };
    expect(resolveProtectiveTriggerAtBar(pair(side), bar(prices))?.type).toBe('take_profit');
  });

  it('chooses SL for unresolved intrabar ambiguity', () => {
    expect(resolveProtectiveTriggerAtBar(pair(side), bar({ ...both, o: 100 }))?.type).toBe('stop_loss');
  });

  it('treats open == SL as SL-established', () => {
    const o = side === 'long' ? 99 : 101;
    expect(resolveProtectiveTriggerAtBar(pair(side), bar({ ...both, o }))?.type).toBe('stop_loss');
  });

  it('does not treat open == TP as TP-established', () => {
    const o = side === 'long' ? 101 : 99;
    expect(resolveProtectiveTriggerAtBar(pair(side), bar({ ...both, o }))?.type).toBe('stop_loss');
  });

  it('allows strict TP penetration after open == TP when SL never triggers', () => {
    const prices = side === 'long' ? { o: 101, h: 102, l: 100 } : { o: 99, h: 100, l: 98 };
    expect(resolveProtectiveTriggerAtBar(pair(side), bar(prices))?.type).toBe('take_profit');
  });
});

describe('protective lifecycle decision boundaries', () => {
  it('excludes creation at the decision close but includes mid-bar creation', () => {
    expect(resolveProtectiveTriggerAtBar([leg({ createdUtcMs: D })], bar({ l: 98 }))).toBeNull();
    expect(resolveProtectiveTriggerAtBar([leg({ createdUtcMs: S + 1 })], bar({ l: 98 })))
      .toMatchObject({ decisionUtcMs: D });
  });

  it('includes a trigger exactly at cancellation or fill, but excludes later decisions', () => {
    expect(resolveProtectiveTriggerAtBar([leg({ terminalUtcMs: D })], bar({ l: 98 })))
      .toMatchObject({ decisionUtcMs: D });
    expect(resolveProtectiveTriggerAtBar([
      leg({ terminalUtcMs: D - 1 }),
    ], bar({ l: 98 }))).toBeNull();
  });

  it('gives a same-instant create/cancel no eligible decision', () => {
    expect(resolveProtectiveTriggerAtBar([
      leg({ createdUtcMs: D, terminalUtcMs: D }),
    ], bar({ l: 98 }))).toBeNull();
  });
});

describe('canonical protective bar validation', () => {
  it('accepts an off-grid canonical start and ignores volume', () => {
    expect(isCanonicalProtectiveBar(bar({ t: S + 137, v: Number.NaN }))).toBe(true);
  });

  it.each([
    { t: Number.NaN }, { t: -1 }, { o: 0 }, { h: 99 }, { l: 101 }, { c: Number.POSITIVE_INFINITY },
  ])('rejects malformed canonical price/time data %#', (overrides) => {
    expect(isCanonicalProtectiveBar(bar(overrides))).toBe(false);
  });
});
