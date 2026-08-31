// @vitest-environment jsdom
/**
 * pages/Replay.test.tsx
 *
 * B2d Phase 6A — page ORCHESTRATION contracts.
 *
 * Phase 6A introduces wiring no component-isolated test can prove: the released
 * controls relocating into the toolbar, Select Bar travelling chart → pure
 * target helper → released Go-To, and Focus Mode preserving the live component
 * tree. `lightweight-charts` is mocked, so this proves composition, delegation,
 * mode transitions and DOM state — never pixels, chart fill, or how any of it
 * looks in a real browser.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FOCUS_LAYER_Z_INDEX, ReplayPage, type ReplayPageProps } from './Replay.js';
import { REPLAY_CANDLE_DEFAULTS } from '@calculations/replayAppearance.js';
import { REPLAY_ICON_BUTTON_SIZE_PX } from '@components/replay/ReplayControls.js';
import { DEFAULT_SETTINGS } from '@hooks/useSettings.js';
import { REPLAY_CANVAS_DEFAULTS } from '@calculations/replayCanvas.js';
import {
  REPLAY_TIME_SCALE_RESERVE_PX, selectBarTargetCursor,
} from '@calculations/replayWorkspace.js';
import { formatReplayGoToTime, formatReplayStatusTime } from '@calculations/displayTime.js';
import type { HistoricalBar } from '@apptypes/marketData.js';
import type { ReplayPriceScaleMode } from '@calculations/replayScaleDisplay.js';
import { getFuturesInstrument } from '@constants/futuresInstruments.js';
import type { ReplaySnapshot } from '@apptypes/replay.js';
import {
  advanceConditionalOrderFrontier, appendBacktestAction, appendCertifiedManualExit,
  appendPendingOrderCreated, appendProtectiveOrderCancelled, appendProtectiveOrderCreated,
  appendProtectiveOrderReplaced,
  appendProtectiveTrigger, createBacktestSession, projectBacktestSession,
  resolveProtectiveTriggerDecision,
} from '@calculations/backtestSession.js';
import type { BacktestSession } from '@apptypes/backtestSession.js';
import type { ReplaySessionsState } from '@hooks/useReplaySessions.js';

const chartMocks = vi.hoisted(() => {
  // UX-4 — the ONE public API the appearance path uses. Declared before the
  // stub that carries it, and added to the EXISTING series object so every
  // accepted lifecycle count in this file keeps measuring the same thing.
  const seriesApplyOptions = vi.fn();
  const series = {
    setData: vi.fn(),
    // UX-5B targeted completion — the stub declares the options argument so a
    // test can assert WHICH price line was created, not merely that one was.
    createPriceLine: vi.fn((_options?: unknown) => ({ applyOptions: vi.fn() })),
    removePriceLine: vi.fn(), coordinateToPrice: vi.fn(() => 20000.5),
    // B2e-e — the library's own answer for where a price is drawn, used by the
    // drag hit test. Returns the local Y the pending line sits at.
    priceToCoordinate: vi.fn((_price?: number) => 200),
    applyOptions: seriesApplyOptions,
  };
  const coordinateToTime = vi.fn(() => 1_456_790_400);
  /*
   * UX-3 fix — the two PUBLIC APIs the chart now uses for plot geometry. The
   * time-scale object is stable across calls because production subscribes and
   * unsubscribes through two separate reads.
   *
   * The numbers are internally consistent on purpose: an 800 px plot inside a
   * 900 px element leaves a 100 px right scale, so the inset the page is
   * expected to hand the readout is a value this mock actually justifies.
   */
  const subscribeSizeChange = vi.fn();
  const unsubscribeSizeChange = vi.fn();
  // UX-5B targeted completion — see ReplayChart.test.tsx.
  const subscribeVisibleLogicalRangeChange = vi.fn();
  const unsubscribeVisibleLogicalRangeChange = vi.fn();
  const getVisibleLogicalRange = vi.fn((): { from: number; to: number } | null => ({ from: 0, to: 100 }));
  const timeScaleApi = {
    width: () => 800, height: () => 30, coordinateToTime,
    subscribeSizeChange, unsubscribeSizeChange,
    subscribeVisibleLogicalRangeChange, unsubscribeVisibleLogicalRangeChange, getVisibleLogicalRange,
  };
  const timeScale = vi.fn(() => timeScaleApi);
  const priceScaleWidth = vi.fn(() => 100);
  // UX-5B — the price-scale object is now STABLE across calls and carries the
  // two further public methods production uses: `applyOptions` for the display
  // options and `setAutoScale` for the Auto command.
  const priceScaleApplyOptions = vi.fn();
  const setAutoScale = vi.fn();
  const rightPriceScale = { width: priceScaleWidth, applyOptions: priceScaleApplyOptions, setAutoScale };
  const priceScale = vi.fn((_id: string) => rightPriceScale);
  let element: HTMLDivElement | null = null;
  const chartElement = vi.fn(() => {
    if (element === null) {
      element = document.createElement('div');
      element.getBoundingClientRect = () => ({
        left: 0, top: 0, width: 900, height: 520, right: 900, bottom: 520, x: 0, y: 0,
      }) as DOMRect;
    }
    return element;
  });
  const subscribeClick = vi.fn();
  // B2e-e — the chart's ACTUAL gesture options, which a drag snapshots and
  // restores verbatim rather than assuming the library's defaults.
  const chartOptions = {
    handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: true },
    handleScale: { axisPressedMouseMove: true, mouseWheel: true, pinch: true, axisDoubleClickReset: true },
  };
  const chart = {
    addSeries: vi.fn((_type: unknown, _options: unknown) => series),
    applyOptions: vi.fn(), remove: vi.fn(), timeScale, priceScale,
    options: vi.fn(() => chartOptions),
    subscribeCrosshairMove: vi.fn(), unsubscribeCrosshairMove: vi.fn(),
    subscribeClick, unsubscribeClick: vi.fn(), chartElement,
  };
  // UX-5B — the stub now declares the two arguments production passes, so a test
  // can assert the OPTIONS the chart was created with (the price-scale half is
  // applied there at mount) rather than only that it was created.
  const createChart = vi.fn((_container?: unknown, _options?: unknown) => chart);
  const createSeriesMarkers = vi.fn(() => ({ setMarkers: vi.fn(), detach: vi.fn(), markers: vi.fn(() => []) }));
  return {
    chart, chartOptions, createChart, createSeriesMarkers, series, seriesApplyOptions, subscribeClick, chartElement,
    priceScale, priceScaleWidth, priceScaleApplyOptions, setAutoScale, subscribeSizeChange,
    subscribeVisibleLogicalRangeChange, unsubscribeVisibleLogicalRangeChange, getVisibleLogicalRange,
    reset() { element = null; priceScaleWidth.mockReturnValue(100); },
  };
});

vi.mock('lightweight-charts', () => ({
  createChart: chartMocks.createChart,
  createSeriesMarkers: chartMocks.createSeriesMarkers,
  CandlestickSeries: 'CandlestickSeries',
  ColorType: { Solid: 'solid' },
  LineStyle: { Solid: 0, Dotted: 1, Dashed: 2 },
  // See ReplayChart.test.tsx: carried only because the module is mocked.
  PriceScaleMode: { Normal: 0, Logarithmic: 1, Percentage: 2, IndexedTo100: 3 },
}));

const T0 = Date.parse('2016-03-01T00:00:00Z');
const MINUTE = 60_000;
const bar = (t: number, p = 100): HistoricalBar => ({ t, o: p, h: p + 1, l: p - 1, c: p, v: 5 });

function snapshotOf(overrides: Partial<ReplaySnapshot> = {}): ReplaySnapshot {
  return {
    series: { root: 'NQ', expiryYear: 2016, expiryMonth: 3, timeframe: '1m' },
    nowUtcMs: T0 + 10 * MINUTE, speed: 1, timeframe: '1m', playState: 'paused',
    bars: [bar(T0), bar(T0 + MINUTE), bar(T0 + 2 * MINUTE)],
    availability: {
      available: true, observedFirstUtcMs: T0, observedLastUtcMs: T0 + 30 * MINUTE,
      observedDays: ['2016-03-01'],
    },
    coverageStartUtcMs: T0, coverageEndUtcMs: T0 + 2 * 86_400_000,
    loading: false, importing: false, error: null, canonicalBarrier: null,
    ...overrides,
  };
}

/**
 * B2d Phase 7A — the navigation actions report an OUTCOME, and the page records
 * history on that outcome. The default harness is therefore a runtime whose
 * navigation succeeds; every "did not apply" case makes its refusal explicit.
 */
function actionsOf(): ReplayPageProps['actions'] {
  return {
    selectSeries: vi.fn(), setTimeframe: vi.fn(() => true), setSpeed: vi.fn(),
    play: vi.fn(), pause: vi.fn(),
    goTo: vi.fn(async () => true), stepForward: vi.fn(async () => true),
    stepBackward: vi.fn(async () => true),
    importNinjaTrader: vi.fn(async () => ({ ok: true, message: 'ok' }) as never),
  };
}

/**
 * Only the fields the page actually reads: identity, series, status — and, since
 * B2e-d, the canonical order history and certification frontier the pending-order
 * derivations project. An empty `orderEvents` array is the honest stand-in for a
 * session that never placed an order; omitting it would make this stub
 * structurally unlike every session the repository can produce.
 */
const sessionStub = (sessionId: string) => ({
  sessionId, status: 'active', actions: [], orderEvents: [], protectionEvents: [], conditionalOrderFrontierUtcMs: 0,
  series: { root: 'NQ', expiryYear: 2016, expiryMonth: 3, timeframe: '1m' },
}) as unknown as ReplaySessionsState['activeSession'];

function sessionsOf(overrides: Partial<ReplaySessionsState> = {}): ReplaySessionsState {
  return {
    sessions: [], activeSession: null, projection: null,
    hydrated: true, pending: false, safetyBlocked: false, error: null,
    createCurrentSession: vi.fn(async () => {}), selectSession: vi.fn(async () => {}),
    leaveSession: vi.fn(async () => {}), enter: vi.fn(async () => {}),
    enterWithProtection: vi.fn(async () => {}), exit: vi.fn(async () => {}),
    complete: vi.fn(async () => {}), recover: vi.fn(async () => {}),
    placePendingOrder: vi.fn(async () => {}), cancelPendingOrder: vi.fn(async () => {}),
    createProtectiveOrder: vi.fn(async () => {}), cancelProtectiveOrder: vi.fn(async () => {}),
    replacePendingOrderPrice: vi.fn(async () => {}),
    ...overrides,
  };
}

const roots: Array<{ root: Root; container: HTMLElement }> = [];

async function render(overrides: Partial<ReplayPageProps> = {}) {
  const props: ReplayPageProps = {
    snapshot: snapshotOf(), actions: actionsOf(), sessions: sessionsOf(),
    // UX-4 — the released settings, so every accepted assertion in this file
    // runs against the released candle appearance exactly as before.
    settings: DEFAULT_SETTINGS, onUpdateSettings: vi.fn(),
    ...overrides,
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push({ root, container });
  await act(async () => { root.render(<ReplayPage {...props} />); });
  return {
    container, props,
    rerender: async (next: Partial<ReplayPageProps> = {}) => {
      await act(async () => { root.render(<ReplayPage {...{ ...props, ...next }} />); });
    },
  };
}

beforeEach(() => {
  Object.defineProperty(window, 'innerWidth', { value: 1400, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
  /*
   * A real ResizeObserver delivers one initial observation on observe(), and the
   * chart's size reconcile — now also its price-scale publication — rides that
   * first delivery. The stub reproduces it so the page exercises the real path
   * instead of a state the browser never presents.
   */
  globalThis.ResizeObserver = class {
    constructor(private readonly callback: () => void) {}
    observe(): void { this.callback(); }
    unobserve(): void { /* unused */ }
    disconnect(): void { /* unused */ }
  } as unknown as typeof ResizeObserver;
  vi.clearAllMocks();
  chartMocks.reset();
});

afterEach(async () => {
  while (roots.length > 0) {
    const entry = roots.pop()!;
    await act(async () => { entry.root.unmount(); });
    entry.container.remove();
  }
  document.body.innerHTML = '';
});

/**
 * Finds a control by its NAME, which after B2d Phase 9A may be carried either by
 * a visible text face or — for the six icon-only chart controls — by the
 * accessible name. Every behavioural assertion below is therefore unchanged by
 * the icon conversion, which is exactly the point: only the face changed.
 */
const button = (c: HTMLElement, text: string) =>
  Array.from(c.querySelectorAll('button')).find((item) =>
    item.textContent?.trim() === text || item.getAttribute('aria-label') === text);
const toolbar = (c: HTMLElement) => c.querySelector<HTMLElement>('[data-replay-toolbar]')!;
const secondary = (c: HTMLElement) => c.querySelector<HTMLElement>('[data-replay-secondary-controls]')!;
const toggleState = (c: HTMLElement, name: string) =>
  c.querySelector<HTMLElement>(`[data-replay-toggle="${name}"]`)!.getAttribute('data-replay-active');
const goToInputs = (c: HTMLElement) => c.querySelectorAll('#replay-go-to');
/**
 * UX-3 — the readout's STABLE identity.
 *
 * This used to filter every `div` by its inline `fontFamily: monospace`, which
 * made a font choice load-bearing: the moment the readout was restyled the
 * selector would have matched nothing and every "exactly one readout" assertion
 * in this file would have passed VACUOUSLY. The data attribute is the
 * component's own declared contract and cannot decay that way.
 */
const readouts = (c: HTMLElement) =>
  Array.from(c.querySelectorAll<HTMLElement>('[data-replay-time-readout]'));
const chartRegion = (c: HTMLElement) => c.querySelector<HTMLElement>('[data-replay-chart-region]')!;

async function click(element: Element) {
  await act(async () => { element.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
}
async function pressEscape() {
  await act(async () => {
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
}
/**
 * Lets an already-resolved navigation outcome reach React. The chart's click
 * subscription is a plain callback, so `act` returns before the record-on-success
 * continuation has run; this is a harness detail, not a page behaviour.
 */
async function settle() {
  await act(async () => { await Promise.resolve(); });
}
async function chartClick(time: unknown) {
  const handler = chartMocks.subscribeClick.mock.calls[0][0] as (params: { time?: unknown }) => void;
  await act(async () => { handler({ time }); });
}
async function rightClickChart() {
  const element = chartMocks.chartElement();
  await act(async () => {
    element.dispatchEvent(new window.MouseEvent('contextmenu', {
      clientX: 200, clientY: 200, bubbles: true, cancelable: true,
    }));
  });
}

/**
 * Replay UX Refresh UX-2A-ii-b2 — AUTOMATIC RESPONSIVE TRANSPORT, at the level
 * that composes it.
 *
 * `ReplayToolbar.test.tsx` proves the rule in isolation. What only this file can
 * prove is that the real page wires no mode through, exposes no mode control
 * anywhere in either region, and hands the toolbar a real chart region to place
 * itself against.
 *
 * These deliberately use the FALLBACK responsive channel. jsdom's `matchMedia`
 * answers `false` to every query, including a trivially true one, so production
 * classifies it as non-evaluating and reads `window.innerWidth` — which is
 * exactly the behaviour under test here, and is why no media-query stub is
 * installed in this file.
 */
describe('ReplayPage — automatic responsive transport', () => {
  const mode = (c: HTMLElement) => toolbar(c).getAttribute('data-replay-toolbar-mode');

  it('presents the transport floating on a desktop viewport, with its grip', async () => {
    const { container } = await render();
    expect(mode(container)).toBe('floating');
    expect(container.querySelector('[data-replay-toolbar-handle]')).not.toBeNull();
  });

  it('presents the transport docked on a narrow viewport, with no grip', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 500, configurable: true });
    const { container } = await render();
    expect(mode(container)).toBe('docked');
    expect(container.querySelector('[data-replay-toolbar-handle]')).toBeNull();
  });

  it('crosses in both directions with no user action at all', async () => {
    const { container } = await render();
    expect(mode(container)).toBe('floating');

    Object.defineProperty(window, 'innerWidth', { value: 500, configurable: true });
    await act(async () => { window.dispatchEvent(new window.Event('resize')); });
    expect(mode(container)).toBe('docked');
    expect(container.querySelector('[data-replay-toolbar-handle]')).toBeNull();

    Object.defineProperty(window, 'innerWidth', { value: 1400, configurable: true });
    await act(async () => { window.dispatchEvent(new window.Event('resize')); });
    expect(mode(container)).toBe('floating');
    expect(container.querySelector('[data-replay-toolbar-handle]')).not.toBeNull();
  });

  /**
   * The whole point of the phase, asserted where a user would meet it: there is
   * no mode control on the page. Not in the strip, not in the secondary row, not
   * under another name — the complete button inventory is checked.
   */
  it('exposes no Float or Dock control anywhere on the page', async () => {
    const { container } = await render();
    expect(button(container, 'Float')).toBeUndefined();
    expect(button(container, 'Dock')).toBeUndefined();
    const names = Array.from(container.querySelectorAll('button'))
      .map((item) => item.getAttribute('aria-label') ?? item.textContent?.trim() ?? '');
    for (const name of names) {
      expect(/^(float|dock|pin|unpin|detach)$/i.test(name), name).toBe(false);
    }
  });

  /**
   * UX-2A-ii-b2 §16 — the placement anchor is the EXISTING relative chart
   * wrapper, the one that already bounds the chart and its Quick Trade overlay.
   * Exactly one, and it really is that element rather than a new box beside it.
   */
  it('marks exactly one chart region for the toolbar to place itself against', async () => {
    const { container } = await render();
    const regions = container.querySelectorAll<HTMLElement>('[data-replay-chart-region]');
    expect(regions).toHaveLength(1);
    expect(regions[0].style.position).toBe('relative');
    expect(regions[0].querySelector('[data-replay-quick-trade]')).not.toBeNull();
  });

  /** A viewport crossing is a presentation change; it navigates nothing. */
  it('navigates nothing and clears no history when the breakpoint is crossed', async () => {
    const actions = actionsOf();
    await render({ actions });
    Object.defineProperty(window, 'innerWidth', { value: 500, configurable: true });
    await act(async () => { window.dispatchEvent(new window.Event('resize')); });
    Object.defineProperty(window, 'innerWidth', { value: 1400, configurable: true });
    await act(async () => { window.dispatchEvent(new window.Event('resize')); });
    expect(actions.goTo).not.toHaveBeenCalled();
    expect(actions.stepForward).not.toHaveBeenCalled();
    expect(actions.play).not.toHaveBeenCalled();
    expect(actions.setTimeframe).not.toHaveBeenCalled();
  });
});

describe('ReplayPage — toolbar composition', () => {
  it('renders the released controls and readout exactly once', async () => {
    const { container } = await render();
    expect(goToInputs(container)).toHaveLength(1);
    expect(readouts(container)).toHaveLength(1);
    expect(container.querySelectorAll('[data-replay-toolbar]')).toHaveLength(1);
    /*
     * UX-4R — the readout reached its FINAL home. UX-2A-ii-a parked it in the
     * secondary row; UX-3 moved it into the plot; manual acceptance rejected
     * that, and it now sits in the chart's own status row. Every former home
     * must still be able to prove it does not hold it.
     */
    expect(container.querySelector<HTMLElement>('[data-replay-chart-status]')!
      .contains(readouts(container)[0])).toBe(true);
    expect(chartRegion(container).contains(readouts(container)[0])).toBe(false);
    expect(secondary(container).contains(readouts(container)[0])).toBe(false);
    expect(toolbar(container).contains(readouts(container)[0])).toBe(false);
    // Released controls keep their released behaviour and are not duplicated.
    expect(Array.from(container.querySelectorAll('button'))
      .filter((item) => item.getAttribute('aria-label') === 'Play')).toHaveLength(1);
  });

  /**
   * Replay UX Refresh UX-3 — the readout now renders the COMPACT status format,
   * driven by the live replay cursor. Comparing against the formatter directly
   * is what proves the page introduced no second conversion of its own, and the
   * literal alongside it is what stops the assertion from being a tautology if
   * the formatter itself ever regressed.
   */
  it('renders the compact status format from the current replay cursor', async () => {
    const { container } = await render();
    const text = readouts(container)[0].textContent;
    expect(text).toBe(formatReplayStatusTime(T0 + 10 * MINUTE));
    // The cursor is 00:10 UTC, which is the PREVIOUS evening in New York —
    // the conversion is real, not a relabelled UTC clock.
    expect(text).toBe('Feb 29, 2016 · 19:10 EST');
  });

  /**
   * THE VERBOSITY THAT UX-3 EXISTS TO REMOVE. The long diagnostic pairing — the
   * numeric GMT offset and the UTC ISO tail — must no longer reach the screen.
   * The exact instant is not lost, only made invisible: it moves to the semantic
   * `dateTime` attribute, which is asserted here so "removed" cannot quietly
   * become "discarded".
   */
  it('shows no ISO or offset diagnostic text anywhere on the page', async () => {
    const { container } = await render();
    const readout = readouts(container)[0];
    expect(readout.textContent).not.toContain('GMT');
    expect(readout.textContent).not.toContain('Z');
    expect(readout.tagName).toBe('TIME');
    expect(readout.getAttribute('datetime'))
      .toBe(new Date(T0 + 10 * MINUTE).toISOString());
  });

  /**
   * UX-4R — THE PLACEMENT CORRECTION.
   *
   * UX-3 put this label inside the plot, anchored to the chart-region wrapper and
   * inset by the live price-scale width so its tail stayed off the axis. Manual
   * acceptance rejected the placement itself: a status value on top of the data
   * is in the way of the data. The label now lives in the chart's status row and
   * carries no plot geometry at all — which is what these assert.
   *
   * jsdom composites nothing, so this proves the DECLARED structure only.
   */
  it('keeps the readout out of the plot', async () => {
    const { container } = await render();
    const readout = readouts(container)[0];
    expect(readout.style.position).toBe('');
    expect(readout.style.bottom).toBe('');
    expect(readout.style.right).toBe('');
    expect(readout.style.zIndex).toBe('');
    expect(chartRegion(container).contains(readout)).toBe(false);
  });

  /**
   * UX-4R — THE WIRE, end to end, now serving the SCALE CORNER.
   *
   * The chart's published price-scale width did not go away with the readout's
   * inset; it changed consumer. It is now the width of the corner cell the gear
   * occupies, so this still asserts the whole path in the one place that can:
   * the chart reads the width, the page holds it, the corner spends it. The
   * mock's 100 px scale is the difference between its 900 px element and its
   * 800 px plot, so the expectation is arithmetic, not a magic number.
   */
  it('spends the published right price-scale width on the settings corner', async () => {
    const { container } = await render();
    expect(chartMocks.priceScale).toHaveBeenCalledWith('right');
    expect(container.querySelector<HTMLElement>('[data-replay-chart-settings]')!.style.width)
      .toBe('100px');
  });

  /*
   * The width is not a one-time measurement. When the axis re-measures its
   * labels the chart republishes, and the corner must follow — without any
   * resize, and with no second readout or corner appearing.
   */
  it('follows the scale when the chart republishes a new width', async () => {
    const { container } = await render();
    const corner = () => container.querySelector<HTMLElement>('[data-replay-chart-settings]')!;
    expect(corner().style.width).toBe('100px');

    const handler = chartMocks.subscribeSizeChange.mock.calls[0][0] as (w: number, h: number) => void;
    chartMocks.priceScaleWidth.mockReturnValue(64);
    await act(async () => { handler(736, 30); });

    expect(corner().style.width).toBe('64px');
    expect(readouts(container)).toHaveLength(1);
    expect(container.querySelectorAll('[data-replay-chart-settings]')).toHaveLength(1);
  });

  /*
   * A hidden scale reports 0. The corner then collapses to the control's own
   * footprint rather than to nothing — the gear must stay clickable on a chart
   * with no visible price axis.
   */
  it('keeps the corner usable when the scale is hidden', async () => {
    chartMocks.priceScaleWidth.mockReturnValue(0);
    const { container } = await render();
    expect(container.querySelector<HTMLElement>('[data-replay-chart-settings]')!.style.width)
      .toBe(`${REPLAY_ICON_BUTTON_SIZE_PX}px`);
  });

  /*
   * The overlay sits over the plot, so it must be invisible to the pointer.
   * Asserted at PAGE level too, because this is where the readout and the
   * UX-2B chart mouse contract actually meet.
   */
  it('leaves the chart mouse contract untouched beneath the readout', async () => {
    const { container } = await render();
    expect(readouts(container)[0].style.pointerEvents).toBe('none');
  });

  /**
   * Replay UX Refresh UX-2A-i, extended by UX-2A-ii-a — the PRIMARY / SECONDARY
   * boundary, asserted at the level that owns the composition. Each control
   * still exists exactly once on the page; what changed is which region renders
   * it. UX-2A-ii-a moved two more across: the time readout and Dock/Float —
   * and UX-2A-ii-b2 then DELETED Dock/Float outright, so the secondary row's
   * membership is now exactly the four navigation and workspace actions.
   */
  it('splits the primary toolbar from one fixed secondary row', async () => {
    const { container } = await render();
    expect(container.querySelectorAll('[data-replay-secondary-controls]')).toHaveLength(1);
    // Secondary owns Go To, Undo, Redo and Focus...
    for (const label of ['Go To', 'Undo', 'Redo', 'Focus']) {
      expect(secondary(container).contains(button(container, label)!), label).toBe(true);
      expect(toolbar(container).contains(button(container, label)!), label).toBe(false);
    }
    expect(secondary(container).contains(goToInputs(container)[0])).toBe(true);
    // ...while the toolbar keeps exactly the six-control primary transport strip.
    for (const label of ['Step Backward', 'Play', 'Step Forward', 'Select Bar']) {
      expect(toolbar(container).contains(button(container, label)!), label).toBe(true);
    }
    expect(toolbar(container).querySelectorAll('select')).toHaveLength(2);
    // Neither region is duplicated, so no control has two owners.
    for (const label of ['Go To', 'Undo', 'Redo', 'Focus',
      'Play', 'Step Forward', 'Step Backward', 'Select Bar']) {
      const matches = Array.from(container.querySelectorAll('button')).filter((item) =>
        item.textContent?.trim() === label || item.getAttribute('aria-label') === label);
      expect(matches, label).toHaveLength(1);
    }
  });

  /**
   * The strip's exact membership and order, asserted where the real page
   * composes it — `ReplayToolbar.test.tsx` proves the same contract in
   * isolation, but only here is the toolbar wired to the real snapshot and the
   * real handlers, so only here can a page-level regression show up.
   */
  it('gives the primary strip exactly six controls in the exact order', async () => {
    const { container } = await render();
    const names = Array.from(toolbar(container).querySelectorAll<HTMLElement>('button, select'))
      .map((item) => item.closest<HTMLElement>('[data-replay-primary-control]')?.dataset.replayPrimaryControl
        ?? item.getAttribute('aria-label') ?? item.textContent?.trim() ?? '');
    // UX-2A-ii-b1 FINAL order: the drag handle (not a control) leads at the
    // far left when floating, then the transport, then the chart-display pair,
    // with Select Bar's scissors at the far right.
    expect(names).toEqual([
      'Step Backward', 'Play', 'Step Forward', 'Timeframe', 'Speed', 'Select Bar',
    ]);
  });

  /**
   * B2d Phase 9A — the core controls became icon-only chart controls. These
   * assert the FACE and the NAME; every behavioural test in this file continues
   * to locate them by name, which is what proves the conversion changed nothing
   * but presentation.
   *
   * UX-1 — Play and Pause are now ONE control, so this list holds the four
   * controls that are always present plus whichever face the transport button
   * is currently wearing. The transport control's own contract has its own
   * describe block below.
   */
  it('renders the core controls as named icon-only chart controls', async () => {
    const { container } = await render();
    for (const label of ['Play', 'Step Forward', 'Step Backward', 'Undo', 'Redo']) {
      const control = button(container, label)!;
      expect(control, label).toBeDefined();
      expect(control.tagName, label).toBe('BUTTON');            // never a div-as-button
      expect(control.getAttribute('aria-label'), label).toBe(label);   // accessible name
      expect(control.getAttribute('title'), label).toBe(label);        // hover name
      expect(control.querySelector('svg'), label).not.toBeNull();      // icon face
      expect(control.textContent?.trim(), label).toBe('');             // no text face
    }
  });

  it('gives the playing transport face the same icon-only control contract', async () => {
    const { container } = await render({ snapshot: snapshotOf({ playState: 'playing' }) });
    const control = button(container, 'Pause')!;
    expect(control).toBeDefined();
    expect(control.tagName).toBe('BUTTON');
    expect(control.getAttribute('aria-label')).toBe('Pause');
    expect(control.getAttribute('title')).toBe('Pause');
    expect(control.querySelector('svg')).not.toBeNull();
    expect(control.textContent?.trim()).toBe('');
  });

  /**
   * UX-2A-ii-b1 — Select Bar LEFT this list. It became an icon-only scissors
   * control, so it is now asserted alongside the other icon faces below; Go To
   * and Focus live in the secondary row and keep their released text faces.
   */
  it('keeps the surrounding controls as their released non-icon faces', async () => {
    const { container } = await render();
    for (const label of ['Go To', 'Focus']) {
      const control = button(container, label)!;
      expect(control, label).toBeDefined();
      expect(control.textContent?.trim(), label).toBe(label);
      expect(control.querySelector('svg'), label).toBeNull();
    }
    expect(goToInputs(container)).toHaveLength(1);
  });

  it('renders Select Bar as an icon-only control that keeps its released name', async () => {
    const { container } = await render();
    const control = button(container, 'Select Bar')!;
    expect(control).toBeDefined();
    expect(control.getAttribute('aria-label')).toBe('Select Bar');
    expect(control.getAttribute('title')).toBe('Select Bar');
    expect(control.querySelector('svg')).not.toBeNull();
    expect(control.textContent?.trim()).toBe('');
    // Still exactly one, and still the toolbar's.
    expect(Array.from(container.querySelectorAll('button'))
      .filter((item) => item.getAttribute('aria-label') === 'Select Bar')).toHaveLength(1);
    expect(toolbar(container).contains(control)).toBe(true);
  });

  it('renders the navigation Undo and Redo controls, initially unavailable', async () => {
    const { container } = await render();
    expect(button(container, 'Undo')?.disabled).toBe(true);
    expect(button(container, 'Redo')?.disabled).toBe(true);
  });
});

describe('ReplayPage — Step Backward delegation', () => {
  it('delegates to the released runtime action', async () => {
    const actions = actionsOf();
    const { container } = await render({ actions });
    await click(button(container, 'Step Backward')!);
    expect(actions.stepBackward).toHaveBeenCalledTimes(1);
    expect(actions.goTo).not.toHaveBeenCalled();
  });

  it('takes its enablement from the published coarse authority', async () => {
    // At or below the first available bar's close there is no predecessor.
    const atStart = await render({ snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE }) });
    expect(button(atStart.container, 'Step Backward')?.disabled).toBe(true);

    const later = await render({ snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE + 1 }) });
    expect(button(later.container, 'Step Backward')?.disabled).toBe(false);

    const blocked = await render({ sessions: sessionsOf({ safetyBlocked: true }) });
    expect(button(blocked.container, 'Step Backward')?.disabled).toBe(true);
  });
});

describe('ReplayPage — Select Bar', () => {
  it('navigates through the pure target authority and exits after one selection', async () => {
    const actions = actionsOf();
    const snapshot = snapshotOf();
    const { container } = await render({ actions, snapshot });

    await click(button(container, 'Select Bar')!);
    expect(toggleState(container, 'select-bar')).toBe('true');

    await chartClick(T0 / 1000);
    expect(actions.goTo).toHaveBeenCalledTimes(1);
    expect(actions.goTo).toHaveBeenCalledWith(
      selectBarTargetCursor(T0, snapshot.timeframe, snapshot.nowUtcMs));
    expect(actions.goTo).toHaveBeenCalledWith(T0 + MINUTE);
    expect(toggleState(container, 'select-bar')).toBe('false');
    // Navigation only — no execution of any kind.
    expect(actions.stepBackward).not.toHaveBeenCalled();
  });

  it('never resolves a target later than the current cursor', async () => {
    const actions = actionsOf();
    // Cursor sits inside the bar that starts at +2m, so that bar's close is later.
    const snapshot = snapshotOf({ nowUtcMs: T0 + 2 * MINUTE + 30_000 });
    const { container } = await render({ actions, snapshot });
    await click(button(container, 'Select Bar')!);
    await chartClick((T0 + 2 * MINUTE) / 1000);
    expect(actions.goTo).toHaveBeenCalledWith(snapshot.nowUtcMs);
    expect((actions.goTo as unknown as { mock: { calls: number[][] } }).mock.calls[0][0])
      .toBeLessThanOrEqual(snapshot.nowUtcMs);
  });

  it('ignores a click that resolves no numeric bar time and stays armed', async () => {
    const actions = actionsOf();
    const { container } = await render({ actions });
    await click(button(container, 'Select Bar')!);
    await chartClick(undefined);
    await chartClick('2016-03-01');
    expect(actions.goTo).not.toHaveBeenCalled();
    expect(toggleState(container, 'select-bar')).toBe('true');
  });

  it('exits when its chart context changes', async () => {
    const cases: Array<[string, Partial<ReplaySnapshot>]> = [
      ['timeframe', { timeframe: '5m' }],
      ['series', { series: { root: 'ES', expiryYear: 2016, expiryMonth: 3, timeframe: '1m' } }],
      ['import', { importing: true }],
      ['error', { error: 'This historical series is unavailable.' }],
      ['no bars', { bars: [] }],
    ];
    for (const [name, patch] of cases) {
      const view = await render();
      await click(button(view.container, 'Select Bar')!);
      expect(toggleState(view.container, 'select-bar'), name).toBe('true');
      await view.rerender({ snapshot: snapshotOf(patch) });
      expect(toggleState(view.container, 'select-bar'), name).toBe('false');
    }
  });

  it('does not arm Select Bar from a right-click, and a left click does not open the menu', async () => {
    const actions = actionsOf();
    const { container } = await render({ actions });
    await rightClickChart();
    expect(container.querySelector('[role="menu"]')).not.toBeNull();
    expect(actions.goTo).not.toHaveBeenCalled();
    expect(toggleState(container, 'select-bar')).toBe('false');
  });
});

/**
 * B2d Phase 6B — navigation history ORCHESTRATION.
 *
 * The stack itself is proven against the pure module; these tests prove which
 * events record, what they record, how Undo/Redo apply through RAW actions, and
 * which context changes clear the history.
 */
describe('ReplayPage — navigation history recording', () => {
  const goToCalls = (actions: ReplayPageProps['actions']) =>
    (actions.goTo as unknown as { mock: { calls: number[][] } }).mock.calls.map((call) => call[0]);

  it('records the pre-command state for Step Forward and returns to it on Undo', async () => {
    const actions = actionsOf();
    const start = snapshotOf({ nowUtcMs: T0 + 10 * MINUTE });
    const view = await render({ actions, snapshot: start });
    await click(button(view.container, 'Step Forward')!);
    expect(actions.stepForward).toHaveBeenCalledTimes(1);
    expect(button(view.container, 'Undo')?.disabled).toBe(false);

    // The runtime moved on; the page observes the new published cursor.
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 11 * MINUTE }) });
    await click(button(view.container, 'Undo')!);
    expect(goToCalls(actions)).toEqual([T0 + 10 * MINUTE]);
    expect(actions.setTimeframe).not.toHaveBeenCalled();     // same timeframe
    expect(button(view.container, 'Redo')?.disabled).toBe(false);
  });

  it('records the pre-command state for Step Backward', async () => {
    const actions = actionsOf();
    const view = await render({ actions, snapshot: snapshotOf({ nowUtcMs: T0 + 10 * MINUTE }) });
    await click(button(view.container, 'Step Backward')!);
    expect(actions.stepBackward).toHaveBeenCalledTimes(1);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 9 * MINUTE }) });
    await click(button(view.container, 'Undo')!);
    expect(goToCalls(actions)).toEqual([T0 + 10 * MINUTE]);
  });

  it('records a Go To from the released controls, and skips a known no-op', async () => {
    const actions = actionsOf();
    const snapshot = snapshotOf({ nowUtcMs: T0 + 10 * MINUTE });
    const { container } = await render({ actions, snapshot });
    // A Go To to the current cursor cannot move anything, so nothing is recorded.
    await act(async () => {
      const input = container.querySelector<HTMLInputElement>('#replay-go-to')!;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, formatReplayGoToTime(snapshot.nowUtcMs));
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await click(button(container, 'Go To')!);
    expect(goToCalls(actions)).toEqual([snapshot.nowUtcMs]);
    expect(button(container, 'Undo')?.disabled).toBe(true);

    await act(async () => {
      const input = container.querySelector<HTMLInputElement>('#replay-go-to')!;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, formatReplayGoToTime(T0 + 5 * MINUTE));
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await click(button(container, 'Go To')!);
    expect(button(container, 'Undo')?.disabled).toBe(false);
  });

  it('records a Select Bar navigation', async () => {
    const actions = actionsOf();
    const view = await render({ actions, snapshot: snapshotOf({ nowUtcMs: T0 + 10 * MINUTE }) });
    await click(button(view.container, 'Select Bar')!);
    await chartClick(T0 / 1000);
    expect(goToCalls(actions)).toEqual([T0 + MINUTE]);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE }) });
    await click(button(view.container, 'Undo')!);
    expect(goToCalls(actions)).toEqual([T0 + MINUTE, T0 + 10 * MINUTE]);
  });

  it('records a context-menu Go To This Bar', async () => {
    const actions = actionsOf();
    const view = await render({ actions, snapshot: snapshotOf({ nowUtcMs: T0 + 10 * MINUTE }) });
    await rightClickChart();
    const goToItem = Array.from(view.container.querySelectorAll<HTMLElement>('[role="menuitem"]'))
      .find((entry) => entry.textContent?.trim() === 'Go To This Bar')!;
    await click(goToItem);
    expect(actions.goTo).toHaveBeenCalledTimes(1);
    expect(button(view.container, 'Undo')?.disabled).toBe(false);
  });

  it('records a display-timeframe change and restores it before the cursor', async () => {
    const actions = actionsOf();
    const view = await render({ actions, snapshot: snapshotOf({ nowUtcMs: T0 + 10 * MINUTE, timeframe: '1m' }) });
    await act(async () => {
      const select = Array.from(view.container.querySelectorAll('select'))
        .find((item) => item.value === '1m')!;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!;
      setter.call(select, '5m');
      select.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    expect(actions.setTimeframe).toHaveBeenCalledWith('5m');

    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 12 * MINUTE, timeframe: '5m' }) });
    await click(button(view.container, 'Undo')!);
    expect(actions.setTimeframe).toHaveBeenLastCalledWith('1m');
    expect(goToCalls(actions)).toEqual([T0 + 10 * MINUTE]);
    // Timeframe is applied first, then the cursor.
    const order = (actions.setTimeframe as unknown as { mock: { invocationCallOrder: number[] } })
      .mock.invocationCallOrder;
    const goToOrder = (actions.goTo as unknown as { mock: { invocationCallOrder: number[] } })
      .mock.invocationCallOrder;
    expect(order[order.length - 1]).toBeLessThan(goToOrder[goToOrder.length - 1]);
  });

  it('does not record Pause or a speed change', async () => {
    const actions = actionsOf();
    const { container } = await render({ actions, snapshot: snapshotOf({ playState: 'playing' }) });
    await click(button(container, 'Pause')!);
    await act(async () => {
      const select = Array.from(container.querySelectorAll('select')).find((item) => item.value === '1')!;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!;
      setter.call(select, '30');
      select.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    expect(actions.pause).toHaveBeenCalledTimes(1);
    expect(actions.setSpeed).toHaveBeenCalledWith(30);
    expect(button(container, 'Undo')?.disabled).toBe(true);     // neither is navigation history
  });
});

/**
 * B2d Phase 7A — history is recorded on the runtime's OUTCOME, never on intent.
 *
 * Every case below differs from its sibling in the block above by exactly one
 * thing: the navigation action reports that it did not apply. The page restates
 * no boundary, availability or bar rule to reach that conclusion.
 */
describe('ReplayPage — record on navigation outcome', () => {
  const undoAvailable = (c: HTMLElement) => button(c, 'Undo')?.disabled === false;

  it('records nothing when Step Forward is already at the end of the data', async () => {
    const actions = actionsOf();
    actions.stepForward = vi.fn(async () => false);
    const { container } = await render({ actions, snapshot: snapshotOf({ nowUtcMs: T0 + 10 * MINUTE }) });
    await click(button(container, 'Step Forward')!);
    expect(actions.stepForward).toHaveBeenCalledTimes(1);
    expect(undoAvailable(container)).toBe(false);
  });

  it('records nothing when Step Backward does not apply', async () => {
    const actions = actionsOf();
    actions.stepBackward = vi.fn(async () => false);
    const { container } = await render({ actions, snapshot: snapshotOf({ nowUtcMs: T0 + 10 * MINUTE }) });
    await click(button(container, 'Step Backward')!);
    expect(actions.stepBackward).toHaveBeenCalledTimes(1);
    expect(undoAvailable(container)).toBe(false);
  });

  async function submitGoTo(container: HTMLElement, utcMs: number) {
    await act(async () => {
      const input = container.querySelector<HTMLInputElement>('#replay-go-to')!;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, formatReplayGoToTime(utcMs));
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await click(button(container, 'Go To')!);
  }

  it('records nothing when a Go To does not apply', async () => {
    const actions = actionsOf();
    actions.goTo = vi.fn(async () => false);
    const { container } = await render({ actions, snapshot: snapshotOf({ nowUtcMs: T0 + 10 * MINUTE }) });
    await submitGoTo(container, T0 + 5 * MINUTE);
    expect(actions.goTo).toHaveBeenCalledWith(T0 + 5 * MINUTE);
    expect(undoAvailable(container)).toBe(false);
  });

  it('records nothing when a display-timeframe change is rejected', async () => {
    const actions = actionsOf();
    actions.setTimeframe = vi.fn(() => false);
    const { container } = await render({ actions, snapshot: snapshotOf({ timeframe: '1m' }) });
    await act(async () => {
      const select = Array.from(container.querySelectorAll('select')).find((item) => item.value === '1m')!;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!;
      setter.call(select, '5m');
      select.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    expect(actions.setTimeframe).toHaveBeenCalledWith('5m');
    expect(undoAvailable(container)).toBe(false);
  });

  // The applying sibling of this case is 'records a Select Bar navigation'
  // above; only one chart may exist per test, because the click subscription is
  // taken from the single mocked chart instance.
  it('records nothing when a Select Bar navigation does not apply', async () => {
    const actions = actionsOf();
    actions.goTo = vi.fn(async () => false);
    const { container } = await render({ actions });
    await click(button(container, 'Select Bar')!);
    await chartClick(T0 / 1000);
    await settle();
    expect(actions.goTo).toHaveBeenCalledTimes(1);
    expect(undoAvailable(container)).toBe(false);
  });

  it('records a context-menu Go To only when it applies', async () => {
    const actions = actionsOf();
    actions.goTo = vi.fn(async () => false);
    const view = await render({ actions, snapshot: snapshotOf({ nowUtcMs: T0 + 10 * MINUTE }) });
    await rightClickChart();
    const goToItem = Array.from(view.container.querySelectorAll<HTMLElement>('[role="menuitem"]'))
      .find((entry) => entry.textContent?.trim() === 'Go To This Bar')!;
    await click(goToItem);
    expect(actions.goTo).toHaveBeenCalledTimes(1);
    expect(undoAvailable(view.container)).toBe(false);
  });

  it('still records the PRE-command state, not the state it landed on', async () => {
    const actions = actionsOf();
    const view = await render({ actions, snapshot: snapshotOf({ nowUtcMs: T0 + 10 * MINUTE }) });
    await click(button(view.container, 'Step Forward')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 11 * MINUTE }) });
    await click(button(view.container, 'Undo')!);
    expect((actions.goTo as unknown as { mock: { calls: number[][] } }).mock.calls)
      .toEqual([[T0 + 10 * MINUTE]]);
  });
});

/**
 * B2d Phase 7A — the Undo/Redo TRANSACTION. Each of these fails against the
 * Phase-6B consume-before-navigate ordering, which spent the frame regardless.
 */
describe('ReplayPage — transactional Undo / Redo', () => {
  async function withOneUndoFrame(actions: ReplayPageProps['actions']) {
    const view = await render({ actions, snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE }) });
    await click(button(view.container, 'Step Forward')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 2 * MINUTE }) });
    return view;
  }

  it('keeps Undo available when its Go To does not apply', async () => {
    const actions = actionsOf();
    const view = await withOneUndoFrame(actions);
    (actions.goTo as unknown as { mockImplementation: (fn: () => Promise<boolean>) => void })
      .mockImplementation(async () => false);

    await click(button(view.container, 'Undo')!);
    expect(actions.goTo).toHaveBeenCalledWith(T0 + MINUTE);
    expect(button(view.container, 'Undo')?.disabled).toBe(false);   // the frame was not spent
    expect(button(view.container, 'Redo')?.disabled).toBe(true);    // and no redo was invented
  });

  it('keeps Redo available when its Go To does not apply', async () => {
    const actions = actionsOf();
    const view = await withOneUndoFrame(actions);
    await click(button(view.container, 'Undo')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE }) });
    expect(button(view.container, 'Redo')?.disabled).toBe(false);

    (actions.goTo as unknown as { mockImplementation: (fn: () => Promise<boolean>) => void })
      .mockImplementation(async () => false);
    await click(button(view.container, 'Redo')!);
    expect(button(view.container, 'Redo')?.disabled).toBe(false);   // still available
    expect(button(view.container, 'Undo')?.disabled).toBe(true);    // and not falsely advanced
  });

  it('consumes a successful transition exactly once', async () => {
    const actions = actionsOf();
    const view = await withOneUndoFrame(actions);
    await click(button(view.container, 'Undo')!);
    expect(button(view.container, 'Undo')?.disabled).toBe(true);
    expect(button(view.container, 'Redo')?.disabled).toBe(false);
    // Applying through the RAW actions records no extra frame of its own.
    expect((actions.goTo as unknown as { mock: { calls: number[][] } }).mock.calls)
      .toEqual([[T0 + MINUTE]]);
  });

  it('performs no session or execution command on a failed application', async () => {
    const sessions = sessionsOf();
    const actions = actionsOf();
    const view = await render({ actions, sessions, snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE }) });
    await click(button(view.container, 'Step Forward')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 2 * MINUTE }) });
    (actions.goTo as unknown as { mockImplementation: (fn: () => Promise<boolean>) => void })
      .mockImplementation(async () => false);
    await click(button(view.container, 'Undo')!);
    expect(sessions.enter).not.toHaveBeenCalled();
    expect(sessions.exit).not.toHaveBeenCalled();
    expect(sessions.complete).not.toHaveBeenCalled();
  });
});

/**
 * B2d Phase 7A — cross-timeframe atomicity. An Undo whose target changes BOTH
 * the display timeframe and the cursor is two runtime commands, and a half of it
 * must never survive while history still describes the world before it.
 */
describe('ReplayPage — cross-timeframe history transaction', () => {
  /** One frame recorded at 1m, then the page observes the runtime at 5m. */
  async function withTimeframeFrame(actions: ReplayPageProps['actions']) {
    const view = await render({ actions, snapshot: snapshotOf({ nowUtcMs: T0 + 10 * MINUTE, timeframe: '1m' }) });
    await act(async () => {
      const select = Array.from(view.container.querySelectorAll('select')).find((item) => item.value === '1m')!;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!;
      setter.call(select, '5m');
      select.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 12 * MINUTE, timeframe: '5m' }) });
    return view;
  }

  const timeframeCalls = (actions: ReplayPageProps['actions']) =>
    (actions.setTimeframe as unknown as { mock: { calls: string[][] } }).mock.calls.map((call) => call[0]);

  it('restores the display timeframe when the cursor half fails, and consumes nothing', async () => {
    const actions = actionsOf();
    const view = await withTimeframeFrame(actions);
    (actions.goTo as unknown as { mockImplementation: (fn: () => Promise<boolean>) => void })
      .mockImplementation(async () => false);

    await click(button(view.container, 'Undo')!);
    // Applied 1m, the cursor failed, so 5m is put back: the actual navigation
    // state matches the history that was NOT consumed.
    expect(timeframeCalls(actions)).toEqual(['5m', '1m', '5m']);
    expect(button(view.container, 'Undo')?.disabled).toBe(false);
    expect(button(view.container, 'Redo')?.disabled).toBe(true);
  });

  it('never issues the cursor command when the timeframe half is rejected', async () => {
    const actions = actionsOf();
    const view = await withTimeframeFrame(actions);
    (actions.setTimeframe as unknown as { mockImplementation: (fn: () => boolean) => void })
      .mockImplementation(() => false);
    const goToBefore = (actions.goTo as unknown as { mock: { calls: unknown[][] } }).mock.calls.length;

    await click(button(view.container, 'Undo')!);
    expect((actions.goTo as unknown as { mock: { calls: unknown[][] } }).mock.calls.length).toBe(goToBefore);
    expect(button(view.container, 'Undo')?.disabled).toBe(false);   // nothing consumed
    expect(button(view.container, 'Redo')?.disabled).toBe(true);
  });

  it('does not restore a previous context timeframe when the context changed mid-flight', async () => {
    let resolveGoTo!: (applied: boolean) => void;
    const actions = actionsOf();
    const view = await withTimeframeFrame(actions);
    (actions.goTo as unknown as { mockImplementation: (fn: () => Promise<boolean>) => void })
      .mockImplementation(() => new Promise<boolean>((resolve) => { resolveGoTo = resolve; }));

    await click(button(view.container, 'Undo')!);
    expect(timeframeCalls(actions)).toEqual(['5m', '1m']);          // timeframe half applied
    // The navigation context is replaced while the cursor half is still pending.
    await view.rerender({ snapshot: snapshotOf({
      nowUtcMs: T0 + 12 * MINUTE, timeframe: '1m',
      series: { root: 'ES', expiryYear: 2016, expiryMonth: 3, timeframe: '1m' },
    }) });
    await act(async () => { resolveGoTo(false); });

    expect(timeframeCalls(actions)).toEqual(['5m', '1m']);          // no stale restore
    expect(button(view.container, 'Undo')?.disabled).toBe(true);    // cleared history stays cleared
    expect(button(view.container, 'Redo')?.disabled).toBe(true);
  });

  it('commits nothing when the context is cleared while a cross-timeframe apply succeeds', async () => {
    let resolveGoTo!: (applied: boolean) => void;
    const actions = actionsOf();
    const view = await withTimeframeFrame(actions);
    (actions.goTo as unknown as { mockImplementation: (fn: () => Promise<boolean>) => void })
      .mockImplementation(() => new Promise<boolean>((resolve) => { resolveGoTo = resolve; }));

    await click(button(view.container, 'Undo')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 12 * MINUTE, timeframe: '5m', importing: true }) });
    await act(async () => { resolveGoTo(true); });
    expect(button(view.container, 'Undo')?.disabled).toBe(true);
    expect(button(view.container, 'Redo')?.disabled).toBe(true);
  });
});

/**
 * Replay UX Refresh UX-1 — the single Play/Pause transport control.
 *
 * An isolated INTERACTION change: the released pair became one button whose
 * face, accessible name and handler follow the current action. These assert the
 * merged contract itself. The released HISTORY semantics it must not disturb
 * are proven by their own existing tests and are deliberately not restated
 * here — `ReplayPage — playback history` still exercises the pre-play
 * checkpoint through this same control, and `does not record Pause or a speed
 * change` still proves Pause creates no navigation frame.
 */
describe('ReplayPage — single Play/Pause transport control', () => {
  it('offers only Play, never a simultaneous Pause, while not playing', async () => {
    const { container } = await render();
    expect(button(container, 'Play')).toBeDefined();
    expect(button(container, 'Pause')).toBeUndefined();
    expect(Array.from(container.querySelectorAll('button'))
      .filter((item) => item.getAttribute('aria-label') === 'Play')).toHaveLength(1);
  });

  it('offers only Pause, never a simultaneous Play, while playing', async () => {
    const { container } = await render({ snapshot: snapshotOf({ playState: 'playing' }) });
    expect(button(container, 'Pause')).toBeDefined();
    expect(button(container, 'Play')).toBeUndefined();
    expect(Array.from(container.querySelectorAll('button'))
      .filter((item) => item.getAttribute('aria-label') === 'Pause')).toHaveLength(1);
  });

  it('invokes the released Play path exactly once while not playing', async () => {
    const actions = actionsOf();
    const { container } = await render({ actions });
    await click(button(container, 'Play')!);
    expect(actions.play).toHaveBeenCalledTimes(1);
    expect(actions.pause).not.toHaveBeenCalled();
  });

  it('invokes the released Pause path exactly once while playing', async () => {
    const actions = actionsOf();
    const { container } = await render({ actions, snapshot: snapshotOf({ playState: 'playing' }) });
    await click(button(container, 'Pause')!);
    expect(actions.pause).toHaveBeenCalledTimes(1);
    expect(actions.play).not.toHaveBeenCalled();
  });

  /**
   * The SAME element carries both faces. This is what makes the transition an
   * in-place update rather than a swap of two controls, so keyboard focus and
   * the control's position survive a play/pause round trip. jsdom proves the
   * element identity; it proves nothing about the absence of a visual jump.
   */
  it('keeps one element across the whole play → pause → play round trip', async () => {
    const view = await render();
    const control = button(view.container, 'Play')!;

    await view.rerender({ snapshot: snapshotOf({ playState: 'playing' }) });
    expect(control.getAttribute('aria-label')).toBe('Pause');
    expect(control.getAttribute('title')).toBe('Pause');
    expect(control.isConnected).toBe(true);

    await view.rerender({ snapshot: snapshotOf({ playState: 'paused' }) });
    expect(control.getAttribute('aria-label')).toBe('Play');
    expect(control.getAttribute('title')).toBe('Play');
    expect(control.isConnected).toBe(true);
  });

  /** Deliberately an action button, not a persistent pressed/unpressed toggle. */
  it('carries no aria-pressed in either state', async () => {
    const view = await render();
    expect(button(view.container, 'Play')!.hasAttribute('aria-pressed')).toBe(false);
    await view.rerender({ snapshot: snapshotOf({ playState: 'playing' }) });
    expect(button(view.container, 'Pause')!.hasAttribute('aria-pressed')).toBe(false);
  });

  /*
   * Enablement is the exact merge of the two released expressions, so the two
   * halves that survive are the only ones that can still be reached.
   */
  it('disables Play while the runtime is loading, and fires nothing', async () => {
    const actions = actionsOf();
    const { container } = await render({ actions, snapshot: snapshotOf({ loading: true }) });
    const control = button(container, 'Play')!;
    expect(control.disabled).toBe(true);        // genuinely disabled, not merely styled
    await click(control);
    expect(actions.play).not.toHaveBeenCalled();
  });

  it('keeps Pause enabled while playing, including during a load', async () => {
    const { container } = await render({ snapshot: snapshotOf({ playState: 'playing', loading: true }) });
    expect(button(container, 'Pause')!.disabled).toBe(false);
  });

  it('leaves Step Forward and the surrounding controls untouched', async () => {
    const view = await render();
    const unchanged = () => {
      expect(button(view.container, 'Step Forward')?.disabled).toBe(false);
      expect(button(view.container, 'Step Backward')).toBeDefined();
      expect(button(view.container, 'Undo')).toBeDefined();
      expect(button(view.container, 'Redo')).toBeDefined();
      expect(button(view.container, 'Select Bar')).toBeDefined();
      expect(goToInputs(view.container)).toHaveLength(1);
      expect(readouts(view.container)).toHaveLength(1);
    };
    unchanged();
    await view.rerender({ snapshot: snapshotOf({ playState: 'playing' }) });
    unchanged();
  });
});

describe('ReplayPage — playback history', () => {
  it('records one pre-play checkpoint and no playback frame', async () => {
    const actions = actionsOf();
    const view = await render({ actions, snapshot: snapshotOf({ nowUtcMs: T0 + 5 * MINUTE }) });
    await click(button(view.container, 'Play')!);
    expect(actions.play).toHaveBeenCalledTimes(1);

    // Playback publishes many cursors; none of them is a history frame.
    for (const minute of [6, 7, 8, 9]) {
      await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + minute * MINUTE, playState: 'playing' }) });
    }
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 9 * MINUTE, playState: 'paused' }) });
    await click(button(view.container, 'Undo')!);
    expect((actions.goTo as unknown as { mock: { calls: number[][] } }).mock.calls)
      .toEqual([[T0 + 5 * MINUTE]]);
    expect(button(view.container, 'Undo')?.disabled).toBe(true);   // exactly one frame existed
  });

  it('records one frame for two immediate Play requests in the same run', async () => {
    const actions = actionsOf();
    const view = await render({ actions, snapshot: snapshotOf({ nowUtcMs: T0 + 5 * MINUTE }) });
    await click(button(view.container, 'Play')!);
    await click(button(view.container, 'Play')!);
    expect(actions.play).toHaveBeenCalledTimes(2);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 9 * MINUTE, playState: 'paused' }) });
    await click(button(view.container, 'Undo')!);
    expect(button(view.container, 'Undo')?.disabled).toBe(true);   // not two identical frames
  });

  it('records a new checkpoint for a second explicit playback run', async () => {
    const actions = actionsOf();
    const view = await render({ actions, snapshot: snapshotOf({ nowUtcMs: T0 + 5 * MINUTE }) });
    await click(button(view.container, 'Play')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 9 * MINUTE, playState: 'playing' }) });
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 9 * MINUTE, playState: 'paused' }) });
    await click(button(view.container, 'Play')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 12 * MINUTE, playState: 'paused' }) });

    await click(button(view.container, 'Undo')!);
    await click(button(view.container, 'Undo')!);
    expect((actions.goTo as unknown as { mock: { calls: number[][] } }).mock.calls)
      .toEqual([[T0 + 9 * MINUTE], [T0 + 5 * MINUTE]]);
  });
});

describe('ReplayPage — Undo / Redo semantics', () => {
  it('walks a three-step history back and forward', async () => {
    const actions = actionsOf();
    const view = await render({ actions, snapshot: snapshotOf({ nowUtcMs: T0 + 1 * MINUTE }) });   // A
    await click(button(view.container, 'Step Forward')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 2 * MINUTE }) });                  // B
    await click(button(view.container, 'Step Forward')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 3 * MINUTE }) });                  // C
    await click(button(view.container, 'Step Forward')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 4 * MINUTE }) });                  // D

    const goTo = actions.goTo as unknown as { mock: { calls: number[][] } };
    await click(button(view.container, 'Undo')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 3 * MINUTE }) });
    await click(button(view.container, 'Undo')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 2 * MINUTE }) });
    await click(button(view.container, 'Undo')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 1 * MINUTE }) });
    expect(goTo.mock.calls).toEqual([[T0 + 3 * MINUTE], [T0 + 2 * MINUTE], [T0 + 1 * MINUTE]]);
    expect(button(view.container, 'Undo')?.disabled).toBe(true);   // deterministic boundary

    await click(button(view.container, 'Redo')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 2 * MINUTE }) });
    await click(button(view.container, 'Redo')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 3 * MINUTE }) });
    await click(button(view.container, 'Redo')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 4 * MINUTE }) });
    expect(goTo.mock.calls.slice(3)).toEqual([[T0 + 2 * MINUTE], [T0 + 3 * MINUTE], [T0 + 4 * MINUTE]]);
    expect(button(view.container, 'Redo')?.disabled).toBe(true);
  });

  it('clears Redo when a new navigation happens after an Undo', async () => {
    const actions = actionsOf();
    const view = await render({ actions, snapshot: snapshotOf({ nowUtcMs: T0 + 1 * MINUTE }) });
    await click(button(view.container, 'Step Forward')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 2 * MINUTE }) });
    await click(button(view.container, 'Undo')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 1 * MINUTE }) });
    expect(button(view.container, 'Redo')?.disabled).toBe(false);

    await click(button(view.container, 'Step Forward')!);
    expect(button(view.container, 'Redo')?.disabled).toBe(true);
  });

  it('never invokes a session or execution command', async () => {
    const sessions = sessionsOf();
    const actions = actionsOf();
    const view = await render({ actions, sessions, snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE }) });
    await click(button(view.container, 'Step Forward')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 2 * MINUTE }) });
    await click(button(view.container, 'Undo')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE }) });
    await click(button(view.container, 'Redo')!);
    expect(sessions.enter).not.toHaveBeenCalled();
    expect(sessions.exit).not.toHaveBeenCalled();
    expect(sessions.complete).not.toHaveBeenCalled();
    expect(sessions.selectSession).not.toHaveBeenCalled();
    expect(sessions.createCurrentSession).not.toHaveBeenCalled();
  });

  it('serializes a rapid double Undo while the first application is pending', async () => {
    let resolveGoTo!: (applied: boolean) => void;
    const actions = actionsOf();
    actions.goTo = vi.fn(() => new Promise<boolean>((resolve) => { resolveGoTo = resolve; }));
    const view = await render({ actions, snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE }) });
    await click(button(view.container, 'Step Forward')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 2 * MINUTE }) });
    await click(button(view.container, 'Step Forward')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 3 * MINUTE }) });

    await click(button(view.container, 'Undo')!);
    await click(button(view.container, 'Undo')!);          // ignored while pending
    expect(actions.goTo).toHaveBeenCalledTimes(1);
    expect(button(view.container, 'Undo')?.disabled).toBe(true);

    await act(async () => { resolveGoTo(true); });
    expect(button(view.container, 'Undo')?.disabled).toBe(false);   // guard released
    await click(button(view.container, 'Undo')!);
    expect(actions.goTo).toHaveBeenCalledTimes(2);
  });

  it('releases the serialization guard when the application fails or rejects', async () => {
    const actions = actionsOf();
    actions.goTo = vi.fn(async () => false);
    const view = await render({ actions, snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE }) });
    await click(button(view.container, 'Step Forward')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 2 * MINUTE }) });

    await click(button(view.container, 'Undo')!);
    expect(button(view.container, 'Undo')?.disabled).toBe(false);   // guard released, frame kept

    actions.goTo = vi.fn(async () => { throw new Error('unexpected'); });
    await click(button(view.container, 'Undo')!);
    expect(button(view.container, 'Undo')?.disabled).toBe(false);   // no unhandled rejection, no lock
  });
});

describe('ReplayPage — history clearing', () => {
  async function withOneFrame(overrides: Partial<ReplayPageProps> = {}) {
    const actions = actionsOf();
    const view = await render({ actions, snapshot: snapshotOf({ nowUtcMs: T0 + 2 * MINUTE }), ...overrides });
    await click(button(view.container, 'Step Forward')!);
    expect(button(view.container, 'Undo')?.disabled).toBe(false);
    return { ...view, actions };
  }

  it('clears when the active session changes and when it becomes null', async () => {
    const session = sessionStub('session-a');
    const other = sessionStub('session-b');
    const view = await withOneFrame({ sessions: sessionsOf({ activeSession: session }) });
    await view.rerender({ sessions: sessionsOf({ activeSession: other }) });
    expect(button(view.container, 'Undo')?.disabled).toBe(true);

    const leaving = await withOneFrame({ sessions: sessionsOf({ activeSession: session }) });
    await leaving.rerender({ sessions: sessionsOf({ activeSession: null }) });
    expect(button(leaving.container, 'Undo')?.disabled).toBe(true);
  });

  it('clears when the futures series contract changes', async () => {
    const view = await withOneFrame();
    await view.rerender({ snapshot: snapshotOf({
      nowUtcMs: T0 + 2 * MINUTE,
      series: { root: 'ES', expiryYear: 2016, expiryMonth: 3, timeframe: '1m' },
    }) });
    expect(button(view.container, 'Undo')?.disabled).toBe(true);
  });

  it('clears when an import begins', async () => {
    const view = await withOneFrame();
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 2 * MINUTE, importing: true }) });
    expect(button(view.container, 'Undo')?.disabled).toBe(true);
  });

  it('does NOT clear for a display-timeframe change, Focus, or form state', async () => {
    const view = await withOneFrame();
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 2 * MINUTE, timeframe: '5m' }) });
    expect(button(view.container, 'Undo')?.disabled).toBe(false);

    await click(button(view.container, 'Focus')!);
    await click(button(view.container, 'Exit Focus')!);
    // UX-2A-ii-b2 — the Float press that used to stand here is gone with the
    // control; the equivalent workspace change is now a viewport crossing, and
    // it is proven not to clear history in the responsive describe below.
    await click(button(view.container, 'Select Bar')!);
    const quantity = view.container.querySelector<HTMLInputElement>('[data-replay-quick-trade] input')!;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(quantity, '3');
      quantity.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    expect(button(view.container, 'Undo')?.disabled).toBe(false);
  });

  it('keeps a cleared history cleared when a stale application resolves late', async () => {
    let resolveGoTo!: (applied: boolean) => void;
    const actions = actionsOf();
    actions.goTo = vi.fn(() => new Promise<boolean>((resolve) => { resolveGoTo = resolve; }));
    const session = sessionStub('session-a');
    const view = await render({
      actions, sessions: sessionsOf({ activeSession: session }),
      snapshot: snapshotOf({ nowUtcMs: T0 + 2 * MINUTE }),
    });
    await click(button(view.container, 'Step Forward')!);
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + 3 * MINUTE }) });
    await click(button(view.container, 'Undo')!);          // application pending

    await view.rerender({ sessions: sessionsOf({ activeSession: null }) });
    await act(async () => { resolveGoTo(true); });
    // The navigation SUCCEEDED, and its transition is still not committed: the
    // context it belonged to no longer exists.
    expect(button(view.container, 'Undo')?.disabled).toBe(true);
    expect(button(view.container, 'Redo')?.disabled).toBe(true);
  });

  it('drops a slow successful navigation whose context was cleared mid-flight', async () => {
    let resolveStep!: (applied: boolean) => void;
    const actions = actionsOf();
    actions.stepForward = vi.fn(() => new Promise<boolean>((resolve) => { resolveStep = resolve; }));
    const view = await render({
      actions, sessions: sessionsOf({ activeSession: sessionStub('session-a') }),
      snapshot: snapshotOf({ nowUtcMs: T0 + 2 * MINUTE }),
    });
    await click(button(view.container, 'Step Forward')!);
    await view.rerender({ sessions: sessionsOf({ activeSession: null }) });
    await act(async () => { resolveStep(true); });
    // A pre-state from the previous navigation context never seeds the new one.
    expect(button(view.container, 'Undo')?.disabled).toBe(true);
  });
});

/**
 * Replay UX Refresh UX-3 — EXACTLY ONE READOUT, ALWAYS.
 *
 * The single-instance claim is the one a duplicated-overlay bug would break
 * silently, so it is asserted across every axis that could plausibly produce a
 * second copy: the Focus transition, and the responsive breakpoint.
 *
 * Both hold for the same STRUCTURAL reason, and that reason is what these tests
 * really pin down. The readout lives inside the chart-region wrapper; Focus is a
 * style swap on an ancestor that never unmounts that wrapper, and the readout
 * observes no breakpoint at all. There is no portal, no Focus-specific copy and
 * no responsive branch — so there is nothing that COULD fork into two.
 */
describe('ReplayPage — one time readout', () => {
  /*
   * UX-4R — the OWNER changed, the single-instance claim did not. The readout
   * moved from the chart-region wrapper to the chart status row; both survive a
   * Focus toggle without unmounting, so the structural reason there can only
   * ever be one of these is exactly the same as it was.
   */
  const only = (c: HTMLElement) => {
    const found = readouts(c);
    expect(found).toHaveLength(1);
    expect(c.querySelector<HTMLElement>('[data-replay-chart-status]')!.contains(found[0])).toBe(true);
    expect(chartRegion(c).contains(found[0])).toBe(false);
    return found[0];
  };

  it('keeps one, in the status row, across the whole Focus round trip', async () => {
    const { container } = await render();
    only(container);

    await click(button(container, 'Focus')!);
    expect(container.querySelector('[data-replay-focus-layer]')).not.toBeNull();
    only(container);

    await click(button(container, 'Exit Focus')!);
    expect(container.querySelector('[data-replay-focus-layer]')).toBeNull();
    only(container);
  });

  /*
   * The readout does NOT return to the secondary row on narrow viewports, and
   * gains no second copy there. The transport docks out of the chart's floating
   * band below the breakpoint; the readout simply does not react.
   */
  it('keeps one, in the status row, on both sides of the breakpoint', async () => {
    const { container } = await render();
    expect(toolbar(container).getAttribute('data-replay-toolbar-mode')).toBe('floating');
    only(container);

    Object.defineProperty(window, 'innerWidth', { value: 500, configurable: true });
    await act(async () => { window.dispatchEvent(new window.Event('resize')); });
    expect(toolbar(container).getAttribute('data-replay-toolbar-mode')).toBe('docked');
    const narrow = only(container);
    expect(secondary(container).contains(narrow)).toBe(false);
    // UX-4R — nothing to re-measure any more. The label is flow content in a
    // right-aligned row, so it carries no width-class-sensitive geometry at all;
    // that it declares none is the assertion that replaces the old inset.
    expect(narrow.style.right).toBe('');
    expect(narrow.style.position).toBe('');
  });
});

describe('ReplayPage — Focus Mode', () => {
  it('opens an application-level fixed layer without touching the Fullscreen API', async () => {
    const requestFullscreen = vi.fn();
    Object.defineProperty(Element.prototype, 'requestFullscreen', { value: requestFullscreen, configurable: true });
    const { container } = await render();
    expect(container.querySelector('[data-replay-focus-layer]')).toBeNull();

    await click(button(container, 'Focus')!);
    const layer = container.querySelector<HTMLElement>('[data-replay-focus-layer]')!;
    expect(layer.style.position).toBe('fixed');
    expect(requestFullscreen).not.toHaveBeenCalled();
    expect(document.fullscreenElement ?? null).toBeNull();
  });

  /**
   * B2d Phase 9A — the Focus STACKING contract.
   *
   * jsdom performs no compositing, so this asserts only the explicit style
   * contract: Focus must declare a stacking value above the released app
   * header's 100, and below the released overlays that must stay reachable.
   * Real paint/hit-testing order is proven by browser re-acceptance, not here.
   */
  it('declares a stacking value above the released app header', async () => {
    const { container } = await render();
    await click(button(container, 'Focus')!);
    const layer = container.querySelector<HTMLElement>('[data-replay-focus-layer]')!;
    const zIndex = Number(layer.style.zIndex);
    expect(FOCUS_LAYER_Z_INDEX).toBe(zIndex);
    expect(zIndex).toBeGreaterThan(100);        // released Header.tsx
    expect(zIndex).toBeLessThan(200);           // released UserMenu / Modal / ConfirmDialog
  });

  it('preserves the live component tree across enter and exit', async () => {
    const { container } = await render();
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);

    await click(button(container, 'Focus')!);
    // One chart, one quick trade, one toolbar, panel still mounted.
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
    expect(chartMocks.createSeriesMarkers).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll('[aria-label="Historical replay candlestick chart"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-replay-quick-trade]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-replay-toolbar]')).toHaveLength(1);
    expect(container.querySelector('[data-replay-region="secondary"]')!.getAttribute('aria-hidden')).toBe('true');

    await click(button(container, 'Exit Focus')!);
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
    expect(chartMocks.chart.remove).not.toHaveBeenCalled();
    expect(container.querySelector('[data-replay-focus-layer]')).toBeNull();
  });

  it('keeps the shared order inputs and performs no session action when toggling', async () => {
    const sessions = sessionsOf();
    const { container } = await render({ sessions });
    const quantity = container.querySelector<HTMLInputElement>('[data-replay-quick-trade] input')!;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(quantity, '5');
      quantity.dispatchEvent(new window.Event('input', { bubbles: true }));
    });

    await click(button(container, 'Focus')!);
    await click(button(container, 'Exit Focus')!);
    expect(container.querySelector<HTMLInputElement>('[data-replay-quick-trade] input')!.value).toBe('5');
    expect(sessions.enter).not.toHaveBeenCalled();
    expect(sessions.exit).not.toHaveBeenCalled();
    expect(sessions.selectSession).not.toHaveBeenCalled();
  });

  it('exits on Escape', async () => {
    const { container } = await render();
    await click(button(container, 'Focus')!);
    expect(container.querySelector('[data-replay-focus-layer]')).not.toBeNull();
    await pressEscape();
    expect(container.querySelector('[data-replay-focus-layer]')).toBeNull();
  });

  it('gives the first Escape to an open context menu and keeps Focus', async () => {
    const { container } = await render();
    await click(button(container, 'Focus')!);
    await rightClickChart();
    expect(container.querySelector('[role="menu"]')).not.toBeNull();

    await pressEscape();
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(container.querySelector('[data-replay-focus-layer]')).not.toBeNull();   // focus survives

    await pressEscape();
    expect(container.querySelector('[data-replay-focus-layer]')).toBeNull();
  });

  it('keeps exactly one toolbar available in Focus', async () => {
    const { container } = await render();
    await click(button(container, 'Focus')!);
    expect(container.querySelectorAll('[data-replay-toolbar]')).toHaveLength(1);
    expect(goToInputs(container)).toHaveLength(1);
    expect(button(container, 'Step Backward')).toBeDefined();
  });

  /**
   * Replay UX Refresh UX-2A-i — the secondary controls must stay REACHABLE in
   * Focus, and must be the SAME single instance. A duplicated tree or a
   * focus-specific mode would show up here as a second row.
   */
  it('keeps exactly one reachable secondary row in Focus', async () => {
    const { container } = await render();
    const before = secondary(container);
    await click(button(container, 'Focus')!);
    expect(container.querySelectorAll('[data-replay-secondary-controls]')).toHaveLength(1);
    // The very same element, never unmounted and re-created for Focus.
    expect(secondary(container)).toBe(before);
    expect(secondary(container).isConnected).toBe(true);
    // Every control the Focus decision requires stays reachable.
    for (const label of ['Go To', 'Undo', 'Redo', 'Exit Focus']) {
      expect(button(container, label), label).toBeDefined();
      expect(secondary(container).contains(button(container, label)!), label).toBe(true);
    }
    // The focused layer really is the ancestor, so nothing is stranded outside it.
    const layer = container.querySelector('[data-replay-focus-layer]')!;
    expect(layer.contains(secondary(container))).toBe(true);
  });

  it('leaves Focus through the secondary row and restores the normal row', async () => {
    const { container } = await render();
    await click(button(container, 'Focus')!);
    expect(button(container, 'Focus')).toBeUndefined();
    await click(button(container, 'Exit Focus')!);
    expect(container.querySelector('[data-replay-focus-layer]')).toBeNull();
    expect(container.querySelectorAll('[data-replay-secondary-controls]')).toHaveLength(1);
    expect(button(container, 'Focus')).toBeDefined();
  });
});

/**
 * Replay UX Refresh UX-4 — CHART SETTINGS, at the level that composes it.
 *
 * `ReplaySettings.test.tsx` proves the surface in isolation and
 * `ReplayChart.test.tsx` proves the live-update contract. What only this file
 * can prove is that the real page owns ONE gear, hangs it on the chart region
 * rather than on the transport, insets it by the SAME published price-scale
 * width UX-3 already measures, and threads the supplied settings authority
 * through to it.
 */
describe('ReplayPage — chart settings', () => {
  const gears = (c: HTMLElement) =>
    Array.from(c.querySelectorAll<HTMLButtonElement>('button[aria-label="Chart settings"]'));
  const settingsSurfaces = (c: HTMLElement) =>
    Array.from(c.querySelectorAll<HTMLElement>('[data-replay-chart-settings]'));

  it('renders exactly one gear', async () => {
    const { container } = await render();
    expect(gears(container)).toHaveLength(1);
  });

  it('renders exactly one settings surface', async () => {
    const { container } = await render();
    expect(settingsSurfaces(container)).toHaveLength(1);
  });

  /* Chart furniture: it belongs to the chart region, with the other overlays. */
  it('hangs the gear on the chart region', async () => {
    const { container } = await render();
    expect(chartRegion(container).contains(gears(container)[0])).toBe(true);
  });

  /*
   * THE TRANSPORT IS CLOSED. UX-2A froze the primary strip at six user-facing
   * controls in one order; a gear there would be a seventh.
   */
  it('keeps the gear out of the transport', async () => {
    const { container } = await render();
    expect(toolbar(container).contains(gears(container)[0])).toBe(false);
  });

  it('keeps the gear out of the secondary row', async () => {
    const { container } = await render();
    expect(secondary(container).contains(gears(container)[0])).toBe(false);
  });

  /*
   * UX-4R — the SCALE CORNER, wired to the same UX-3 publication the page
   * already held. The number is now the corner's WIDTH rather than an inset, so
   * the cell tracks the price-scale column instead of floating beside it.
   */
  it('pins the corner to the chart widget bottom-right', async () => {
    const { container } = await render();
    expect(settingsSurfaces(container)[0].style.right).toBe('0px');
    expect(settingsSurfaces(container)[0].style.bottom).toBe('0px');
  });

  it('sizes the corner from the published price-scale width', async () => {
    const { container } = await render();
    // The chart mock publishes 100 through the accepted UX-3 channel.
    expect(settingsSurfaces(container)[0].style.width).toBe('100px');
    expect(settingsSurfaces(container)[0].style.height)
      .toBe(`${REPLAY_TIME_SCALE_RESERVE_PX}px`);
  });

  it('resizes the corner when the axis re-measures', async () => {
    const view = await render();
    chartMocks.priceScaleWidth.mockReturnValue(140);
    await act(async () => {
      const publish = chartMocks.subscribeSizeChange.mock.calls[0][0] as () => void;
      publish();
    });
    expect(settingsSurfaces(view.container)[0].style.width).toBe('140px');
  });

  /* The rejected UX-4 placement must not survive: the gear is off the plot. */
  it('no longer floats the gear at the top of the plot', async () => {
    const { container } = await render();
    expect(settingsSurfaces(container)[0].style.top).toBe('');
  });

  /* The UX-3 readout is unaffected by the arrival of a second corner overlay. */
  it('leaves exactly one time readout', async () => {
    const { container } = await render();
    expect(readouts(container)).toHaveLength(1);
  });
});

describe('ReplayPage — chart settings wiring', () => {
  const gear = (c: HTMLElement) =>
    c.querySelector<HTMLButtonElement>('button[aria-label="Chart settings"]')!;
  const popover = (c: HTMLElement) =>
    c.querySelector<HTMLElement>('[data-replay-chart-settings-popover]');

  it('opens the popover from the gear', async () => {
    const { container } = await render();
    expect(popover(container)).toBeNull();
    await click(gear(container));
    expect(popover(container)).not.toBeNull();
  });

  it('closes it again from the gear', async () => {
    const { container } = await render();
    await click(gear(container));
    await click(gear(container));
    expect(popover(container)).toBeNull();
  });

  /*
   * UX-5B — the gear leads to the price-scale MENU now. The candle colours were
   * not removed from the product, they moved to More settings… > Symbol, which
   * the Full Chart Settings suites below still prove.
   */
  it('opens the scale menu rather than candle colours', async () => {
    const { container } = await render();
    await click(gear(container));
    expect(popover(container)!.querySelector('[data-replay-scale-menu]')).not.toBeNull();
    expect(container.querySelectorAll('input[type="color"]')).toHaveLength(0);
  });

  it('shows the supplied scale settings in the menu', async () => {
    const { container } = await render({
      settings: { ...DEFAULT_SETTINGS, replayPriceScaleMode: 'logarithmic' },
    });
    await click(gear(container));
    expect(container.querySelector('[data-replay-menu-mode="logarithmic"]')!
      .getAttribute('aria-checked')).toBe('true');
  });

  /* The page owns no settings authority: an edit leaves through the one supplied. */
  it('routes a menu edit to the supplied settings updater', async () => {
    const onUpdateSettings = vi.fn();
    const { container } = await render({ onUpdateSettings });
    await click(gear(container));
    await click(container.querySelector('[data-replay-menu-mode="percentage"]')!);
    expect(onUpdateSettings).toHaveBeenCalledWith({ replayPriceScaleMode: 'percentage' });
  });

  /*
   * The appearance reaches the CHART, not just the popover. The released
   * colours are what the series is created with, which is the default-parity
   * guarantee stated where the page actually composes it.
   */
  it('creates the series with the supplied candle colours', async () => {
    await render({
      settings: { ...DEFAULT_SETTINGS, replayUpColor: '#0a0b0c' },
    });
    const options = chartMocks.chart.addSeries.mock.calls[0][1] as Record<string, unknown>;
    expect(options.upColor).toBe('#0a0b0c');
  });

  /*
   * UX-5B — a settings write now re-applies BOTH resolved objects, because both
   * are memoised on the settings identity and that identity changes on any
   * write. That is the released UX-4 behaviour extended, not altered: the two
   * calls carry disjoint keys, so neither can erase the other, and the chart and
   * series are still built exactly once.
   */
  it('applies a changed colour to the existing series without rebuilding it', async () => {
    const view = await render();
    await view.rerender({ settings: { ...DEFAULT_SETTINGS, replayUpColor: '#0a0b0c' } });
    const applied = chartMocks.seriesApplyOptions.mock.calls.map(([options]) => options as Record<string, unknown>);
    expect(applied.some((options) => options.upColor === '#0a0b0c')).toBe(true);
    expect(applied.some((options) => 'priceLineVisible' in options)).toBe(true);
    expect(applied.every((options) => !('upColor' in options && 'priceLineVisible' in options))).toBe(true);
    expect(chartMocks.chart.addSeries).toHaveBeenCalledTimes(1);
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
  });
});

/**
 * UX-4 — THE ESCAPE ORDER.
 *
 * Focus already stood down for the context menu. The settings popover joins
 * that set on exactly the released terms: the transient surface owns the first
 * Escape, and the next one leaves Focus. Nothing about the context menu changes.
 */
describe('ReplayPage — chart settings inside Focus', () => {
  const gear = (c: HTMLElement) =>
    c.querySelector<HTMLButtonElement>('button[aria-label="Chart settings"]')!;
  const popover = (c: HTMLElement) =>
    c.querySelector<HTMLElement>('[data-replay-chart-settings-popover]');

  async function focusedWithSettingsOpen() {
    const view = await render();
    await click(button(view.container, 'Focus')!);
    expect(toggleState(view.container, 'focus')).toBe('true');
    await click(gear(view.container));
    expect(popover(view.container)).not.toBeNull();
    return view;
  }

  it('keeps one reachable gear while focused', async () => {
    const view = await render();
    await click(button(view.container, 'Focus')!);
    expect(view.container.querySelectorAll('button[aria-label="Chart settings"]')).toHaveLength(1);
  });

  it('closes the settings on the first Escape', async () => {
    const view = await focusedWithSettingsOpen();
    await pressEscape();
    expect(popover(view.container)).toBeNull();
  });

  it('keeps Focus active on that first Escape', async () => {
    const view = await focusedWithSettingsOpen();
    await pressEscape();
    expect(toggleState(view.container, 'focus')).toBe('true');
  });

  it('leaves Focus on the second Escape', async () => {
    const view = await focusedWithSettingsOpen();
    await pressEscape();
    await pressEscape();
    expect(toggleState(view.container, 'focus')).toBe('false');
  });

  /* With no settings open, Escape leaves Focus exactly as it always did. */
  it('leaves Focus on the first Escape when no settings are open', async () => {
    const view = await render();
    await click(button(view.container, 'Focus')!);
    await pressEscape();
    expect(toggleState(view.container, 'focus')).toBe('false');
  });
});

/**
 * Replay UX Refresh UX-5B — THE QUICK SCALE MENU, as composed.
 *
 * `ReplayScaleSettingsMenu.test.tsx` proves the rows and `ReplayChart.test.tsx`
 * proves the live application. What only this file can prove is the wiring: that
 * the page resolves the persisted settings through the scale authority, hands
 * the result to the chart, and connects the menu's Auto row to the command the
 * chart publishes — with no second settings store anywhere in between.
 */
describe('ReplayPage — Quick scale menu', () => {
  const gear = (c: HTMLElement) =>
    c.querySelector<HTMLButtonElement>('button[aria-label="Chart settings"]')!;

  it('resolves the released display for the released settings', async () => {
    await render();
    const options = chartMocks.createChart.mock.calls[0][1] as Record<string, unknown>;
    expect(options.rightPriceScale).toEqual({ mode: 0, invertScale: false, alignLabels: true });
  });

  it('resolves a stored mode through to the chart', async () => {
    await render({ settings: { ...DEFAULT_SETTINGS, replayPriceScaleMode: 'percentage' } });
    const options = chartMocks.createChart.mock.calls[0][1] as Record<string, unknown>;
    expect(options.rightPriceScale).toMatchObject({ mode: 2 });
  });

  it('resolves a malformed stored mode to the released one', async () => {
    await render({ settings: { ...DEFAULT_SETTINGS, replayPriceScaleMode: 'sideways' as never } });
    const options = chartMocks.createChart.mock.calls[0][1] as Record<string, unknown>;
    expect(options.rightPriceScale).toMatchObject({ mode: 0 });
  });

  it('applies a changed mode to the existing chart rather than rebuilding it', async () => {
    const view = await render();
    await view.rerender({ settings: { ...DEFAULT_SETTINGS, replayPriceScaleMode: 'logarithmic' } });
    expect(chartMocks.priceScaleApplyOptions).toHaveBeenCalledWith(
      { mode: 1, invertScale: false, alignLabels: true });
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
    expect(chartMocks.chart.addSeries).toHaveBeenCalledTimes(1);
  });

  it('carries the display half into the series at creation', async () => {
    await render({ settings: { ...DEFAULT_SETTINGS, replayPriceLineVisible: false } });
    const options = chartMocks.chart.addSeries.mock.calls[0][1] as Record<string, unknown>;
    expect(options.priceLineVisible).toBe(false);
    expect(options.lastValueVisible).toBe(true);
  });

  /* The Auto row runs the chart's command; nothing is written to settings. */
  it('runs the chart Auto command from the menu', async () => {
    const onUpdateSettings = vi.fn();
    const { container } = await render({ onUpdateSettings });
    await click(gear(container));
    await click(container.querySelector('[data-replay-menu-action="auto"]')!);
    expect(chartMocks.setAutoScale).toHaveBeenCalledWith(true);
    expect(onUpdateSettings).not.toHaveBeenCalled();
  });

  it('offers exactly one Auto row', async () => {
    const { container } = await render();
    await click(gear(container));
    expect(container.querySelectorAll('[data-replay-menu-action="auto"]')).toHaveLength(1);
  });

  /* The submenu belongs to the menu, so closing the surface disposes of it. */
  it('forgets an open submenu when the menu closes', async () => {
    const { container } = await render();
    await click(gear(container));
    await click(container.querySelector('[data-replay-submenu-parent="labels"]')!);
    expect(container.querySelectorAll('[data-replay-scale-menu-flyout]')).toHaveLength(1);
    await click(gear(container));
    await click(gear(container));
    expect(container.querySelectorAll('[data-replay-scale-menu-flyout]')).toHaveLength(0);
  });

  it('leaves no submenu behind when Full Settings is opened', async () => {
    const { container } = await render();
    await click(gear(container));
    await click(container.querySelector('[data-replay-submenu-parent="lines"]')!);
    await click(Array.from(container.querySelectorAll('button'))
      .find((b) => b.textContent?.trim() === 'More settings…')!);
    expect(container.querySelectorAll('[data-replay-scale-menu-flyout]')).toHaveLength(0);
    expect(container.querySelector('[data-replay-chart-settings-dialog]')).not.toBeNull();
  });
});

/**
 * UX-5B — THE ESCAPE DEPTH CONTRACT.
 *
 * A submenu must not cost the user an extra Escape. One press closes the whole
 * Quick surface however deep they are, and inside Focus the next press — and
 * only the next — leaves Focus.
 */
describe('ReplayPage — Escape from an open submenu', () => {
  const gear = (c: HTMLElement) =>
    c.querySelector<HTMLButtonElement>('button[aria-label="Chart settings"]')!;
  const popover = (c: HTMLElement) =>
    c.querySelector<HTMLElement>('[data-replay-chart-settings-popover]');

  async function menuWithSubmenu(container: HTMLElement) {
    await click(gear(container));
    await click(container.querySelector('[data-replay-submenu-parent="labels"]')!);
    expect(container.querySelectorAll('[data-replay-scale-menu-flyout]')).toHaveLength(1);
  }

  it('closes the entire surface in one press', async () => {
    const { container } = await render();
    await menuWithSubmenu(container);
    await pressEscape();
    expect(popover(container)).toBeNull();
    expect(container.querySelectorAll('[data-replay-scale-menu-flyout]')).toHaveLength(0);
  });

  it('returns focus to the gear', async () => {
    const { container } = await render();
    await menuWithSubmenu(container);
    await pressEscape();
    expect(document.activeElement).toBe(gear(container));
  });

  it('keeps Focus on that first press and leaves on the second', async () => {
    const view = await render();
    await click(button(view.container, 'Focus')!);
    await menuWithSubmenu(view.container);
    await pressEscape();
    expect(popover(view.container)).toBeNull();
    expect(toggleState(view.container, 'focus')).toBe('true');
    await pressEscape();
    expect(toggleState(view.container, 'focus')).toBe('false');
  });
});

/**
 * Replay UX Refresh UX-5A — THE FULL CHART SETTINGS DIALOG, as composed.
 *
 * `ReplayChartSettingsModal.test.tsx` proves the dialog's own contract and
 * `ReplaySettings.test.tsx` proves the popover asks for it. What only this file
 * can prove is the composition: that the page performs the SWAP between two
 * mutually exclusive surfaces, that both read and write the ONE settings
 * authority it was handed, that closing returns focus to the corner gear, and
 * that the dialog owns the first Escape inside Focus.
 */
describe('ReplayPage — Full Chart Settings', () => {
  const gear = (c: HTMLElement) =>
    c.querySelector<HTMLButtonElement>('button[aria-label="Chart settings"]')!;
  const popover = (c: HTMLElement) =>
    c.querySelector<HTMLElement>('[data-replay-chart-settings-popover]');
  const dialogs = (c: HTMLElement) =>
    Array.from(c.querySelectorAll<HTMLElement>('[data-replay-chart-settings-dialog]'));
  const dialog = (c: HTMLElement) => dialogs(c)[0] ?? null;
  const moreSettings = (c: HTMLElement) =>
    Array.from(c.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'More settings…');

  /** gear -> Quick Settings -> More settings… , the only route there is. */
  async function openFullSettings(container: HTMLElement) {
    await click(gear(container));
    await click(moreSettings(container)!);
  }

  it('opens no dialog until it is asked for', async () => {
    const { container } = await render();
    expect(dialog(container)).toBeNull();
    await click(gear(container));
    expect(dialog(container)).toBeNull();
  });

  it('opens exactly one dialog from More settings…', async () => {
    const { container } = await render();
    await openFullSettings(container);
    expect(dialogs(container)).toHaveLength(1);
  });

  it('closes the Quick Settings popover as it opens', async () => {
    const { container } = await render();
    await openFullSettings(container);
    expect(popover(container)).toBeNull();
  });

  /* The mutual-exclusion contract, stated as the DOM fact it must always be. */
  it('never shows both settings surfaces at once', async () => {
    const { container } = await render();
    await click(gear(container));
    expect(popover(container)).not.toBeNull();
    expect(dialog(container)).toBeNull();
    await click(moreSettings(container)!);
    expect(popover(container)).toBeNull();
    expect(dialog(container)).not.toBeNull();
  });

  it('names the dialog Chart settings', async () => {
    const { container } = await render();
    await openFullSettings(container);
    const id = dialog(container)!.getAttribute('aria-labelledby')!;
    expect(container.querySelector(`#${id}`)?.textContent?.trim()).toBe('Chart settings');
  });

  /* UX-5C-a — Canvas joined Symbol, and UX-5C-b adds Status line. The rail
     carries implemented categories only, so this list grows exactly when a
     phase ships one. */
  it('presents Symbol, Canvas and Status line as the categories', async () => {
    const { container } = await render();
    await openFullSettings(container);
    const tabs = Array.from(dialog(container)!.querySelectorAll<HTMLElement>('[role="tab"]'));
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual(['Symbol', 'Canvas', 'Status line']);
  });

  it('shows the supplied settings in the dialog controls', async () => {
    const { container } = await render({
      settings: { ...DEFAULT_SETTINGS, replayUpColor: '#0a0b0c' },
    });
    await openFullSettings(container);
    expect(container.querySelector<HTMLInputElement>('#replay-chart-settings-replayUpColor')!.value)
      .toBe('#0a0b0c');
  });

  /* The page owns no settings authority: an edit leaves through the one supplied. */
  it('routes a section reset to the supplied settings updater', async () => {
    const onUpdateSettings = vi.fn();
    const { container } = await render({ onUpdateSettings });
    await openFullSettings(container);
    const reset = Array.from(container.querySelectorAll('button'))
      .find((b) => b.textContent?.trim() === 'Reset this section')!;
    await click(reset);
    expect(onUpdateSettings).toHaveBeenCalledWith({ ...REPLAY_CANDLE_DEFAULTS });
  });

  /*
   * ONE AUTHORITY, PROVEN AS A ROUND TRIP. A colour changed while the dialog is
   * open is the value the popover shows the moment the dialog is gone — not
   * because anything synchronised them, but because both render `settings`.
   */
  it('shows the same value in both surfaces', async () => {
    const view = await render();
    await openFullSettings(view.container);
    await view.rerender({ settings: { ...DEFAULT_SETTINGS, replayUpColor: '#0a0b0c' } });
    expect(view.container.querySelector<HTMLInputElement>('#replay-chart-settings-replayUpColor')!.value)
      .toBe('#0a0b0c');
    // Reopening the dialog shows the same value: one authority, two visits.
    await click(view.container.querySelector<HTMLButtonElement>('button[aria-label="Close chart settings"]')!);
    await openFullSettings(view.container);
    expect(view.container.querySelector<HTMLInputElement>('#replay-chart-settings-replayUpColor')!.value)
      .toBe('#0a0b0c');
  });

  it('adds no second gear', async () => {
    const { container } = await render();
    await openFullSettings(container);
    expect(container.querySelectorAll('button[aria-label="Chart settings"]')).toHaveLength(1);
  });
});

describe('ReplayPage — Full Chart Settings dismissal', () => {
  const gear = (c: HTMLElement) =>
    c.querySelector<HTMLButtonElement>('button[aria-label="Chart settings"]')!;
  const dialog = (c: HTMLElement) =>
    c.querySelector<HTMLElement>('[data-replay-chart-settings-dialog]');
  const moreSettings = (c: HTMLElement) =>
    Array.from(c.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'More settings…');

  async function opened() {
    const view = await render();
    await click(gear(view.container));
    await click(moreSettings(view.container)!);
    expect(dialog(view.container)).not.toBeNull();
    return view;
  }

  it('closes from the explicit close button', async () => {
    const view = await opened();
    await click(view.container.querySelector('button[aria-label="Close chart settings"]')!);
    expect(dialog(view.container)).toBeNull();
  });

  it('closes on a backdrop click', async () => {
    const view = await opened();
    await click(dialog(view.container)!.parentElement!);
    expect(dialog(view.container)).toBeNull();
  });

  it('closes on Escape', async () => {
    const view = await opened();
    await pressEscape();
    expect(dialog(view.container)).toBeNull();
  });

  /* A keyboard user who left from the gear must be put back on the gear. */
  it('returns focus to the scale-corner gear', async () => {
    const view = await opened();
    await pressEscape();
    expect(document.activeElement).toBe(gear(view.container));
  });

  it('leaves the Quick Settings popover closed, not reopened', async () => {
    const view = await opened();
    await pressEscape();
    expect(view.container.querySelector('[data-replay-chart-settings-popover]')).toBeNull();
  });
});

/**
 * UX-5A — THE ESCAPE ORDER, EXTENDED BY ONE SURFACE AND NO NEW RULE.
 *
 * Focus already stood down for the context menu and the Quick Settings popover.
 * The dialog joins that set through the same state-based guard, and because the
 * two settings surfaces are mutually exclusive there is never a three-deep
 * stack: one Escape closes whichever is open, the next leaves Focus.
 */
describe('ReplayPage — Full Chart Settings inside Focus', () => {
  const gear = (c: HTMLElement) =>
    c.querySelector<HTMLButtonElement>('button[aria-label="Chart settings"]')!;
  const dialog = (c: HTMLElement) =>
    c.querySelector<HTMLElement>('[data-replay-chart-settings-dialog]');
  const moreSettings = (c: HTMLElement) =>
    Array.from(c.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'More settings…');

  async function focusedWithDialogOpen() {
    const view = await render();
    await click(button(view.container, 'Focus')!);
    expect(toggleState(view.container, 'focus')).toBe('true');
    await click(gear(view.container));
    await click(moreSettings(view.container)!);
    expect(dialog(view.container)).not.toBeNull();
    return view;
  }

  it('keeps exactly one dialog while focused', async () => {
    const view = await focusedWithDialogOpen();
    expect(view.container.querySelectorAll('[data-replay-chart-settings-dialog]')).toHaveLength(1);
  });

  it('renders it inside the focused layer', async () => {
    const view = await focusedWithDialogOpen();
    const layer = view.container.querySelector('[data-replay-focus-layer]')!;
    expect(layer.contains(dialog(view.container)!)).toBe(true);
  });

  it('closes the dialog on the first Escape', async () => {
    const view = await focusedWithDialogOpen();
    await pressEscape();
    expect(dialog(view.container)).toBeNull();
  });

  it('keeps Focus active on that first Escape', async () => {
    const view = await focusedWithDialogOpen();
    await pressEscape();
    expect(toggleState(view.container, 'focus')).toBe('true');
  });

  it('leaves Focus on the second Escape', async () => {
    const view = await focusedWithDialogOpen();
    await pressEscape();
    await pressEscape();
    expect(toggleState(view.container, 'focus')).toBe('false');
  });
});

/**
 * Replay UX Refresh UX-4R — THE CHART STATUS ROW.
 *
 * UX-3 gave the Replay time a home inside the plot, floating over the candles.
 * Manual acceptance rejected that, and this suite is what holds the correction
 * in place: the label is now a sibling of the chart region, not a child, which
 * is the structural fact that takes it off the data. `ReplayTimeReadout.test.tsx`
 * proves the element itself carries no plot geometry any more; only this file
 * can prove the PAGE stopped putting it there.
 */
describe('ReplayPage — chart status row', () => {
  const statusRow = (c: HTMLElement) => c.querySelector<HTMLElement>('[data-replay-chart-status]')!;

  it('renders exactly one status row', async () => {
    const { container } = await render();
    expect(container.querySelectorAll('[data-replay-chart-status]')).toHaveLength(1);
  });

  it('still renders exactly one time readout', async () => {
    const { container } = await render();
    expect(readouts(container)).toHaveLength(1);
  });

  /* THE CORRECTION, stated as structure. */
  it('no longer places the readout inside the chart region', async () => {
    const { container } = await render();
    expect(chartRegion(container).contains(readouts(container)[0])).toBe(false);
  });

  it('places the readout in the status row', async () => {
    const { container } = await render();
    expect(statusRow(container).contains(readouts(container)[0])).toBe(true);
  });

  /* Below the chart surface, so nothing it says can cover anything it describes. */
  it('puts the status row after the chart region', async () => {
    const { container } = await render();
    const region = chartRegion(container);
    const row = statusRow(container);
    expect(region.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING)
      .toBeTruthy();
    expect(row.parentElement).toBe(region.parentElement);
  });

  /*
   * Far right, so the label reads as belonging to the chart's right edge —
   * visually beneath the scale corner, with the price scale between them. The
   * ROW owns this; the readout deliberately carries no alignment of its own.
   */
  it('aligns the row to the far right', async () => {
    const { container } = await render();
    expect(statusRow(container).style.justifyContent).toBe('flex-end');
  });

  /* The value and its semantics are untouched by the move. */
  it('keeps the compact format and the semantic time element', async () => {
    const { container } = await render();
    const readout = readouts(container)[0];
    expect(readout.tagName).toBe('TIME');
    expect(readout.textContent).toMatch(/^[A-Z][a-z]{2} \d{2}, \d{4} · \d{2}:\d{2} [A-Z]{3}$/);
    expect(readout.getAttribute('dateTime')).toBe(new Date(snapshotOf().nowUtcMs).toISOString());
    expect(readout.getAttribute('aria-label')).toBe(`Replay time: ${readout.textContent}`);
  });

  it('still announces nothing automatically', async () => {
    const { container } = await render();
    const readout = readouts(container)[0];
    expect(readout.getAttribute('aria-live')).toBeNull();
    expect(readout.getAttribute('role')).toBeNull();
    expect(readout.hasAttribute('tabindex')).toBe(false);
  });

  /* Go To reads the cursor directly and never read the readout. Unchanged. */
  it('leaves Go To independent of the readout', async () => {
    const { container } = await render();
    expect(goToInputs(container)).toHaveLength(1);
    expect(statusRow(container).querySelector('#replay-go-to')).toBeNull();
  });

  /* ONE instance in Focus too — same element tree, no portal, no second copy. */
  it('keeps one readout and one status row in Focus', async () => {
    const view = await render();
    await click(button(view.container, 'Focus')!);
    expect(toggleState(view.container, 'focus')).toBe('true');
    expect(readouts(view.container)).toHaveLength(1);
    expect(view.container.querySelectorAll('[data-replay-chart-status]')).toHaveLength(1);
    expect(chartRegion(view.container).contains(readouts(view.container)[0])).toBe(false);
  });

  it('keeps one settings corner in Focus', async () => {
    const view = await render();
    await click(button(view.container, 'Focus')!);
    expect(view.container.querySelectorAll('button[aria-label="Chart settings"]')).toHaveLength(1);
    expect(view.container.querySelectorAll('[data-replay-chart-settings]')).toHaveLength(1);
  });
});

/**
 * Replay UX Refresh UX-5B targeted completion — SYMBOL NAME as composed.
 *
 * `replayScaleDisplay.test.ts` proves the formatter and `ReplayChart.test.tsx`
 * proves the chart applies whatever title it is handed. What only this file can
 * prove is the join: the page turns a stored boolean plus the loaded series into
 * the one string the chart renders, and the empty string is how "off" travels.
 */
describe('ReplayPage — symbol name label', () => {
  const gear = (c: HTMLElement) =>
    c.querySelector<HTMLButtonElement>('button[aria-label="Chart settings"]')!;
  const seriesTitle = () =>
    (chartMocks.chart.addSeries.mock.calls[0][1] as Record<string, unknown>).title;

  it('creates the series with no title while the setting is off', async () => {
    await render();
    expect(seriesTitle()).toBe('');
  });

  it('creates the series with the formatted contract when it is on', async () => {
    await render({ settings: { ...DEFAULT_SETTINGS, replaySymbolNameLabelVisible: true } });
    expect(seriesTitle()).toBe('NQ 03-16');
  });

  it('applies the title when the setting is turned on', async () => {
    const view = await render();
    await view.rerender({ settings: { ...DEFAULT_SETTINGS, replaySymbolNameLabelVisible: true } });
    expect(chartMocks.seriesApplyOptions).toHaveBeenCalledWith({ title: 'NQ 03-16' });
  });

  it('clears the title when it is turned off again', async () => {
    const view = await render({ settings: { ...DEFAULT_SETTINGS, replaySymbolNameLabelVisible: true } });
    await view.rerender({ settings: DEFAULT_SETTINGS });
    expect(chartMocks.seriesApplyOptions).toHaveBeenCalledWith({ title: '' });
  });

  /* A new contract must never keep the old symbol on the chart. */
  it('follows a series change', async () => {
    const view = await render({ settings: { ...DEFAULT_SETTINGS, replaySymbolNameLabelVisible: true } });
    await view.rerender({
      settings: { ...DEFAULT_SETTINGS, replaySymbolNameLabelVisible: true },
      snapshot: snapshotOf({
        series: { root: 'ES', expiryYear: 2016, expiryMonth: 6, timeframe: '1m' },
      }),
    });
    expect(chartMocks.seriesApplyOptions).toHaveBeenCalledWith({ title: 'ES 06-16' });
  });

  it('routes the menu toggle to the supplied settings updater', async () => {
    const onUpdateSettings = vi.fn();
    const { container } = await render({ onUpdateSettings });
    await click(gear(container));
    await click(container.querySelector('[data-replay-submenu-parent="labels"]')!);
    await click(container.querySelector('[data-replay-menu-key="replaySymbolNameLabelVisible"]')!);
    expect(onUpdateSettings).toHaveBeenCalledWith({ replaySymbolNameLabelVisible: true });
  });

  /* Two labels, two controls: the last-price label is not disturbed. */
  it('leaves the last-value option alone when the symbol name changes', async () => {
    const view = await render();
    await view.rerender({ settings: { ...DEFAULT_SETTINGS, replaySymbolNameLabelVisible: true } });
    for (const [options] of chartMocks.seriesApplyOptions.mock.calls) {
      const keys = Object.keys(options as Record<string, unknown>);
      if (!keys.includes('title')) continue;
      expect(keys).not.toContain('lastValueVisible');
    }
  });
});

/**
 * UX-5B targeted completion — HIGH/LOW as composed.
 *
 * The page's whole job here is to resolve two stored booleans and hand them to
 * the chart; the extremes themselves are the chart's, from the library's own
 * visible range. These pin the resolution and the wiring, not the arithmetic.
 */
describe('ReplayPage — visible-range high/low', () => {
  const gear = (c: HTMLElement) =>
    c.querySelector<HTMLButtonElement>('button[aria-label="Chart settings"]')!;
  const referenceLines = () => chartMocks.series.createPriceLine.mock.calls
    .map(([options]) => options as Record<string, unknown>)
    .filter((options) => options.title === 'H' || options.title === 'L');

  it('draws no reference line for the released settings', async () => {
    await render();
    expect(referenceLines()).toHaveLength(0);
  });

  it('draws the pair when the stored setting turns the lines on', async () => {
    await render({ settings: { ...DEFAULT_SETTINGS, replayHighLowLinesVisible: true } });
    expect(referenceLines()).toHaveLength(2);
  });

  it('draws the pair for labels alone, with the line hidden', async () => {
    await render({ settings: { ...DEFAULT_SETTINGS, replayHighLowLabelsVisible: true } });
    expect(referenceLines()).toHaveLength(2);
    for (const line of referenceLines()) {
      expect(line.lineVisible).toBe(false);
      expect(line.axisLabelVisible).toBe(true);
    }
  });

  it('places them at the extremes of the revealed bars', async () => {
    await render({ settings: { ...DEFAULT_SETTINGS, replayHighLowLinesVisible: true } });
    // The harness snapshot reveals three bars at p = 100, each h = p + 1, l = p - 1.
    const [high, low] = referenceLines();
    expect(high.price).toBe(101);
    expect(low.price).toBe(99);
  });

  it('routes the lines toggle to the supplied settings updater', async () => {
    const onUpdateSettings = vi.fn();
    const { container } = await render({ onUpdateSettings });
    await click(gear(container));
    await click(container.querySelector('[data-replay-submenu-parent="lines"]')!);
    await click(container.querySelector('[data-replay-menu-key="replayHighLowLinesVisible"]')!);
    expect(onUpdateSettings).toHaveBeenCalledWith({ replayHighLowLinesVisible: true });
  });

  it('routes the labels toggle to the supplied settings updater', async () => {
    const onUpdateSettings = vi.fn();
    const { container } = await render({ onUpdateSettings });
    await click(gear(container));
    await click(container.querySelector('[data-replay-submenu-parent="labels"]')!);
    await click(container.querySelector('[data-replay-menu-key="replayHighLowLabelsVisible"]')!);
    expect(onUpdateSettings).toHaveBeenCalledWith({ replayHighLowLabelsVisible: true });
  });

  it('rebuilds nothing when the high/low settings change', async () => {
    const view = await render();
    await view.rerender({ settings: { ...DEFAULT_SETTINGS, replayHighLowLinesVisible: true } });
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
    expect(chartMocks.chart.addSeries).toHaveBeenCalledTimes(1);
  });

  /* The reference pair must not touch the trading overlay's own primitives. */
  it('leaves AVG and STOP unowned by this feature', async () => {
    await render({ settings: { ...DEFAULT_SETTINGS, replayHighLowLinesVisible: true } });
    const titles = chartMocks.series.createPriceLine.mock.calls
      .map(([options]) => (options as Record<string, unknown>).title);
    expect(titles.filter((title) => title === 'AVG')).toHaveLength(0);
    expect(titles.filter((title) => title === 'STOP')).toHaveLength(0);
  });
});

/**
 * UX-5C-a — THE CANVAS COMPOSITION BOUNDARY.
 *
 * `replayCanvas.test.ts` proves the resolver and `ReplayChart.test.tsx` proves
 * the live-apply contract. What only this file can prove is that the PAGE is the
 * one place the two meet: it resolves the persisted settings once and threads
 * the result to the chart, with no second settings authority anywhere in the
 * chain and no canvas literal restated in React.
 */
describe('ReplayPage — UX-5C-a canvas composition', () => {
  const chartOptions = () => chartMocks.createChart.mock.calls[0][1] as Record<string, unknown>;
  /** Only the canvas patches — `chart.applyOptions` also carries resize width. */
  const canvasPatches = () => chartMocks.chart.applyOptions.mock.calls
    .map(([options]) => options as Record<string, unknown>)
    .filter((options) => 'layout' in options || 'grid' in options);

  it('creates the chart with the released surface for a default record', async () => {
    await render();
    expect(chartOptions().layout)
      .toEqual({ background: { type: 'solid', color: '#0D1421' }, textColor: '#C8D6E8' });
    expect(chartOptions().grid).toEqual({
      vertLines: { color: '#1A2535', visible: true },
      horzLines: { color: '#1A2535', visible: true },
    });
  });

  /* THE BACKWARD-COMPATIBILITY CASE, end to end: a record predating UX-5C-a
     carries none of the six keys and must still build the released surface. */
  it('creates the released surface from a record with no canvas keys at all', async () => {
    // The keys to omit come from the authority, never a list restated here: a
    // seventh canvas field would be dropped by this fixture automatically.
    const legacy: Record<string, unknown> = { ...DEFAULT_SETTINGS };
    for (const key of Object.keys(REPLAY_CANVAS_DEFAULTS)) delete legacy[key];
    await render({ settings: legacy as unknown as typeof DEFAULT_SETTINGS });
    expect(chartOptions().layout)
      .toEqual({ background: { type: 'solid', color: '#0D1421' }, textColor: '#C8D6E8' });
    expect(chartOptions().grid).toEqual({
      vertLines: { color: '#1A2535', visible: true },
      horzLines: { color: '#1A2535', visible: true },
    });
  });

  it('creates the chart with a stored canvas colour', async () => {
    await render({ settings: { ...DEFAULT_SETTINGS, replayCanvasBackground: '#0a0b0c' } });
    expect(chartOptions().layout)
      .toMatchObject({ background: { type: 'solid', color: '#0a0b0c' } });
  });

  it('resolves a malformed stored canvas colour to its released default', async () => {
    await render({
      settings: { ...DEFAULT_SETTINGS, replayCanvasBackground: 'not-a-colour' },
    });
    expect(chartOptions().layout)
      .toMatchObject({ background: { type: 'solid', color: '#0D1421' } });
  });

  it('applies a changed canvas to the existing chart without rebuilding it', async () => {
    const view = await render();
    await view.rerender({ settings: { ...DEFAULT_SETTINGS, replayCanvasVertGridVisible: false } });
    expect(canvasPatches().some((options) =>
      (options.grid as { vertLines: { visible: boolean } }).vertLines.visible === false)).toBe(true);
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
    expect(chartMocks.chart.addSeries).toHaveBeenCalledTimes(1);
  });

  /* The three option sets stay disjoint at the composition level too: a canvas
     write reaches the CHART, never the series and never the price scale. */
  it('carries no series or price-scale key in a canvas patch', async () => {
    const view = await render();
    await view.rerender({ settings: { ...DEFAULT_SETTINGS, replayCanvasTextColor: '#0a0b0c' } });
    for (const patch of canvasPatches()) {
      expect(Object.keys(patch).sort()).toEqual(['grid', 'layout']);
    }
  });

  /* One authority: the dialog edits the same settings object the chart renders,
     so what the Canvas swatch shows is what the chart was built from. The route
     is restated locally rather than shared — gear -> More settings… is exactly
     the released path, and the helper that spells it is describe-scoped. */
  it('shows the chart\'s own canvas value in the dialog', async () => {
    const { container } = await render({
      settings: { ...DEFAULT_SETTINGS, replayCanvasBackground: '#0a0b0c' },
    });
    await click(container.querySelector<HTMLButtonElement>('button[aria-label="Chart settings"]')!);
    await click(Array.from(container.querySelectorAll('button'))
      .find((b) => b.textContent?.trim() === 'More settings…')!);
    const tabs = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));
    await click(tabs[1]);
    expect(container
      .querySelector<HTMLInputElement>('#replay-chart-settings-replayCanvasBackground')!.value)
      .toBe('#0a0b0c');
  });
});

/**
 * PRICE-AXIS TICK FORMAT — THE COMPOSITION BOUNDARY, and the one that is
 * CORRECTNESS rather than preference.
 *
 * `replayWorkspace.test.ts` proves the decimal count and `ReplayChart.test.tsx`
 * proves the first-paint and live-apply contract. What only this file can prove
 * is that the PAGE resolves the format from the released futures instrument
 * authority and from the loaded series — not from a setting, and not from a tick
 * size restated in React.
 */
describe('ReplayPage — instrument price-format composition', () => {
  const seriesOptions = () => chartMocks.chart.addSeries.mock.calls[0][1] as Record<string, unknown>;
  const format = () => seriesOptions().priceFormat as
    { type: string; minMove: number; formatter: (price: number) => string };

  /*
   * The custom type is the whole decision. The built-in format would round a
   * price onto the `minMove` lattice, which is right for an axis mark and wrong
   * for a weighted average entry — so the format carries the instrument's real
   * minimum move AND a formatter that only writes.
   */
  it('creates the series with the instrument\'s tick as the minimum move', async () => {
    await render();
    expect(format().type).toBe('custom');
    expect(format().minMove).toBe(getFuturesInstrument('NQ').tickSize);
  });

  it('resolves the same format for the other released root', async () => {
    await render({
      snapshot: snapshotOf({
        series: { root: 'ES', expiryYear: 2016, expiryMonth: 3, timeframe: '1m' },
      }),
    });
    expect(format().type).toBe('custom');
    expect(format().minMove).toBe(getFuturesInstrument('ES').tickSize);
  });

  /*
   * THE POINT OF THE CUSTOM FORMATTER, stated as the four prices that separate
   * it from the built-in one. On-tick prices are written exactly; 4193.625 — a
   * weighted average of one fill at 4193.50 and one at 4193.75 — is WRITTEN to
   * the instrument's decimals and never SNAPPED, so the label reads 4193.63 and
   * not the 4193.75 the built-in format would show for a fill that never
   * happened. 4230.20 keeps its off-tick value for the same reason.
   */
  it('writes prices to the instrument decimals without snapping them to a tick', async () => {
    await render();
    const { formatter } = format();
    expect(formatter(4193.5)).toBe('4193.50');
    expect(formatter(4193.625)).toBe('4193.63');
    expect(formatter(4193.75)).toBe('4193.75');
    expect(formatter(4230.2)).toBe('4230.20');
  });

  /*
   * NOT A SETTING, and this is deliberate: the answer is a property of the
   * instrument, so no stored field may exist for a user to get wrong. The format
   * is identical across two unrelated settings records.
   */
  it('resolves the same format regardless of stored settings', async () => {
    await render();
    const released = format().minMove;
    chartMocks.chart.addSeries.mockClear();
    await render({
      settings: {
        ...DEFAULT_SETTINGS, replayCanvasBackground: '#0a0b0c', replayScaleMode: 'Logarithmic',
      } as unknown as typeof DEFAULT_SETTINGS,
    });
    expect(format().minMove).toBe(released);
  });

  /* A settings write must not re-apply a format that did not change. */
  it('does not apply a price format when only a setting changes', async () => {
    const view = await render();
    chartMocks.seriesApplyOptions.mockClear();
    await view.rerender({ settings: { ...DEFAULT_SETTINGS, replayCanvasTextColor: '#0a0b0c' } });
    const patches = chartMocks.seriesApplyOptions.mock.calls
      .map(([options]) => options as Record<string, unknown>)
      .filter((options) => 'priceFormat' in options);
    expect(patches).toHaveLength(0);
  });

  /*
   * THE LIVE CASE THIS BOUNDARY EXISTS FOR: the chart is built once and the
   * series outlives a contract change, so a new root has to reach the EXISTING
   * series — without rebuilding the chart the user is trading on.
   */
  it('applies the format to the existing series when the root changes', async () => {
    const view = await render();
    chartMocks.seriesApplyOptions.mockClear();
    await view.rerender({
      snapshot: snapshotOf({
        series: { root: 'ES', expiryYear: 2016, expiryMonth: 3, timeframe: '1m' },
      }),
    });
    const patch = chartMocks.seriesApplyOptions.mock.calls
      .map(([options]) => options as Record<string, unknown>)
      .find((options) => 'priceFormat' in options);
    expect((patch?.priceFormat as { minMove: number }).minMove)
      .toBe(getFuturesInstrument('ES').tickSize);
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
    expect(chartMocks.chart.addSeries).toHaveBeenCalledTimes(1);
  });

  /*
   * PRESENTATION ONLY. The format decides how a price is written; the canonical
   * bars reach the library exactly as imported, off-tick values included.
   */
  it('passes canonical bar values to the library numerically unchanged', async () => {
    const bars: HistoricalBar[] = [
      { t: T0, o: 4230.2, h: 4230.457775189284, l: 4193.625, c: 4193.75, v: 3 },
    ];
    await render({ snapshot: snapshotOf({ bars }) });
    expect(chartMocks.series.setData.mock.calls[0][0]).toEqual([
      { time: T0 / 1000, open: 4230.2, high: 4230.457775189284, low: 4193.625, close: 4193.75 },
    ]);
  });
});

/**
 * UX-5C-b — THE STATUS LINE COMPOSITION BOUNDARY.
 *
 * `replayStatusLine.test.ts` proves the resolver and
 * `ReplayChartSettingsModal.test.tsx` proves the category. What only this file
 * can prove is that the PAGE is where the two meet: that the values come from
 * the same `snapshot.bars` it hands the chart, that the released Replay time
 * keeps its place beside them, and that the chart itself learns nothing about
 * any of it.
 */
describe('ReplayPage — UX-5C-b status line', () => {
  const statusRow = (container: HTMLElement) =>
    container.querySelector<HTMLElement>('[data-replay-chart-status]');
  const ohlcGroup = (container: HTMLElement) =>
    container.querySelector<HTMLElement>('[data-replay-chart-status-ohlc]');
  const value = (container: HTMLElement, key: 'O' | 'H' | 'L' | 'C') =>
    container.querySelector<HTMLElement>(`[data-replay-chart-status-value="${key}"]`)?.textContent;
  const ohlcBars = (): HistoricalBar[] => [
    { t: T0, o: 4100, h: 4101, l: 4099, c: 4100.5, v: 3 },
    { t: T0 + MINUTE, o: 4194.25, h: 4196, l: 4193.75, c: 4195.5, v: 4 },
  ];

  it('renders the OHLC of the last revealed bar inside the existing status row', async () => {
    const { container } = await render({ snapshot: snapshotOf({ bars: ohlcBars() }) });
    expect(ohlcGroup(container)).not.toBeNull();
    expect(statusRow(container)!.contains(ohlcGroup(container))).toBe(true);
    expect(value(container, 'O')).toBe('4194.25');
    expect(value(container, 'H')).toBe('4196.00');
    expect(value(container, 'L')).toBe('4193.75');
    expect(value(container, 'C')).toBe('4195.50');
  });

  /* THE ONE BAR AUTHORITY: the values describe the same array the chart is
     handed, so the readout can never disagree with the candles on screen. */
  it('reads the same bars the chart is given', async () => {
    const bars = ohlcBars();
    await render({ snapshot: snapshotOf({ bars }) });
    const drawn = chartMocks.series.setData.mock.calls[0][0] as Array<{ close: number }>;
    expect(drawn[drawn.length - 1].close).toBe(4195.5);
    expect(value(document.body as HTMLElement, 'C')).toBe('4195.50');
  });

  it('shows em dashes, not zeros, when no bar is revealed yet', async () => {
    const { container } = await render({ snapshot: snapshotOf({ bars: [] }) });
    expect(ohlcGroup(container)).not.toBeNull();
    for (const key of ['O', 'H', 'L', 'C'] as const) expect(value(container, key)).toBe('—');
  });

  /*
   * ABSOLUTE IN EVERY MODE. The axis may relabel itself as a percentage or an
   * index; these four values are canonical instrument prices regardless.
   *
   * The modes are the STORED values from `ReplayPriceScaleMode`, not the labels
   * the menu shows. A display string here would be a malformed setting, would
   * resolve to Normal, and the case would silently pass without ever putting the
   * scale into the mode it claims to test — so the array is typed rather than
   * cast, and a wrong value fails to compile instead of failing to prove.
   */
  const MODE_ENUM: Record<ReplayPriceScaleMode, number> =
    { normal: 0, logarithmic: 1, percentage: 2, indexedTo100: 3 };

  it.each<ReplayPriceScaleMode>(['normal', 'logarithmic', 'percentage', 'indexedTo100'])(
    'keeps OHLC absolute while the stored scale mode is %s', async (mode) => {
      const { container } = await render({
        snapshot: snapshotOf({ bars: ohlcBars() }),
        settings: { ...DEFAULT_SETTINGS, replayPriceScaleMode: mode },
      });
      // The chart REALLY is in that mode — otherwise this case would prove
      // nothing about a relative axis, which is the whole point of it.
      const options = chartMocks.createChart.mock.calls[0][1] as Record<string, unknown>;
      expect(options.rightPriceScale).toMatchObject({ mode: MODE_ENUM[mode] });
      // ...and the readout is still canonical absolute prices regardless.
      expect(value(container, 'O')).toBe('4194.25');
      expect(value(container, 'C')).toBe('4195.50');
    });

  /* Tick-aware, from the same futures authority the price axis uses — and an
     off-tick bar value is WRITTEN to those decimals, never snapped to a tick. */
  it('writes an off-tick bar value without snapping it', async () => {
    const bars: HistoricalBar[] = [{ t: T0, o: 4193.625, h: 4230.2, l: 4193.5, c: 4193.75, v: 1 }];
    const { container } = await render({ snapshot: snapshotOf({ bars }) });
    expect(value(container, 'O')).toBe('4193.63');
    expect(value(container, 'H')).toBe('4230.20');
    expect(value(container, 'C')).toBe('4193.75');
  });

  /* A derived higher-timeframe bucket is displayed exactly as supplied — this
     page completes no bucket and waits for none. */
  it('displays a timeframe-derived bar as supplied', async () => {
    const bars: HistoricalBar[] = [{ t: T0, o: 4194.25, h: 4195, l: 4194, c: 4194.75, v: 9 }];
    const { container } = await render({
      snapshot: snapshotOf({ bars, timeframe: '5m', series: {
        root: 'NQ', expiryYear: 2016, expiryMonth: 3, timeframe: '1m',
      } }),
    });
    expect(value(container, 'O')).toBe('4194.25');
    expect(value(container, 'H')).toBe('4195.00');
  });

  it('follows the bars when the runtime publishes a newer one', async () => {
    const view = await render({ snapshot: snapshotOf({ bars: ohlcBars() }) });
    expect(value(view.container, 'C')).toBe('4195.50');
    await view.rerender({ snapshot: snapshotOf({ bars: [
      ...ohlcBars(), { t: T0 + 2 * MINUTE, o: 4195.5, h: 4198.25, l: 4195.25, c: 4198, v: 5 },
    ] }) });
    expect(value(view.container, 'H')).toBe('4198.25');
    expect(value(view.container, 'C')).toBe('4198.00');
  });

  /* THE TOGGLE. Off removes the OHLC group and nothing else: the status row and
     the released time readout both survive. */
  it('removes only the OHLC group when the preference is off', async () => {
    const { container } = await render({
      snapshot: snapshotOf({ bars: ohlcBars() }),
      settings: { ...DEFAULT_SETTINGS, replayStatusOhlcVisible: false },
    });
    expect(ohlcGroup(container)).toBeNull();
    expect(statusRow(container)).not.toBeNull();
    expect(container.querySelectorAll('time')).toHaveLength(1);
  });

  it('shows the OHLC group for a record written before the field existed', async () => {
    const legacy: Record<string, unknown> = { ...DEFAULT_SETTINGS };
    delete legacy.replayStatusOhlcVisible;
    const { container } = await render({
      snapshot: snapshotOf({ bars: ohlcBars() }),
      settings: legacy as unknown as typeof DEFAULT_SETTINGS,
    });
    expect(ohlcGroup(container)).not.toBeNull();
  });

  it('resolves a malformed stored value to visible', async () => {
    const { container } = await render({
      snapshot: snapshotOf({ bars: ohlcBars() }),
      settings: {
        ...DEFAULT_SETTINGS, replayStatusOhlcVisible: 'yes' as unknown as boolean,
      },
    });
    expect(ohlcGroup(container)).not.toBeNull();
  });

  /* REPLAY TIME REMAINS ONE AUTHORITY — not duplicated, not reimplemented, and
     not displaced by the group that now shares its row. */
  it('keeps exactly one Replay time readout beside the OHLC', async () => {
    const { container } = await render({ snapshot: snapshotOf({ bars: ohlcBars() }) });
    const times = container.querySelectorAll('time');
    expect(times).toHaveLength(1);
    expect(statusRow(container)!.contains(times[0])).toBe(true);
    expect(times[0].textContent).toBe(formatReplayStatusTime(T0 + 10 * MINUTE));
  });

  /* THE CHART LEARNS NOTHING. The status line is a second reader of an array the
     page already owns, so no prop, option or subscription reaches the chart. */
  it('passes no status-line prop and adds no chart subscription', async () => {
    await render({ snapshot: snapshotOf({ bars: ohlcBars() }) });
    const seriesOptions = chartMocks.chart.addSeries.mock.calls[0][1] as Record<string, unknown>;
    for (const key of Object.keys(seriesOptions)) expect(key.toLowerCase()).not.toContain('status');
    const chartOptions = chartMocks.createChart.mock.calls[0][1] as Record<string, unknown>;
    for (const key of Object.keys(chartOptions)) expect(key.toLowerCase()).not.toContain('status');
    expect(chartMocks.chart.subscribeCrosshairMove).not.toHaveBeenCalled();
  });

  it('rebuilds nothing when the preference changes', async () => {
    const view = await render({ snapshot: snapshotOf({ bars: ohlcBars() }) });
    await view.rerender({
      settings: { ...DEFAULT_SETTINGS, replayStatusOhlcVisible: false },
    });
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
    expect(chartMocks.chart.addSeries).toHaveBeenCalledTimes(1);
    expect(chartMocks.createSeriesMarkers).toHaveBeenCalledTimes(1);
  });

  /* The Quick Trade close is deliberately untouched by this phase, so both
     readouts coexist. Stated as a test so a later consolidation is a DECISION
     rather than an accident. */
  it('leaves the Quick Trade last-revealed-close readout in place', async () => {
    const { container } = await render({ snapshot: snapshotOf({ bars: ohlcBars() }) });
    expect(container.textContent).toContain('Last revealed close');
  });
});

/**
 * B2e-d — the pending-order composition boundary.
 *
 * The page owns no pending-order rule. It supplies the durable session and the
 * runtime snapshot, and the pure derivations decide the rest — which is what
 * these prove end to end, through the REAL chart against the mocked library.
 */
describe('ReplayPage — B2e-d pending-order composition', () => {
  const PSID = 'aaaaaaaa-1111-4111-8111-111111111111';
  const OID = 'bbbbbbbb-2222-4222-8222-222222222222';
  const PISO = '2016-03-01T00:00:00.000Z';
  const PSERIES = { root: 'NQ' as const, expiryYear: 2016, expiryMonth: 3, timeframe: '1m' as const };
  const progressAt = (cursorUtcMs: number) => ({ cursorUtcMs, displayTimeframe: '1m' as const, speed: 1 as const });

  const plain = (sessionId = PSID, series = PSERIES) => createBacktestSession({
    sessionId, series, progress: progressAt(T0), createdAt: PISO,
  });
  const working = (createdAt = T0, type: 'buy_limit' | 'sell_stop' = 'buy_limit', sessionId = PSID) =>
    appendPendingOrderCreated(plain(sessionId), { orderId: OID, type, price: 20000.25, quantity: 2 },
      progressAt(createdAt), PISO);

  const sessionsWith = (session: BacktestSession, cursorUtcMs: number) => sessionsOf({
    sessions: [session], activeSession: session,
    projection: projectBacktestSession(session, cursorUtcMs),
  });

  const pendingLines = () => chartMocks.series.createPriceLine.mock.calls
    .map((call) => (call[0] ?? {}) as { title?: string; price?: number })
    .filter((options) => /LIMIT|STOP \d/.test(options.title ?? ''));

  it('draws the working line with the type and the ABSOLUTE price, and the chip beside it', async () => {
    const { container } = await render({
      snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE, series: PSERIES }),
      sessions: sessionsWith(working(), T0 + MINUTE),
    });
    expect(pendingLines()).toHaveLength(1);
    expect(pendingLines()[0]).toMatchObject({ title: 'BUY LIMIT 20000.25', price: 20000.25 });
    const chip = container.querySelector('[data-replay-pending-order]');
    expect(chip?.textContent).toContain('BUY LIMIT');
    expect(chip?.textContent).toContain('2 @ 20000.25');
  });

  it('restores the line and the chip from durable events alone, as a refresh would', async () => {
    // No local placement ever happened in this render: the stored session IS the
    // whole input, which is exactly the hydration case.
    const { container } = await render({
      snapshot: snapshotOf({ nowUtcMs: T0 + 5 * MINUTE, series: PSERIES }),
      sessions: sessionsWith(working(T0, 'sell_stop'), T0 + 5 * MINUTE),
    });
    expect(pendingLines()[0]).toMatchObject({ title: 'SELL STOP 20000.25' });
    expect(container.querySelector('[data-replay-pending-order]')).not.toBeNull();
  });

  it('shows NO line, NO chip and NO Cancel for an order created ahead of the cursor', async () => {
    const ahead = working(T0 + 20 * MINUTE);
    const { container } = await render({
      snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE, series: PSERIES }),
      sessions: sessionsWith(ahead, T0 + MINUTE),
    });
    expect(pendingLines()).toHaveLength(0);
    expect(container.querySelector('[data-replay-pending-order]')).toBeNull();
    expect(container.textContent).not.toContain('Cancel Order');
    // It still withholds Market entry, because the repository would refuse one.
    const buy = Array.from(container.querySelectorAll('button')).find((item) => item.textContent === 'BUY MARKET');
    expect(buy!.disabled).toBe(true);
  });

  it('removes the line when the cursor rewinds before CREATED and restores it going forward', async () => {
    const session = working(T0 + 5 * MINUTE);
    const view = await render({
      snapshot: snapshotOf({ nowUtcMs: T0 + 5 * MINUTE, series: PSERIES }),
      sessions: sessionsWith(session, T0 + 5 * MINUTE),
    });
    expect(pendingLines()).toHaveLength(1);
    chartMocks.series.removePriceLine.mockClear();

    await view.rerender({
      snapshot: snapshotOf({ nowUtcMs: T0 + 4 * MINUTE, series: PSERIES }),
      sessions: sessionsWith(session, T0 + 4 * MINUTE),
    });
    expect(chartMocks.series.removePriceLine).toHaveBeenCalledTimes(1);

    await view.rerender({
      snapshot: snapshotOf({ nowUtcMs: T0 + 6 * MINUTE, series: PSERIES }),
      sessions: sessionsWith(session, T0 + 6 * MINUTE),
    });
    expect(pendingLines()).toHaveLength(2);            // recreated, never duplicated
  });

  it('removes the line when the session is left or another one is selected', async () => {
    const view = await render({
      snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE, series: PSERIES }),
      sessions: sessionsWith(working(), T0 + MINUTE),
    });
    expect(pendingLines()).toHaveLength(1);
    chartMocks.series.removePriceLine.mockClear();

    await view.rerender({ sessions: sessionsOf() });    // left the session
    expect(chartMocks.series.removePriceLine).toHaveBeenCalled();

    // A different session with no order of its own draws nothing.
    const other = plain('cccccccc-3333-4333-8333-333333333333');
    chartMocks.series.createPriceLine.mockClear();
    await view.rerender({ sessions: sessionsWith(other, T0 + MINUTE) });
    expect(pendingLines()).toHaveLength(0);
  });

  it('removes the line when the runtime series stops matching the session', async () => {
    const view = await render({
      snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE, series: PSERIES }),
      sessions: sessionsWith(working(), T0 + MINUTE),
    });
    expect(pendingLines()).toHaveLength(1);
    chartMocks.series.removePriceLine.mockClear();
    await view.rerender({ snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE, series: { ...PSERIES, root: 'ES' } }) });
    expect(chartMocks.series.removePriceLine).toHaveBeenCalled();
  });

  it('offers the four placement commands at the TICK-NORMALIZED right-clicked price', async () => {
    // The mocked `coordinateToPrice` answers 20000.5, already on the NQ lattice.
    const { container } = await render({
      snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE, series: PSERIES }),
      sessions: sessionsWith(plain(), T0 + MINUTE),
    });
    await rightClickChart();
    const labels = Array.from(container.querySelectorAll('[role="menuitem"]'))
      .map((item) => item.textContent?.trim() ?? '');
    expect(labels).toContain('Buy Limit @ 20000.5');
    expect(labels).toContain('Sell Limit @ 20000.5');
    expect(labels).toContain('Buy Stop @ 20000.5');
    expect(labels).toContain('Sell Stop @ 20000.5');
  });

  it('withholds those commands once an order works, without hiding Copy Price', async () => {
    const { container } = await render({
      snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE, series: PSERIES }),
      sessions: sessionsWith(working(), T0 + MINUTE),
    });
    await rightClickChart();
    const labels = Array.from(container.querySelectorAll('[role="menuitem"]'))
      .map((item) => item.textContent?.trim() ?? '');
    expect(labels.some((label) => /Limit @|Stop @/.test(label))).toBe(false);
    expect(labels).toContain('Copy Price');
  });
});

describe('ReplayPage protective composition', () => {
  const SID = 'abababab-1111-4111-8111-111111111111';
  const TID = 'bcbcbcbc-2222-4222-8222-222222222222';
  const SL = 'cdcdcdcd-3333-4333-8333-333333333333';
  const TP = 'dededede-4444-4444-8444-444444444444';
  const ENTRY = 'efefefef-5555-4555-8555-555555555555';
  const EXIT = 'fafafafa-6666-4666-8666-666666666666';
  const ISO = '2016-03-01T00:00:00.000Z';
  const series = { root: 'NQ' as const, expiryYear: 2016, expiryMonth: 3, timeframe: '1m' as const };
  const progressAt = (cursorUtcMs: number) => ({ cursorUtcMs, displayTimeframe: '1m' as const, speed: 1 as const });
  const opened = () => appendBacktestAction(
    createBacktestSession({ sessionId: SID, series, progress: progressAt(T0), createdAt: ISO }), {
      actionVersion: 1, actionId: ENTRY, tradeId: TID, sessionId: SID, sequence: 1,
      kind: 'entry', side: 'long', quantity: 2, initialStopPrice: null,
      fill: { decisionUtcMs: T0, sourceBarStartUtcMs: T0 - MINUTE, sourceBarCloseUtcMs: T0,
        price: 100, basis: 'revealed_1m_close' }, clientCreatedAt: ISO,
    }, progressAt(T0), ISO);
  const protect = (types: readonly ('stop_loss' | 'take_profit')[]) => types.reduce(
    (session, type) => appendProtectiveOrderCreated(session, {
      protectiveOrderId: type === 'stop_loss' ? SL : TP, tradeId: TID, type,
      price: type === 'stop_loss' ? 99 : 101, capturedReferencePrice: 100,
    }, progressAt(T0), ISO), opened());
  const stateAt = (session: BacktestSession, cursorUtcMs = session.cursorUtcMs,
    overrides: Partial<ReplaySessionsState> = {}) => sessionsOf({
    sessions: [session], activeSession: session, projection: projectBacktestSession(session, cursorUtcMs),
    ...overrides,
  });
  const detailedPanel = (container: HTMLElement) =>
    container.querySelector<HTMLElement>('[aria-label="Replay trading panel"]')!;
  const detailedChips = (container: HTMLElement) =>
    detailedPanel(container).querySelectorAll('[data-replay-protective-order]');

  it.each([
    ['SL', 'stop_loss', 'STOP LOSS 99', 'Cancel Stop Loss'],
    ['TP', 'take_profit', 'TAKE PROFIT 101', 'Cancel Take Profit'],
  ] as const)('passes one canonical %s chip into the detailed panel', async (
    _label, type, presentation, cancelLabel,
  ) => {
    const session = protect([type]);
    const { container } = await render({
      snapshot: snapshotOf({ nowUtcMs: T0, series }), sessions: stateAt(session),
    });
    expect(detailedChips(container)).toHaveLength(1);
    expect(detailedPanel(container).textContent).toContain(presentation);
    expect(detailedPanel(container).textContent).toContain(cancelLabel);
  });

  it('passes both canonical legs into the detailed panel independently', async () => {
    const session = protect(['stop_loss', 'take_profit']);
    const { container } = await render({
      snapshot: snapshotOf({ nowUtcMs: T0, series }), sessions: stateAt(session),
    });
    expect(detailedChips(container)).toHaveLength(2);
    expect(detailedPanel(container).textContent).toContain('STOP LOSS 99');
    expect(detailedPanel(container).textContent).toContain('TAKE PROFIT 101');
  });

  it('cancels the exact detailed-panel protective identity through the existing page seam', async () => {
    const session = protect(['stop_loss', 'take_profit']);
    const cancelProtectiveOrder = vi.fn(async () => {});
    const { container } = await render({
      snapshot: snapshotOf({ nowUtcMs: T0, series }),
      sessions: { ...stateAt(session, T0), cancelProtectiveOrder },
    });
    const takeProfitCancel = Array.from(detailedPanel(container).querySelectorAll('button'))
      .find((candidate) => candidate.textContent?.trim() === 'Cancel Take Profit')!;
    await click(takeProfitCancel);
    expect(cancelProtectiveOrder).toHaveBeenCalledWith(TP);
    expect(cancelProtectiveOrder).toHaveBeenCalledTimes(1);
  });

  it.each(['cancel', 'trigger', 'full Exit'] as const)(
    'removes detailed protection after the canonical %s rerender', async (terminal) => {
      const before = protect(['stop_loss']);
      const view = await render({
        snapshot: snapshotOf({ nowUtcMs: T0, series }), sessions: stateAt(before),
      });
      expect(detailedChips(view.container)).toHaveLength(1);

      let after: BacktestSession;
      let cursorUtcMs = T0;
      if (terminal === 'cancel') {
        after = appendProtectiveOrderCancelled(before,
          { protectiveOrderId: SL, tradeId: TID }, progressAt(T0), ISO);
      } else if (terminal === 'trigger') {
        const triggerBar = bar(T0, 100);
        triggerBar.l = 98;
        const decision = resolveProtectiveTriggerDecision(before, triggerBar)!;
        cursorUtcMs = T0 + MINUTE;
        after = appendProtectiveTrigger(before, {
          protectiveOrderId: SL, expectedTradeId: TID, expectedSide: 'long',
          expectedRemainingQuantity: 2, expectedSiblingProtectiveOrderId: null,
          bar: triggerBar, decision, actionId: EXIT, clientCreatedAt: ISO,
          displayTimeframe: '1m', speed: 1,
        }, ISO);
      } else {
        cursorUtcMs = T0 + MINUTE;
        after = appendCertifiedManualExit(before, {
          actionId: EXIT, expectedTradeId: TID, expectedSide: 'long', expectedRemainingQuantity: 2,
          exitQuantity: 2, decisionUtcMs: cursorUtcMs,
          fill: { decisionUtcMs: cursorUtcMs, sourceBarStartUtcMs: T0,
            sourceBarCloseUtcMs: cursorUtcMs, price: 100, basis: 'revealed_1m_close' },
          clientCreatedAt: ISO, displayTimeframe: '1m', speed: 1,
          expectedProtectionEventCount: before.protectionEvents.length,
          expectedWorkingProtectiveOrderIds: [SL],
        }, ISO);
      }
      await view.rerender({
        snapshot: snapshotOf({ nowUtcMs: cursorUtcMs, series }), sessions: stateAt(after, cursorUtcMs),
      });
      expect(detailedChips(view.container)).toHaveLength(0);
    });

  it('withholds an actionable detailed chip for cursor-visible but no-longer-current protection', async () => {
    const working = protect(['stop_loss']);
    const later = T0 + MINUTE;
    const historical = appendProtectiveOrderCancelled(
      advanceConditionalOrderFrontier(working, later),
      { protectiveOrderId: SL, tradeId: TID }, progressAt(later), '2016-03-01T00:01:00.000Z');
    const { container } = await render({
      snapshot: snapshotOf({ nowUtcMs: T0, series }), sessions: stateAt(historical, T0),
    });
    const protectiveLines = chartMocks.series.createPriceLine.mock.calls
      .map((call) => call[0] as { title?: string; price?: number })
      .filter((line) => line.title?.startsWith('STOP LOSS'));
    expect(protectiveLines).toEqual([expect.objectContaining({ title: 'STOP LOSS 99', price: 99 })]);
    expect(detailedChips(container)).toHaveLength(0);
    expect(detailedPanel(container).textContent).not.toContain('Cancel Stop Loss');
  });

  it('composes an actionable protective drag into the exact controller command', async () => {
    const replaceProtectiveOrderPrice = vi.fn(async () => {});
    const working = protect(['stop_loss']);
    chartMocks.series.coordinateToPrice.mockReturnValue(98.5);
    await render({
      snapshot: snapshotOf({ nowUtcMs: T0, series }),
      sessions: stateAt(working, T0, { replaceProtectiveOrderPrice }),
    });
    const element = chartMocks.chartElement();
    act(() => { element.dispatchEvent(new PointerEvent('pointerdown', {
      clientX: 400, clientY: 200, bubbles: true, cancelable: true, button: 0, pointerId: 19,
    })); });
    act(() => { window.dispatchEvent(new PointerEvent('pointerup', {
      clientX: 5000, clientY: 320, bubbles: true, cancelable: true, button: 0, pointerId: 19,
    })); });
    expect(replaceProtectiveOrderPrice).toHaveBeenCalledWith(SL, 98.5);
    chartMocks.series.coordinateToPrice.mockReturnValue(20000.5);
  });

  it('projects historical P1 as non-actionable and current P2 as actionable', async () => {
    const T2 = T0 + MINUTE;
    const P2 = 'cdcdcdcd-3333-4333-8333-333333333399';
    const p1 = protect(['stop_loss']);
    const replaced = appendProtectiveOrderReplaced(
      advanceConditionalOrderFrontier(p1, T2), {
        protectiveOrderId: SL, newProtectiveOrderId: P2,
        price: 98.5, capturedReferencePrice: 100,
      }, progressAt(T2), ISO,
    );
    const replaceProtectiveOrderPrice = vi.fn(async () => {});
    const view = await render({
      snapshot: snapshotOf({ nowUtcMs: T0, series }),
      sessions: stateAt(replaced, T0, { replaceProtectiveOrderPrice }),
    });
    const historicalDown = new PointerEvent('pointerdown', {
      clientX: 400, clientY: 200, bubbles: true, cancelable: true, button: 0, pointerId: 21,
    });
    act(() => { chartMocks.chartElement().dispatchEvent(historicalDown); });
    expect(historicalDown.defaultPrevented).toBe(false);
    await view.rerender({
      snapshot: snapshotOf({ nowUtcMs: T2, series }),
      sessions: stateAt(replaced, T2, { replaceProtectiveOrderPrice }),
    });
    const currentDown = new PointerEvent('pointerdown', {
      clientX: 400, clientY: 200, bubbles: true, cancelable: true, button: 0, pointerId: 22,
    });
    act(() => { chartMocks.chartElement().dispatchEvent(currentDown); });
    expect(currentDown.defaultPrevented).toBe(true);
    act(() => { window.dispatchEvent(new PointerEvent('pointercancel', {
      clientX: 400, clientY: 200, bubbles: true, pointerId: 22,
    })); });
  });

  it('shows P2 price consistently in Quick Trade and Trading Panel', async () => {
    const T2 = T0 + MINUTE;
    const P2 = 'cdcdcdcd-3333-4333-8333-333333333398';
    const p1 = protect(['stop_loss']);
    const replaced = appendProtectiveOrderReplaced(
      advanceConditionalOrderFrontier(p1, T2), {
        protectiveOrderId: SL, newProtectiveOrderId: P2,
        price: 98.5, capturedReferencePrice: 100,
      }, progressAt(T2), ISO,
    );
    const { container } = await render({
      snapshot: snapshotOf({ nowUtcMs: T2, series }), sessions: stateAt(replaced, T2),
    });
    const chips = Array.from(container.querySelectorAll('[data-replay-protective-order]'));
    expect(chips.length).toBeGreaterThanOrEqual(2);
    expect(chips.every((chip) => chip.textContent?.includes('98.5'))).toBe(true);
    expect(container.textContent).not.toContain('STOP LOSS 99');
  });
});

/**
 * B2e-e — the pending-order PRICE-DRAG composition boundary.
 *
 * The page owns three inputs and nothing else: whether editing is eligible, the
 * instrument's tick size, and the commit callback. Every durable decision — the
 * semantic edit cursor, the revision, O2's identity, certification, retries —
 * belongs to the controller, which these tests only observe being called.
 */
describe('ReplayPage — B2e-e pending-order price drag composition', () => {
  const PSID = 'aaaaaaaa-1111-4111-8111-111111111111';
  /** A SECOND session, which may legitimately hold an order named `OID` too. */
  const PSID_B = 'aaaaaaaa-3333-4333-8333-333333333333';
  const OID = 'bbbbbbbb-2222-4222-8222-222222222222';
  const PISO = '2016-03-01T00:00:00.000Z';
  const PSERIES = { root: 'NQ' as const, expiryYear: 2016, expiryMonth: 3, timeframe: '1m' as const };
  const progressAt = (cursorUtcMs: number) => ({ cursorUtcMs, displayTimeframe: '1m' as const, speed: 1 as const });

  const plain = (sessionId = PSID) => createBacktestSession({
    sessionId, series: PSERIES, progress: progressAt(T0), createdAt: PISO,
  });
  const working = (createdAt = T0) => appendPendingOrderCreated(
    plain(), { orderId: OID, type: 'buy_limit', price: 20000.25, quantity: 2 }, progressAt(createdAt), PISO);
  const sessionsWith = (session: BacktestSession, cursorUtcMs: number, overrides: Partial<ReplaySessionsState> = {}) =>
    sessionsOf({
      sessions: [session], activeSession: session,
      projection: projectBacktestSession(session, cursorUtcMs), ...overrides,
    });

  /** The chart element the page mounted, with the released plot geometry. */
  const element = () => chartMocks.chartElement();
  const pointer = (type: string, clientY: number, clientX = 400) =>
    new PointerEvent(type, { clientX, clientY, bubbles: true, cancelable: true, button: 0, pointerId: 3 });
  /** `priceToCoordinate` puts the line at local Y 200, and the rect top is 0. */
  const grabLine = () => {
    const event = pointer('pointerdown', 200);
    act(() => { element().dispatchEvent(event); });
    return event;
  };
  const drop = (clientY: number) => act(() => { window.dispatchEvent(pointer('pointerup', clientY)); });

  it('commits a dropped price through the controller, tick-normalized', async () => {
    const replacePendingOrderPrice = vi.fn(async () => {});
    await render({
      snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE, series: PSERIES }),
      sessions: sessionsWith(working(), T0 + MINUTE, { replacePendingOrderPrice }),
    });
    expect(grabLine().defaultPrevented).toBe(true);
    drop(320);
    // `coordinateToPrice` answers 20000.5, which is already on NQ's 0.25 lattice
    // and differs from the drawn 20000.25, so exactly one command is issued.
    expect(replacePendingOrderPrice).toHaveBeenCalledTimes(1);
    expect(replacePendingOrderPrice).toHaveBeenCalledWith(OID, 20000.5);
  });

  it('normalizes onto the instrument tick size the page already owns', async () => {
    const replacePendingOrderPrice = vi.fn(async () => {});
    chartMocks.series.coordinateToPrice.mockReturnValue(20000.61);
    await render({
      snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE, series: PSERIES }),
      sessions: sessionsWith(working(), T0 + MINUTE, { replacePendingOrderPrice }),
    });
    grabLine();
    drop(320);
    // 20000.61 -> nearest 0.25 tick for NQ -> 20000.5. No other tick table exists.
    expect(getFuturesInstrument('NQ').tickSize).toBe(0.25);
    expect(replacePendingOrderPrice).toHaveBeenCalledWith(OID, 20000.5);
    chartMocks.series.coordinateToPrice.mockReturnValue(20000.5);
  });

  it('commits nothing when the drop lands back on the drawn price', async () => {
    const replacePendingOrderPrice = vi.fn(async () => {});
    chartMocks.series.coordinateToPrice.mockReturnValue(20000.25);
    await render({
      snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE, series: PSERIES }),
      sessions: sessionsWith(working(), T0 + MINUTE, { replacePendingOrderPrice }),
    });
    grabLine();
    drop(320);
    expect(replacePendingOrderPrice).not.toHaveBeenCalled();
    chartMocks.series.coordinateToPrice.mockReturnValue(20000.5);
  });

  it('does not offer a drag for a line the cursor has not reached', async () => {
    const replacePendingOrderPrice = vi.fn(async () => {});
    const ahead = working(T0 + 20 * MINUTE);
    await render({
      snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE, series: PSERIES }),
      sessions: sessionsWith(ahead, T0 + MINUTE, { replacePendingOrderPrice }),
    });
    // No line is drawn at all, so there is nothing to grab.
    expect(grabLine().defaultPrevented).toBe(false);
    drop(320);
    expect(replacePendingOrderPrice).not.toHaveBeenCalled();
  });

  it('does not offer a drag while the cursor is BEHIND the durable frontier', async () => {
    const replacePendingOrderPrice = vi.fn(async () => {});
    const certified = advanceConditionalOrderFrontier(working(), T0 + 10 * MINUTE);
    await render({
      snapshot: snapshotOf({ nowUtcMs: T0 + 5 * MINUTE, series: PSERIES }),
      sessions: sessionsWith(certified, T0 + 5 * MINUTE, { replacePendingOrderPrice }),
    });
    expect(grabLine().defaultPrevented).toBe(false);
    drop(320);
    expect(replacePendingOrderPrice).not.toHaveBeenCalled();
  });

  it('KEEPS the drag available AHEAD of the frontier, which the controller certifies', async () => {
    const replacePendingOrderPrice = vi.fn(async () => {});
    const session = working();
    expect(session.conditionalOrderFrontierUtcMs).toBe(T0);
    await render({
      snapshot: snapshotOf({ nowUtcMs: T0 + 20 * MINUTE, series: PSERIES }),
      sessions: sessionsWith(session, T0 + 20 * MINUTE, { replacePendingOrderPrice }),
    });
    expect(grabLine().defaultPrevented).toBe(true);
    drop(320);
    expect(replacePendingOrderPrice).toHaveBeenCalledWith(OID, 20000.5);
  });

  it('does not offer a drag while a command is pending, blocked, or barriered', async () => {
    for (const [label, sessions, snapshot] of [
      ['pending', sessionsWith(working(), T0 + MINUTE, { pending: true }), snapshotOf({ nowUtcMs: T0 + MINUTE, series: PSERIES })],
      ['blocked', sessionsWith(working(), T0 + MINUTE, { safetyBlocked: true }), snapshotOf({ nowUtcMs: T0 + MINUTE, series: PSERIES })],
      ['barrier', sessionsWith(working(), T0 + MINUTE), snapshotOf({ nowUtcMs: T0 + MINUTE, series: PSERIES, canonicalBarrier: 'action' })],
      ['no session', sessionsOf(), snapshotOf({ nowUtcMs: T0 + MINUTE, series: PSERIES })],
    ] as Array<[string, ReplaySessionsState, ReplaySnapshot]>) {
      await render({ snapshot, sessions });
      expect(grabLine().defaultPrevented, label).toBe(false);
      drop(320);
    }
  });

  it('leaves the chart gestures exactly as it found them after a drag', async () => {
    await render({
      snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE, series: PSERIES }),
      sessions: sessionsWith(working(), T0 + MINUTE),
    });
    grabLine();
    drop(320);
    const gestures = chartMocks.chart.applyOptions.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((patch) => 'handleScroll' in patch);
    expect(gestures[0]).toEqual({ handleScroll: false, handleScale: false });
    expect(gestures[gestures.length - 1]).toEqual(chartMocks.chartOptions);
  });

  it('never commits a drag started in one session into another holding the SAME order id', async () => {
    /*
     * An order id is unique only WITHIN a session, so the second session's
     * working order is legitimately called exactly what the first one's is, at
     * exactly the same price. Nothing about the DRAWN line changes across the
     * switch; the page has to supply the owner that does.
     */
    const replacePendingOrderPrice = vi.fn(async () => {});
    const twin = appendPendingOrderCreated(
      createBacktestSession({ sessionId: PSID_B, series: PSERIES, progress: progressAt(T0), createdAt: PISO }),
      { orderId: OID, type: 'buy_limit', price: 20000.25, quantity: 2 }, progressAt(T0), PISO);
    const view = await render({
      snapshot: snapshotOf({ nowUtcMs: T0 + MINUTE, series: PSERIES }),
      sessions: sessionsWith(working(), T0 + MINUTE, { replacePendingOrderPrice }),
    });
    expect(grabLine().defaultPrevented).toBe(true);
    await view.rerender({ sessions: sessionsWith(twin, T0 + MINUTE, { replacePendingOrderPrice }) });
    drop(320);
    expect(replacePendingOrderPrice).not.toHaveBeenCalled();
  });
});
