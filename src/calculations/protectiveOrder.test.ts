import { describe, expect, it } from 'vitest';
import {
  canonicalActionEqual, validateBacktestAction, validateBacktestSession, validateExecutionFill,
} from './backtestSession.js';

/**
 * B2e-f1 A.1 contracts for the frozen v4 protective language.
 *
 * ACTIVE RED tests enter the narrowest released validator seam and fail only
 * because v4/protective language is not implemented yet. Session-level
 * negative rules cannot be distinguished while the released validator rejects
 * schema 4 at its outer gate. Those cases are executable fixture audits,
 * explicitly STRUCTURALLY DEFERRED until A.2; no future validator is copied here.
 */

const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const ENTRY_ID = '22222222-2222-4222-8222-222222222222';
const SECOND_ENTRY_ID = '99999999-9999-4999-8999-999999999999';
const EXIT_ID = '33333333-3333-4333-8333-333333333333';
const SECOND_EXIT_ID = '77777777-7777-4777-8777-777777777777';
const TRADE_ID = '44444444-4444-4444-8444-444444444444';
const OTHER_TRADE_ID = '88888888-8888-4888-8888-888888888888';
const PROTECTIVE_ID = '55555555-5555-4555-8555-555555555555';
const OTHER_PROTECTIVE_ID = '66666666-6666-4666-8666-666666666666';
const T0 = 1_700_000_040_000;
const T1 = T0 + 60_000;
const T2 = T1 + 60_000;
const T3 = T2 + 60_000;
const ISO = '2026-08-14T12:00:00.000Z';

const marketFill = (decisionUtcMs = T0, price = 100) => ({
  decisionUtcMs, sourceBarStartUtcMs: decisionUtcMs - 60_000,
  sourceBarCloseUtcMs: decisionUtcMs, price, basis: 'revealed_1m_close',
});

const protectiveFill = (overrides: Record<string, unknown> = {}) => ({
  decisionUtcMs: T1, sourceBarStartUtcMs: T0, sourceBarCloseUtcMs: T1,
  price: 98.13, basis: 'protective_order_trigger', protectiveOrderId: PROTECTIVE_ID,
  ...overrides,
});

const entry = (overrides: Record<string, unknown> = {}) => ({
  actionVersion: 1, actionId: ENTRY_ID, tradeId: TRADE_ID, sessionId: SESSION_ID,
  sequence: 1, kind: 'entry', side: 'long', quantity: 2, initialStopPrice: null,
  fill: marketFill(), clientCreatedAt: ISO, ...overrides,
});

const exit = (overrides: Record<string, unknown> = {}) => ({
  actionVersion: 1, actionId: EXIT_ID, tradeId: TRADE_ID, sessionId: SESSION_ID,
  sequence: 2, kind: 'exit', quantity: 2, fill: protectiveFill(),
  clientCreatedAt: ISO, ...overrides,
});

const marketExit = (overrides: Record<string, unknown> = {}) => exit({
  fill: marketFill(T1, 101), ...overrides,
});

const created = (overrides: Record<string, unknown> = {}) => ({
  kind: 'CREATED', protectiveOrderId: PROTECTIVE_ID, tradeId: TRADE_ID,
  eventUtcMs: T0 + 1, type: 'stop_loss', price: 99.75,
  capturedReferencePrice: 100.13, ...overrides,
});

const filled = (overrides: Record<string, unknown> = {}) => ({
  kind: 'FILLED', protectiveOrderId: PROTECTIVE_ID, eventUtcMs: T1,
  actionId: EXIT_ID, ...overrides,
});

const cancelled = (overrides: Record<string, unknown> = {}) => ({
  kind: 'CANCELLED', protectiveOrderId: PROTECTIVE_ID, eventUtcMs: T1, ...overrides,
});

const v4Session = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 5, sessionId: SESSION_ID,
  series: { root: 'NQ', expiryYear: 2026, expiryMonth: 9, timeframe: '1m' },
  status: 'active', createdAt: ISO, updatedAt: ISO, startedAtReplayUtcMs: T0,
  cursorUtcMs: T2, displayTimeframe: '1m', speed: 1, revision: 4,
  actions: [entry()], orderEvents: [], protectionEvents: [],
  conditionalOrderFrontierUtcMs: T2, ...overrides,
});

const pairedSession = (overrides: Record<string, unknown> = {}) => v4Session({
  actions: [entry(), exit()], protectionEvents: [created(), filled()], ...overrides,
});

describe('B2e-f1 ACTIVE A.1 RED contracts', () => {
  it('accepts the exact frozen v4 session shape', () => {
    const exact = v4Session();
    expect(Object.keys(exact).sort()).toEqual([
      'actions', 'conditionalOrderFrontierUtcMs', 'createdAt', 'cursorUtcMs', 'displayTimeframe',
      'orderEvents', 'protectionEvents', 'revision', 'schemaVersion', 'series', 'sessionId', 'speed',
      'startedAtReplayUtcMs', 'status', 'updatedAt',
    ]);
    expect(validateBacktestSession(exact)).toBe(true);
  });

  it('accepts the frozen CREATED, CANCELLED, and FILLED event language', () => {
    expect([
      validateBacktestSession(v4Session({ protectionEvents: [created()] })),
      validateBacktestSession(v4Session({ protectionEvents: [created(), cancelled()] })),
      validateBacktestSession(pairedSession()),
      validateBacktestSession(v4Session({ protectionEvents: [created({ type: 'take_profit', price: 100.25 })] })),
    ]).toEqual([true, true, true, true]);
  });

  it('accepts exact protective fill provenance', () => {
    expect(validateExecutionFill(protectiveFill())).toBe(true);
  });

  it('admits protective provenance on Exit', () => {
    expect(validateBacktestAction(exit(), 'NQ')).toBe(true);
  });

  it('makes protectiveOrderId part of canonical action identity', () => {
    expect(canonicalActionEqual(
      exit() as never,
      exit({ fill: protectiveFill({ protectiveOrderId: OTHER_PROTECTIVE_ID }) }) as never,
    )).toBe(false);
  });

  it('rejects a protective Exit when no FILLED event claims it independently of working-span validation', () => {
    expect(validateBacktestSession(v4Session({
      actions: [entry(), exit()],
      protectionEvents: [created(), cancelled()],
    }))).toBe(false);
  });

  it('accepts valid simultaneous SL and TP working histories', () => {
    expect(validateBacktestSession(v4Session({ protectionEvents: [
      created(),
      created({ protectiveOrderId: OTHER_PROTECTIVE_ID, type: 'take_profit', price: 100.25 }),
    ] }))).toBe(true);
  });

  it('accepts valid long/short inequalities and off-tick captured reference Q', () => {
    const shortEntry = entry({ side: 'short' });
    expect([
      v4Session({ protectionEvents: [created({ capturedReferencePrice: 100.13 })] }),
      v4Session({ protectionEvents: [created({ type: 'take_profit', price: 100.25 })] }),
      v4Session({ actions: [shortEntry], protectionEvents: [created({ type: 'stop_loss', price: 100.25 })] }),
      v4Session({ actions: [shortEntry], protectionEvents: [created({ type: 'take_profit', price: 100 })] }),
    ].map(validateBacktestSession)).toEqual([true, true, true, true]);
  });
});

type DeferredCase = { name: string; valid: unknown; invalid: unknown; repair: (candidate: any) => void };
const clone = <T>(value: T): T => structuredClone(value);

/** Proves one named fixture mutation; deliberately does not decide validity. */
const deferred = (name: string, valid: unknown, mutate: (candidate: any) => void,
  repair: (candidate: any) => void): DeferredCase => {
  const invalid = clone(valid);
  mutate(invalid);
  return { name, valid, invalid, repair };
};

const flatActive = () => v4Session({ actions: [entry(), marketExit()] });

const sequentialPairedSession = () => v4Session({
  cursorUtcMs: T3,
  actions: [
    entry(),
    marketExit(),
    entry({
      actionId: SECOND_ENTRY_ID, tradeId: OTHER_TRADE_ID, sequence: 3,
      quantity: 2, fill: marketFill(T2, 100),
    }),
    exit({
      actionId: SECOND_EXIT_ID, tradeId: OTHER_TRADE_ID, sequence: 4,
      fill: protectiveFill({
        decisionUtcMs: T3, sourceBarStartUtcMs: T2, sourceBarCloseUtcMs: T3,
        protectiveOrderId: OTHER_PROTECTIVE_ID,
      }),
    }),
  ],
  protectionEvents: [
    created({ protectiveOrderId: OTHER_PROTECTIVE_ID, tradeId: OTHER_TRADE_ID, eventUtcMs: T2 + 1 }),
    filled({ protectiveOrderId: OTHER_PROTECTIVE_ID, actionId: SECOND_EXIT_ID, eventUtcMs: T3 }),
  ],
});

const deferredCases: DeferredCase[] = [
  deferred('EVENT SHAPE — unknown extra key', v4Session({ protectionEvents: [created()] }),
    (s) => { s.protectionEvents[0].unknown = true; }, (s) => { delete s.protectionEvents[0].unknown; }),
  deferred('EVENT SHAPE — malformed UUID', v4Session({ protectionEvents: [created()] }),
    (s) => { s.protectionEvents[0].protectiveOrderId = 'not-a-uuid'; }, (s) => { s.protectionEvents[0].protectiveOrderId = PROTECTIVE_ID; }),
  deferred('EVENT SHAPE — bad event time', v4Session({ protectionEvents: [created()] }),
    (s) => { s.protectionEvents[0].eventUtcMs = Number.NaN; }, (s) => { s.protectionEvents[0].eventUtcMs = T0 + 1; }),
  deferred('EVENT SHAPE — duplicate CREATED', v4Session({ protectionEvents: [created()] }),
    (s) => { s.protectionEvents.push(created()); }, (s) => { s.protectionEvents.pop(); }),
  deferred('EVENT SHAPE — terminal-before-CREATED', v4Session({ protectionEvents: [created(), cancelled()] }),
    (s) => { s.protectionEvents.reverse(); }, (s) => { s.protectionEvents.reverse(); }),
  deferred('EVENT SHAPE — terminal earlier than creation', v4Session({ protectionEvents: [created(), cancelled()] }),
    (s) => { s.protectionEvents[1].eventUtcMs = T0; }, (s) => { s.protectionEvents[1].eventUtcMs = T1; }),
  deferred('EVENT SHAPE — duplicate terminal', v4Session({ protectionEvents: [created(), cancelled()] }),
    (s) => { s.protectionEvents.push(cancelled()); }, (s) => { s.protectionEvents.pop(); }),
  deferred('EVENT SHAPE — CANCELLED + FILLED conflict', pairedSession(),
    (s) => { s.protectionEvents.splice(1, 0, cancelled()); }, (s) => { s.protectionEvents.splice(1, 1); }),

  deferred('TRADE LIFECYCLE — CREATED on nonexistent trade', v4Session({ protectionEvents: [created()] }),
    (s) => { s.protectionEvents[0].tradeId = OTHER_TRADE_ID; }, (s) => { s.protectionEvents[0].tradeId = TRADE_ID; }),
  deferred('TRADE LIFECYCLE — CREATED after its trade closed (STRUCTURALLY COUPLED: protection span is post-close)', flatActive(),
    (s) => { s.protectionEvents = [created({ eventUtcMs: T1 + 1 })]; }, (s) => { s.protectionEvents = []; }),
  deferred('TRADE LIFECYCLE — working protection outlives trade', v4Session({
    actions: [entry(), marketExit({ fill: marketFill(T2, 101) })],
    protectionEvents: [created(), cancelled()],
  }), (s) => { s.protectionEvents.pop(); }, (s) => { s.protectionEvents.push(cancelled()); }),
  deferred('TRADE LIFECYCLE — completed session with working protection', v4Session({
    status: 'completed', actions: [entry(), marketExit()],
  }), (s) => { s.protectionEvents = [created()]; }, (s) => { s.protectionEvents = []; }),

  deferred('LEG INVARIANTS — duplicate working SL', v4Session({ protectionEvents: [created()] }),
    (s) => { s.protectionEvents.push(created({ protectiveOrderId: OTHER_PROTECTIVE_ID })); }, (s) => { s.protectionEvents.pop(); }),
  deferred('LEG INVARIANTS — duplicate working TP', v4Session({ protectionEvents: [created({ type: 'take_profit', price: 100.25 })] }),
    (s) => { s.protectionEvents.push(created({ protectiveOrderId: OTHER_PROTECTIVE_ID, type: 'take_profit', price: 100.5 })); },
    (s) => { s.protectionEvents.pop(); }),
  deferred('LEG INVARIANTS — sibling SL >= TP with each leg individually truthful', v4Session({ protectionEvents: [
    created({ price: 100.25, capturedReferencePrice: 101 }),
    created({ protectiveOrderId: OTHER_PROTECTIVE_ID, type: 'take_profit', price: 101.25, capturedReferencePrice: 99 }),
  ] }), (s) => {
    s.protectionEvents[1].price = 100;
  }, (s) => {
    s.protectionEvents[1].price = 101.25;
  }),

  deferred('PRICE / Q — nonfinite price', v4Session({ protectionEvents: [created()] }),
    (s) => { s.protectionEvents[0].price = Number.POSITIVE_INFINITY; }, (s) => { s.protectionEvents[0].price = 99.75; }),
  deferred('PRICE / Q — nonpositive price', v4Session({ protectionEvents: [created()] }),
    (s) => { s.protectionEvents[0].price = 0; }, (s) => { s.protectionEvents[0].price = 99.75; }),
  deferred('PRICE / Q — off-tick protective price', v4Session({ protectionEvents: [created()] }),
    (s) => { s.protectionEvents[0].price = 99.1; }, (s) => { s.protectionEvents[0].price = 99.75; }),
  deferred('PRICE / Q — nonfinite Q', v4Session({ protectionEvents: [created()] }),
    (s) => { s.protectionEvents[0].capturedReferencePrice = Number.NaN; }, (s) => { s.protectionEvents[0].capturedReferencePrice = 100.13; }),
  deferred('PRICE / Q — nonpositive Q', v4Session({ protectionEvents: [created()] }),
    (s) => { s.protectionEvents[0].capturedReferencePrice = 0; }, (s) => { s.protectionEvents[0].capturedReferencePrice = 100.13; }),
  deferred('PRICE / Q — long SL equality/wrong side', v4Session({ protectionEvents: [created({ capturedReferencePrice: 100 })] }),
    (s) => { s.protectionEvents[0].price = 100; }, (s) => { s.protectionEvents[0].price = 99.75; }),
  deferred('PRICE / Q — long TP equality/wrong side', v4Session({ protectionEvents: [created({ type: 'take_profit', price: 100.25, capturedReferencePrice: 100 })] }),
    (s) => { s.protectionEvents[0].price = 100; }, (s) => { s.protectionEvents[0].price = 100.25; }),
  deferred('PRICE / Q — short SL equality/wrong side', v4Session({ actions: [entry({ side: 'short' })], protectionEvents: [created({ price: 100.25, capturedReferencePrice: 100 })] }),
    (s) => { s.protectionEvents[0].price = 100; }, (s) => { s.protectionEvents[0].price = 100.25; }),
  deferred('PRICE / Q — short TP equality/wrong side', v4Session({ actions: [entry({ side: 'short' })], protectionEvents: [created({ type: 'take_profit', price: 99.75, capturedReferencePrice: 100 })] }),
    (s) => { s.protectionEvents[0].price = 100; }, (s) => { s.protectionEvents[0].price = 99.75; }),

  deferred('FILLED ↔ EXIT — orphan FILLED', pairedSession(),
    (s) => { s.actions.pop(); }, (s) => { s.actions.push(exit()); }),
  deferred('FILLED ↔ EXIT — orphan protective Exit (STRUCTURALLY COUPLED: O1 remains working)', pairedSession(),
    (s) => { s.protectionEvents.pop(); }, (s) => { s.protectionEvents.push(filled()); }),
  deferred('FILLED ↔ EXIT — wrong action kind', pairedSession(),
    (s) => { s.protectionEvents[1].actionId = ENTRY_ID; }, (s) => { s.protectionEvents[1].actionId = EXIT_ID; }),
  deferred('FILLED ↔ EXIT — wrong trade across sequential episodes', sequentialPairedSession(),
    (s) => { s.actions[3].tradeId = TRADE_ID; },
    (s) => { s.actions[3].tradeId = OTHER_TRADE_ID; }),
  deferred('FILLED ↔ EXIT — wrong protectiveOrderId', pairedSession(),
    (s) => { s.actions[1].fill.protectiveOrderId = OTHER_PROTECTIVE_ID; }, (s) => { s.actions[1].fill.protectiveOrderId = PROTECTIVE_ID; }),
  deferred('FILLED ↔ EXIT — wrong actionId', pairedSession(),
    (s) => { s.protectionEvents[1].actionId = SECOND_EXIT_ID; }, (s) => { s.protectionEvents[1].actionId = EXIT_ID; }),
  deferred('FILLED ↔ EXIT — wrong fill basis', pairedSession(),
    (s) => { s.actions[1].fill = marketFill(T1, 98.13); }, (s) => { s.actions[1].fill = protectiveFill(); }),
  deferred('FILLED ↔ EXIT — timestamp mismatch', pairedSession(),
    (s) => { s.protectionEvents[1].eventUtcMs = T1 + 1; }, (s) => { s.protectionEvents[1].eventUtcMs = T1; }),
  deferred('FILLED ↔ EXIT — protective partial Exit', pairedSession(),
    (s) => { s.actions[1].quantity = 1; }, (s) => { s.actions[1].quantity = 2; }),
];

describe('B2e-f1 STRUCTURALLY DEFERRED TO A.2 — negative-rule fixtures', () => {
  it.each(deferredCases)('$name', ({ valid, invalid, repair }) => {
    expect(validateBacktestSession(valid)).toBe(true);
    expect(validateBacktestSession(invalid)).toBe(false);
    expect(invalid).not.toEqual(valid);
    const repaired = clone(invalid);
    repair(repaired);
    expect(repaired).toEqual(valid);
    expect(validateBacktestSession(repaired)).toBe(true);
  });

  it('PRICE / Q — off-tick Q remains a future-valid fixture', () => {
    const session = v4Session({ protectionEvents: [created({ capturedReferencePrice: 100.13 })] });
    expect((session.protectionEvents as Array<Record<string, unknown>>)[0].capturedReferencePrice).toBe(100.13);
    expect(100.13 % 0.25).not.toBe(0);
  });

  it('TRADE LIFECYCLE — post-close CREATED necessarily has a second span defect', () => {
    const invalid = flatActive() as any;
    const tradeClosedUtcMs = invalid.actions[1].fill.decisionUtcMs;
    const postCloseCreated = created({ eventUtcMs: tradeClosedUtcMs + 1 });
    invalid.protectionEvents = [postCloseCreated];

    expect(invalid.actions.map((action: any) => [
      action.kind, action.tradeId, action.fill.decisionUtcMs,
    ])).toEqual([
      ['entry', TRADE_ID, T0],
      ['exit', TRADE_ID, T1],
    ]);
    expect(postCloseCreated.tradeId).toBe(TRADE_ID);
    expect(postCloseCreated.eventUtcMs).toBeGreaterThan(tradeClosedUtcMs);
    expect(invalid.protectionEvents).toEqual([postCloseCreated]);

    const cancelledAtTradeClose = cancelled({ eventUtcMs: tradeClosedUtcMs });
    expect(cancelledAtTradeClose.eventUtcMs).toBeLessThan(postCloseCreated.eventUtcMs);
    const chronologicalCancellation = cancelled({ eventUtcMs: postCloseCreated.eventUtcMs });
    expect(chronologicalCancellation.eventUtcMs).toBeGreaterThan(tradeClosedUtcMs);

    const repaired = clone(invalid) as any;
    repaired.protectionEvents = [];
    expect(repaired).toEqual(flatActive());
  });

  it('FILLED ↔ EXIT — shared-action cardinality is structurally guaranteed by fill identity', () => {
    const secondCreated = created({ protectiveOrderId: OTHER_PROTECTIVE_ID, type: 'take_profit', price: 100.25 });
    const secondFilled = filled({ protectiveOrderId: OTHER_PROTECTIVE_ID, actionId: EXIT_ID });
    const invalid = v4Session({
      actions: [entry(), exit()], protectionEvents: [created(), secondCreated, filled(), secondFilled],
    }) as any;
    expect(invalid.protectionEvents).toEqual([created(), secondCreated, filled(), secondFilled]);
    expect(invalid.protectionEvents.filter((event: any) => event.kind === 'CREATED')).toHaveLength(2);
    expect(invalid.protectionEvents.filter((event: any) => event.kind === 'FILLED').map((event: any) => event.actionId))
      .toEqual([EXIT_ID, EXIT_ID]);
    expect(new Set(invalid.protectionEvents.filter((event: any) => event.kind === 'CREATED')
      .map((event: any) => event.protectiveOrderId)).size).toBe(2);
    expect(invalid.protectionEvents.filter((event: any) => event.kind === 'CREATED')
      .map((event: any) => event.protectiveOrderId).sort()).toEqual(
      invalid.protectionEvents.filter((event: any) => event.kind === 'FILLED')
        .map((event: any) => event.protectiveOrderId).sort(),
    );
    const claimedAction = invalid.actions.find((action: any) => action.actionId === EXIT_ID);
    expect(claimedAction).toEqual(exit());
    expect(claimedAction.fill.protectiveOrderId).toBe(PROTECTIVE_ID);
    expect(secondFilled.protectiveOrderId).toBe(OTHER_PROTECTIVE_ID);
    expect(claimedAction.fill.protectiveOrderId).not.toBe(secondFilled.protectiveOrderId);
  });

  it('FILLED ↔ EXIT — orphan Exit necessarily also leaves its CREATED order working', () => {
    const valid = pairedSession() as any;
    const invalid = clone(valid) as any;
    invalid.protectionEvents.pop();
    expect(invalid.actions[1]).toEqual(exit());
    expect(invalid.protectionEvents).toEqual([created()]);
    expect(invalid.protectionEvents.some((event: any) => (
      event.protectiveOrderId === PROTECTIVE_ID && event.kind !== 'CREATED'
    ))).toBe(false);
    invalid.protectionEvents.push(filled());
    expect(invalid).toEqual(valid);
  });

  it('FILLED ↔ EXIT — wrong trade repairs without concurrent open episodes', () => {
    const valid = sequentialPairedSession() as any;
    const invalid = clone(valid) as any;
    invalid.actions[3].tradeId = TRADE_ID;

    expect(invalid.actions.map((action: any) => [
      action.sequence, action.tradeId, action.kind, action.fill.decisionUtcMs,
    ])).toEqual([
      [1, TRADE_ID, 'entry', T0],
      [2, TRADE_ID, 'exit', T1],
      [3, OTHER_TRADE_ID, 'entry', T2],
      [4, TRADE_ID, 'exit', T3],
    ]);
    expect(invalid.protectionEvents[0].tradeId).toBe(OTHER_TRADE_ID);
    expect(invalid.protectionEvents[1].actionId).toBe(SECOND_EXIT_ID);

    invalid.actions[3].tradeId = OTHER_TRADE_ID;
    expect(invalid).toEqual(valid);
  });
});
