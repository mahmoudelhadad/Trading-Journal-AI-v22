/**
 * calculations/pendingOrder.ts
 *
 * B2e-a — the pure pending-order semantics engine.
 *
 * Every function here is total, deterministic and side-effect free. There is no
 * module-level state, no cache, no clock and no id generation: the same inputs
 * always produce deep-equal outputs, and no argument is ever mutated.
 *
 * The engine answers exactly two questions:
 *
 *   1. Given an append-only event history and a cursor, what is each order's
 *      state? (projection)
 *   2. Given one canonical order and ONE canonical 1m bar, does it trigger, and
 *      at what price? (trigger decision)
 *
 * It never looks ahead. It receives a single bar and cannot reach a bar set,
 * runtime buffer or storage; sequential bar feeding and span resolution belong
 * to the caller in a later checkpoint.
 *
 * ── FROZEN TRIGGER ASYMMETRY ───────────────────────────────────
 * Stops trigger on EXACT TOUCH; limits require STRICT PENETRATION and do not
 * fill on exact touch. This conservative limit rule is deliberate — a resting
 * limit at a price the market only tagged cannot be assumed to have been
 * filled — and it is not configurable.
 *
 * ── FROZEN FILL PRICE ──────────────────────────────────────────
 * A triggered stop fills at the WORSE of its price and the bar open, so gaps
 * against the trader are realized. A triggered limit fills at its own price and
 * receives NO price improvement, even when the bar opened through it. There is
 * no slippage model, no partial fill, no liquidity or queue model.
 *
 * ── OFF-TICK MARKET DATA ───────────────────────────────────────
 * Imported OHLC may legitimately sit off tick. Neither the bar nor the
 * resulting fill price is ever rounded or snapped here; tick alignment is a
 * property of the ORDER price, enforced at the command boundary.
 */
import { MINUTE_MS, type HistoricalBar } from '@apptypes/marketData.js';
import type {
  PendingOrderEvent, PendingOrderLifecycleResult, PendingOrderSide, PendingOrderTerms,
  PendingOrderTriggerDecision, PendingOrderType, ProjectedPendingOrder,
} from '@apptypes/pendingOrder.js';

/** Side is derived from type; it is never a separate persisted truth. */
export function pendingOrderSide(type: PendingOrderType): PendingOrderSide {
  return type === 'buy_limit' || type === 'buy_stop' ? 'buy' : 'sell';
}

// ─── Projection ───────────────────────────────────────────────

/**
 * State of every order visible at `cursorUtcMs`, in first-CREATED order.
 *
 * Events whose `eventUtcMs` is strictly greater than the cursor are invisible,
 * so an order created after the cursor is absent and a terminal event in the
 * cursor's future leaves the order working. An event exactly AT the cursor is
 * visible, which makes a same-instant CREATED+CANCELLED pair project as
 * cancelled at that instant.
 *
 * Projection reads the event array and returns new objects; moving the cursor
 * backward is therefore non-destructive and requires no mutation. Orphan
 * terminal events (no visible CREATED) are ignored — `validatePendingOrderEvents`
 * is the authority on whether a history is well-formed.
 */
export function projectPendingOrdersAt(
  events: readonly PendingOrderEvent[],
  cursorUtcMs: number,
): ProjectedPendingOrder[] {
  const byOrderId = new Map<string, ProjectedPendingOrder>();
  for (const event of events) {
    if (event.eventUtcMs > cursorUtcMs) continue;
    if (event.kind === 'created') {
      if (byOrderId.has(event.orderId)) continue;
      byOrderId.set(event.orderId, {
        orderId:        event.orderId,
        type:           event.type,
        price:          event.price,
        quantity:       event.quantity,
        createdAtUtcMs: event.eventUtcMs,
        state:          'working',
        terminalUtcMs:  null,
        actionId:       null,
      });
      continue;
    }
    const projected = byOrderId.get(event.orderId);
    if (!projected || projected.state !== 'working') continue;
    byOrderId.set(event.orderId, {
      ...projected,
      state:         event.kind === 'cancelled' ? 'cancelled' : 'filled',
      terminalUtcMs: event.eventUtcMs,
      actionId:      event.kind === 'filled' ? event.actionId : null,
    });
  }
  return [...byOrderId.values()];
}

/** The orders still working at `cursorUtcMs`. */
export function workingPendingOrdersAt(
  events: readonly PendingOrderEvent[],
  cursorUtcMs: number,
): ProjectedPendingOrder[] {
  return projectPendingOrdersAt(events, cursorUtcMs).filter((order) => order.state === 'working');
}

/**
 * Whether any order is working at `cursorUtcMs`.
 *
 * v1 allows at most one working pending entry order per session. This predicate
 * is the reusable seam for that rule; ENFORCING it — rejecting a second create,
 * and blocking Market entry while an order works — needs session and action
 * context and is deferred to the command boundary in B2e-b.
 */
export function hasWorkingPendingOrderAt(
  events: readonly PendingOrderEvent[],
  cursorUtcMs: number,
): boolean {
  return workingPendingOrdersAt(events, cursorUtcMs).length > 0;
}

// ─── Lifecycle ────────────────────────────────────────────────

/**
 * Whether an append-only history describes only legal lifecycles.
 *
 * Legal per order: CREATED -> working -> (CANCELLED | FILLED), both terminal.
 * Reported as the FIRST offending event so a caller can point at it. Ordering
 * is judged per order against that order's own CREATED instant; the array's
 * index order is the append order and is authoritative for same-instant events.
 */
export function validatePendingOrderEvents(
  events: readonly PendingOrderEvent[],
): PendingOrderLifecycleResult {
  const seen = new Map<string, { createdAtUtcMs: number; terminated: boolean }>();
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    const prior = seen.get(event.orderId);
    if (event.kind === 'created') {
      if (prior) {
        return { ok: false, orderId: event.orderId, eventIndex: index, violation: 'duplicate_created' };
      }
      seen.set(event.orderId, { createdAtUtcMs: event.eventUtcMs, terminated: false });
      continue;
    }
    if (!prior) {
      return { ok: false, orderId: event.orderId, eventIndex: index, violation: 'terminal_before_created' };
    }
    if (prior.terminated) {
      return { ok: false, orderId: event.orderId, eventIndex: index, violation: 'event_after_terminal' };
    }
    if (event.eventUtcMs < prior.createdAtUtcMs) {
      return { ok: false, orderId: event.orderId, eventIndex: index, violation: 'event_before_created' };
    }
    seen.set(event.orderId, { createdAtUtcMs: prior.createdAtUtcMs, terminated: true });
  }
  return { ok: true };
}

// ─── Trigger semantics ────────────────────────────────────────

/**
 * The frozen trigger predicate, evaluated against market data alone.
 *
 * Stops trigger on exact touch; limits require strict penetration. This ignores
 * creation time — `resolvePendingOrderTrigger` is the complete decision and is
 * the only entry point that applies the temporal guard.
 */
export function isPendingOrderTriggeredBy(
  type: PendingOrderType,
  price: number,
  bar: HistoricalBar,
): boolean {
  switch (type) {
    case 'buy_stop':   return bar.h >= price;
    case 'sell_stop':  return bar.l <= price;
    case 'buy_limit':  return bar.l < price;
    case 'sell_limit': return bar.h > price;
  }
}

/**
 * The frozen fill price for an order already known to have triggered on `bar`.
 *
 * A stop takes the worse of its price and the bar open, realizing gaps against
 * the trader. A limit always takes its own price — never the better open. The
 * result is returned exactly, never tick-snapped.
 */
export function pendingOrderFillPrice(
  type: PendingOrderType,
  price: number,
  bar: HistoricalBar,
): number {
  switch (type) {
    case 'buy_stop':   return Math.max(price, bar.o);
    case 'sell_stop':  return Math.min(price, bar.o);
    case 'buy_limit':
    case 'sell_limit': return price;
  }
}

/**
 * The complete pure decision for one order against ONE canonical 1m bar.
 *
 * Returns null when the bar cannot trigger the order, either because the bar
 * had already CLOSED when the order was created — an order never executes
 * retrospectively, so eligibility is the half-open span
 * `(createdAtUtcMs, barClose]` — or because the frozen predicate is unmet.
 *
 * All three instants come from the bar, never from a wall clock, a playback
 * frame or a Go To target.
 */
export function resolvePendingOrderTrigger(
  order: PendingOrderTerms,
  bar: HistoricalBar,
): PendingOrderTriggerDecision | null {
  const sourceBarCloseUtcMs = bar.t + MINUTE_MS;
  if (sourceBarCloseUtcMs <= order.createdAtUtcMs) return null;
  if (!isPendingOrderTriggeredBy(order.type, order.price, bar)) return null;
  return {
    orderId:             order.orderId,
    price:               pendingOrderFillPrice(order.type, order.price, bar),
    sourceBarStartUtcMs: bar.t,
    sourceBarCloseUtcMs,
    decisionUtcMs:       sourceBarCloseUtcMs,
  };
}
