import type { HistoricalRoot } from './marketData.js';
import type { PendingOrderEvent } from './pendingOrder.js';
import type { ReplaySpeed, ReplayTimeframe } from './replay.js';

/**
 * The canonical persisted session schema. v2 adds `orderEvents` and the pending
 * execution-fill variant; v1 is the released shape that predates both.
 *
 * Both versions remain readable, but only v2 is ever written: a valid v1 record
 * is upgraded in memory on read and re-serialized as v2 by the first real
 * persisted mutation. `BACKTEST_SESSION_SCHEMA_VERSION_V1` therefore describes a
 * byte language that is frozen and decode-only, never a target.
 */
export const BACKTEST_SESSION_SCHEMA_VERSION = 2 as const;
export const BACKTEST_SESSION_SCHEMA_VERSION_V1 = 1 as const;
export const BACKTEST_ACTION_VERSION = 1 as const;
export const BACKTEST_FILL_BASIS = 'revealed_1m_close' as const;
export const PENDING_ORDER_FILL_BASIS = 'pending_order_trigger' as const;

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

export type ExecutionFill = MarketExecutionFill | PendingExecutionFill;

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
}

/**
 * The frozen released v1 stored session: identical to the canonical shape except
 * that it carries no `orderEvents` and its fills are all Market. Decode-only —
 * `upgradeLegacyBacktestSession` converts a validated v1 record to canonical v2
 * in memory, and nothing ever writes this shape back.
 */
export type StoredBacktestSessionV1 =
  Omit<BacktestSession, 'schemaVersion' | 'orderEvents'>
  & { schemaVersion: typeof BACKTEST_SESSION_SCHEMA_VERSION_V1 };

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
