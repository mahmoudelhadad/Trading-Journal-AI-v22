/**
 * calculations/pendingOrder.test.ts
 *
 * B2e-a — regression tests for the frozen pending-order semantics.
 *
 * Every frozen boundary below is pinned so that changing it fails here:
 *   - stops trigger on exact touch, limits require strict penetration
 *   - triggered stops take the worse of price and bar open
 *   - triggered limits receive no price improvement
 *   - neither the bar nor the fill price is tick-snapped
 *   - the bar that had already closed at creation can never trigger
 *   - all decision instants derive from the bar, never a clock
 *   - state is projected from append-only events and never mutated
 */
import { describe, expect, it } from 'vitest';
import {
  hasWorkingPendingOrderAt, isPendingOrderTriggeredBy, pendingOrderFillPrice, pendingOrderSide,
  projectPendingOrdersAt, resolvePendingOrderTrigger, validatePendingOrderEvents,
  workingPendingOrdersAt,
} from './pendingOrder.js';
import { MINUTE_MS, type HistoricalBar } from '@apptypes/marketData.js';
import type {
  PendingOrderEvent, PendingOrderTerms, PendingOrderType,
} from '@apptypes/pendingOrder.js';

const T = Date.parse('2016-03-04T14:30:00Z');

/** Far enough before every fixture bar that the temporal guard is never the reason for a null. */
const LONG_AGO = T - 60 * MINUTE_MS;

const bar = (over: Partial<HistoricalBar> = {}): HistoricalBar => ({
  t: T, o: 4200, h: 4200, l: 4200, c: 4200, v: 1, ...over,
});

const order = (
  type: PendingOrderType,
  price: number,
  over: Partial<PendingOrderTerms> = {},
): PendingOrderTerms => ({
  orderId: 'o1', type, price, quantity: 1, createdAtUtcMs: LONG_AGO, ...over,
});

describe('pendingOrderSide', () => {
  it('derives side from type for all four order types', () => {
    expect(pendingOrderSide('buy_limit')).toBe('buy');
    expect(pendingOrderSide('buy_stop')).toBe('buy');
    expect(pendingOrderSide('sell_limit')).toBe('sell');
    expect(pendingOrderSide('sell_stop')).toBe('sell');
  });
});

describe('trigger predicates', () => {
  // FROZEN: stops touch, limits penetrate. Each row is one side of a boundary.
  const cases: Array<{ type: PendingOrderType; bar: HistoricalBar; expected: boolean; note: string }> = [
    { type: 'buy_stop',   bar: bar({ h: 4199 }), expected: false, note: 'high below price' },
    { type: 'buy_stop',   bar: bar({ h: 4200 }), expected: true,  note: 'high exactly at price (touch)' },
    { type: 'buy_stop',   bar: bar({ h: 4201 }), expected: true,  note: 'high above price' },

    { type: 'sell_stop',  bar: bar({ l: 4201 }), expected: false, note: 'low above price' },
    { type: 'sell_stop',  bar: bar({ l: 4200 }), expected: true,  note: 'low exactly at price (touch)' },
    { type: 'sell_stop',  bar: bar({ l: 4199 }), expected: true,  note: 'low below price' },

    { type: 'buy_limit',  bar: bar({ l: 4201 }), expected: false, note: 'low above price' },
    { type: 'buy_limit',  bar: bar({ l: 4200 }), expected: false, note: 'low exactly at price (no touch fill)' },
    { type: 'buy_limit',  bar: bar({ l: 4199 }), expected: true,  note: 'low below price (penetration)' },

    { type: 'sell_limit', bar: bar({ h: 4199 }), expected: false, note: 'high below price' },
    { type: 'sell_limit', bar: bar({ h: 4200 }), expected: false, note: 'high exactly at price (no touch fill)' },
    { type: 'sell_limit', bar: bar({ h: 4201 }), expected: true,  note: 'high above price (penetration)' },
  ];

  for (const testCase of cases) {
    it(`${testCase.type}: ${testCase.note} -> ${testCase.expected ? 'trigger' : 'no trigger'}`, () => {
      expect(isPendingOrderTriggeredBy(testCase.type, 4200, testCase.bar)).toBe(testCase.expected);
      const decision = resolvePendingOrderTrigger(order(testCase.type, 4200), testCase.bar);
      expect(decision !== null).toBe(testCase.expected);
    });
  }
});

describe('fill price', () => {
  it('buy stop that opens below its price fills at the order price', () => {
    const decision = resolvePendingOrderTrigger(order('buy_stop', 4200), bar({ o: 4199, h: 4201, l: 4199 }));
    expect(decision?.price).toBe(4200);
  });

  it('buy stop that gaps through fills at the worse open', () => {
    const decision = resolvePendingOrderTrigger(order('buy_stop', 4200), bar({ o: 4203, h: 4203, l: 4203 }));
    expect(decision?.price).toBe(4203);
  });

  it('sell stop that opens above its price fills at the order price', () => {
    const decision = resolvePendingOrderTrigger(order('sell_stop', 4200), bar({ o: 4201, h: 4201, l: 4199 }));
    expect(decision?.price).toBe(4200);
  });

  it('sell stop that gaps through fills at the worse open', () => {
    const decision = resolvePendingOrderTrigger(order('sell_stop', 4200), bar({ o: 4197, h: 4197, l: 4197 }));
    expect(decision?.price).toBe(4197);
  });

  it('buy limit gets no price improvement from a better open', () => {
    const decision = resolvePendingOrderTrigger(order('buy_limit', 4200), bar({ o: 4197, h: 4198, l: 4197 }));
    expect(decision?.price).toBe(4200);
    expect(decision?.price).not.toBe(4197);
  });

  it('sell limit gets no price improvement from a better open', () => {
    const decision = resolvePendingOrderTrigger(order('sell_limit', 4200), bar({ o: 4203, h: 4203, l: 4202 }));
    expect(decision?.price).toBe(4200);
    expect(decision?.price).not.toBe(4203);
  });

  it('keeps an off-tick market open exact and unsnapped', () => {
    const decision = resolvePendingOrderTrigger(order('buy_stop', 4200), bar({ o: 4203.13, h: 4203.13, l: 4203.13 }));
    expect(decision?.price).toBe(4203.13);
    expect(pendingOrderFillPrice('sell_stop', 4200, bar({ o: 4196.87 }))).toBe(4196.87);
  });
});

describe('creation-time temporal guard', () => {
  // Every bar here satisfies the buy-stop predicate, so only the guard can reject it.
  const triggering = bar({ o: 4200, h: 4201, l: 4199 });
  const close = T + MINUTE_MS;

  it('does not trigger from a bar that closed before the order was created', () => {
    expect(resolvePendingOrderTrigger(order('buy_stop', 4200, { createdAtUtcMs: close + 1 }), triggering)).toBeNull();
  });

  it('does not trigger from the bar closing exactly at the creation instant', () => {
    expect(resolvePendingOrderTrigger(order('buy_stop', 4200, { createdAtUtcMs: close }), triggering)).toBeNull();
  });

  it('triggers from the first bar closing strictly after the creation instant', () => {
    const decision = resolvePendingOrderTrigger(order('buy_stop', 4200, { createdAtUtcMs: close - 1 }), triggering);
    expect(decision?.sourceBarCloseUtcMs).toBe(close);
  });
});

describe('decision timestamps', () => {
  it('derives every instant from the source bar', () => {
    const decision = resolvePendingOrderTrigger(order('buy_stop', 4200), bar({ h: 4205 }));
    expect(decision).toEqual({
      orderId:             'o1',
      price:               4200,
      sourceBarStartUtcMs: T,
      sourceBarCloseUtcMs: T + MINUTE_MS,
      decisionUtcMs:       T + MINUTE_MS,
    });
    expect(Object.keys(decision ?? {}).sort()).toEqual([
      'decisionUtcMs', 'orderId', 'price', 'sourceBarCloseUtcMs', 'sourceBarStartUtcMs',
    ]);
  });
});

describe('purity and determinism', () => {
  it('returns deep-equal results for repeated identical input', () => {
    const terms = order('sell_limit', 4200);
    const source = bar({ o: 4203, h: 4204, l: 4199 });
    const events = createdThenCancelled();
    expect(resolvePendingOrderTrigger(terms, source)).toEqual(resolvePendingOrderTrigger(terms, source));
    expect(projectPendingOrdersAt(events, T)).toEqual(projectPendingOrdersAt(events, T));
  });

  it('mutates neither the bar, the order terms, nor the event history', () => {
    const terms = order('buy_stop', 4200);
    const source = bar({ o: 4203, h: 4204, l: 4199 });
    const events = createdThenCancelled();
    const termsSnapshot = structuredClone(terms);
    const barSnapshot = structuredClone(source);
    const eventsSnapshot = structuredClone(events);

    resolvePendingOrderTrigger(terms, source);
    const projected = projectPendingOrdersAt(events, T + 10 * MINUTE_MS);
    projected[0].state = 'filled';

    expect(terms).toEqual(termsSnapshot);
    expect(source).toEqual(barSnapshot);
    expect(events).toEqual(eventsSnapshot);
    expect(projectPendingOrdersAt(events, T + 10 * MINUTE_MS)[0].state).toBe('cancelled');
  });
});

// ─── Event projection ─────────────────────────────────────────

const CREATED_AT = T;
const TERMINAL_AT = T + 10 * MINUTE_MS;

function createdThenCancelled(): PendingOrderEvent[] {
  return [
    { kind: 'created', orderId: 'o1', eventUtcMs: CREATED_AT, type: 'buy_limit', price: 4200, quantity: 2 },
    { kind: 'cancelled', orderId: 'o1', eventUtcMs: TERMINAL_AT },
  ];
}

function createdThenFilled(): PendingOrderEvent[] {
  return [
    { kind: 'created', orderId: 'o1', eventUtcMs: CREATED_AT, type: 'buy_limit', price: 4200, quantity: 2 },
    { kind: 'filled', orderId: 'o1', eventUtcMs: TERMINAL_AT, actionId: 'a1' },
  ];
}

const stateAt = (events: PendingOrderEvent[], cursorUtcMs: number): string =>
  projectPendingOrdersAt(events, cursorUtcMs)[0]?.state ?? 'absent';

describe('projectPendingOrdersAt', () => {
  it('projects the cancelled lifecycle across every cursor position', () => {
    const events = createdThenCancelled();
    expect(stateAt(events, CREATED_AT - 1)).toBe('absent');
    expect(stateAt(events, CREATED_AT)).toBe('working');
    expect(stateAt(events, CREATED_AT + MINUTE_MS)).toBe('working');
    expect(stateAt(events, TERMINAL_AT - 1)).toBe('working');
    expect(stateAt(events, TERMINAL_AT)).toBe('cancelled');
    expect(stateAt(events, TERMINAL_AT + 1)).toBe('cancelled');
  });

  it('projects the filled lifecycle and carries the action id', () => {
    const events = createdThenFilled();
    expect(stateAt(events, TERMINAL_AT - 1)).toBe('working');
    expect(stateAt(events, TERMINAL_AT)).toBe('filled');
    expect(stateAt(events, TERMINAL_AT + 1)).toBe('filled');
    expect(projectPendingOrdersAt(events, TERMINAL_AT)[0]).toEqual({
      orderId: 'o1', type: 'buy_limit', price: 4200, quantity: 2, createdAtUtcMs: CREATED_AT,
      state: 'filled', terminalUtcMs: TERMINAL_AT, actionId: 'a1',
    });
  });

  it('leaves a future terminal event invisible and restores it on the way forward', () => {
    const events = createdThenCancelled();
    expect(stateAt(events, TERMINAL_AT - 1)).toBe('working');
    expect(stateAt(events, TERMINAL_AT)).toBe('cancelled');
    // Backward navigation returns the earlier state without touching the history.
    expect(stateAt(events, TERMINAL_AT - 1)).toBe('working');
    expect(stateAt(events, CREATED_AT - 1)).toBe('absent');
    expect(stateAt(events, TERMINAL_AT)).toBe('cancelled');
  });

  it('projects a same-instant create-then-cancel as cancelled at that instant', () => {
    const events: PendingOrderEvent[] = [
      { kind: 'created', orderId: 'o1', eventUtcMs: CREATED_AT, type: 'sell_stop', price: 4200, quantity: 1 },
      { kind: 'cancelled', orderId: 'o1', eventUtcMs: CREATED_AT },
    ];
    expect(stateAt(events, CREATED_AT - 1)).toBe('absent');
    expect(stateAt(events, CREATED_AT)).toBe('cancelled');
  });

  it('reports working orders and the one-working-order seam', () => {
    const events = createdThenCancelled();
    expect(workingPendingOrdersAt(events, CREATED_AT).map((o) => o.orderId)).toEqual(['o1']);
    expect(hasWorkingPendingOrderAt(events, CREATED_AT)).toBe(true);
    expect(hasWorkingPendingOrderAt(events, CREATED_AT - 1)).toBe(false);
    expect(hasWorkingPendingOrderAt(events, TERMINAL_AT)).toBe(false);
  });
});

describe('validatePendingOrderEvents', () => {
  it('accepts both legal lifecycles', () => {
    expect(validatePendingOrderEvents(createdThenCancelled())).toEqual({ ok: true });
    expect(validatePendingOrderEvents(createdThenFilled())).toEqual({ ok: true });
  });

  const created: PendingOrderEvent = {
    kind: 'created', orderId: 'o1', eventUtcMs: CREATED_AT, type: 'buy_stop', price: 4200, quantity: 1,
  };
  const cancelled: PendingOrderEvent = { kind: 'cancelled', orderId: 'o1', eventUtcMs: TERMINAL_AT };
  const filled: PendingOrderEvent = { kind: 'filled', orderId: 'o1', eventUtcMs: TERMINAL_AT, actionId: 'a1' };

  const invalid: Array<{ note: string; events: PendingOrderEvent[]; violation: string; eventIndex: number }> = [
    { note: 'terminal before created', events: [cancelled, created], violation: 'terminal_before_created', eventIndex: 0 },
    { note: 'duplicate created', events: [created, created], violation: 'duplicate_created', eventIndex: 1 },
    { note: 'double cancelled', events: [created, cancelled, cancelled], violation: 'event_after_terminal', eventIndex: 2 },
    { note: 'double filled', events: [created, filled, filled], violation: 'event_after_terminal', eventIndex: 2 },
    { note: 'filled after cancelled', events: [created, cancelled, filled], violation: 'event_after_terminal', eventIndex: 2 },
    { note: 'cancelled after filled', events: [created, filled, cancelled], violation: 'event_after_terminal', eventIndex: 2 },
    {
      note: 'terminal timestamped before created',
      events: [created, { kind: 'cancelled', orderId: 'o1', eventUtcMs: CREATED_AT - 1 }],
      violation: 'event_before_created',
      eventIndex: 1,
    },
  ];

  for (const testCase of invalid) {
    it(`rejects ${testCase.note}`, () => {
      expect(validatePendingOrderEvents(testCase.events)).toEqual({
        ok: false, orderId: 'o1', eventIndex: testCase.eventIndex, violation: testCase.violation,
      });
    });
  }

  it('validates each order independently', () => {
    const events: PendingOrderEvent[] = [
      created,
      { kind: 'created', orderId: 'o2', eventUtcMs: CREATED_AT + MINUTE_MS, type: 'sell_limit', price: 4300, quantity: 1 },
      cancelled,
      { kind: 'filled', orderId: 'o2', eventUtcMs: TERMINAL_AT, actionId: 'a2' },
    ];
    expect(validatePendingOrderEvents(events)).toEqual({ ok: true });
    expect(projectPendingOrdersAt(events, TERMINAL_AT).map((o) => o.state)).toEqual(['cancelled', 'filled']);
  });
});
