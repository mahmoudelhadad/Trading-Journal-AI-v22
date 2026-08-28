import type { HistoricalRoot } from './marketData.js';
import type { PendingOrderEvent } from './pendingOrder.js';
import type { ProtectiveOrderEvent } from './protectiveOrder.js';
import type { ReplaySpeed, ReplayTimeframe } from './replay.js';

/**
 * The canonical persisted session schema. v5 is the same durable shape as v4
 * and exists only as a stale-writer capability fence. v4 added protective
 * history and generalized the conditional-order frontier; v3 is the frozen
 * pending-frontier shape, v2 added pending history, and v1 predates both.
 *
 * All five versions remain readable, but only v5 is ever written. Legacy
 * records upgrade in memory on read and the first real persisted mutation
 * serializes the whole envelope as v5.
 */
export const BACKTEST_SESSION_SCHEMA_VERSION = 5 as const;
export const BACKTEST_SESSION_SCHEMA_VERSION_V4 = 4 as const;
export const BACKTEST_SESSION_SCHEMA_VERSION_V3 = 3 as const;
export const BACKTEST_SESSION_SCHEMA_VERSION_V2 = 2 as const;
export const BACKTEST_SESSION_SCHEMA_VERSION_V1 = 1 as const;
export const BACKTEST_ACTION_VERSION = 1 as const;
export const BACKTEST_FILL_BASIS = 'revealed_1m_close' as const;
export const PENDING_ORDER_FILL_BASIS = 'pending_order_trigger' as const;
export const PROTECTIVE_ORDER_FILL_BASIS = 'protective_order_trigger' as const;

export interface BacktestSessionSeries {
  root: HistoricalRoot;
  expiryYear: number;
  expiryMonth: number;
  timeframe: '1m';
}

export interface SessionProgress {
  cursorUtcMs: number;
  displayTimeframe: ReplayTimeframe;
  speed: ReplaySpeed;
}

interface ExecutionFillBase {
  decisionUtcMs: number;
  sourceBarStartUtcMs: number;
  sourceBarCloseUtcMs: number;
  price: number;
}

/** The released fill: a Market command executed at a revealed 1m bar close. */
export interface MarketExecutionFill extends ExecutionFillBase {
  basis: typeof BACKTEST_FILL_BASIS;
}

/**
 * A fill produced by a pending order triggering against one canonical 1m bar.
 *
 * `orderId` is execution provenance and lives here beside `basis` rather than on
 * the action: it keeps every released Market action shape byte-identical, and
 * keeps both fill key sets exact rather than adding an optional field to every
 * action. Rejecting a pending fill on an Exit is done by `validateBacktestAction`,
 * not by this type.
 *
 * `price` is the realized fill and is NEVER tick-snapped — a stop that gaps
 * fills at the imported bar open, which may legitimately sit off tick.
 */
export interface PendingExecutionFill extends ExecutionFillBase {
  basis: typeof PENDING_ORDER_FILL_BASIS;
  orderId: string;
}

/** A protective order can execute only an Exit, at its source bar close. */
export interface ProtectiveExecutionFill extends ExecutionFillBase {
  basis: typeof PROTECTIVE_ORDER_FILL_BASIS;
  protectiveOrderId: string;
}

export type ExecutionFill = MarketExecutionFill | PendingExecutionFill | ProtectiveExecutionFill;

interface BacktestActionBase {
  actionVersion: typeof BACKTEST_ACTION_VERSION;
  actionId: string;
  tradeId: string;
  sessionId: string;
  sequence: number;
  quantity: number;
  fill: ExecutionFill;
  clientCreatedAt: string;
}

export interface BacktestEntryAction extends BacktestActionBase {
  kind: 'entry';
  side: 'long' | 'short';
  initialStopPrice: number | null;
}

/**
 * Only an Entry can be produced by a pending order. That is enforced by
 * `validateBacktestAction` rather than by narrowing `fill` here, which would
 * ripple a type change into the released command-building call sites.
 */
export interface BacktestExitAction extends BacktestActionBase {
  kind: 'exit';
}

export type BacktestAction = BacktestEntryAction | BacktestExitAction;

export interface BacktestSession extends SessionProgress {
  schemaVersion: typeof BACKTEST_SESSION_SCHEMA_VERSION;
  sessionId: string;
  series: BacktestSessionSeries;
  status: 'active' | 'completed';
  createdAt: string;
  updatedAt: string;
  startedAtReplayUtcMs: number;
  revision: number;
  actions: BacktestAction[];
  /**
   * Append-only pending-order history. Order state is PROJECTED from it at a
   * cursor, so no mutable status, and no `workingOrders`/`cancelledOrders`/
   * `filledOrders` collection, is ever persisted.
   */
  orderEvents: PendingOrderEvent[];
  /**
   * The durable monotonic ADMISSION AND CERTIFICATION boundary for conditional
   * order commands. Not a cursor, not execution high-water, and not
   * necessarily a bar close.
   *
   * It means: every canonical bar CLOSE at or before this instant has been
   * resolved against the durable pending-order history — no order was eligible,
   * an eligible order was scanned and did not trigger, or the earliest
   * triggering bar produced the atomic FILLED+Entry pair.
   *
   * ── WHAT IT DELIBERATELY DOES NOT CLAIM ────────────────────────
   * Certification is relative to the canonical market-data bytes actually
   * returned by that certification's `HistoricalBarReader` calls, under the
   * reader's exposed availability authority. A same-day revision that leaves
   * `observedDays` and the observed bounds unchanged is not detectable through
   * that API, so this field does NOT guarantee validity against later
   * undetectable historical backfill. Because it is PERSISTED, that limitation
   * survives reload: unlike the in-memory scan watermark, a refresh does not
   * revert an existing order's floor to its CREATED instant and rescan its whole
   * lifetime. No automatic historical re-resolution is promised, and no dataset
   * generation token or immutable snapshot binding exists.
   */
  protectionEvents: ProtectiveOrderEvent[];
  conditionalOrderFrontierUtcMs: number;
}

/**
 * The frozen released v1 stored session: identical to the canonical shape except
 * that it carries no `orderEvents`, no frontier, and its fills are all Market.
 * Decode-only — `upgradeLegacyBacktestSession` converts a validated v1 record to
 * canonical v5 in memory, and nothing ever writes this shape back.
 */
export type StoredBacktestSessionV1 =
  Omit<BacktestSession, 'schemaVersion' | 'orderEvents' | 'protectionEvents' | 'conditionalOrderFrontierUtcMs'>
  & { schemaVersion: typeof BACKTEST_SESSION_SCHEMA_VERSION_V1 };

/**
 * The frozen B2e-b1 v2 stored session: the canonical shape minus the frontier.
 * Decode-only in exactly the same way as v1.
 */
export type StoredBacktestSessionV2 =
  Omit<BacktestSession, 'schemaVersion' | 'protectionEvents' | 'conditionalOrderFrontierUtcMs'>
  & { schemaVersion: typeof BACKTEST_SESSION_SCHEMA_VERSION_V2 };

/** Frozen B2e-c4 v3 bytes. Decode-only; its frontier is renamed on upgrade. */
export type StoredBacktestSessionV3 =
  Omit<BacktestSession, 'schemaVersion' | 'protectionEvents' | 'conditionalOrderFrontierUtcMs'>
  & {
    schemaVersion: typeof BACKTEST_SESSION_SCHEMA_VERSION_V3;
    pendingOrderFrontierUtcMs: number;
  };

/** Frozen B2e-f1/f2 v4 bytes. Decode-only; v5 has the same fields. */
export type StoredBacktestSessionV4 =
  Omit<BacktestSession, 'schemaVersion'>
  & { schemaVersion: typeof BACKTEST_SESSION_SCHEMA_VERSION_V4 };

/**
 * Derived-only B2c aggregates. These are projected from canonical Entry/Exit
 * actions on every read and are never persisted: actionVersion stays 1, and the
 * persisted action shapes above are unchanged by any projection.
 */
export interface BacktestOpenPosition {
  tradeId: string;
  side: 'long' | 'short';
  entries: BacktestEntryAction[];
  exits: BacktestExitAction[];
  totalEntryQuantity: number;
  totalExitedQuantity: number;
  remainingQuantity: number;
  /** Moving weighted-average basis of the currently remaining inventory only. */
  weightedAverageEntryPrice: number;
  realizedGrossPL: number;
  /** Common stop anchored by the first Entry of the episode. */
  initialStopPrice: number | null;
  anchoredRisk: number | null;
}

export interface BacktestClosedTrade {
  tradeId: string;
  side: 'long' | 'short';
  entries: BacktestEntryAction[];
  exits: BacktestExitAction[];
  /** Legacy v1.8.0 compatibility view: the opening Entry (`entries[0]`). */
  entry: BacktestEntryAction;
  /** Legacy v1.8.0 compatibility view: the closing Exit (last of `exits`). */
  exit: BacktestExitAction;
  quantity: number;
  weightedEntryPrice: number;
  weightedExitPrice: number;
  points: number;
  ticks: number;
  grossPL: number;
  initialRisk: number | null;
  rMultiple: number | null;
}

export interface BacktestSessionProjection {
  visibleActions: BacktestAction[];
  /**
   * Legacy v1.8.0 compatibility view of the open episode: its first Entry
   * action. Retained so released consumers keep compiling; `openAggregate` is
   * the B2c-complete view.
   */
  openPosition: BacktestEntryAction | null;
  openAggregate: BacktestOpenPosition | null;
  closedTrades: BacktestClosedTrade[];
  highWaterMarkUtcMs: number | null;
  rewound: boolean;
}
