import type { HistoricalBar, HistoricalRoot, HistoricalSeriesIdentity } from './marketData.js';
import type { BacktestSessionSeries, ExecutionFill, SessionProgress } from './backtestSession.js';

export const REPLAY_SPEEDS = [1, 2, 5, 10, 30, 60, 300] as const;
export type ReplaySpeed = typeof REPLAY_SPEEDS[number];
export type ReplayTimeframe = '1m' | '5m' | '15m' | '1h';
export type ReplayPlayState = 'paused' | 'playing' | 'ended';

export interface ReplaySnapshot {
  series: HistoricalSeriesIdentity;
  nowUtcMs: number;
  speed: ReplaySpeed;
  timeframe: ReplayTimeframe;
  playState: ReplayPlayState;
  bars: HistoricalBar[];
  availability: {
    available: boolean;
    observedFirstUtcMs?: number;
    observedLastUtcMs?: number;
    observedDays?: string[];
  };
  coverageStartUtcMs: number | null;
  coverageEndUtcMs: number | null;
  loading: boolean;
  importing: boolean;
  error: string | null;
  /**
   * B2e-c2 — `'pending_fill'` is the RUNTIME-OWNED forward-resolution barrier.
   * It is not a manual canonical command, so `releaseCanonicalCommand` cannot
   * clear it. Only the owning forward-resolution lifecycle releases it: the
   * movement that established it, or a cancellation of that movement such as
   * replacing the resolver or detaching.
   */
  canonicalBarrier: 'action' | 'completion' | 'pending_fill' | null;
}

export type ReplayCanonicalCaptureResult =
  | { ok: true; progress: SessionProgress; fill?: ExecutionFill }
  | { ok: false; reason: 'command_pending' | 'not_ready' | 'series_mismatch' | 'no_closed_bar' | 'stale_quote' };

export interface ReplayExecutionAuthority {
  beginExecutionCommand(series: BacktestSessionSeries): ReplayCanonicalCaptureResult & ({ ok: true; fill: ExecutionFill } | { ok: false });
  beginCompletionCommand(series: BacktestSessionSeries): ReplayCanonicalCaptureResult;
  releaseCanonicalCommand(): void;
}

export interface ReplayImportRequest {
  root: HistoricalRoot;
  expiryText: string;
  text: string;
  fileName: string;
}

export interface ReplayImportResult {
  ok: boolean;
  message: string;
}
