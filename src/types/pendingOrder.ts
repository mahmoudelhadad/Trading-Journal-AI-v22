/**
 * types/pendingOrder.ts
 *
 * B2e-a — pure domain model for Replay pending ENTRY orders.
 *
 * This module declares shapes only. It has no dependency on BacktestSession,
 * storage, runtime or UI, and nothing consumes it yet: B2e-a is the pure
 * semantics checkpoint, and the command boundary (validation, persistence,
 * session coupling) arrives in later checkpoints.
 *
 * ── WHAT IS DELIBERATELY ABSENT ────────────────────────────────
 * There is no mutable `status` field. Order state is PROJECTED from an
 * append-only event history at a cursor (see `calculations/pendingOrder.ts`),
 * so navigating the replay cursor backward is non-destructive and never
 * rewrites history.
 *
 * There is no fill price, source bar or decision instant on the FILLED event.
 * Those become canonical truths on the Entry execution action that the fill
 * produces; duplicating them on the event would create a second fill truth.
 */

/** The only four pending entry order types v1 supports. */
export const PENDING_ORDER_TYPES = ['buy_limit', 'sell_limit', 'buy_stop', 'sell_stop'] as const;

export type PendingOrderType = typeof PENDING_ORDER_TYPES[number];

export type PendingOrderSide = 'buy' | 'sell';

/**
 * The immutable terms of one pending order, as carried by its CREATED event.
 *
 * `price` is expected to be finite, positive and already tick-aligned, and
 * `quantity` a safe integer >= 1. B2e-a is NOT the command boundary and does
 * not re-validate either: canonical tick alignment is asserted where the order
 * is created, not where it is evaluated against market data.
 */
export interface PendingOrderTerms {
  orderId: string;
  type: PendingOrderType;
  price: number;
  quantity: number;
  /** The CREATED event's `eventUtcMs`; the canonical creation cursor. */
  createdAtUtcMs: number;
}

interface PendingOrderEventBase {
  orderId: string;
  eventUtcMs: number;
}

export interface PendingOrderCreatedEvent extends PendingOrderEventBase {
  kind: 'created';
  type: PendingOrderType;
  price: number;
  quantity: number;
}

export interface PendingOrderCancelledEvent extends PendingOrderEventBase {
  kind: 'cancelled';
}

export interface PendingOrderFilledEvent extends PendingOrderEventBase {
  kind: 'filled';
  /** The Entry execution action this fill produced. The action owns the fill truth. */
  actionId: string;
}

/** Append-only. Events are never edited or removed, only appended. */
export type PendingOrderEvent =
  | PendingOrderCreatedEvent
  | PendingOrderCancelledEvent
  | PendingOrderFilledEvent;

/** Derived, never persisted. CANCELLED and FILLED are terminal. */
export type PendingOrderState = 'working' | 'cancelled' | 'filled';

/** One order's projected state at a cursor. Absent orders are simply not returned. */
export interface ProjectedPendingOrder extends PendingOrderTerms {
  state: PendingOrderState;
  /** Instant of the visible terminal event, or null while working. */
  terminalUtcMs: number | null;
  /** Set only when `state` is 'filled'. */
  actionId: string | null;
}

export type PendingOrderLifecycleViolation =
  | 'duplicate_created'
  | 'terminal_before_created'
  | 'event_before_created'
  | 'event_after_terminal';

export type PendingOrderLifecycleResult =
  | { ok: true }
  | {
      ok: false;
      orderId: string;
      /** Index into the supplied event array of the first offending event. */
      eventIndex: number;
      violation: PendingOrderLifecycleViolation;
    };

/**
 * The complete deterministic outcome of one pending order triggering against
 * one canonical 1m bar. Everything a later checkpoint needs to construct the
 * Entry execution without re-deriving semantics.
 *
 * `price` is the realized fill price and is NOT tick-snapped: a stop that gaps
 * fills at the bar open exactly as imported.
 */
export interface PendingOrderTriggerDecision {
  orderId: string;
  price: number;
  sourceBarStartUtcMs: number;
  sourceBarCloseUtcMs: number;
  decisionUtcMs: number;
}
