import type { CSSProperties } from 'react';
import { Button } from '@components/ui/Button.js';
import { Input } from '@components/ui/Input.js';
import {
  isPendingOrderBlockingMarketAction, isProtectiveOrderBlockingScaleIn,
  isTradingMutationDisabled, parseAutoBracketTicks, parseEntryIntent, parseOrderQuantity,
} from '@calculations/replayWorkspace.js';
import { pendingOrderSide } from '@calculations/pendingOrder.js';
import {
  submitReplayCancelPendingOrderIntent, submitReplayCancelProtectiveOrderIntent,
  submitReplayEntryIntent, submitReplayExitAllIntent, submitReplayProtectedEntryIntent,
} from './ReplayTradingPanel.js';
import { COLORS as C } from '@constants/lists.js';
import type { ProjectedPendingOrder } from '@apptypes/pendingOrder.js';
import type { ProjectedProtectiveOrder } from '@apptypes/protectiveOrder.js';
import type { ReplaySessionsState } from '@hooks/useReplaySessions.js';

/**
 * components/replay/ReplayQuickTrade.tsx
 *
 * B2d Phase 5 — compact MARKET-only trading controls over the chart.
 *
 * A new CALL SITE, not a new command path: every execution goes through the same
 * released `sessions.enter` / `sessions.exit` seams the detailed panel uses, with
 * the same shared parsing authority and the same shared trading-disabled
 * predicate, so the two surfaces cannot drift.
 *
 * ── B2e-d — THE WORKING-ORDER CHIP ─────────────────────────────
 * PLACEMENT still does not live here: an order needs a price, and the only
 * honest source of one is the chart itself, so the four explicit commands stay
 * on the right-click menu. What this strip gained is the read-out of an order
 * that is ALREADY working, plus its Cancel.
 *
 * The chip is CURSOR-GATED by its caller. It appears only for an order that is
 * working at the cursor AND is the durable current one, so an order created in
 * the cursor's future shows nothing here — its type, side, price, quantity and
 * Cancel are all future history — even though it still withholds Market entry
 * above. That asymmetry is the whole no-lookahead contract, and it is decided
 * upstream: this component branches on the two values it is handed and derives
 * neither.
 *
 * ── WHAT THIS SURFACE DELIBERATELY DOES NOT HAVE ───────────────
 * No drag, no edit, no replace and no bracket: the line is not draggable and the
 * chip has exactly one action. No Bid / Ask / Spread either: the historical feed is OHLCV, so a two-sided
 * quote would be fabricated. The single readout is `Last revealed close`, which
 * is advisory: it never enables, disables or prices an execution.
 */
export interface ReplayQuickTradeProps {
  sessions: ReplaySessionsState;
  /** Shared workspace Order Quantity — the same value the detailed panel edits. */
  orderQuantityText: string;
  onOrderQuantityTextChange: (text: string) => void;
  /** Shared workspace Initial Stop text. Read-only here; FLAT entries only. */
  initialStopText: string;
  autoBracketEnabled?: boolean;
  stopLossTicksText?: string;
  takeProfitTicksText?: string;
  /** Advisory close of the newest rendered bar, or null when nothing is rendered. */
  lastRevealedClose: number | null;
  /**
   * B2e-d — the working order to describe, already gated by the caller on BOTH
   * cursor visibility and durable current state, or null.
   */
  pendingOrder?: ProjectedPendingOrder | null;
  /**
   * B2e-d — whether Cancel may be offered, decided by `canCancelPendingOrder`.
   * Separate from `pendingOrder` because a HISTORICAL working order can be
   * legitimately visible while cancellation is not available — a rewound cursor
   * being exactly that case.
   */
  cancelEnabled?: boolean;
  protectiveOrders?: readonly ProjectedProtectiveOrder[];
}

/** Frozen chip presentation. Side comes from the type; it is never a second truth. */
const CHIP = {
  display: 'flex', alignItems: 'center', gap: 6,
  border: `1px solid ${C.border}`, borderRadius: 6, padding: '2px 6px',
} as const;

const PENDING_LABEL: Record<ProjectedPendingOrder['type'], string> = {
  buy_limit: 'BUY LIMIT', sell_limit: 'SELL LIMIT',
  buy_stop: 'BUY STOP', sell_stop: 'SELL STOP',
};

const BOX: CSSProperties = {
  position: 'absolute', top: 8, left: 8, zIndex: 2,
  display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center',
  background: 'rgba(13, 20, 33, 0.88)', border: `1px solid ${C.border}`,
  borderRadius: 8, padding: '6px 8px',
};

export function ReplayQuickTrade({
  sessions, orderQuantityText, onOrderQuantityTextChange, initialStopText, lastRevealedClose,
  autoBracketEnabled = false, stopLossTicksText = '', takeProfitTicksText = '',
  pendingOrder = null, cancelEnabled = false, protectiveOrders = [],
}: ReplayQuickTradeProps) {
  const open = sessions.projection?.openAggregate ?? null;
  const mutationDisabled = isTradingMutationDisabled(sessions);
  // FULL-HISTORY authority: an order the cursor cannot see still withholds a
  // Market entry, because the repository would refuse one and safety-block.
  const pendingBlocks = isPendingOrderBlockingMarketAction(sessions.activeSession);
  const protectionBlocksScaleIn = isProtectiveOrderBlockingScaleIn(sessions.activeSession);
  const entryIntent = parseEntryIntent(orderQuantityText, initialStopText);
  const bracketTicks = parseAutoBracketTicks(stopLossTicksText, takeProfitTicksText);
  const protectedEntryUnavailable = autoBracketEnabled && bracketTicks === null;
  const scaleQuantity = parseOrderQuantity(orderQuantityText);

  return <div style={BOX} aria-label="Chart quick trade" data-replay-quick-trade="">
    <label style={{ color: C.dim, fontSize: 10 }}>Order quantity<Input type="number" min={1} step={1} width={72}
      value={orderQuantityText} onChange={onOrderQuantityTextChange} disabled={mutationDisabled} /></label>

    {open === null
      ? <>
        <Button size="sm" variant="success" disabled={mutationDisabled || pendingBlocks || entryIntent === null || protectedEntryUnavailable}
          onClick={() => { if (entryIntent === null) return; if (autoBracketEnabled) {
            if (bracketTicks !== null) void submitReplayProtectedEntryIntent(sessions, 'long', entryIntent.quantity,
              entryIntent.initialStopPrice, bracketTicks.stopLossTicks, bracketTicks.takeProfitTicks);
          } else void submitReplayEntryIntent(sessions, 'long', entryIntent.quantity, entryIntent.initialStopPrice); }}>BUY MARKET</Button>
        <Button size="sm" variant="danger" disabled={mutationDisabled || pendingBlocks || entryIntent === null || protectedEntryUnavailable}
          onClick={() => { if (entryIntent === null) return; if (autoBracketEnabled) {
            if (bracketTicks !== null) void submitReplayProtectedEntryIntent(sessions, 'short', entryIntent.quantity,
              entryIntent.initialStopPrice, bracketTicks.stopLossTicks, bracketTicks.takeProfitTicks);
          } else void submitReplayEntryIntent(sessions, 'short', entryIntent.quantity, entryIntent.initialStopPrice); }}>SELL MARKET</Button>
      </>
      : <>
        <Button size="sm" variant={open.side === 'long' ? 'success' : 'danger'}
          disabled={mutationDisabled || pendingBlocks || protectionBlocksScaleIn || scaleQuantity === null}
          onClick={() => {
            // The episode's stop is immutable and inherited from the aggregate —
            // never from the shared workspace stop text.
            if (scaleQuantity !== null) void submitReplayEntryIntent(sessions, open.side, scaleQuantity, open.initialStopPrice);
          }}>{open.side === 'long' ? 'SCALE IN LONG' : 'SCALE IN SHORT'}</Button>
        <Button size="sm" disabled={mutationDisabled}
          onClick={() => void submitReplayExitAllIntent(sessions, open.remainingQuantity)}>EXIT ALL</Button>
      </>}

    {pendingOrder !== null && <div style={CHIP} data-replay-pending-order="">
      <span style={{
        color: pendingOrderSide(pendingOrder.type) === 'buy' ? C.green : C.red, fontSize: 10,
      }}>{PENDING_LABEL[pendingOrder.type]}</span>
      <span style={{ color: C.text, fontSize: 10 }}>{pendingOrder.quantity} @ {String(pendingOrder.price)}</span>
      <Button size="sm" disabled={!cancelEnabled}
        onClick={() => void submitReplayCancelPendingOrderIntent(sessions)}>Cancel Order</Button>
    </div>}

    {protectiveOrders.map((order) => <div key={order.protectiveOrderId} style={CHIP}
      data-replay-protective-order="">
      <span style={{ color: order.type === 'stop_loss' ? C.red : C.green, fontSize: 10 }}>
        {order.type === 'stop_loss' ? 'STOP LOSS' : 'TAKE PROFIT'}
      </span>
      <span style={{ color: C.text, fontSize: 10 }}>{String(order.price)}</span>
      <Button size="sm" disabled={mutationDisabled}
        onClick={() => void submitReplayCancelProtectiveOrderIntent(sessions, order.protectiveOrderId)}>
        {order.type === 'stop_loss' ? 'Cancel Stop Loss' : 'Cancel Take Profit'}
      </Button>
    </div>)}

    <span style={{ color: C.dim, fontSize: 10 }}>
      Last revealed close · {lastRevealedClose === null ? '—' : String(lastRevealedClose)}
    </span>
  </div>;
}
