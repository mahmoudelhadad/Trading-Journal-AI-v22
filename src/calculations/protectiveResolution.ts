/**
 * Pure B2e-f2 protective-trigger arithmetic over canonical one-minute bars.
 * This module has no reader, repository, clock, id generation, or mutation.
 */
import { MINUTE_MS, type HistoricalBar } from '@apptypes/marketData.js';
import type { ProtectiveOrderType } from '@apptypes/protectiveOrder.js';

export interface ProtectiveResolutionLeg {
  protectiveOrderId: string;
  tradeId: string;
  type: ProtectiveOrderType;
  triggerPrice: number;
  side: 'long' | 'short';
  createdUtcMs: number;
  /** Inclusive decision boundary; null means the leg has no terminal event. */
  terminalUtcMs: number | null;
}

export interface ProtectiveTriggerDecision {
  protectiveOrderId: string;
  tradeId: string;
  type: ProtectiveOrderType;
  triggerPrice: number;
  fillPrice: number;
  sourceBarStartUtcMs: number;
  sourceBarCloseUtcMs: number;
  decisionUtcMs: number;
}

/** The canonical fields that can influence a trigger or its provenance. */
export function isCanonicalProtectiveBar(value: unknown): value is HistoricalBar {
  if (!value || typeof value !== 'object') return false;
  const bar = value as HistoricalBar;
  return Number.isSafeInteger(bar.t) && bar.t >= 0
    && Number.isSafeInteger(bar.t + MINUTE_MS)
    && [bar.o, bar.h, bar.l, bar.c].every((price) => Number.isFinite(price) && price > 0)
    && bar.h >= Math.max(bar.o, bar.c)
    && bar.l <= Math.min(bar.o, bar.c);
}

function isEligible(leg: ProtectiveResolutionLeg, decisionUtcMs: number): boolean {
  return leg.createdUtcMs < decisionUtcMs
    && (leg.terminalUtcMs === null || decisionUtcMs <= leg.terminalUtcMs);
}

function triggers(leg: ProtectiveResolutionLeg, bar: HistoricalBar): boolean {
  if (leg.side === 'long') {
    return leg.type === 'stop_loss' ? bar.l <= leg.triggerPrice : bar.h > leg.triggerPrice;
  }
  return leg.type === 'stop_loss' ? bar.h >= leg.triggerPrice : bar.l < leg.triggerPrice;
}

function openEstablishes(leg: ProtectiveResolutionLeg, bar: HistoricalBar): boolean {
  if (leg.side === 'long') {
    return leg.type === 'stop_loss' ? bar.o <= leg.triggerPrice : bar.o > leg.triggerPrice;
  }
  return leg.type === 'stop_loss' ? bar.o >= leg.triggerPrice : bar.o < leg.triggerPrice;
}

function decision(leg: ProtectiveResolutionLeg, bar: HistoricalBar): ProtectiveTriggerDecision {
  const fillPrice = leg.type === 'take_profit'
    ? leg.triggerPrice
    : leg.side === 'long'
      ? Math.min(leg.triggerPrice, bar.o)
      : Math.max(leg.triggerPrice, bar.o);
  const closeUtcMs = bar.t + MINUTE_MS;
  return {
    protectiveOrderId: leg.protectiveOrderId,
    tradeId: leg.tradeId,
    type: leg.type,
    triggerPrice: leg.triggerPrice,
    fillPrice,
    sourceBarStartUtcMs: bar.t,
    sourceBarCloseUtcMs: closeUtcMs,
    decisionUtcMs: closeUtcMs,
  };
}

/**
 * Resolves all lifecycle-eligible legs together at one close. Open-established
 * outcomes precede intrabar ambiguity; otherwise an ambiguous SL+TP bar is
 * adverse-first. Valid sessions guarantee at most one eligible leg per type.
 */
export function resolveProtectiveTriggerAtBar(
  legs: readonly ProtectiveResolutionLeg[],
  bar: HistoricalBar,
): ProtectiveTriggerDecision | null {
  const closeUtcMs = bar.t + MINUTE_MS;
  const eligible = legs.filter((leg) => isEligible(leg, closeUtcMs));
  const stop = eligible.find((leg) => leg.type === 'stop_loss' && triggers(leg, bar));
  const take = eligible.find((leg) => leg.type === 'take_profit' && triggers(leg, bar));

  if (stop !== undefined && openEstablishes(stop, bar)) return decision(stop, bar);
  if (take !== undefined && openEstablishes(take, bar)) return decision(take, bar);
  if (stop !== undefined) return decision(stop, bar);
  if (take !== undefined) return decision(take, bar);
  return null;
}
