import { getFuturesInstrument } from '@constants/futuresInstruments.js';
import {
  pendingOrderSide, resolvePendingOrderTrigger, validatePendingOrderEvents, workingPendingOrdersAt,
} from '@calculations/pendingOrder.js';
import { projectProtectiveOrdersAt, workingProtectiveOrders } from '@calculations/protectiveOrder.js';
import {
  isCanonicalProtectiveBar, resolveProtectiveTriggerAtBar,
  type ProtectiveTriggerDecision,
} from '@calculations/protectiveResolution.js';
import { MINUTE_MS, type HistoricalBar } from '@apptypes/marketData.js';
import {
  PENDING_ORDER_TYPES,
  type PendingOrderCancelledEvent, type PendingOrderCreatedEvent, type PendingOrderEvent, type PendingOrderFilledEvent,
  type PendingOrderTerms, type PendingOrderTriggerDecision, type PendingOrderType, type ProjectedPendingOrder,
} from '@apptypes/pendingOrder.js';
import { REPLAY_SPEEDS, type ReplaySpeed, type ReplayTimeframe } from '@apptypes/replay.js';
import {
  BACKTEST_ACTION_VERSION, BACKTEST_FILL_BASIS, BACKTEST_SESSION_SCHEMA_VERSION,
  BACKTEST_SESSION_SCHEMA_VERSION_V1, BACKTEST_SESSION_SCHEMA_VERSION_V2,
  BACKTEST_SESSION_SCHEMA_VERSION_V3, BACKTEST_SESSION_SCHEMA_VERSION_V4,
  PENDING_ORDER_FILL_BASIS, PROTECTIVE_ORDER_FILL_BASIS,
  type BacktestAction, type BacktestClosedTrade, type BacktestEntryAction, type BacktestExitAction,
  type BacktestOpenPosition, type BacktestSession, type BacktestSessionProjection,
  type BacktestSessionSeries, type ExecutionFill, type MarketExecutionFill,
  type PendingExecutionFill, type ProtectiveExecutionFill, type SessionProgress,
  type StoredBacktestSessionV1, type StoredBacktestSessionV2, type StoredBacktestSessionV3,
  type StoredBacktestSessionV4,
} from '@apptypes/backtestSession.js';
import {
  PROTECTIVE_ORDER_TYPES, type ProtectiveOrderCancelledEvent, type ProtectiveOrderCreatedEvent,
  type ProtectiveOrderEvent, type ProtectiveOrderFilledEvent, type ProtectiveOrderType,
} from '@apptypes/protectiveOrder.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TIMEFRAMES: ReplayTimeframe[] = ['1m', '5m', '15m', '1h'];
/** The FROZEN released v1 session key set. Decode-only; never extended. */
const V1_SESSION_KEYS = ['schemaVersion', 'sessionId', 'series', 'status', 'createdAt', 'updatedAt', 'startedAtReplayUtcMs', 'cursorUtcMs', 'displayTimeframe', 'speed', 'revision', 'actions'] as const;
/** The FROZEN B2e-b1 v2 session key set. Decode-only; never extended. */
const V2_SESSION_KEYS = [...V1_SESSION_KEYS, 'orderEvents'] as const;
const V3_SESSION_KEYS = [...V2_SESSION_KEYS, 'pendingOrderFrontierUtcMs'] as const;
const SESSION_KEYS = [...V2_SESSION_KEYS, 'protectionEvents', 'conditionalOrderFrontierUtcMs'] as const;
const SERIES_KEYS = ['root', 'expiryYear', 'expiryMonth', 'timeframe'] as const;
const PROGRESS_KEYS = ['cursorUtcMs', 'displayTimeframe', 'speed'] as const;
const MARKET_FILL_KEYS = ['decisionUtcMs', 'sourceBarStartUtcMs', 'sourceBarCloseUtcMs', 'price', 'basis'] as const;
const PENDING_FILL_KEYS = [...MARKET_FILL_KEYS, 'orderId'] as const;
const PROTECTIVE_FILL_KEYS = [...MARKET_FILL_KEYS, 'protectiveOrderId'] as const;
const ACTION_BASE_KEYS = ['actionVersion', 'actionId', 'tradeId', 'sessionId', 'sequence', 'quantity', 'fill', 'clientCreatedAt', 'kind'] as const;
const ENTRY_ACTION_KEYS = [...ACTION_BASE_KEYS, 'side', 'initialStopPrice'] as const;
const EXIT_ACTION_KEYS = ACTION_BASE_KEYS;
const CREATED_EVENT_KEYS = ['kind', 'orderId', 'eventUtcMs', 'type', 'price', 'quantity'] as const;
const CANCELLED_EVENT_KEYS = ['kind', 'orderId', 'eventUtcMs'] as const;
const FILLED_EVENT_KEYS = ['kind', 'orderId', 'eventUtcMs', 'actionId'] as const;
const PROTECTIVE_CREATED_KEYS = [
  'kind', 'protectiveOrderId', 'tradeId', 'eventUtcMs', 'type', 'price', 'capturedReferencePrice',
] as const;
const PROTECTIVE_CANCELLED_KEYS = ['kind', 'protectiveOrderId', 'eventUtcMs'] as const;
const PROTECTIVE_FILLED_KEYS = ['kind', 'protectiveOrderId', 'eventUtcMs', 'actionId'] as const;

export type BacktestDomainFailure =
  | 'invalid_session' | 'invalid_action' | 'invalid_order' | 'invalid_transition' | 'series_mismatch'
  | 'rewound' | 'completed' | 'position_open' | 'pending_trigger_mismatch' | 'protective_trigger_mismatch'
  | 'invalid_protection' | 'protective_certification_required' | 'protection_working'
  /** B2e-c4 — placement behind, and cancellation beyond, the certified frontier. */
  | 'behind_frontier' | 'frontier_unresolved';

/**
 * The cursor at which the COMPLETE canonical history is visible. Command
 * eligibility is judged against all of it and never against the Replay cursor:
 * an order or position ahead of the cursor still exists.
 */
const FULL_HISTORY_CURSOR_UTC_MS = Number.MAX_SAFE_INTEGER;

/**
 * The canonical terms a place command supplies. The creation instant is NOT
 * among them: it is derived from the progress persisted with the command. The
 * captured reference is admission evidence only and is never copied to CREATED.
 */
export interface PendingOrderPlacement {
  orderId: string;
  type: PendingOrderType;
  price: number;
  quantity: number;
  /** Frozen canonical 1-minute reference; command evidence, never persisted. */
  capturedReferencePrice?: number;
}

/** Stable caller-owned identity and immutable terms for one protective leg. */
export interface ProtectiveOrderCreation {
  protectiveOrderId: string;
  tradeId: string;
  type: ProtectiveOrderType;
  price: number;
  capturedReferencePrice: number;
}

/** Immutable caller-owned terms for one Flat Market Entry plus mandatory SL/TP. */
export interface MarketEntryWithProtection {
  actionId: string;
  tradeId: string;
  stopLossProtectiveOrderId: string;
  takeProfitProtectiveOrderId: string;
  side: 'long' | 'short';
  quantity: number;
  initialStopPrice: number | null;
  fill: MarketExecutionFill;
  clientCreatedAt: string;
  displayTimeframe: ReplayTimeframe;
  speed: ReplaySpeed;
  stopLossTicks: number;
  takeProfitTicks: number;
}

/** Exact target identity for a protective cancellation. */
export interface ProtectiveOrderCancellation {
  protectiveOrderId: string;
  tradeId: string;
}

/** Caller-owned identities and immutable terms for one atomic protective replacement. */
export interface ProtectiveOrderReplacement {
  /** P1 — the exact durable working protective identity being replaced. */
  protectiveOrderId: string;
  /** P2 — minted once by the controller and new to all protective history. */
  newProtectiveOrderId: string;
  price: number;
  capturedReferencePrice: number;
}

/** Stable scanner evidence and identity for one durable automatic Exit-All. */
export interface ProtectiveTrigger {
  protectiveOrderId: string;
  expectedTradeId: string;
  expectedSide: 'long' | 'short';
  expectedRemainingQuantity: number;
  expectedSiblingProtectiveOrderId: string | null;
  bar: HistoricalBar;
  decision: ProtectiveTriggerDecision;
  actionId: string;
  clientCreatedAt: string;
  displayTimeframe: ReplayTimeframe;
  speed: ReplaySpeed;
}

/** Stable caller-owned terms for one ordinary/manual Market Exit compound command. */
export interface CertifiedManualExit {
  actionId: string;
  expectedTradeId: string;
  expectedSide: 'long' | 'short';
  expectedRemainingQuantity: number;
  exitQuantity: number;
  decisionUtcMs: number;
  fill: MarketExecutionFill;
  clientCreatedAt: string;
  displayTimeframe: ReplayTimeframe;
  speed: ReplaySpeed;
  expectedProtectionEventCount: number;
  expectedWorkingProtectiveOrderIds: readonly string[];
}

/**
 * The canonical terms a pending-order PRICE REPLACEMENT command supplies.
 *
 * Deliberately FOUR fields. The order TYPE and QUANTITY are absent because a
 * replacement preserves them by definition, and accepting either would let a
 * caller silently re-type or re-size an order under the name of a price edit.
 * Both are read from O1's own durable CREATED event instead. The replacement
 * instant is absent for the same reason it is absent from a placement: it is
 * derived from the progress persisted with the command. The captured reference
 * is admission evidence only and is never copied to O2's CREATED event.
 *
 * `newOrderId` is minted ONCE by the caller and replayed verbatim, which is what
 * makes an interrupted replacement recoverable.
 */
export interface PendingOrderReplacement {
  /** O1 — the working order whose price is being changed. */
  orderId: string;
  /** O2 — the brand-new identity the replacement order is created under. */
  newOrderId: string;
  price: number;
  /** Frozen canonical 1-minute reference; command evidence, never persisted. */
  capturedReferencePrice?: number;
}

/** Strict pending-entry side semantics against one frozen canonical reference. */
export function isPendingOrderPriceSemanticallyValid(
  type: PendingOrderType, price: number, capturedReferencePrice: number,
): boolean {
  if (!Number.isFinite(price) || !Number.isFinite(capturedReferencePrice)
    || capturedReferencePrice <= 0) return false;
  return type === 'buy_limit' || type === 'sell_stop'
    ? price < capturedReferencePrice
    : price > capturedReferencePrice;
}

/**
 * The canonical terms a pending-FILL command supplies.
 *
 * Everything about the execution itself is deliberately ABSENT and derived: no
 * fill price, basis, side, quantity, bar instant or cursor is ever accepted from
 * the caller. One canonical 1m bar is the sole market-data input, and B2e-a
 * alone turns it into a decision.
 *
 * `actionId` and `tradeId` are minted ONCE by the caller and replayed verbatim,
 * which is what makes an interrupted fill recoverable. The progress fields are
 * the caller's current NON-TIME view settings only — the cursor is derived from
 * the trigger bar, never supplied, so no navigation target can reach this far.
 */
export interface PendingOrderFill {
  orderId: string;
  /** Exactly ONE canonical 1m bar: no history, look-ahead or series identity. */
  bar: HistoricalBar;
  actionId: string;
  tradeId: string;
  clientCreatedAt: string;
  displayTimeframe: ReplayTimeframe;
  speed: ReplaySpeed;
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

function hasExactKeys(value: object, allowed: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === allowed.length && keys.every((key) => allowed.includes(key));
}

function isIsoUtc(value: unknown): value is string {
  if (typeof value !== 'string' || !value.endsWith('Z')) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

function isUtcMs(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isProgressFields(value: unknown): value is SessionProgress {
  if (!value || typeof value !== 'object') return false;
  const p = value as SessionProgress;
  return isUtcMs(p.cursorUtcMs) && TIMEFRAMES.includes(p.displayTimeframe)
    && (REPLAY_SPEEDS as readonly number[]).includes(p.speed);
}

function isExactProgress(value: unknown): value is SessionProgress {
  return Boolean(value && typeof value === 'object' && hasExactKeys(value, PROGRESS_KEYS) && isProgressFields(value));
}

export function sameSessionSeries(a: BacktestSessionSeries, b: BacktestSessionSeries): boolean {
  return a.root === b.root && a.expiryYear === b.expiryYear && a.expiryMonth === b.expiryMonth && a.timeframe === b.timeframe;
}

export function isValidSessionSeries(value: unknown): value is BacktestSessionSeries {
  if (!value || typeof value !== 'object') return false;
  const s = value as BacktestSessionSeries;
  return hasExactKeys(value, SERIES_KEYS) && (s.root === 'NQ' || s.root === 'ES') && Number.isInteger(s.expiryYear)
    && s.expiryYear >= 2000 && s.expiryYear <= 2099 && Number.isInteger(s.expiryMonth)
    && s.expiryMonth >= 1 && s.expiryMonth <= 12 && s.timeframe === '1m';
}

function isTickAligned(price: number, tickSize: number): boolean {
  const ticks = price / tickSize;
  return Number.isSafeInteger(ticks);
}

/**
 * The RELEASED Market fill rule, unchanged. A Market command decides at or after
 * its source bar's close and strictly within the following minute, so the
 * decision window stays the half-open span `[close, close + 1m)`.
 */
function validateMarketExecutionFill(value: unknown): value is MarketExecutionFill {
  if (!value || typeof value !== 'object') return false;
  const f = value as MarketExecutionFill;
  return hasExactKeys(value, MARKET_FILL_KEYS) && isUtcMs(f.decisionUtcMs) && isUtcMs(f.sourceBarStartUtcMs)
    && f.sourceBarCloseUtcMs === f.sourceBarStartUtcMs + 60_000
    && f.sourceBarCloseUtcMs <= f.decisionUtcMs
    && f.decisionUtcMs - f.sourceBarCloseUtcMs < 60_000
    && Number.isFinite(f.price) && f.price > 0 && f.basis === BACKTEST_FILL_BASIS;
}

/**
 * The pending-order fill rule. Stricter than Market on time — B2e-a fixes the
 * canonical decision instant AT the trigger bar's close, never after it — and
 * deliberately weaker on price: the realized fill is neither compared to the
 * bar close nor required to be tick-aligned, because a stop that gaps fills at
 * the imported bar open exactly as stored.
 *
 * Whether the bar actually satisfied the frozen trigger predicate, and whether a
 * gapped stop's price equals the true bar open, are NOT provable from these
 * bytes: no OHLC is persisted. Those remain command-boundary authority.
 */
function validatePendingExecutionFill(value: unknown): value is PendingExecutionFill {
  if (!value || typeof value !== 'object') return false;
  const f = value as PendingExecutionFill;
  return hasExactKeys(value, PENDING_FILL_KEYS) && isUtcMs(f.decisionUtcMs) && isUtcMs(f.sourceBarStartUtcMs)
    && f.sourceBarCloseUtcMs === f.sourceBarStartUtcMs + MINUTE_MS
    && f.decisionUtcMs === f.sourceBarCloseUtcMs
    && Number.isFinite(f.price) && f.price > 0
    && f.basis === PENDING_ORDER_FILL_BASIS && isUuid(f.orderId);
}

function validateProtectiveExecutionFill(value: unknown): value is ProtectiveExecutionFill {
  if (!value || typeof value !== 'object') return false;
  const f = value as ProtectiveExecutionFill;
  return hasExactKeys(value, PROTECTIVE_FILL_KEYS) && isUtcMs(f.decisionUtcMs)
    && isUtcMs(f.sourceBarStartUtcMs)
    && f.sourceBarCloseUtcMs === f.sourceBarStartUtcMs + MINUTE_MS
    && f.decisionUtcMs === f.sourceBarCloseUtcMs
    && Number.isFinite(f.price) && f.price > 0
    && f.basis === PROTECTIVE_ORDER_FILL_BASIS && isUuid(f.protectiveOrderId);
}

export function validateExecutionFill(value: unknown): value is ExecutionFill {
  if (!value || typeof value !== 'object') return false;
  const basis = (value as ExecutionFill).basis;
  if (basis === BACKTEST_FILL_BASIS) return validateMarketExecutionFill(value);
  if (basis === PENDING_ORDER_FILL_BASIS) return validatePendingExecutionFill(value);
  return basis === PROTECTIVE_ORDER_FILL_BASIS && validateProtectiveExecutionFill(value);
}

/**
 * `allowPendingFill` is the byte-language switch: the frozen v1 language admits
 * Market fills only, so a stored v1 action carrying a pending fill is corrupt
 * rather than silently upgraded.
 */
export function validateBacktestAction(
  value: unknown, root?: 'NQ' | 'ES', allowPendingFill = true, allowProtectiveFill = true,
): value is BacktestAction {
  if (!value || typeof value !== 'object') return false;
  const a = value as BacktestAction;
  if (a.actionVersion !== BACKTEST_ACTION_VERSION || !isUuid(a.actionId) || !isUuid(a.tradeId)
    || !isUuid(a.sessionId) || !Number.isSafeInteger(a.sequence) || a.sequence < 1
    || !Number.isSafeInteger(a.quantity) || a.quantity < 1 || !validateExecutionFill(a.fill)
    || !isIsoUtc(a.clientCreatedAt) || (a.kind !== 'entry' && a.kind !== 'exit')) return false;
  const pendingFill = a.fill.basis === PENDING_ORDER_FILL_BASIS;
  const protectiveFill = a.fill.basis === PROTECTIVE_ORDER_FILL_BASIS;
  if (pendingFill && !allowPendingFill) return false;
  if (protectiveFill && !allowProtectiveFill) return false;
  if (a.kind === 'exit') {
    // A pending order produces an Entry and never an Exit.
    return !pendingFill && hasExactKeys(value, EXIT_ACTION_KEYS);
  }
  if (protectiveFill) return false;
  if (!hasExactKeys(value, ENTRY_ACTION_KEYS)) return false;
  if (a.side !== 'long' && a.side !== 'short') return false;
  // A pending Entry carries no stop: its fill price is unknown when the order is
  // placed, and a gap can trade through the intended stop before the fill.
  if (pendingFill) return a.initialStopPrice === null;
  if (root === undefined) return a.initialStopPrice === null;
  return validateInitialStop(root, a.side, a.fill.price, a.initialStopPrice);
}

export function validateInitialStop(
  root: 'NQ' | 'ES',
  side: 'long' | 'short',
  entryPrice: number,
  initialStopPrice: number | null,
): boolean {
  if (initialStopPrice === null) return true;
  if (!Number.isFinite(initialStopPrice) || initialStopPrice <= 0) return false;
  const { tickSize } = getFuturesInstrument(root);
  return isTickAligned(initialStopPrice, tickSize) && initialStopPrice !== entryPrice
    && (side === 'long' ? initialStopPrice < entryPrice : initialStopPrice > entryPrice);
}

/** The originating order is part of a pending fill's identity: without it, one
 * actionId replayed against a DIFFERENT order would be misread as idempotent. */
function fillOrderId(fill: ExecutionFill): string | null {
  if (fill.basis === PENDING_ORDER_FILL_BASIS) return fill.orderId;
  return fill.basis === PROTECTIVE_ORDER_FILL_BASIS ? fill.protectiveOrderId : null;
}

export function canonicalActionEqual(a: BacktestAction, b: BacktestAction): boolean {
  const base = a.actionVersion === b.actionVersion && a.actionId === b.actionId && a.tradeId === b.tradeId
    && a.sessionId === b.sessionId && a.sequence === b.sequence && a.kind === b.kind
    && a.quantity === b.quantity && a.clientCreatedAt === b.clientCreatedAt
    && a.fill.decisionUtcMs === b.fill.decisionUtcMs
    && a.fill.sourceBarStartUtcMs === b.fill.sourceBarStartUtcMs
    && a.fill.sourceBarCloseUtcMs === b.fill.sourceBarCloseUtcMs
    && a.fill.price === b.fill.price && a.fill.basis === b.fill.basis
    && fillOrderId(a.fill) === fillOrderId(b.fill);
  if (!base || a.kind !== b.kind) return false;
  return a.kind === 'exit' || (b.kind === 'entry' && a.side === b.side && a.initialStopPrice === b.initialStopPrice);
}

/**
 * Exact rational arithmetic used by the B2c scaled-history fold.
 *
 * Invariants: `d > 0n` and `gcd(|n|, d) === 1n`. Values are internal only —
 * nothing here is persisted, and every rational is converted back to a Number
 * at the derived-projection boundary.
 */
interface Rational {
  readonly n: bigint;
  readonly d: bigint;
}

const RATIONAL_ZERO: Rational = { n: 0n, d: 1n };
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const RATIONAL_NUMBER_DIGITS = 25;
const CANONICAL_DECIMAL = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

function bigIntGcd(a: bigint, b: bigint): bigint {
  let left = a < 0n ? -a : a;
  let right = b < 0n ? -b : b;
  while (right !== 0n) {
    const remainder = left % right;
    left = right;
    right = remainder;
  }
  return left;
}

function normalizeRational(numerator: bigint, denominator: bigint): Rational {
  if (denominator === 0n) throw new Error('invalid_rational');
  const sign = denominator < 0n ? -1n : 1n;
  const n = numerator * sign;
  const d = denominator * sign;
  if (n === 0n) return RATIONAL_ZERO;
  const divisor = bigIntGcd(n, d);
  return { n: n / divisor, d: d / divisor };
}

/**
 * Converts a finite Number through its canonical round-trippable decimal
 * representation (including exponent notation such as `1e-7` / `1.5e+21`) into
 * an exact rational. No precision is lost or invented.
 */
function rationalFromNumber(value: number): Rational {
  if (!Number.isFinite(value)) throw new Error('invalid_rational');
  const match = CANONICAL_DECIMAL.exec(String(value));
  if (match === null) throw new Error('invalid_rational');
  const [, sign, whole, fraction = '', exponent = '0'] = match;
  const mantissa = BigInt(`${whole}${fraction}`) * (sign === '-' ? -1n : 1n);
  const scale = fraction.length - Number(exponent);
  return scale >= 0
    ? normalizeRational(mantissa, 10n ** BigInt(scale))
    : normalizeRational(mantissa * 10n ** BigInt(-scale), 1n);
}

function rationalFromBigInt(value: bigint): Rational {
  return normalizeRational(value, 1n);
}

function rationalAdd(a: Rational, b: Rational): Rational {
  return normalizeRational(a.n * b.d + b.n * a.d, a.d * b.d);
}

function rationalSubtract(a: Rational, b: Rational): Rational {
  return normalizeRational(a.n * b.d - b.n * a.d, a.d * b.d);
}

function rationalMultiply(a: Rational, b: Rational): Rational {
  return normalizeRational(a.n * b.n, a.d * b.d);
}

function rationalDivide(a: Rational, b: Rational): Rational {
  if (b.n === 0n) throw new Error('invalid_rational');
  return normalizeRational(a.n * b.d, a.d * b.n);
}

function rationalEqual(a: Rational, b: Rational): boolean {
  return a.n === b.n && a.d === b.d;
}

/** The single Rational → Number conversion point of the B2c scaled path. */
function rationalToNumber(value: Rational): number {
  if (value.n === 0n) return 0;
  const negative = value.n < 0n;
  const n = negative ? -value.n : value.n;
  if (n <= MAX_SAFE_BIGINT && value.d <= MAX_SAFE_BIGINT) {
    const quotient = Number(n) / Number(value.d);
    return negative ? -quotient : quotient;
  }
  let remainder = n % value.d;
  let digits = '';
  for (let index = 0; index < RATIONAL_NUMBER_DIGITS; index += 1) {
    remainder *= 10n;
    digits += (remainder / value.d).toString();
    remainder %= value.d;
  }
  const parsed = Number(`${n / value.d}.${digits}`);
  return negative ? -parsed : parsed;
}

interface InstrumentRationals {
  tickSize: Rational;
  pointValue: Rational;
}

function instrumentRationals(root: 'NQ' | 'ES'): InstrumentRationals {
  const { tickSize, pointValue } = getFuturesInstrument(root);
  return { tickSize: rationalFromNumber(tickSize), pointValue: rationalFromNumber(pointValue) };
}

interface OpenEpisode {
  tradeId: string;
  side: 'long' | 'short';
  entries: BacktestEntryAction[];
  exits: BacktestExitAction[];
  initialStopPrice: number | null;
  /** Weighted-average basis of the remaining inventory only. */
  basis: Rational;
  remaining: bigint;
  totalEntered: bigint;
  totalExited: bigint;
  realized: Rational;
  anchoredRisk: Rational | null;
}

function entryAnchoredRisk(
  side: 'long' | 'short', price: Rational, stop: Rational, quantity: bigint, pointValue: Rational,
): Rational {
  const distance = side === 'long' ? rationalSubtract(price, stop) : rationalSubtract(stop, price);
  return rationalMultiply(rationalMultiply(rationalFromBigInt(quantity), distance), pointValue);
}

function openEpisodeFromEntry(action: BacktestEntryAction, instrument: InstrumentRationals): OpenEpisode {
  const price = rationalFromNumber(action.fill.price);
  const quantity = BigInt(action.quantity);
  return {
    tradeId: action.tradeId, side: action.side, entries: [action], exits: [],
    initialStopPrice: action.initialStopPrice, basis: price,
    remaining: quantity, totalEntered: quantity, totalExited: 0n, realized: RATIONAL_ZERO,
    anchoredRisk: action.initialStopPrice === null ? null
      : entryAnchoredRisk(action.side, price, rationalFromNumber(action.initialStopPrice), quantity, instrument.pointValue),
  };
}

function applyEpisodeEntry(episode: OpenEpisode, action: BacktestEntryAction, instrument: InstrumentRationals): OpenEpisode {
  const price = rationalFromNumber(action.fill.price);
  const quantity = BigInt(action.quantity);
  const nextRemaining = episode.remaining + quantity;
  // Only the CURRENT remaining inventory contributes the previous basis; exited
  // contracts never re-enter the average.
  const basis = rationalDivide(
    rationalAdd(
      rationalMultiply(rationalFromBigInt(episode.remaining), episode.basis),
      rationalMultiply(rationalFromBigInt(quantity), price),
    ),
    rationalFromBigInt(nextRemaining),
  );
  const commonStop = episode.initialStopPrice;
  return {
    ...episode,
    entries: [...episode.entries, action],
    basis,
    remaining: nextRemaining,
    totalEntered: episode.totalEntered + quantity,
    anchoredRisk: episode.anchoredRisk === null || commonStop === null ? null
      : rationalAdd(episode.anchoredRisk,
        entryAnchoredRisk(episode.side, price, rationalFromNumber(commonStop), quantity, instrument.pointValue)),
  };
}

function applyEpisodeExit(episode: OpenEpisode, action: BacktestExitAction, instrument: InstrumentRationals): OpenEpisode {
  const price = rationalFromNumber(action.fill.price);
  const quantity = BigInt(action.quantity);
  // Realize against the basis as it stands immediately before this Exit; the
  // basis of the contracts that remain open is untouched.
  const move = episode.side === 'long'
    ? rationalSubtract(price, episode.basis)
    : rationalSubtract(episode.basis, price);
  return {
    ...episode,
    exits: [...episode.exits, action],
    remaining: episode.remaining - quantity,
    totalExited: episode.totalExited + quantity,
    realized: rationalAdd(episode.realized,
      rationalMultiply(rationalMultiply(rationalFromBigInt(quantity), move), instrument.pointValue)),
  };
}

/**
 * Structural legacy predicate — deterministic and derived only from canonical
 * action history. Exactly one Entry closed by exactly one equal-quantity Exit
 * is the released v1.8.0 shape and keeps released IEEE-754 Number semantics;
 * anything else is a scaled history and uses exact rational arithmetic.
 */
function isLegacyStructuralEpisode(episode: OpenEpisode): boolean {
  return episode.entries.length === 1 && episode.exits.length === 1
    && episode.exits[0].quantity === episode.entries[0].quantity;
}

function weightedFillPrice(actions: readonly BacktestAction[], totalQuantity: bigint): Rational {
  const weighted = actions.reduce((sum, action) => rationalAdd(sum, rationalMultiply(
    rationalFromBigInt(BigInt(action.quantity)), rationalFromNumber(action.fill.price),
  )), RATIONAL_ZERO);
  return rationalDivide(weighted, rationalFromBigInt(totalQuantity));
}

function finalizeClosedTrade(root: 'NQ' | 'ES', episode: OpenEpisode, instrument: InstrumentRationals): BacktestClosedTrade {
  const entry = episode.entries[0];
  const exit = episode.exits[episode.exits.length - 1];
  if (isLegacyStructuralEpisode(episode)) return calculateClosedTrade(root, entry, exit);
  if (episode.totalEntered !== episode.totalExited) throw new Error('invalid_aggregate_economics');
  const weightedEntry = weightedFillPrice(episode.entries, episode.totalEntered);
  const weightedExit = weightedFillPrice(episode.exits, episode.totalExited);
  const points = episode.side === 'long'
    ? rationalSubtract(weightedExit, weightedEntry)
    : rationalSubtract(weightedEntry, weightedExit);
  const grossPL = rationalMultiply(
    rationalMultiply(points, rationalFromBigInt(episode.totalEntered)), instrument.pointValue,
  );
  // Exact conservation: aggregate fill economics must equal the sum of the
  // partial realizations, in rational form, before any Number conversion.
  if (!rationalEqual(grossPL, episode.realized)) throw new Error('invalid_aggregate_economics');
  const anchoredRisk = episode.anchoredRisk;
  return {
    tradeId: episode.tradeId, side: episode.side,
    entries: episode.entries, exits: episode.exits, entry, exit,
    quantity: Number(episode.totalEntered),
    weightedEntryPrice: rationalToNumber(weightedEntry),
    weightedExitPrice: rationalToNumber(weightedExit),
    points: rationalToNumber(points),
    ticks: rationalToNumber(rationalDivide(points, instrument.tickSize)),
    grossPL: rationalToNumber(grossPL),
    initialRisk: anchoredRisk === null ? null : rationalToNumber(anchoredRisk),
    rMultiple: anchoredRisk === null || anchoredRisk.n === 0n ? null
      : rationalToNumber(rationalDivide(grossPL, anchoredRisk)),
  };
}

function toOpenPosition(root: 'NQ' | 'ES', episode: OpenEpisode): BacktestOpenPosition {
  // A single Entry with no Exits is the released v1.8.0 open shape and keeps
  // released Number semantics for its basis and anchored risk.
  const legacyOpen = episode.entries.length === 1 && episode.exits.length === 0;
  const entry = episode.entries[0];
  const { pointValue } = getFuturesInstrument(root);
  const legacyRisk = entry.initialStopPrice === null ? null
    : Math.abs(entry.fill.price - entry.initialStopPrice) * pointValue * entry.quantity;
  return {
    tradeId: episode.tradeId, side: episode.side,
    entries: episode.entries, exits: episode.exits,
    totalEntryQuantity: Number(episode.totalEntered),
    totalExitedQuantity: Number(episode.totalExited),
    remainingQuantity: Number(episode.remaining),
    weightedAverageEntryPrice: legacyOpen ? entry.fill.price : rationalToNumber(episode.basis),
    realizedGrossPL: rationalToNumber(episode.realized),
    initialStopPrice: episode.initialStopPrice,
    anchoredRisk: episode.anchoredRisk === null ? null
      : legacyOpen ? legacyRisk : rationalToNumber(episode.anchoredRisk),
  };
}

export function calculateClosedTrade(root: 'NQ' | 'ES', entry: BacktestEntryAction, exit: Extract<BacktestAction, { kind: 'exit' }>): BacktestClosedTrade {
  const { tickSize, pointValue } = getFuturesInstrument(root);
  const points = entry.side === 'long' ? exit.fill.price - entry.fill.price : entry.fill.price - exit.fill.price;
  const riskDistance = entry.initialStopPrice === null ? null : Math.abs(entry.fill.price - entry.initialStopPrice);
  return {
    tradeId: entry.tradeId, side: entry.side, quantity: entry.quantity,
    entries: [entry], exits: [exit], entry, exit,
    weightedEntryPrice: entry.fill.price, weightedExitPrice: exit.fill.price,
    points, ticks: points / tickSize, grossPL: points * pointValue * entry.quantity,
    initialRisk: riskDistance === null ? null : riskDistance * pointValue * entry.quantity,
    rMultiple: riskDistance === null ? null : points / riskDistance,
  };
}

/**
 * The SINGLE canonical mutation high-water authority: the latest instant at
 * which any canonical history was written, whether an execution decision or a
 * pending-order event. Both collections contribute, so it is null only when
 * both are empty; an order-event-only session has a high-water mark of its own.
 *
 * Written as an explicit fold rather than a spread `Math.max`, which would
 * leak `-Infinity` for an empty collection.
 */
function canonicalHighWaterMarkUtcMs(
  session: Pick<BacktestSession, 'actions' | 'orderEvents'> & Partial<Pick<BacktestSession, 'protectionEvents'>>,
): number | null {
  let mark: number | null = null;
  for (const action of session.actions) {
    if (mark === null || action.fill.decisionUtcMs > mark) mark = action.fill.decisionUtcMs;
  }
  // A decode-only v1 record carries no order events at all; an absent
  // collection contributes nothing, exactly as the released mark did.
  for (const event of session.orderEvents ?? []) {
    if (mark === null || event.eventUtcMs > mark) mark = event.eventUtcMs;
  }
  for (const event of session.protectionEvents ?? []) {
    if (mark === null || event.eventUtcMs > mark) mark = event.eventUtcMs;
  }
  return mark;
}

/**
 * The orders working anywhere in the FULL canonical order history. Command
 * eligibility uses this rather than the cursor's view: an order created ahead
 * of the cursor is invisible but still working.
 */
export function workingPendingOrders(session: Pick<BacktestSession, 'orderEvents'>): ProjectedPendingOrder[] {
  return workingPendingOrdersAt(session.orderEvents, FULL_HISTORY_CURSOR_UTC_MS);
}

export function projectBacktestSession(session: BacktestSession, cursorUtcMs = session.cursorUtcMs): BacktestSessionProjection {
  const highWaterMarkUtcMs = canonicalHighWaterMarkUtcMs(session);
  const visibleActions = session.actions.filter((action) => action.fill.decisionUtcMs <= cursorUtcMs);
  const instrument = instrumentRationals(session.series.root);
  let episode: OpenEpisode | null = null;
  const closedTrades: BacktestClosedTrade[] = [];
  for (const action of visibleActions) {
    if (action.kind === 'entry') {
      episode = episode === null ? openEpisodeFromEntry(action, instrument) : applyEpisodeEntry(episode, action, instrument);
    } else if (episode !== null) {
      episode = applyEpisodeExit(episode, action, instrument);
      if (episode.remaining <= 0n) {
        closedTrades.push(finalizeClosedTrade(session.series.root, episode, instrument));
        episode = null;
      }
    }
  }
  return {
    visibleActions,
    openPosition: episode === null ? null : episode.entries[0],
    openAggregate: episode === null ? null : toOpenPosition(session.series.root, episode),
    closedTrades,
    highWaterMarkUtcMs,
    rewound: highWaterMarkUtcMs !== null && cursorUtcMs < highWaterMarkUtcMs,
  };
}

/**
 * Canonical B2c transition state for one open episode. Derived from action
 * history exactly like the aggregate projection — never from the legacy
 * `openPosition` compatibility view.
 */
interface EpisodeTransitionState {
  tradeId: string;
  side: 'long' | 'short';
  /** Immutable common stop anchored by the episode's first Entry. */
  initialStopPrice: number | null;
  remaining: number;
}

function openTransitionState(action: BacktestEntryAction): EpisodeTransitionState {
  return {
    tradeId: action.tradeId, side: action.side,
    initialStopPrice: action.initialStopPrice, remaining: action.quantity,
  };
}

/**
 * Applies a Scale In to an open episode, or returns null when the Entry breaks
 * the frozen contract: different tradeId, opposite side, or any change to the
 * common stop (changed value, removal, or introduction where there was none).
 * The per-Entry risk-side and tick-alignment rules are already enforced by
 * `validateBacktestAction`.
 */
function scaleTransitionState(open: EpisodeTransitionState, action: BacktestEntryAction): EpisodeTransitionState | null {
  if (action.tradeId !== open.tradeId || action.side !== open.side
    || action.initialStopPrice !== open.initialStopPrice) return null;
  const remaining = open.remaining + action.quantity;
  return Number.isSafeInteger(remaining) ? { ...open, remaining } : null;
}

/** A half-open `[fromUtcMs, toUtcMs)` span, open-ended when `toUtcMs` is Infinity. */
interface Span {
  fromUtcMs: number;
  toUtcMs: number;
}

interface PositionSpan extends Span {
  tradeId: string;
  side: 'long' | 'short';
}

function spansOverlap(a: Span, b: Span): boolean {
  return a.fromUtcMs < b.toUtcMs && b.fromUtcMs < a.toUtcMs;
}

function protectiveSiblingPricesOrdered(
  side: 'long' | 'short', stopPrice: number, takePrice: number,
): boolean {
  return side === 'long' ? stopPrice < takePrice : takePrice < stopPrice;
}

/**
 * The action fold shared by both byte languages: it proves the canonical
 * transition history and reports the spans during which a position is open.
 *
 * A span opens at the decision instant of the Entry that leaves Flat and closes
 * at the decision instant of the Exit that returns to Flat, matching what
 * `projectBacktestSession` sees at any cursor. Returns null for any invalid
 * history.
 */
function scanSessionActions(
  s: Pick<BacktestSession, 'actions' | 'sessionId' | 'series' | 'status'>,
  allowPendingFill: boolean,
  allowProtectiveFill: boolean,
): PositionSpan[] | null {
  let open: EpisodeTransitionState | null = null;
  let openedAtUtcMs = 0;
  let priorDecisionUtcMs = -1;
  const positionSpans: PositionSpan[] = [];
  const actionIds = new Set<string>();
  const tradeIds = new Set<string>();
  for (let index = 0; index < s.actions.length; index += 1) {
    const action = s.actions[index];
    if (!validateBacktestAction(action, s.series.root, allowPendingFill, allowProtectiveFill)
      || action.sessionId !== s.sessionId || action.sequence !== index + 1) return null;
    if (actionIds.has(action.actionId)) return null;
    actionIds.add(action.actionId);
    if (action.fill.decisionUtcMs < priorDecisionUtcMs) return null;
    priorDecisionUtcMs = action.fill.decisionUtcMs;
    if (action.kind === 'entry') {
      if (open === null) {
        // Flat → Entry opens a new episode; a tradeId is never reopened.
        if (tradeIds.has(action.tradeId)) return null;
        tradeIds.add(action.tradeId);
        open = openTransitionState(action);
        openedAtUtcMs = action.fill.decisionUtcMs;
      } else {
        // Open → same-side Scale In under the same tradeId and common stop.
        const scaled = scaleTransitionState(open, action);
        if (scaled === null) return null;
        open = scaled;
      }
    } else {
      // Open → Exit of at most the remaining quantity; equality returns Flat.
      if (open === null || open.tradeId !== action.tradeId || action.quantity > open.remaining) return null;
      if (action.fill.basis === PROTECTIVE_ORDER_FILL_BASIS && action.quantity !== open.remaining) return null;
      const remaining: number = open.remaining - action.quantity;
      const exited: EpisodeTransitionState = { ...open, remaining };
      open = remaining === 0 ? null : exited;
      if (open === null) positionSpans.push({
        fromUtcMs: openedAtUtcMs, toUtcMs: action.fill.decisionUtcMs,
        tradeId: exited.tradeId, side: exited.side,
      });
    }
  }
  if (open !== null) positionSpans.push({
    fromUtcMs: openedAtUtcMs, toUtcMs: Infinity, tradeId: open.tradeId, side: open.side,
  });
  if (s.status === 'completed' && open !== null) return null;
  return positionSpans;
}

function validateSessionCommonFields(
  s: BacktestSession | StoredBacktestSessionV1 | StoredBacktestSessionV2 | StoredBacktestSessionV3
    | StoredBacktestSessionV4,
): boolean {
  return isUuid(s.sessionId) && isValidSessionSeries(s.series)
    && (s.status === 'active' || s.status === 'completed') && isIsoUtc(s.createdAt) && isIsoUtc(s.updatedAt)
    && isUtcMs(s.startedAtReplayUtcMs) && isProgressFields(s)
    && Number.isSafeInteger(s.revision) && s.revision >= 1 && Array.isArray(s.actions);
}

function validateProtectiveOrderEvent(value: unknown): value is ProtectiveOrderEvent {
  if (!value || typeof value !== 'object') return false;
  const event = value as ProtectiveOrderEvent;
  if (!isUuid(event.protectiveOrderId) || !isUtcMs(event.eventUtcMs)) return false;
  if (event.kind === 'CREATED') {
    return hasExactKeys(value, PROTECTIVE_CREATED_KEYS)
      && isUuid(event.tradeId)
      && (PROTECTIVE_ORDER_TYPES as readonly string[]).includes(event.type)
      && Number.isFinite(event.price) && event.price > 0
      && Number.isFinite(event.capturedReferencePrice) && event.capturedReferencePrice > 0;
  }
  if (event.kind === 'CANCELLED') return hasExactKeys(value, PROTECTIVE_CANCELLED_KEYS);
  if (event.kind === 'FILLED') return hasExactKeys(value, PROTECTIVE_FILLED_KEYS) && isUuid(event.actionId);
  return false;
}

function validateSessionProtectionEvents(s: BacktestSession, positionSpans: PositionSpan[]): boolean {
  if (!Array.isArray(s.protectionEvents) || !s.protectionEvents.every(validateProtectiveOrderEvent)) return false;
  const projection = projectProtectiveOrdersAt(s.protectionEvents, FULL_HISTORY_CURSOR_UTC_MS);
  if (!projection.ok || (s.status === 'completed' && projection.working.length > 0)) return false;
  const { tickSize } = getFuturesInstrument(s.series.root);
  const created = new Map<string, ProtectiveOrderCreatedEvent>();
  const terminal = new Map<string, Exclude<ProtectiveOrderEvent, { kind: 'CREATED' }>>();
  for (const event of s.protectionEvents) {
    if (event.kind === 'CREATED') {
      if (!isTickAligned(event.price, tickSize)) return false;
      created.set(event.protectiveOrderId, event);
    } else {
      terminal.set(event.protectiveOrderId, event);
    }
  }

  const lifetimes: Array<{ origin: ProtectiveOrderCreatedEvent } & Span & { trade: PositionSpan }> = [];
  for (const origin of created.values()) {
    const end = terminal.get(origin.protectiveOrderId)?.eventUtcMs ?? Infinity;
    const trade = positionSpans.find((span) => span.tradeId === origin.tradeId
      && span.fromUtcMs <= origin.eventUtcMs
      && ((origin.eventUtcMs < span.toUtcMs && end <= span.toUtcMs)
        || (origin.eventUtcMs === span.toUtcMs && end === span.toUtcMs)));
    if (trade === undefined) return false;
    const truthful = trade.side === 'long'
      ? origin.type === 'stop_loss' ? origin.price < origin.capturedReferencePrice : origin.price > origin.capturedReferencePrice
      : origin.type === 'stop_loss' ? origin.price > origin.capturedReferencePrice : origin.price < origin.capturedReferencePrice;
    if (!truthful) return false;
    lifetimes.push({ origin, fromUtcMs: origin.eventUtcMs, toUtcMs: end, trade });
  }
  for (let leftIndex = 0; leftIndex < lifetimes.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < lifetimes.length; rightIndex += 1) {
      const left = lifetimes[leftIndex];
      const right = lifetimes[rightIndex];
      if (left.origin.tradeId !== right.origin.tradeId || !spansOverlap(left, right)) continue;
      if (left.origin.type === right.origin.type) return false;
      const stop = left.origin.type === 'stop_loss' ? left.origin : right.origin;
      const take = left.origin.type === 'take_profit' ? left.origin : right.origin;
      if (!protectiveSiblingPricesOrdered(left.trade.side, stop.price, take.price)) return false;
    }
  }

  const actionsById = new Map(s.actions.map((action) => [action.actionId, action]));
  const filledByProtectiveOrder = new Map<string, string>();
  for (const event of s.protectionEvents) {
    if (event.kind !== 'FILLED') continue;
    const origin = created.get(event.protectiveOrderId);
    const action = actionsById.get(event.actionId);
    if (origin === undefined || action === undefined || action.kind !== 'exit'
      || action.tradeId !== origin.tradeId || action.fill.basis !== PROTECTIVE_ORDER_FILL_BASIS
      || action.fill.protectiveOrderId !== event.protectiveOrderId
      || event.eventUtcMs !== action.fill.decisionUtcMs) return false;
    filledByProtectiveOrder.set(event.protectiveOrderId, event.actionId);
  }
  for (const action of s.actions) {
    if (action.kind !== 'exit' || action.fill.basis !== PROTECTIVE_ORDER_FILL_BASIS) continue;
    if (filledByProtectiveOrder.get(action.fill.protectiveOrderId) !== action.actionId) return false;
  }
  return true;
}

/**
 * Structural validation of ONE order event. B2e-a's lifecycle machine assumes
 * canonical terms, so shape, discriminant and field ranges are proven here
 * before `validatePendingOrderEvents` judges the history.
 */
function validatePendingOrderEvent(value: unknown): value is PendingOrderEvent {
  if (!value || typeof value !== 'object') return false;
  const e = value as PendingOrderEvent;
  if (!isUuid(e.orderId) || !isUtcMs(e.eventUtcMs)) return false;
  if (e.kind === 'created') {
    return hasExactKeys(value, CREATED_EVENT_KEYS)
      && (PENDING_ORDER_TYPES as readonly string[]).includes(e.type)
      && Number.isFinite(e.price) && e.price > 0
      && Number.isSafeInteger(e.quantity) && e.quantity >= 1;
  }
  if (e.kind === 'cancelled') return hasExactKeys(value, CANCELLED_EVENT_KEYS);
  if (e.kind === 'filled') return hasExactKeys(value, FILLED_EVENT_KEYS) && isUuid(e.actionId);
  return false;
}

/**
 * The permanently provable relationship between a pending order's terms and the
 * price it filled at. A limit never receives improvement, so it fills at exactly
 * its own price; a stop takes the worse of its price and the bar open, so only
 * the adverse direction is provable — the gap's magnitude is not, because no
 * OHLC is persisted.
 */
function isPendingFillPriceProvable(order: PendingOrderEvent & { kind: 'created' }, fillPrice: number): boolean {
  switch (order.type) {
    case 'buy_stop':   return fillPrice >= order.price;
    case 'sell_stop':  return fillPrice <= order.price;
    case 'buy_limit':
    case 'sell_limit': return fillPrice === order.price;
  }
}

function validateSessionOrderEvents(s: BacktestSession, positionSpans: PositionSpan[]): boolean {
  const events = s.orderEvents;
  if (!Array.isArray(events)) return false;
  const { tickSize } = getFuturesInstrument(s.series.root);
  const created = new Map<string, PendingOrderEvent & { kind: 'created' }>();
  const terminalUtcMs = new Map<string, number>();
  for (const event of events) {
    if (!validatePendingOrderEvent(event)) return false;
    if (event.kind === 'created') {
      // A canonical order price is always tick-aligned; no legal command can
      // mint an off-tick one, so stored bytes claiming otherwise are corrupt.
      if (!isTickAligned(event.price, tickSize) || created.has(event.orderId)) return false;
      created.set(event.orderId, event);
    } else terminalUtcMs.set(event.orderId, event.eventUtcMs);
  }
  if (!validatePendingOrderEvents(events).ok) return false;
  // v1 allows at most one working order. The working set only changes at event
  // instants, so checking each distinct instant covers every reachable cursor.
  for (const instant of new Set(events.map((event) => event.eventUtcMs))) {
    if (workingPendingOrdersAt(events, instant).length > 1) return false;
  }
  const actionsById = new Map(s.actions.map((action) => [action.actionId, action]));
  const filledActionByOrder = new Map<string, string>();
  for (const event of events) {
    if (event.kind !== 'filled') continue;
    const order = created.get(event.orderId);
    const action = actionsById.get(event.actionId);
    if (order === undefined || action === undefined) return false;
    if (action.kind !== 'entry' || action.fill.basis !== PENDING_ORDER_FILL_BASIS) return false;
    if (action.fill.orderId !== event.orderId || event.eventUtcMs !== action.fill.decisionUtcMs) return false;
    if (action.quantity !== order.quantity) return false;
    if (action.side !== (pendingOrderSide(order.type) === 'buy' ? 'long' : 'short')) return false;
    // Creation-bar exclusion, permanently: a fill can never come from a bar that
    // had already closed when the order was placed.
    if (action.fill.sourceBarCloseUtcMs <= order.eventUtcMs) return false;
    if (!isPendingFillPriceProvable(order, action.fill.price)) return false;
    filledActionByOrder.set(event.orderId, event.actionId);
  }
  // No orphan half: every pending Entry is claimed by exactly one FILLED event.
  for (const action of s.actions) {
    if (action.kind !== 'entry' || action.fill.basis !== PENDING_ORDER_FILL_BASIS) continue;
    if (filledActionByOrder.get(action.fill.orderId) !== action.actionId) return false;
  }
  const workingSpans: Span[] = [...created.values()].map((order) => ({
    fromUtcMs: order.eventUtcMs, toUtcMs: terminalUtcMs.get(order.orderId) ?? Infinity,
  }));
  // A completed session must not freeze an unresolved order.
  if (s.status === 'completed' && workingSpans.some((span) => span.toUtcMs === Infinity)) return false;
  // Pending entries are Flat-only, so no cursor may show a position and a
  // working entry order at once.
  return !workingSpans.some((order) => positionSpans.some((position) => spansOverlap(order, position)));
}

/**
 * The FROZEN released v1 byte language. It is intentionally NOT expressed in
 * terms of the canonical validator: a stored v1 record must prove itself valid
 * as v1 — exact v1 key set, v1 session version, Market fills only — before any
 * upgrade, so malformed legacy bytes can never be normalized into apparent
 * validity.
 */
export function validateLegacyBacktestSessionV1(value: unknown): value is StoredBacktestSessionV1 {
  if (!value || typeof value !== 'object') return false;
  const s = value as StoredBacktestSessionV1;
  if (!hasExactKeys(value, V1_SESSION_KEYS) || s.schemaVersion !== BACKTEST_SESSION_SCHEMA_VERSION_V1
    || !validateSessionCommonFields(s)) return false;
  return scanSessionActions(s, false, false) !== null;
}

/**
 * The FROZEN B2e-b1 v2 byte language: exact v2 keys, v2 session version, order
 * events, pending fills allowed — and NO frontier field. Stated in its own terms
 * for exactly the same reason as v1.
 */
export function validateLegacyBacktestSessionV2(value: unknown): value is StoredBacktestSessionV2 {
  if (!value || typeof value !== 'object') return false;
  const s = value as StoredBacktestSessionV2;
  if (!hasExactKeys(value, V2_SESSION_KEYS) || s.schemaVersion !== BACKTEST_SESSION_SCHEMA_VERSION_V2
    || !validateSessionCommonFields(s) || !Array.isArray(s.orderEvents)) return false;
  const positionSpans = scanSessionActions(s, true, false);
  return positionSpans !== null && validateSessionOrderEvents(s as unknown as BacktestSession, positionSpans);
}

/** Frozen B2e-c4 v3 bytes: pending language plus its original frontier name. */
export function validateLegacyBacktestSessionV3(value: unknown): value is StoredBacktestSessionV3 {
  if (!value || typeof value !== 'object') return false;
  const s = value as StoredBacktestSessionV3;
  if (!hasExactKeys(value, V3_SESSION_KEYS) || s.schemaVersion !== BACKTEST_SESSION_SCHEMA_VERSION_V3
    || !validateSessionCommonFields(s) || !Array.isArray(s.orderEvents)
    || !isUtcMs(s.pendingOrderFrontierUtcMs)) return false;
  const positionSpans = scanSessionActions(s as unknown as BacktestSession, true, false);
  return positionSpans !== null
    && validateSessionOrderEvents(s as unknown as BacktestSession, positionSpans);
}

/** Frozen B2e-f1/f2 v4 bytes: same fields and semantics as canonical v5. */
export function validateLegacyBacktestSessionV4(value: unknown): value is StoredBacktestSessionV4 {
  if (!value || typeof value !== 'object') return false;
  const s = value as StoredBacktestSessionV4;
  if (!hasExactKeys(value, SESSION_KEYS) || s.schemaVersion !== BACKTEST_SESSION_SCHEMA_VERSION_V4
    || !validateSessionCommonFields(s) || !Array.isArray(s.orderEvents)
    || !Array.isArray(s.protectionEvents)
    || !isUtcMs(s.conditionalOrderFrontierUtcMs)) return false;
  const positionSpans = scanSessionActions(s as unknown as BacktestSession, true, true);
  return positionSpans !== null
    && validateSessionOrderEvents(s as unknown as BacktestSession, positionSpans)
    && validateSessionProtectionEvents(s as unknown as BacktestSession, positionSpans);
}

/**
 * The frontier a legacy record is admitted with.
 *
 * `base` is the furthest instant the stored bytes can PROVE history reached:
 * the session's own start, its last saved cursor, and its canonical execution /
 * order-event high-water. A forward excursion the user later rewound past is
 * unrecoverable from the bytes and is deliberately NOT reconstructed — on resume
 * the runtime returns to the stored cursor and genuinely re-crosses that suffix.
 *
 * A WORKING order floors the result at its CREATED instant, so no post-created
 * interval is ever admitted as certified before c3/c4 actually resolves it. The
 * high-water already folds CREATED, so `base >= createdAtUtcMs` always holds and
 * the floor is exactly that instant.
 *
 * Terminal legacy history is GRANDFATHERED: this is prospective admission
 * authority, never a retrospective claim that a pre-c4 FILLED or CANCELLED
 * lifetime was earliest-trigger correct. Nothing here reads market data.
 */
function bootstrapPendingOrderFrontier(
  session: Pick<BacktestSession, 'actions' | 'orderEvents' | 'startedAtReplayUtcMs' | 'cursorUtcMs'>,
): number {
  const highWater = canonicalHighWaterMarkUtcMs(session) ?? 0;
  const base = Math.max(session.startedAtReplayUtcMs, session.cursorUtcMs, highWater);
  const working = workingPendingOrdersAt(session.orderEvents ?? [], FULL_HISTORY_CURSOR_UTC_MS);
  return working.length === 0 ? base : Math.min(base, working[0].createdAtUtcMs);
}

/**
 * Structural upgrade of an already-validated v1 record. Representation only: no
 * action is touched, no order id is fabricated, and no price is renormalized, so
 * every derived trade result is bit-identical afterwards.
 */
export function upgradeLegacyBacktestSession(session: StoredBacktestSessionV1): BacktestSession {
  const upgraded = { ...session, schemaVersion: BACKTEST_SESSION_SCHEMA_VERSION, orderEvents: [] };
  return {
    ...upgraded, protectionEvents: [],
    conditionalOrderFrontierUtcMs: bootstrapPendingOrderFrontier(upgraded),
  };
}

/** The same representation-only upgrade for a validated v2 record. */
export function upgradeLegacyBacktestSessionV2(session: StoredBacktestSessionV2): BacktestSession {
  return {
    ...session, schemaVersion: BACKTEST_SESSION_SCHEMA_VERSION, protectionEvents: [],
    conditionalOrderFrontierUtcMs: bootstrapPendingOrderFrontier(session),
  };
}

/** v3's durable frontier is renamed exactly; no bootstrap or reinterpretation. */
export function upgradeLegacyBacktestSessionV3(session: StoredBacktestSessionV3): BacktestSession {
  const { pendingOrderFrontierUtcMs, ...rest } = session;
  return {
    ...rest, schemaVersion: BACKTEST_SESSION_SCHEMA_VERSION, protectionEvents: [],
    conditionalOrderFrontierUtcMs: pendingOrderFrontierUtcMs,
  };
}

/** v4 to v5 is a version-only capability cutover; every durable field survives. */
export function upgradeLegacyBacktestSessionV4(session: StoredBacktestSessionV4): BacktestSession {
  return { ...session, schemaVersion: BACKTEST_SESSION_SCHEMA_VERSION };
}

export function validateBacktestSession(value: unknown): value is BacktestSession {
  if (!value || typeof value !== 'object') return false;
  const s = value as BacktestSession;
  if (!hasExactKeys(value, SESSION_KEYS) || s.schemaVersion !== BACKTEST_SESSION_SCHEMA_VERSION
    || !validateSessionCommonFields(s) || !Array.isArray(s.orderEvents)
    // The frontier is a required scalar and is deliberately UNCONSTRAINED
    // against the cursor and against any order's CREATED instant: `cursor < F`
    // is expected after a rewind or a failed publication, and a working order
    // proven no-trigger through F legitimately has `createdAtUtcMs < F`.
    || !Array.isArray(s.protectionEvents)
    || !isUtcMs(s.conditionalOrderFrontierUtcMs)) return false;
  const positionSpans = scanSessionActions(s, true, true);
  return positionSpans !== null && validateSessionOrderEvents(s, positionSpans)
    && validateSessionProtectionEvents(s, positionSpans);
}

export function createBacktestSession(input: {
  sessionId: string; series: BacktestSessionSeries; progress: SessionProgress; createdAt: string;
}): BacktestSession {
  const session: BacktestSession = {
    schemaVersion: BACKTEST_SESSION_SCHEMA_VERSION, sessionId: input.sessionId, series: { ...input.series }, status: 'active',
    createdAt: input.createdAt, updatedAt: input.createdAt, startedAtReplayUtcMs: input.progress.cursorUtcMs,
    ...input.progress, revision: 1, actions: [], orderEvents: [], protectionEvents: [],
    // A fresh session has crossed nothing, so its creation cursor IS its
    // frontier. No separate write and no revision of its own.
    conditionalOrderFrontierUtcMs: input.progress.cursorUtcMs,
  };
  if (!validateBacktestSession(session)) throw new Error('invalid_session');
  return session;
}

export function appendBacktestAction(session: BacktestSession, action: BacktestAction, progress: SessionProgress, updatedAt: string): BacktestSession {
  if (session.status === 'completed') throw new Error('completed');
  if (!validateBacktestSession(session) || !isExactProgress(progress) || !isIsoUtc(updatedAt)
    || !validateBacktestAction(action, session.series.root) || action.sessionId !== session.sessionId
    || action.sequence !== session.actions.length + 1) throw new Error('invalid_action');
  if (projectBacktestSession(session, progress.cursorUtcMs).rewound) throw new Error('rewound');
  if (action.fill.decisionUtcMs !== progress.cursorUtcMs) throw new Error('invalid_action');
  // Defence in depth over the same combined authority the projection uses; no
  // second temporal algorithm exists.
  const existingHighWater = canonicalHighWaterMarkUtcMs(session);
  if (existingHighWater !== null && action.fill.decisionUtcMs < existingHighWater) throw new Error('rewound');
  // A working pending order owns the next Entry. This covers the initial Market
  // Entry and the same-side Scale In alike: both carry the 'entry' discriminant.
  if (action.kind === 'entry' && workingPendingOrders(session).length > 0) throw new Error('invalid_transition');
  // Canonical B2c transition state comes from the aggregate projection, never
  // from the legacy `openPosition` compatibility view.
  const current = projectBacktestSession(session, FULL_HISTORY_CURSOR_UTC_MS).openAggregate;
  const workingProtection = current === null ? [] : workingProtectiveOrders(session.protectionEvents)
    .filter((order) => order.tradeId === current.tradeId);
  if (action.kind === 'entry') {
    if (current === null) {
      if (session.actions.some((existing) => existing.tradeId === action.tradeId)) throw new Error('invalid_transition');
    } else if (workingProtection.length > 0) {
      throw new Error('protection_working');
    } else if (action.tradeId !== current.tradeId || action.side !== current.side
      || action.initialStopPrice !== current.initialStopPrice) throw new Error('invalid_transition');
  } else {
    if (current !== null && workingProtection.length > 0) throw new Error('protective_certification_required');
    if (current === null || action.tradeId !== current.tradeId
      || action.quantity > current.remainingQuantity) throw new Error('invalid_transition');
  }
  const next = { ...session, ...progress, updatedAt, revision: session.revision + 1, actions: [...session.actions, action] };
  if (!validateBacktestSession(next)) throw new Error('invalid_session');
  return next;
}

/** Reconstructs the ordinary Entry bytes for exact compound-command recovery. */
export function buildMarketEntryWithProtectionAction(
  sessionId: string, sequence: number, command: MarketEntryWithProtection,
): BacktestEntryAction {
  return {
    actionVersion: BACKTEST_ACTION_VERSION,
    actionId: command.actionId,
    tradeId: command.tradeId,
    sessionId,
    sequence,
    kind: 'entry',
    side: command.side,
    quantity: command.quantity,
    initialStopPrice: command.initialStopPrice,
    fill: { ...command.fill },
    clientCreatedAt: command.clientCreatedAt,
  };
}

/** Exact tick-index derivation shared by the transform and repository recovery. */
export function deriveMarketEntryProtectionPrices(
  root: 'NQ' | 'ES', side: 'long' | 'short', fillPrice: number,
  stopLossTicks: number, takeProfitTicks: number,
): { stopLossPrice: number; takeProfitPrice: number } {
  const { tickSize } = getFuturesInstrument(root);
  const fillTicks = fillPrice / tickSize;
  if (!Number.isSafeInteger(fillTicks)
    || !Number.isSafeInteger(stopLossTicks) || stopLossTicks < 1
    || !Number.isSafeInteger(takeProfitTicks) || takeProfitTicks < 1) throw new Error('invalid_action');
  const stopLossIndex = side === 'long' ? fillTicks - stopLossTicks : fillTicks + stopLossTicks;
  const takeProfitIndex = side === 'long' ? fillTicks + takeProfitTicks : fillTicks - takeProfitTicks;
  if (!Number.isSafeInteger(stopLossIndex) || !Number.isSafeInteger(takeProfitIndex)) throw new Error('invalid_action');
  const stopLossPrice = stopLossIndex * tickSize;
  const takeProfitPrice = takeProfitIndex * tickSize;
  if (!Number.isFinite(stopLossPrice) || stopLossPrice <= 0 || !isTickAligned(stopLossPrice, tickSize)
    || !Number.isFinite(takeProfitPrice) || takeProfitPrice <= 0 || !isTickAligned(takeProfitPrice, tickSize)) {
    throw new Error('invalid_action');
  }
  return { stopLossPrice, takeProfitPrice };
}

/**
 * Applies Flat Market Entry + mandatory Stop Loss + mandatory Take Profit as one
 * complete state transition. No intermediate session is constructed or validly
 * observable by a repository.
 */
export function appendMarketEntryWithProtection(
  session: BacktestSession, command: MarketEntryWithProtection, updatedAt: string,
): BacktestSession {
  if (session.status !== 'active' || !validateBacktestSession(session)) throw new Error('invalid_session');
  const decisionUtcMs = command.fill?.decisionUtcMs;
  if (!isUuid(command.actionId) || !isUuid(command.tradeId)
    || !isUuid(command.stopLossProtectiveOrderId) || !isUuid(command.takeProfitProtectiveOrderId)
    || command.stopLossProtectiveOrderId === command.takeProfitProtectiveOrderId
    || (command.side !== 'long' && command.side !== 'short')
    || !Number.isSafeInteger(command.quantity) || command.quantity < 1
    || !validateExecutionFill(command.fill) || command.fill.basis !== BACKTEST_FILL_BASIS
    || !isIsoUtc(command.clientCreatedAt) || !isIsoUtc(updatedAt)
    || !TIMEFRAMES.includes(command.displayTimeframe)
    || !(REPLAY_SPEEDS as readonly number[]).includes(command.speed)) throw new Error('invalid_action');
  if (!validateInitialStop(session.series.root, command.side, command.fill.price, command.initialStopPrice)) {
    throw new Error('invalid_action');
  }
  if (projectBacktestSession(session, FULL_HISTORY_CURSOR_UTC_MS).openAggregate !== null) {
    throw new Error('position_open');
  }
  if (workingPendingOrders(session).length > 0) throw new Error('invalid_transition');
  if (decisionUtcMs < session.conditionalOrderFrontierUtcMs) throw new Error('behind_frontier');
  const existingHighWater = canonicalHighWaterMarkUtcMs(session);
  if (existingHighWater !== null && decisionUtcMs < existingHighWater) throw new Error('rewound');
  if (session.actions.some((action) => action.actionId === command.actionId
    || action.tradeId === command.tradeId)) throw new Error('invalid_transition');
  if (session.protectionEvents.some((event) => event.protectiveOrderId === command.stopLossProtectiveOrderId
    || event.protectiveOrderId === command.takeProfitProtectiveOrderId)) throw new Error('invalid_protection');

  const { stopLossPrice, takeProfitPrice } = deriveMarketEntryProtectionPrices(
    session.series.root, command.side, command.fill.price, command.stopLossTicks, command.takeProfitTicks,
  );
  const entry = buildMarketEntryWithProtectionAction(session.sessionId, session.actions.length + 1, command);
  if (!validateBacktestAction(entry, session.series.root)) throw new Error('invalid_action');
  const creations: ProtectiveOrderCreatedEvent[] = [
    { kind: 'CREATED', protectiveOrderId: command.stopLossProtectiveOrderId, tradeId: command.tradeId,
      eventUtcMs: decisionUtcMs, type: 'stop_loss', price: stopLossPrice,
      capturedReferencePrice: command.fill.price },
    { kind: 'CREATED', protectiveOrderId: command.takeProfitProtectiveOrderId, tradeId: command.tradeId,
      eventUtcMs: decisionUtcMs, type: 'take_profit', price: takeProfitPrice,
      capturedReferencePrice: command.fill.price },
  ];
  const next: BacktestSession = {
    ...session,
    cursorUtcMs: decisionUtcMs,
    displayTimeframe: command.displayTimeframe,
    speed: command.speed,
    updatedAt,
    revision: session.revision + 1,
    actions: [...session.actions, entry],
    protectionEvents: [...session.protectionEvents, ...creations],
    conditionalOrderFrontierUtcMs: decisionUtcMs,
  };
  if (!validateBacktestSession(next)) throw new Error('invalid_session');
  return next;
}

/** Builds the existing ordinary/manual Market Exit artifact. */
export function buildCertifiedManualExitAction(
  sessionId: string, command: CertifiedManualExit, sequence: number,
): BacktestExitAction {
  return {
    actionVersion: BACKTEST_ACTION_VERSION,
    actionId: command.actionId,
    tradeId: command.expectedTradeId,
    sessionId,
    sequence,
    kind: 'exit',
    quantity: command.exitQuantity,
    fill: { ...command.fill },
    clientCreatedAt: command.clientCreatedAt,
  };
}

/** Applies one certified partial/full manual Exit as one durable mutation. */
export function appendCertifiedManualExit(
  session: BacktestSession, command: CertifiedManualExit, updatedAt: string,
): BacktestSession {
  if (session.status !== 'active' || !validateBacktestSession(session)) throw new Error('invalid_session');
  if (!isUuid(command.actionId) || !isUuid(command.expectedTradeId)
    || (command.expectedSide !== 'long' && command.expectedSide !== 'short')
    || !Number.isSafeInteger(command.expectedRemainingQuantity) || command.expectedRemainingQuantity < 1
    || !Number.isSafeInteger(command.exitQuantity) || command.exitQuantity < 1
    || !isUtcMs(command.decisionUtcMs) || command.fill.decisionUtcMs !== command.decisionUtcMs
    || !validateExecutionFill(command.fill) || command.fill.basis !== BACKTEST_FILL_BASIS
    || !isIsoUtc(command.clientCreatedAt) || !isIsoUtc(updatedAt)
    || !TIMEFRAMES.includes(command.displayTimeframe)
    || !(REPLAY_SPEEDS as readonly number[]).includes(command.speed)
    || !Number.isSafeInteger(command.expectedProtectionEventCount) || command.expectedProtectionEventCount < 0
    || !Array.isArray(command.expectedWorkingProtectiveOrderIds)
    || command.expectedWorkingProtectiveOrderIds.some((id) => !isUuid(id))) throw new Error('invalid_action');
  const open = projectBacktestSession(session, FULL_HISTORY_CURSOR_UTC_MS).openAggregate;
  if (open === null || open.tradeId !== command.expectedTradeId || open.side !== command.expectedSide
    || open.remainingQuantity !== command.expectedRemainingQuantity
    || command.exitQuantity > open.remainingQuantity) throw new Error('invalid_protection');
  const working = workingProtectiveOrders(session.protectionEvents)
    .filter((order) => order.tradeId === open.tradeId);
  const workingIds = working.map((order) => order.protectiveOrderId);
  if (session.protectionEvents.length !== command.expectedProtectionEventCount
    || workingIds.length === 0
    || workingIds.length !== command.expectedWorkingProtectiveOrderIds.length
    || workingIds.some((id, index) => id !== command.expectedWorkingProtectiveOrderIds[index])) {
    throw new Error('invalid_protection');
  }
  const exit = buildCertifiedManualExitAction(session.sessionId, command, session.actions.length + 1);
  if (!validateBacktestAction(exit, session.series.root)) throw new Error('invalid_action');
  const full = command.exitQuantity === open.remainingQuantity;
  const cancellations: ProtectiveOrderCancelledEvent[] = full ? working.map((order) => ({
    kind: 'CANCELLED', protectiveOrderId: order.protectiveOrderId, eventUtcMs: command.decisionUtcMs,
  })) : [];
  const next: BacktestSession = {
    ...session,
    cursorUtcMs: command.decisionUtcMs,
    displayTimeframe: command.displayTimeframe,
    speed: command.speed,
    updatedAt,
    revision: session.revision + 1,
    actions: [...session.actions, exit],
    protectionEvents: [...session.protectionEvents, ...cancellations],
    conditionalOrderFrontierUtcMs: Math.max(session.conditionalOrderFrontierUtcMs, command.decisionUtcMs),
  };
  if (!validateBacktestSession(next)) throw new Error('invalid_session');
  return next;
}

/**
 * Appends one immutable protective CREATED event against the durable open
 * episode. The caller supplies no side or quantity; side is derived from the
 * canonical position and protection always covers the whole remaining trade.
 */
export function appendProtectiveOrderCreated(
  session: BacktestSession, creation: ProtectiveOrderCreation,
  progress: SessionProgress, updatedAt: string,
): BacktestSession {
  if (session.status === 'completed') throw new Error('completed');
  if (!validateBacktestSession(session)) throw new Error('invalid_session');
  if (!isExactProgress(progress) || !isIsoUtc(updatedAt)) throw new Error('invalid_protection');
  const { tickSize } = getFuturesInstrument(session.series.root);
  if (!isUuid(creation.protectiveOrderId) || !isUuid(creation.tradeId)
    || !(PROTECTIVE_ORDER_TYPES as readonly string[]).includes(creation.type)
    || !Number.isFinite(creation.price) || creation.price <= 0
    || !isTickAligned(creation.price, tickSize)
    || !Number.isFinite(creation.capturedReferencePrice)
    || creation.capturedReferencePrice <= 0) throw new Error('invalid_protection');
  if (session.protectionEvents.some((event) => event.protectiveOrderId === creation.protectiveOrderId)) {
    throw new Error('invalid_protection');
  }
  if (projectBacktestSession(session, progress.cursorUtcMs).rewound) throw new Error('rewound');
  const open = projectBacktestSession(session, FULL_HISTORY_CURSOR_UTC_MS).openAggregate;
  if (open === null || open.tradeId !== creation.tradeId) throw new Error('invalid_protection');
  const truthful = open.side === 'long'
    ? creation.type === 'stop_loss'
      ? creation.price < creation.capturedReferencePrice
      : creation.price > creation.capturedReferencePrice
    : creation.type === 'stop_loss'
      ? creation.price > creation.capturedReferencePrice
      : creation.price < creation.capturedReferencePrice;
  if (!truthful) throw new Error('invalid_protection');

  const working = workingProtectiveOrders(session.protectionEvents);
  if (working.some((order) => order.type === creation.type)) throw new Error('invalid_protection');
  const sibling = working.find((order) => order.tradeId === creation.tradeId);
  if (sibling !== undefined) {
    const stopPrice = creation.type === 'stop_loss' ? creation.price : sibling.price;
    const takePrice = creation.type === 'take_profit' ? creation.price : sibling.price;
    if (!protectiveSiblingPricesOrdered(open.side, stopPrice, takePrice)) throw new Error('invalid_protection');
  }
  if (progress.cursorUtcMs < session.conditionalOrderFrontierUtcMs) throw new Error('behind_frontier');
  if (progress.cursorUtcMs > session.conditionalOrderFrontierUtcMs && working.length > 0) {
    throw new Error('frontier_unresolved');
  }

  const created: ProtectiveOrderCreatedEvent = {
    kind: 'CREATED', protectiveOrderId: creation.protectiveOrderId, tradeId: creation.tradeId,
    eventUtcMs: progress.cursorUtcMs, type: creation.type, price: creation.price,
    capturedReferencePrice: creation.capturedReferencePrice,
  };
  const next: BacktestSession = {
    ...session, ...progress, updatedAt, revision: session.revision + 1,
    protectionEvents: [...session.protectionEvents, created],
    conditionalOrderFrontierUtcMs: working.length === 0
      ? Math.max(session.conditionalOrderFrontierUtcMs, progress.cursorUtcMs)
      : session.conditionalOrderFrontierUtcMs,
  };
  if (!validateBacktestSession(next)) throw new Error('invalid_session');
  return next;
}

/** Appends one exact protective CANCELLED event without moving the frontier. */
export function appendProtectiveOrderCancelled(
  session: BacktestSession, cancellation: ProtectiveOrderCancellation,
  progress: SessionProgress, updatedAt: string,
): BacktestSession {
  if (session.status === 'completed') throw new Error('completed');
  if (!validateBacktestSession(session)) throw new Error('invalid_session');
  if (!isExactProgress(progress) || !isIsoUtc(updatedAt)
    || !isUuid(cancellation.protectiveOrderId) || !isUuid(cancellation.tradeId)) {
    throw new Error('invalid_protection');
  }
  const created = session.protectionEvents.find(
    (event): event is ProtectiveOrderCreatedEvent => event.kind === 'CREATED'
      && event.protectiveOrderId === cancellation.protectiveOrderId,
  );
  if (created === undefined || created.tradeId !== cancellation.tradeId
    || progress.cursorUtcMs < created.eventUtcMs) throw new Error('invalid_protection');
  if (projectBacktestSession(session, progress.cursorUtcMs).rewound) throw new Error('rewound');
  if (!workingProtectiveOrders(session.protectionEvents)
    .some((order) => order.protectiveOrderId === cancellation.protectiveOrderId)) {
    throw new Error('invalid_protection');
  }
  const open = projectBacktestSession(session, FULL_HISTORY_CURSOR_UTC_MS).openAggregate;
  if (open === null || open.tradeId !== cancellation.tradeId) throw new Error('invalid_protection');
  if (progress.cursorUtcMs > session.conditionalOrderFrontierUtcMs) throw new Error('frontier_unresolved');
  const next: BacktestSession = {
    ...session, ...progress, updatedAt, revision: session.revision + 1,
    protectionEvents: [...session.protectionEvents, {
      kind: 'CANCELLED', protectiveOrderId: cancellation.protectiveOrderId,
      eventUtcMs: progress.cursorUtcMs,
    }],
  };
  if (!validateBacktestSession(next)) throw new Error('invalid_session');
  return next;
}

/**
 * Atomically replaces one exact working protective identity at the certified
 * frontier. Type and trade identity come exclusively from P1's durable CREATED
 * event; the sibling and position are revalidated from full durable history.
 */
export function appendProtectiveOrderReplaced(
  session: BacktestSession, replacement: ProtectiveOrderReplacement,
  progress: SessionProgress, updatedAt: string,
): BacktestSession {
  if (session.status === 'completed') throw new Error('completed');
  if (!validateBacktestSession(session)) throw new Error('invalid_session');
  if (!isExactProgress(progress) || !isIsoUtc(updatedAt)
    || !isUuid(replacement.protectiveOrderId) || !isUuid(replacement.newProtectiveOrderId)
    || replacement.protectiveOrderId === replacement.newProtectiveOrderId) {
    throw new Error('invalid_protection');
  }
  if (session.protectionEvents.some(
    (event) => event.protectiveOrderId === replacement.newProtectiveOrderId,
  )) throw new Error('invalid_protection');
  const created = session.protectionEvents.find(
    (event): event is ProtectiveOrderCreatedEvent => event.kind === 'CREATED'
      && event.protectiveOrderId === replacement.protectiveOrderId,
  );
  if (created === undefined || progress.cursorUtcMs < created.eventUtcMs) throw new Error('invalid_protection');
  const { tickSize } = getFuturesInstrument(session.series.root);
  if (!Number.isFinite(replacement.price) || replacement.price <= 0
    || !isTickAligned(replacement.price, tickSize)
    || replacement.price === created.price
    || !Number.isFinite(replacement.capturedReferencePrice)
    || replacement.capturedReferencePrice <= 0) throw new Error('invalid_protection');
  if (projectBacktestSession(session, progress.cursorUtcMs).rewound) throw new Error('rewound');
  const working = workingProtectiveOrders(session.protectionEvents);
  const target = working.find((order) => order.protectiveOrderId === replacement.protectiveOrderId);
  if (target === undefined || target.tradeId !== created.tradeId || target.type !== created.type) {
    throw new Error('invalid_protection');
  }
  const open = projectBacktestSession(session, FULL_HISTORY_CURSOR_UTC_MS).openAggregate;
  if (open === null || open.tradeId !== created.tradeId) throw new Error('invalid_protection');
  const truthful = open.side === 'long'
    ? created.type === 'stop_loss'
      ? replacement.price < replacement.capturedReferencePrice
      : replacement.price > replacement.capturedReferencePrice
    : created.type === 'stop_loss'
      ? replacement.price > replacement.capturedReferencePrice
      : replacement.price < replacement.capturedReferencePrice;
  if (!truthful) throw new Error('invalid_protection');
  const sameType = working.filter((order) => order.type === created.type);
  if (sameType.length !== 1 || sameType[0].protectiveOrderId !== created.protectiveOrderId) {
    throw new Error('invalid_protection');
  }
  const siblings = working.filter((order) => order.tradeId === created.tradeId
    && order.protectiveOrderId !== created.protectiveOrderId);
  if (siblings.length > 1 || (siblings[0] !== undefined && siblings[0].type === created.type)) {
    throw new Error('invalid_protection');
  }
  const sibling = siblings[0];
  if (sibling !== undefined) {
    const stopPrice = created.type === 'stop_loss' ? replacement.price : sibling.price;
    const takePrice = created.type === 'take_profit' ? replacement.price : sibling.price;
    if (!protectiveSiblingPricesOrdered(open.side, stopPrice, takePrice)) throw new Error('invalid_protection');
  }
  if (progress.cursorUtcMs < session.conditionalOrderFrontierUtcMs) throw new Error('behind_frontier');
  if (progress.cursorUtcMs > session.conditionalOrderFrontierUtcMs) throw new Error('frontier_unresolved');
  const cancelled: ProtectiveOrderCancelledEvent = {
    kind: 'CANCELLED', protectiveOrderId: created.protectiveOrderId, eventUtcMs: progress.cursorUtcMs,
  };
  const recreated: ProtectiveOrderCreatedEvent = {
    kind: 'CREATED', protectiveOrderId: replacement.newProtectiveOrderId,
    tradeId: created.tradeId, eventUtcMs: progress.cursorUtcMs, type: created.type,
    price: replacement.price, capturedReferencePrice: replacement.capturedReferencePrice,
  };
  const next: BacktestSession = {
    ...session, ...progress, updatedAt, revision: session.revision + 1,
    protectionEvents: [...session.protectionEvents, cancelled, recreated],
  };
  if (!validateBacktestSession(next)) throw new Error('invalid_session');
  return next;
}

/**
 * Places one pending entry order.
 *
 * The CREATED instant is the Replay cursor being persisted with the command:
 * a pending order is never stamped with a wall clock and never carries a second
 * timestamp of its own. Series identity and side are not inputs — the session
 * owns the first and the order type the second. The captured canonical close is
 * command-only admission evidence and never becomes durable event state.
 *
 * The order price is validated, never rounded or snapped: a malformed canonical
 * price is a rejected command, not something to repair.
 */
export function appendPendingOrderCreated(
  session: BacktestSession, order: PendingOrderPlacement, progress: SessionProgress, updatedAt: string,
): BacktestSession {
  if (session.status === 'completed') throw new Error('completed');
  if (!validateBacktestSession(session)) throw new Error('invalid_session');
  if (!isExactProgress(progress) || !isIsoUtc(updatedAt)) throw new Error('invalid_order');
  const { tickSize } = getFuturesInstrument(session.series.root);
  if (!isUuid(order.orderId) || !(PENDING_ORDER_TYPES as readonly string[]).includes(order.type)
    || !Number.isFinite(order.price) || order.price <= 0 || !isTickAligned(order.price, tickSize)
    || !Number.isSafeInteger(order.quantity) || order.quantity < 1
    || (order.capturedReferencePrice !== undefined && !isPendingOrderPriceSemanticallyValid(
      order.type, order.price, order.capturedReferencePrice))) throw new Error('invalid_order');
  if (session.orderEvents.some((event) => event.orderId === order.orderId)) throw new Error('invalid_order');
  // The released canonical-history guard keeps precedence: a cursor behind the
  // execution/order high-water is 'rewound' exactly as it always was.
  if (projectBacktestSession(session, progress.cursorUtcMs).rewound) throw new Error('rewound');
  // The B2e-c4 ADMISSION boundary, which covers what 'rewound' cannot: canonical
  // closes may have been certified WITHOUT this order over an interval that
  // wrote no history at all, so the high-water is silent about them. Creating
  // behind the frontier would inject a trigger opportunity into that certified
  // interval. Equality is legal — an order created exactly AT the frontier has
  // no eligible close at or before its own creation instant, which B2e-a's
  // temporal guard excludes.
  if (progress.cursorUtcMs < session.conditionalOrderFrontierUtcMs) throw new Error('behind_frontier');
  if (projectBacktestSession(session, FULL_HISTORY_CURSOR_UTC_MS).openAggregate !== null) throw new Error('position_open');
  if (workingPendingOrders(session).length > 0) throw new Error('invalid_order');
  const created: PendingOrderCreatedEvent = {
    kind: 'created', orderId: order.orderId, eventUtcMs: progress.cursorUtcMs,
    type: order.type, price: order.price, quantity: order.quantity,
  };
  const next: BacktestSession = {
    ...session, ...progress, updatedAt, revision: session.revision + 1,
    orderEvents: [...session.orderEvents, created],
  };
  if (!validateBacktestSession(next)) throw new Error('invalid_session');
  return next;
}

/**
 * Cancels one working pending order by appending a CANCELLED event. The CREATED
 * event is never edited and nothing is deleted, so cancelling at the creation
 * cursor is legal and simply makes the order terminal at that same instant.
 */
export function appendPendingOrderCancelled(
  session: BacktestSession, orderId: string, progress: SessionProgress, updatedAt: string,
): BacktestSession {
  if (session.status === 'completed') throw new Error('completed');
  if (!validateBacktestSession(session)) throw new Error('invalid_session');
  if (!isExactProgress(progress) || !isIsoUtc(updatedAt) || !isUuid(orderId)) throw new Error('invalid_order');
  const created = session.orderEvents.find((event) => event.kind === 'created' && event.orderId === orderId);
  if (created === undefined) throw new Error('invalid_order');
  if (projectBacktestSession(session, progress.cursorUtcMs).rewound) throw new Error('rewound');
  if (!workingPendingOrders(session).some((working) => working.orderId === orderId)) throw new Error('invalid_order');
  if (progress.cursorUtcMs < created.eventUtcMs) throw new Error('invalid_order');
  // Cancelling BEYOND the certified frontier would terminalize a lifetime whose
  // canonical trigger opportunities in `(F, K]` were never resolved — and a
  // CANCELLED event is final, so a trigger hidden that way could never surface
  // again. The caller must certify through K first; this is not a malformed
  // order, so 'invalid_order' would be untruthful.
  if (progress.cursorUtcMs > session.conditionalOrderFrontierUtcMs) throw new Error('frontier_unresolved');
  const next: BacktestSession = {
    ...session, ...progress, updatedAt, revision: session.revision + 1,
    orderEvents: [...session.orderEvents, { kind: 'cancelled', orderId, eventUtcMs: progress.cursorUtcMs }],
  };
  if (!validateBacktestSession(next)) throw new Error('invalid_session');
  return next;
}

/**
 * B2e-e — REPLACES one working pending order's PRICE, atomically.
 *
 * ── WHY THIS IS ONE TRANSFORM AND NOT TWO APPENDS ──────────────
 * A price edit is ONE semantic operation, so it produces ONE complete next
 * session that already holds both halves — CANCELLED O1 and CREATED O2 at the
 * same instant. Composing it from `appendPendingOrderCancelled` followed by
 * `appendPendingOrderCreated` would burn TWO revisions, emit an intermediate
 * state in which the session momentarily holds no working order at all, and let
 * a crash between the two leave the order silently gone. Nothing here calls
 * either of those commands, and no orderless half-state is ever constructed,
 * validated or persisted. The input session is validated first and the next one
 * afterwards, exactly as every released command does.
 *
 * ── WHY THE APPEND ORDER IS PINNED ─────────────────────────────
 * CANCELLED O1 then CREATED O2, always. `validatePendingOrderEvents` would
 * accept the reverse — both events are at the same instant and belong to
 * different orders — but one semantic operation may only have ONE canonical
 * representation, or two byte-different histories would mean the same thing and
 * exact-pair recovery would need to recognize both.
 *
 * ── WHY THE FRONTIER RULE IS EQUALITY ──────────────────────────
 * This transform is simultaneously a cancellation and a placement, so it
 * inherits BOTH released frontier guards: a placement may not be admitted
 * BEHIND the certified frontier (`behind_frontier`), and a cancellation may not
 * terminalize a lifetime BEYOND it (`frontier_unresolved`). Together they leave
 * exactly `E === F`. That is deliberate and is not weakened here: certifying
 * `(F, E]` first — and re-deciding everything afterwards — belongs to the
 * caller, which is the only layer that can read market data.
 *
 * ── WHAT A REPLACEMENT MAY NEVER CHANGE ────────────────────────
 * The type and the quantity are NOT inputs. They are copied from O1's own
 * stored CREATED event, so no caller can re-type or re-size an order under the
 * name of a price edit, and a same-price "replacement" is refused outright
 * rather than burning a revision to say nothing.
 */
export function appendPendingOrderReplaced(
  session: BacktestSession, replacement: PendingOrderReplacement,
  progress: SessionProgress, updatedAt: string,
): BacktestSession {
  if (session.status === 'completed') throw new Error('completed');
  if (!validateBacktestSession(session)) throw new Error('invalid_session');
  if (!isExactProgress(progress) || !isIsoUtc(updatedAt)) throw new Error('invalid_order');
  if (!isUuid(replacement.orderId) || !isUuid(replacement.newOrderId)
    || replacement.orderId === replacement.newOrderId) throw new Error('invalid_order');
  // O2 must be a genuinely NEW identity in THIS session's history; reusing one
  // would collide with an order that already exists, whatever its state.
  if (session.orderEvents.some((event) => event.orderId === replacement.newOrderId)) throw new Error('invalid_order');
  const created = session.orderEvents.find(
    (event): event is PendingOrderCreatedEvent => event.kind === 'created' && event.orderId === replacement.orderId,
  );
  if (created === undefined) throw new Error('invalid_order');
  // Validated, never rounded or snapped — exactly as a placement's price is.
  const { tickSize } = getFuturesInstrument(session.series.root);
  if (!Number.isFinite(replacement.price) || replacement.price <= 0
    || !isTickAligned(replacement.price, tickSize)) throw new Error('invalid_order');
  // Defence in depth over the caller's own no-op gate: a replacement that
  // changes nothing is not a command, and must not burn a revision.
  if (replacement.price === created.price) throw new Error('invalid_order');
  if (replacement.capturedReferencePrice !== undefined && !isPendingOrderPriceSemanticallyValid(
    created.type, replacement.price, replacement.capturedReferencePrice)) throw new Error('invalid_order');
  if (projectBacktestSession(session, progress.cursorUtcMs).rewound) throw new Error('rewound');
  // O1 must be THE durable working order. Terminal and unknown orders alike
  // simply are not working, and no mutable status exists to resurrect one.
  if (!workingPendingOrders(session).some((working) => working.orderId === replacement.orderId)) throw new Error('invalid_order');
  if (progress.cursorUtcMs < created.eventUtcMs) throw new Error('invalid_order');
  if (progress.cursorUtcMs < session.conditionalOrderFrontierUtcMs) throw new Error('behind_frontier');
  if (progress.cursorUtcMs > session.conditionalOrderFrontierUtcMs) throw new Error('frontier_unresolved');
  const cancelled: PendingOrderCancelledEvent = {
    kind: 'cancelled', orderId: replacement.orderId, eventUtcMs: progress.cursorUtcMs,
  };
  const recreated: PendingOrderCreatedEvent = {
    kind: 'created', orderId: replacement.newOrderId, eventUtcMs: progress.cursorUtcMs,
    // TYPE and QUANTITY come from O1's durable terms; only the price differs.
    type: created.type, price: replacement.price, quantity: created.quantity,
  };
  const next: BacktestSession = {
    ...session, ...progress, updatedAt,
    // EXACTLY ONE bump for the whole operation.
    revision: session.revision + 1,
    orderEvents: [...session.orderEvents, cancelled, recreated],
  };
  if (!validateBacktestSession(next)) throw new Error('invalid_session');
  return next;
}

/**
 * The market-data trust boundary for a pending fill.
 *
 * Only the bar's OWN shape is provable here. A canonical bar carries no series
 * identity, so nothing in this module can tell whether it belongs to the
 * session's contract; sourcing the right bar from `session.series` is the
 * caller's responsibility and arrives in B2e-c. No history is read, no bar set
 * is reachable, and nothing looks ahead.
 *
 * Only the fields that can reach a trigger decision or the persisted fill are
 * proven. Volume is not among them — B2e-a never reads it and it is never
 * stored — so it is deliberately not a validity criterion here.
 */
function isCanonicalMinuteBar(value: unknown): value is HistoricalBar {
  if (!value || typeof value !== 'object') return false;
  const bar = value as HistoricalBar;
  return isUtcMs(bar.t)
    && [bar.o, bar.h, bar.l, bar.c].every((price) => Number.isFinite(price) && price > 0)
    && bar.h >= Math.max(bar.o, bar.c) && bar.l <= Math.min(bar.o, bar.c);
}

function pendingOrderTermsOf(created: PendingOrderCreatedEvent): PendingOrderTerms {
  return {
    orderId: created.orderId, type: created.type, price: created.price,
    quantity: created.quantity, createdAtUtcMs: created.eventUtcMs,
  };
}

/**
 * The SINGLE trigger/fill authority over a stored CREATED event and one bar.
 *
 * It contributes no arithmetic: B2e-a's `resolvePendingOrderTrigger` owns the
 * frozen predicate, the fill price and the creation-bar exclusion alike. It
 * exists so the compound transform and the repository's recovery probe reach
 * that one resolver through one mapping of the persisted event to its terms.
 *
 * A bar that is not canonical yields no decision at all — a caller who cannot
 * present a well-formed bar has not proven which fill is being commanded.
 */
export function resolvePendingFillDecision(
  created: PendingOrderCreatedEvent, bar: HistoricalBar,
): PendingOrderTriggerDecision | null {
  return isCanonicalMinuteBar(bar) ? resolvePendingOrderTrigger(pendingOrderTermsOf(created), bar) : null;
}

/**
 * The deterministic Pending Entry produced by one CREATED order and one trigger
 * decision. Side, quantity and every fill field are DERIVED; the caller
 * contributes identity and metadata only, and there is no bypass flag.
 *
 * `sequence` is an explicit parameter and is never derived here. The compound
 * transform passes the next free sequence; the repository's recovery probe
 * passes the STORED duplicate's own sequence, because a later legal action may
 * have advanced `actions.length` since the fill landed while the stored Entry's
 * sequence is fixed — and `canonicalActionEqual` compares sequence.
 *
 * It builds and returns. It mutates nothing, validates no session, appends
 * nothing, persists nothing and touches no revision.
 */
export function buildPendingFillEntryAction(
  created: PendingOrderCreatedEvent,
  command: PendingOrderFill,
  sessionId: string,
  decision: PendingOrderTriggerDecision,
  sequence: number,
): BacktestEntryAction {
  return {
    actionVersion: BACKTEST_ACTION_VERSION,
    actionId: command.actionId,
    tradeId: command.tradeId,
    sessionId,
    sequence,
    kind: 'entry',
    side: pendingOrderSide(created.type) === 'buy' ? 'long' : 'short',
    quantity: created.quantity,
    // A pending Entry never carries a stop: the fill price is unknown when the
    // order is placed, and a gap can trade through the intended stop first.
    initialStopPrice: null,
    fill: {
      decisionUtcMs:       decision.decisionUtcMs,
      sourceBarStartUtcMs: decision.sourceBarStartUtcMs,
      sourceBarCloseUtcMs: decision.sourceBarCloseUtcMs,
      price:               decision.price,
      basis:               PENDING_ORDER_FILL_BASIS,
      orderId:             created.orderId,
    },
    clientCreatedAt: command.clientCreatedAt,
  };
}

/**
 * Fills one working pending order ATOMICALLY.
 *
 * A pending fill is ONE transform producing ONE complete next session that
 * already holds both halves — the FILLED event and the Entry action it points
 * at. It is never composed from two appends, and `appendBacktestAction` is not
 * called: the b2 rule that a working pending order rejects every Entry-kind
 * action stays exactly as released, with no bypass option added to it.
 * The postcondition therefore proves ONE finished pair: as in every released
 * command, the input session is validated first and the next session
 * afterwards, with no third validation of a half-built state in between. No
 * state holding only one half is ever constructed, validated or persisted.
 *
 * The Replay cursor is DERIVED — `progress.cursorUtcMs` is the decision instant
 * — so this command knows nothing of any later navigation target, and
 * `fill.decisionUtcMs === progress.cursorUtcMs` holds by construction.
 *
 * A valid working pending entry order cannot coexist with an open position, so
 * this always opens a NEW trade and can never be a Scale In.
 */
export function appendPendingOrderFill(
  session: BacktestSession, command: PendingOrderFill, updatedAt: string,
): BacktestSession {
  if (session.status === 'completed') throw new Error('completed');
  if (!validateBacktestSession(session)) throw new Error('invalid_session');
  if (!isUuid(command.actionId) || !isUuid(command.tradeId)
    || !isIsoUtc(command.clientCreatedAt)) throw new Error('invalid_action');
  if (!isUuid(command.orderId) || !isIsoUtc(updatedAt) || !isCanonicalMinuteBar(command.bar)
    || !TIMEFRAMES.includes(command.displayTimeframe)
    || !(REPLAY_SPEEDS as readonly number[]).includes(command.speed)) throw new Error('invalid_order');
  // Terminal and unknown orders alike simply are not working; nothing here can
  // resurrect one, because no mutable status exists to rewrite.
  if (!workingPendingOrders(session).some((order) => order.orderId === command.orderId)) throw new Error('invalid_order');
  const created = session.orderEvents.find(
    (event): event is PendingOrderCreatedEvent => event.kind === 'created' && event.orderId === command.orderId,
  );
  if (created === undefined) throw new Error('invalid_order');
  const decision = resolvePendingFillDecision(created, command.bar);
  // Predicate unmet, or a bar that had already closed when the order was placed.
  if (decision === null) throw new Error('pending_trigger_mismatch');
  const progress: SessionProgress = {
    cursorUtcMs: decision.decisionUtcMs,
    displayTimeframe: command.displayTimeframe,
    speed: command.speed,
  };
  // Defence in depth over the same combined authority every other command uses.
  // For a genuinely working order it is redundant by valid-state proof — the
  // high-water mark equals that order's CREATED instant, and B2e-a requires a
  // strictly later bar close — so it is symmetry, not an independent guard.
  const existingHighWater = canonicalHighWaterMarkUtcMs(session);
  if (existingHighWater !== null && decision.decisionUtcMs < existingHighWater) throw new Error('rewound');
  // A pending fill always opens a new trade, so neither identity may be reused.
  if (session.actions.some((action) => action.tradeId === command.tradeId
    || action.actionId === command.actionId)) throw new Error('invalid_transition');
  const entry = buildPendingFillEntryAction(
    created, command, session.sessionId, decision, session.actions.length + 1,
  );
  // Linkage and lifecycle only: the Entry action owns the fill truth, so no
  // price, bar instant, quantity or side is duplicated onto the event.
  const filled: PendingOrderFilledEvent = {
    kind: 'filled', orderId: created.orderId, eventUtcMs: decision.decisionUtcMs, actionId: command.actionId,
  };
  const next: BacktestSession = {
    ...session, ...progress, updatedAt, revision: session.revision + 1,
    actions: [...session.actions, entry],
    orderEvents: [...session.orderEvents, filled],
    // The fill IS the certification of its own trigger instant, folded into the
    // SAME atomic session as the FILLED event and its Entry. No second frontier
    // write exists, so no state carrying only one half is ever emitted.
    conditionalOrderFrontierUtcMs: Math.max(session.conditionalOrderFrontierUtcMs, decision.decisionUtcMs),
  };
  if (!validateBacktestSession(next)) throw new Error('invalid_session');
  return next;
}

export function canonicalProtectiveDecisionEqual(
  left: ProtectiveTriggerDecision, right: ProtectiveTriggerDecision,
): boolean {
  return left.protectiveOrderId === right.protectiveOrderId
    && left.tradeId === right.tradeId
    && left.type === right.type
    && left.triggerPrice === right.triggerPrice
    && left.fillPrice === right.fillPrice
    && left.sourceBarStartUtcMs === right.sourceBarStartUtcMs
    && left.sourceBarCloseUtcMs === right.sourceBarCloseUtcMs
    && left.decisionUtcMs === right.decisionUtcMs;
}

/** Reproduce the scanner decision from durable lifecycle bytes and one bar. */
export function resolveProtectiveTriggerDecision(
  session: Pick<BacktestSession, 'actions' | 'protectionEvents'>,
  bar: HistoricalBar,
): ProtectiveTriggerDecision | null {
  if (!isCanonicalProtectiveBar(bar)) return null;
  const sides = new Map(session.actions
    .filter((action) => action.kind === 'entry')
    .map((action) => [action.tradeId, action.side] as const));
  const terminals = new Map(session.protectionEvents
    .filter((event) => event.kind !== 'CREATED')
    .map((event) => [event.protectiveOrderId, event.eventUtcMs] as const));
  return resolveProtectiveTriggerAtBar(session.protectionEvents
    .filter((event): event is ProtectiveOrderCreatedEvent => event.kind === 'CREATED')
    .map((event) => ({
      protectiveOrderId: event.protectiveOrderId,
      tradeId: event.tradeId,
      type: event.type,
      triggerPrice: event.price,
      side: sides.get(event.tradeId) as 'long' | 'short',
      createdUtcMs: event.eventUtcMs,
      terminalUtcMs: terminals.get(event.protectiveOrderId) ?? null,
    })), bar);
}

/** Deterministic Exit-All artifact used by mutation and exact recovery. */
export function buildProtectiveTriggerExitAction(
  sessionId: string, command: ProtectiveTrigger, decision: ProtectiveTriggerDecision,
  quantity: number, sequence: number,
): BacktestExitAction {
  return {
    actionVersion: BACKTEST_ACTION_VERSION,
    actionId: command.actionId,
    tradeId: command.expectedTradeId,
    sessionId,
    sequence,
    kind: 'exit',
    quantity,
    fill: {
      decisionUtcMs: decision.decisionUtcMs,
      sourceBarStartUtcMs: decision.sourceBarStartUtcMs,
      sourceBarCloseUtcMs: decision.sourceBarCloseUtcMs,
      price: decision.fillPrice,
      basis: PROTECTIVE_ORDER_FILL_BASIS,
      protectiveOrderId: command.protectiveOrderId,
    },
    clientCreatedAt: command.clientCreatedAt,
  };
}

/**
 * Applies one automatic protective decision as one complete next session:
 * Exit-All, FILLED, optional sibling CANCELLED, cursor and frontier at T.
 */
export function appendProtectiveTrigger(
  session: BacktestSession, command: ProtectiveTrigger, updatedAt: string,
): BacktestSession {
  if (session.status === 'completed') throw new Error('invalid_protection');
  if (!validateBacktestSession(session)) throw new Error('invalid_session');
  if (!isUuid(command.protectiveOrderId) || !isUuid(command.expectedTradeId)
    || !isUuid(command.actionId) || !isIsoUtc(command.clientCreatedAt) || !isIsoUtc(updatedAt)
    || (command.expectedSide !== 'long' && command.expectedSide !== 'short')
    || !Number.isSafeInteger(command.expectedRemainingQuantity) || command.expectedRemainingQuantity < 1
    || (command.expectedSiblingProtectiveOrderId !== null
      && !isUuid(command.expectedSiblingProtectiveOrderId))
    || !TIMEFRAMES.includes(command.displayTimeframe)
    || !(REPLAY_SPEEDS as readonly number[]).includes(command.speed)
    || !isCanonicalProtectiveBar(command.bar)) throw new Error('invalid_protection');

  const open = projectBacktestSession(session, FULL_HISTORY_CURSOR_UTC_MS).openAggregate;
  if (open === null || open.tradeId !== command.expectedTradeId
    || open.side !== command.expectedSide
    || open.remainingQuantity !== command.expectedRemainingQuantity) throw new Error('invalid_protection');
  const working = workingProtectiveOrders(session.protectionEvents);
  const trigger = working.find((order) => order.protectiveOrderId === command.protectiveOrderId);
  if (trigger === undefined || trigger.tradeId !== open.tradeId) throw new Error('invalid_protection');
  const siblings = working.filter((order) => order.tradeId === open.tradeId
    && order.protectiveOrderId !== command.protectiveOrderId);
  const sibling = siblings.length === 1 ? siblings[0] : undefined;
  if (siblings.length > 1 || (sibling?.protectiveOrderId ?? null) !== command.expectedSiblingProtectiveOrderId) {
    throw new Error('invalid_protection');
  }
  const reproduced = resolveProtectiveTriggerDecision(session, command.bar);
  if (reproduced === null || !canonicalProtectiveDecisionEqual(reproduced, command.decision)
    || reproduced.protectiveOrderId !== command.protectiveOrderId
    || reproduced.tradeId !== command.expectedTradeId) throw new Error('protective_trigger_mismatch');
  const triggerUtcMs = reproduced.decisionUtcMs;
  if (session.conditionalOrderFrontierUtcMs >= triggerUtcMs) throw new Error('stale_revision');
  const existingHighWater = canonicalHighWaterMarkUtcMs(session);
  if (existingHighWater !== null && triggerUtcMs < existingHighWater) throw new Error('invalid_protection');
  if (session.actions.some((action) => action.actionId === command.actionId)) throw new Error('invalid_protection');

  const exit = buildProtectiveTriggerExitAction(
    session.sessionId, command, reproduced, open.remainingQuantity, session.actions.length + 1,
  );
  const filled: ProtectiveOrderFilledEvent = {
    kind: 'FILLED', protectiveOrderId: command.protectiveOrderId,
    eventUtcMs: triggerUtcMs, actionId: command.actionId,
  };
  const cancelled = sibling === undefined ? [] : [{
    kind: 'CANCELLED' as const, protectiveOrderId: sibling.protectiveOrderId, eventUtcMs: triggerUtcMs,
  }];
  const next: BacktestSession = {
    ...session,
    cursorUtcMs: triggerUtcMs,
    displayTimeframe: command.displayTimeframe,
    speed: command.speed,
    updatedAt,
    revision: session.revision + 1,
    actions: [...session.actions, exit],
    protectionEvents: [...session.protectionEvents, filled, ...cancelled],
    conditionalOrderFrontierUtcMs: triggerUtcMs,
  };
  if (!validateBacktestSession(next)) throw new Error('invalid_session');
  return next;
}

/**
 * Raise the durable certification frontier to `targetUtcMs`.
 *
 * MONOTONIC BY CONSTRUCTION: the result is `max(previous, target)`, so a stale
 * or backward target is a no-op rather than a regression. Nothing else moves —
 * no cursor, no action, no order event, no sequence, and deliberately no
 * `updatedAt`: certification is background progress of the Replay engine, not
 * user-visible content recency, and reordering the session list ten times a
 * playback second would be a lie about which session was last worked on.
 *
 * `revision` DOES advance, because it is the session's compare-and-set token and
 * a concurrent writer must be able to detect that these bytes changed.
 */
export function advanceConditionalOrderFrontier(session: BacktestSession, targetUtcMs: number): BacktestSession {
  if (session.status === 'completed') throw new Error('completed');
  if (!validateBacktestSession(session)) throw new Error('invalid_session');
  if (!isUtcMs(targetUtcMs)) throw new Error('invalid_session');
  const next: BacktestSession = {
    ...session, revision: session.revision + 1,
    conditionalOrderFrontierUtcMs: Math.max(session.conditionalOrderFrontierUtcMs, targetUtcMs),
  };
  if (!validateBacktestSession(next)) throw new Error('invalid_session');
  return next;
}


export function highWaterMark(session: BacktestSession): number | null {
  return projectBacktestSession(session).highWaterMarkUtcMs;
}
