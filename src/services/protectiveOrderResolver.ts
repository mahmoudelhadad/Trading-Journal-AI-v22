/** Canonical, advisory, mutation-free scanner for all protective lifecycles. */
import type { BacktestSession } from '@apptypes/backtestSession.js';
import type { HistoricalSeriesIdentity } from '@apptypes/marketData.js';
import type { ProtectiveOrderCreatedEvent } from '@apptypes/protectiveOrder.js';
import { validateBacktestSession } from '@calculations/backtestSession.js';
import {
  isStrictlyAscendingByBarStart, pendingScanWindow, planPendingScanChunks,
} from '@calculations/pendingResolution.js';
import {
  isCanonicalProtectiveBar, resolveProtectiveTriggerAtBar,
  type ProtectiveResolutionLeg, type ProtectiveTriggerDecision,
} from '@calculations/protectiveResolution.js';
import type { HistoricalAvailability, HistoricalBarReader } from './historicalBarReader.js';

export interface ProtectiveScanRequest {
  session: BacktestSession;
  previousCursorUtcMs: number;
  targetCursorUtcMs: number;
}

export type ProtectiveScanFailureReason =
  | 'invalid_session'
  | 'invalid_scan_request'
  | 'availability_unavailable'
  | 'invalid_observed_day'
  | 'series_unavailable'
  | 'read_failed'
  | 'invalid_bar'
  | 'non_ascending'
  | 'availability_changed';

export type ProtectiveResolutionResult =
  | { kind: 'no_trigger' }
  | { kind: 'first_trigger'; decision: ProtectiveTriggerDecision }
  | { kind: 'failed'; reason: ProtectiveScanFailureReason };

function sameAvailability(left: HistoricalAvailability, right: HistoricalAvailability): boolean {
  if (!left.available || !right.available) return left.available === right.available;
  return left.observedFirstUtcMs === right.observedFirstUtcMs
    && left.observedLastUtcMs === right.observedLastUtcMs
    && left.observedDays.length === right.observedDays.length
    && left.observedDays.every((day, index) => day === right.observedDays[index]);
}

function seriesOf(session: BacktestSession): HistoricalSeriesIdentity {
  return { ...session.series };
}

function protectiveLegsOf(session: BacktestSession): ProtectiveResolutionLeg[] {
  const sides = new Map(session.actions
    .filter((action) => action.kind === 'entry')
    .map((action) => [action.tradeId, action.side] as const));
  const terminals = new Map(session.protectionEvents
    .filter((event) => event.kind !== 'CREATED')
    .map((event) => [event.protectiveOrderId, event.eventUtcMs] as const));
  return session.protectionEvents
    .filter((event): event is ProtectiveOrderCreatedEvent => event.kind === 'CREATED')
    .map((event) => ({
      protectiveOrderId: event.protectiveOrderId,
      tradeId: event.tradeId,
      type: event.type,
      triggerPrice: event.price,
      side: sides.get(event.tradeId) as 'long' | 'short',
      createdUtcMs: event.eventUtcMs,
      terminalUtcMs: terminals.get(event.protectiveOrderId) ?? null,
    }));
}

/** Earliest protective decision in `(previousCursorUtcMs, targetCursorUtcMs]`. */
export async function scanProtectiveOrdersForward(
  reader: HistoricalBarReader,
  request: ProtectiveScanRequest,
): Promise<ProtectiveResolutionResult> {
  if (!validateBacktestSession(request.session)) return { kind: 'failed', reason: 'invalid_session' };
  if (!Number.isSafeInteger(request.previousCursorUtcMs) || request.previousCursorUtcMs < 0
    || !Number.isSafeInteger(request.targetCursorUtcMs) || request.targetCursorUtcMs < 0) {
    return { kind: 'failed', reason: 'invalid_scan_request' };
  }
  const window = pendingScanWindow(request.previousCursorUtcMs, request.targetCursorUtcMs, 0);
  if (window.kind === 'invalid') return { kind: 'failed', reason: 'invalid_scan_request' };
  if (window.kind === 'empty') return { kind: 'no_trigger' };

  const series = seriesOf(request.session);
  const initialAvailability = await reader.getLocalAvailability(series);
  if (!initialAvailability.available) return { kind: 'failed', reason: 'availability_unavailable' };
  const plan = planPendingScanChunks(window.fromUtcMs, window.toUtcMs, initialAvailability.observedDays);
  if (!plan.ok) return { kind: 'failed', reason: plan.reason };

  const legs = protectiveLegsOf(request.session);
  let candidate: ProtectiveTriggerDecision | null = null;
  let previousBarStartUtcMs: number | null = null;
  for (const chunk of plan.chunks) {
    const read = await reader.readBars({
      series,
      fromUtcMs: chunk.fromUtcMs,
      toUtcMs: chunk.toUtcMs,
    });
    if (!read.ok) return { kind: 'failed', reason: read.reason };
    if (read.bars.some((bar) => !isCanonicalProtectiveBar(bar)
      || bar.t < chunk.fromUtcMs || bar.t >= chunk.toUtcMs)) {
      return { kind: 'failed', reason: 'invalid_bar' };
    }
    if (!isStrictlyAscendingByBarStart(read.bars, previousBarStartUtcMs)) {
      return { kind: 'failed', reason: 'non_ascending' };
    }
    for (const bar of read.bars) {
      candidate = resolveProtectiveTriggerAtBar(legs, bar);
      if (candidate !== null) break;
    }
    if (candidate !== null) break;
    if (read.bars.length > 0) previousBarStartUtcMs = read.bars[read.bars.length - 1].t;
  }

  const finalAvailability = await reader.getLocalAvailability(series);
  if (!sameAvailability(initialAvailability, finalAvailability)) {
    return { kind: 'failed', reason: 'availability_changed' };
  }
  return candidate === null ? { kind: 'no_trigger' } : { kind: 'first_trigger', decision: candidate };
}
