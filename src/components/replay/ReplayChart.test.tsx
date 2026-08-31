// @vitest-environment jsdom
/**
 * components/replay/ReplayChart.test.tsx
 *
 * B2d Phase 0 characterization (retained) + Phase 3 primitive lifecycle.
 *
 * The Phase-0 released baseline is preserved verbatim in intent: one chart, one
 * candlestick series, reactive `setData`, the ResizeObserver path, complete
 * teardown, and `subscribeCrosshairMove` at zero — the final RFC rejected a
 * cached-crosshair coordinate authority, so the native `contextmenu` event is
 * the only coordinate source. `subscribeClick` also stays at zero: Select Bar is
 * a later phase.
 *
 * Phase 3 adds the marker-plugin lifecycle, the AVG/STOP price-line
 * reconciliation, and the right-click coordinate plumbing.
 *
 * `lightweight-charts` is mocked, so this proves CALL SEQUENCING, LIFECYCLE,
 * PRIMITIVE COUNTS, MAPPING, CLEANUP and COORDINATE DELEGATION ONLY. It proves
 * nothing about pixels, marker placement, line visibility or overlap quality —
 * those belong to browser Runtime Acceptance.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReplayChart, type ReplayChartContextRequest, type ReplayChartProps } from './ReplayChart.js';
import {
  EMPTY_OVERLAY, type MarkerClass, type OverlayMarker, type PendingOrderLine,
  type ProtectiveOrderLine, type ReplayOverlay,
} from '@calculations/replayOverlay.js';
import { resolveReplayScaleDisplay } from '@calculations/replayScaleDisplay.js';
import type { HistoricalBar } from '@apptypes/marketData.js';
import type { ReplayCandleAppearance } from '@calculations/replayAppearance.js';
import type { ReplayScaleDisplay } from '@calculations/replayScaleDisplay.js';
import type { ReplayCanvas } from '@calculations/replayCanvas.js';
import type { PriceFormatCustom } from 'lightweight-charts';

const chartMocks = vi.hoisted(() => {
  const setData = vi.fn();
  const coordinateToPrice = vi.fn((y: number) => 5000 - y);
  const createdLines: Array<{ price: number; title: string; applyOptions: ReturnType<typeof vi.fn> }> = [];
  const createPriceLine = vi.fn((options: { price: number; title: string }) => {
    const line = { price: options.price, title: options.title, applyOptions: vi.fn() };
    createdLines.push(line);
    return line;
  });
  const removePriceLine = vi.fn();
  // UX-4 — the ONE public API the appearance path uses. Added to the existing
  // series stub rather than to a new one, so every accepted lifecycle count in
  // this file keeps measuring the same object.
  const seriesApplyOptions = vi.fn();
  // B2e-e — the INVERSE of `coordinateToPrice` above, so the hit test and the
  // candidate derivation agree on one linear mapping. It is the library's own
  // public answer for where a price is drawn; nothing here caches a crosshair.
  const priceToCoordinate = vi.fn((price: number) => 5000 - price);
  const series = {
    setData, createPriceLine, removePriceLine, coordinateToPrice, priceToCoordinate,
    applyOptions: seriesApplyOptions,
  };
  const addSeries = vi.fn((_type: unknown, _options: unknown) => series);
  const applyOptions = vi.fn();
  const remove = vi.fn();
  const subscribeCrosshairMove = vi.fn();
  const unsubscribeCrosshairMove = vi.fn();
  const subscribeClick = vi.fn();
  const unsubscribeClick = vi.fn();
  const coordinateToTime = vi.fn((x: number) => 1_456_790_400 + x);
  const timeScaleWidth = vi.fn(() => 800);
  const timeScaleHeight = vi.fn(() => 30);
  /*
   * UX-3 fix — only the PUBLIC APIs production now calls are added: the right
   * price scale's own `width()`, and the time scale's size-change subscription.
   * Nothing private is stubbed — no panes(), no getHTMLElement(), no DOM shape.
   *
   * The time-scale object is now STABLE across calls, because production
   * subscribes on mount and unsubscribes on unmount through two separate
   * `timeScale()` reads; a fresh object per call would make that pair
   * unassertable for reasons that have nothing to do with the code under test.
   */
  const subscribeSizeChange = vi.fn();
  const unsubscribeSizeChange = vi.fn();
  // UX-5B targeted completion — the public visible-logical-range channel the
  // high/low reference lines are driven by. Stable object, one subscribe and one
  // unsubscribe, exactly like the size-change pair beside it.
  const subscribeVisibleLogicalRangeChange = vi.fn();
  const unsubscribeVisibleLogicalRangeChange = vi.fn();
  const getVisibleLogicalRange = vi.fn((): { from: number; to: number } | null => ({ from: 0, to: 100 }));
  const timeScaleApi = {
    width: timeScaleWidth, height: timeScaleHeight, coordinateToTime,
    subscribeSizeChange, unsubscribeSizeChange,
    subscribeVisibleLogicalRangeChange, unsubscribeVisibleLogicalRangeChange, getVisibleLogicalRange,
  };
  const timeScale = vi.fn(() => timeScaleApi);
  const priceScaleWidth = vi.fn(() => 60);
  // UX-5B — the two further PUBLIC price-scale methods production now uses: one
  // to apply the display options, one to run the Auto command. Still nothing
  // private, and still the same single stable object per chart.
  const priceScaleApplyOptions = vi.fn();
  const setAutoScale = vi.fn();
  const rightPriceScale = { width: priceScaleWidth, applyOptions: priceScaleApplyOptions, setAutoScale };
  const priceScale = vi.fn((_id: string) => rightPriceScale);
  // One stable element per mounted chart, so the component's captured reference
  // and the test's dispatch target are the same node.
  let element: HTMLDivElement | null = null;
  const chartElement = vi.fn(() => {
    if (element === null) element = document.createElement('div');
    return element;
  });
  /*
   * B2e-e — the chart's ACTUAL gesture options. Deliberately NOT the library's
   * documented defaults: a drag must snapshot and restore whatever is really
   * configured, so the stub carries distinctive values a "restored the defaults"
   * implementation could not reproduce.
   */
  let currentOptions: Record<string, unknown> = {
    handleScroll: { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: false, vertTouchDrag: true },
    handleScale: { axisPressedMouseMove: true, mouseWheel: false, pinch: true, axisDoubleClickReset: false },
  };
  const options = vi.fn(() => currentOptions);
  const chart = {
    addSeries, applyOptions, remove, timeScale, priceScale, options,
    subscribeCrosshairMove, unsubscribeCrosshairMove, subscribeClick, unsubscribeClick, chartElement,
  };
  // UX-5B — the stub now declares the two arguments production passes, so a test
  // can assert the OPTIONS the chart was created with (the price-scale half is
  // applied there at mount) rather than only that it was created.
  const createChart = vi.fn((_container?: unknown, _options?: unknown) => chart);
  const setMarkers = vi.fn();
  const detach = vi.fn();
  const markersPlugin = { setMarkers, detach, markers: vi.fn(() => []) };
  const createSeriesMarkers = vi.fn(() => markersPlugin);
  return {
    setData, series, seriesApplyOptions, coordinateToPrice, priceToCoordinate,
    createPriceLine, removePriceLine, createdLines, options,
    setChartOptions(next: Record<string, unknown>) { currentOptions = next; },
    chartOptions: () => currentOptions,
    addSeries, applyOptions, remove, subscribeCrosshairMove, subscribeClick, unsubscribeClick,
    timeScale, timeScaleWidth, timeScaleHeight, coordinateToTime, chartElement, chart, createChart,
    createSeriesMarkers, markersPlugin, setMarkers, detach,
    priceScale, priceScaleWidth, priceScaleApplyOptions, setAutoScale,
    subscribeSizeChange, unsubscribeSizeChange,
    subscribeVisibleLogicalRangeChange, unsubscribeVisibleLogicalRangeChange, getVisibleLogicalRange,
    reset() {
      createdLines.length = 0; element = null; priceScaleWidth.mockReturnValue(60);
      currentOptions = {
        handleScroll: { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: false, vertTouchDrag: true },
        handleScale: { axisPressedMouseMove: true, mouseWheel: false, pinch: true, axisDoubleClickReset: false },
      };
    },
  };
});

vi.mock('lightweight-charts', () => ({
  createChart: chartMocks.createChart,
  createSeriesMarkers: chartMocks.createSeriesMarkers,
  CandlestickSeries: 'CandlestickSeries',
  ColorType: { Solid: 'solid' },
  LineStyle: { Solid: 0, Dotted: 1, Dashed: 2 },
  // The library's own documented numbering, restated here only because the
  // module is mocked: `replayScaleDisplay` maps onto this enum, so the stub has
  // to carry it or the resolver cannot build its table.
  PriceScaleMode: { Normal: 0, Logarithmic: 1, Percentage: 2, IndexedTo100: 3 },
}));

const bar = (t: number, p: number): HistoricalBar => ({ t, o: p, h: p + 2, l: p - 2, c: p + 1, v: 7 });
const T0 = Date.parse('2016-03-01T00:00:00Z');
const LONG = '#22C55E';
const SHORT = '#EF4444';
const NEUTRAL = '#C8D6E8';

/** `Array.prototype.at` is outside this project's configured lib target. */
const last = <T,>(items: readonly T[]): T => items[items.length - 1];
const lastMarkerArray = (): Array<{ time: number; id: string }> =>
  last(chartMocks.setMarkers.mock.calls)[0] as Array<{ time: number; id: string }>;

const marker = (klass: MarkerClass, over: Partial<OverlayMarker> = {}): OverlayMarker => ({
  actionId: `id-${klass}`, anchorUtcMs: T0, klass, quantity: 3, sequence: 1, ...over,
});
const overlayOf = (
  markers: readonly OverlayMarker[], lines: ReplayOverlay['lines'] = [],
): ReplayOverlay => ({ markers, lines });

/** jsdom implements no ResizeObserver; this stub captures the released callback. */
let resizeCallbacks: Array<() => void> = [];
let observeCount = 0;
let disconnectCount = 0;

class TestResizeObserver {
  constructor(callback: () => void) { resizeCallbacks.push(callback); }
  observe(): void { observeCount += 1; }
  unobserve(): void { /* released code does not call this */ }
  disconnect(): void { disconnectCount += 1; }
}

const roots: Array<{ root: Root; container: HTMLElement }> = [];

/** Viewport offset + plot geometry: plot is x <= 800 and y <= 520 - 30. */
const RECT = { left: 50, top: 20, width: 900, height: 520, right: 950, bottom: 540, x: 50, y: 20 };

function stubChartElementRect() {
  const element = chartMocks.chartElement();
  element.getBoundingClientRect = () => RECT as DOMRect;
  return element;
}

function rightClick(clientX: number, clientY: number) {
  const element = stubChartElementRect();
  const event = new MouseEvent('contextmenu', { clientX, clientY, bubbles: true, cancelable: true });
  act(() => { element.dispatchEvent(event); });
  return event;
}

async function render(props: Partial<ReplayChartProps> = {}) {
  const resolved = { bars: [bar(T0, 100)], overlay: EMPTY_OVERLAY, ...props };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push({ root, container });
  await act(async () => { root.render(<ReplayChart {...resolved} />); });
  return {
    container,
    rerender: async (next: Partial<ReplayChartProps> = {}) => {
      await act(async () => { root.render(<ReplayChart {...{ ...resolved, ...next }} />); });
    },
    unmount: async () => { await act(async () => { root.unmount(); }); },
  };
}

beforeEach(() => {
  resizeCallbacks = []; observeCount = 0; disconnectCount = 0;
  globalThis.ResizeObserver = TestResizeObserver as unknown as typeof ResizeObserver;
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

describe('ReplayChart — released construction lifecycle (B2d Phase 0)', () => {
  it('constructs exactly one chart and one candlestick series for the whole lifetime', async () => {
    const view = await render();
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
    expect(chartMocks.addSeries).toHaveBeenCalledTimes(1);
    expect(chartMocks.addSeries).toHaveBeenCalledWith('CandlestickSeries', expect.any(Object));

    await view.rerender({ bars: [bar(T0, 100), bar(T0 + 60_000, 101)] });
    await view.rerender({ bars: [bar(T0, 100), bar(T0 + 60_000, 101), bar(T0 + 120_000, 102)] });
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
    expect(chartMocks.addSeries).toHaveBeenCalledTimes(1);
  });

  it('renders an accessible chart container', async () => {
    const view = await render({ bars: [] });
    const host = view.container.querySelector('[aria-label]');
    expect(host?.getAttribute('aria-label')).toBe('Historical replay candlestick chart');
  });
});

/**
 * Replay UX Refresh UX-3 fix — PUBLISHING THE RIGHT PRICE-SCALE WIDTH.
 *
 * This component owns the chart, so it is the only place that can answer where
 * the plot actually ends. What these tests pin down is that the answer comes
 * from the LIBRARY — `priceScale('right').width()` — and crosses the boundary
 * as one number, on the existing lifecycle, with no new observer.
 *
 * They deliberately do not assert a realistic pixel width. The real value is
 * text-derived and moves with the instrument; asserting one would be asserting
 * the library's font metrics, which is not this repository's contract.
 */
describe('ReplayChart — right price-scale width publication (UX-3)', () => {
  /** The mock observer does not self-fire on observe the way a real one does. */
  const resize = () => act(() => { resizeCallbacks[0](); });

  it('publishes the current width through the existing reconcile path', async () => {
    const onRightScaleWidthChange = vi.fn();
    await render({ onRightScaleWidthChange });
    resize();
    expect(chartMocks.priceScale).toHaveBeenCalledWith('right');
    expect(onRightScaleWidthChange).toHaveBeenCalledWith(60);
  });

  /*
   * A hidden scale reports 0, and 0 is a real answer. Inventing a fallback here
   * would put the readout 8 px away from an axis that is not there.
   */
  it('publishes a hidden scale truthfully as zero', async () => {
    chartMocks.priceScaleWidth.mockReturnValue(0);
    const onRightScaleWidthChange = vi.fn();
    await render({ onRightScaleWidthChange });
    resize();
    expect(onRightScaleWidthChange).toHaveBeenCalledWith(0);
  });

  /*
   * THE CHANGE PATH THAT A RESIZE CANNOT COVER. The axis re-measures its own
   * labels as prices move, which changes the plot width without the container
   * changing at all — so the library's own notification is the source.
   */
  it('republishes when the chart reports a time-scale size change', async () => {
    const onRightScaleWidthChange = vi.fn();
    await render({ onRightScaleWidthChange });
    resize();
    expect(onRightScaleWidthChange).toHaveBeenLastCalledWith(60);

    expect(chartMocks.subscribeSizeChange).toHaveBeenCalledTimes(1);
    const handler = chartMocks.subscribeSizeChange.mock.calls[0][0] as (w: number, h: number) => void;
    chartMocks.priceScaleWidth.mockReturnValue(74);
    act(() => { handler(700, 30); });
    expect(onRightScaleWidthChange).toHaveBeenLastCalledWith(74);
  });

  /* Parent state must not churn on a width that did not move. */
  it('does not republish an unchanged width', async () => {
    const onRightScaleWidthChange = vi.fn();
    await render({ onRightScaleWidthChange });
    resize();
    expect(onRightScaleWidthChange).toHaveBeenCalledTimes(1);
    resize();
    resize();
    const handler = chartMocks.subscribeSizeChange.mock.calls[0][0] as (w: number, h: number) => void;
    act(() => { handler(700, 30); });
    expect(onRightScaleWidthChange).toHaveBeenCalledTimes(1);
  });

  it('unsubscribes the size-change listener on unmount', async () => {
    const view = await render({ onRightScaleWidthChange: vi.fn() });
    const handler = chartMocks.subscribeSizeChange.mock.calls[0][0];
    expect(chartMocks.unsubscribeSizeChange).not.toHaveBeenCalled();
    await view.unmount();
    expect(chartMocks.unsubscribeSizeChange).toHaveBeenCalledTimes(1);
    expect(chartMocks.unsubscribeSizeChange.mock.calls[0][0]).toBe(handler);
  });

  /* The prop is optional, and its absence must not disturb the chart at all. */
  it('reconciles normally when no consumer is present', async () => {
    await render();
    expect(() => resize()).not.toThrow();
    expect(chartMocks.applyOptions).toHaveBeenCalled();
  });
});

describe('ReplayChart — released data reactivity (B2d Phase 0)', () => {
  it('maps bars to seconds-based candlestick points on mount', async () => {
    await render({ bars: [bar(T0, 100), bar(T0 + 60_000, 200)] });
    expect(chartMocks.setData).toHaveBeenCalledTimes(1);
    expect(chartMocks.setData.mock.calls[0][0]).toEqual([
      { time: T0 / 1000, open: 100, high: 102, low: 98, close: 101 },
      { time: (T0 + 60_000) / 1000, open: 200, high: 202, low: 198, close: 201 },
    ]);
  });

  it('re-sets data on every bars change without recreating the chart', async () => {
    const view = await render();
    await view.rerender({ bars: [bar(T0, 100), bar(T0 + 60_000, 200)] });
    expect(chartMocks.setData).toHaveBeenCalledTimes(2);
    expect(chartMocks.setData.mock.calls[1][0]).toHaveLength(2);
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
  });

  it('accepts an empty bar set', async () => {
    await render({ bars: [] });
    expect(chartMocks.setData).toHaveBeenCalledWith([]);
  });
});

describe('ReplayChart — released resize and teardown (B2d Phase 0)', () => {
  it('observes the container and applies width through the ResizeObserver path', async () => {
    await render();
    expect(observeCount).toBe(1);
    expect(resizeCallbacks).toHaveLength(1);
    chartMocks.applyOptions.mockClear();
    act(() => { resizeCallbacks[0](); });
    expect(chartMocks.applyOptions).toHaveBeenCalledTimes(1);
    expect(chartMocks.applyOptions.mock.calls[0][0]).toHaveProperty('width');
  });

  it('disconnects the observer and removes the chart exactly once on unmount', async () => {
    const view = await render();
    expect(chartMocks.remove).not.toHaveBeenCalled();
    await view.unmount();
    expect(disconnectCount).toBe(1);
    expect(chartMocks.remove).toHaveBeenCalledTimes(1);
  });
});

describe('ReplayChart — B2d forward guards (baseline must stay at zero)', () => {
  it('never subscribes to crosshair movement', async () => {
    const view = await render({ overlay: overlayOf([marker('entry_long')], [{ kind: 'basis', price: 4800 }]) });
    await view.rerender({ bars: [bar(T0, 100), bar(T0 + 60_000, 200)] });
    rightClick(400, 200);
    // The RFC rejected a cached-crosshair coordinate authority; Phase 6A's Select
    // Bar uses the chart's own click event instead, never a movement cache.
    expect(chartMocks.subscribeCrosshairMove).not.toHaveBeenCalled();
  });

  it('creates no price line while the overlay carries no lines', async () => {
    const view = await render({ overlay: overlayOf([marker('entry_long')]) });
    await view.rerender({ bars: [bar(T0, 100), bar(T0 + 60_000, 200)] });
    expect(chartMocks.createPriceLine).not.toHaveBeenCalled();
    expect(chartMocks.removePriceLine).not.toHaveBeenCalled();
  });
});

describe('ReplayChart — B2d Phase 3 marker plugin lifecycle', () => {
  it('creates the marker plugin exactly once and never recreates it', async () => {
    const view = await render({ overlay: EMPTY_OVERLAY });
    expect(chartMocks.createSeriesMarkers).toHaveBeenCalledTimes(1);
    // Attached to the one candlestick series, empty, above the series.
    expect(chartMocks.createSeriesMarkers).toHaveBeenCalledWith(
      chartMocks.series, [], { zOrder: 'aboveSeries' });

    await view.rerender({ bars: [bar(T0, 100), bar(T0 + 60_000, 200)] });
    await view.rerender({ overlay: overlayOf([marker('entry_long')]) });
    await view.rerender({ overlay: overlayOf([marker('entry_long'), marker('final_long')]) });
    await view.rerender({ overlay: EMPTY_OVERLAY });
    expect(chartMocks.createSeriesMarkers).toHaveBeenCalledTimes(1);
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
  });

  it('maps every marker class to its frozen presentation', async () => {
    const classes: MarkerClass[] = [
      'entry_long', 'entry_short', 'scale_long', 'scale_short',
      'partial_long', 'partial_short', 'final_long', 'final_short',
    ];
    const markers = classes.map((klass, index) => marker(klass, { quantity: index + 1 }));
    await render({ overlay: overlayOf(markers) });
    expect(chartMocks.setMarkers).toHaveBeenLastCalledWith([
      { time: T0 / 1000, position: 'belowBar', shape: 'arrowUp',   color: LONG,    id: 'id-entry_long',    text: 'B 1' },
      { time: T0 / 1000, position: 'aboveBar', shape: 'arrowDown', color: SHORT,   id: 'id-entry_short',   text: 'S 2' },
      { time: T0 / 1000, position: 'belowBar', shape: 'arrowUp',   color: LONG,    id: 'id-scale_long',    text: '+3' },
      { time: T0 / 1000, position: 'aboveBar', shape: 'arrowDown', color: SHORT,   id: 'id-scale_short',   text: '+4' },
      { time: T0 / 1000, position: 'aboveBar', shape: 'circle',    color: NEUTRAL, id: 'id-partial_long',  text: '-5' },
      { time: T0 / 1000, position: 'belowBar', shape: 'circle',    color: NEUTRAL, id: 'id-partial_short', text: '-6' },
      { time: T0 / 1000, position: 'aboveBar', shape: 'square',    color: NEUTRAL, id: 'id-final_long',    text: 'X 7' },
      { time: T0 / 1000, position: 'belowBar', shape: 'square',    color: NEUTRAL, id: 'id-final_short',   text: 'X 8' },
    ]);
  });

  it('converts each anchor to chart seconds and keeps several markers in one bucket', async () => {
    const anchor = T0 + 15 * 60_000;
    await render({ overlay: overlayOf([
      marker('entry_long', { actionId: 'a1', anchorUtcMs: anchor, sequence: 1 }),
      marker('scale_long', { actionId: 'a2', anchorUtcMs: anchor, sequence: 2 }),
      marker('partial_long', { actionId: 'a3', anchorUtcMs: anchor + 60_000, sequence: 3 }),
    ]) });
    const sent = lastMarkerArray();
    expect(sent.map((entry) => entry.id)).toEqual(['a1', 'a2', 'a3']);   // upstream order preserved
    expect(sent.map((entry) => entry.time)).toEqual([anchor / 1000, anchor / 1000, (anchor + 60_000) / 1000]);
  });

  it('sends an empty marker array for an empty overlay and detaches once on unmount', async () => {
    const view = await render({ overlay: EMPTY_OVERLAY });
    expect(chartMocks.setMarkers).toHaveBeenLastCalledWith([]);
    expect(chartMocks.detach).not.toHaveBeenCalled();
    await view.unmount();
    expect(chartMocks.detach).toHaveBeenCalledTimes(1);
  });
});

describe('ReplayChart — B2d Phase 3 price-line reconciliation', () => {
  const basis = (price: number): ReplayOverlay['lines'] => [{ kind: 'basis', price }];
  const basisAndStop = (basisPrice: number, stopPrice: number): ReplayOverlay['lines'] =>
    [{ kind: 'basis', price: basisPrice }, { kind: 'stop', price: stopPrice }];

  it('creates the AVG line once with its title and price, then updates in place', async () => {
    const view = await render({ overlay: overlayOf([], basis(4810.25)) });
    expect(chartMocks.createPriceLine).toHaveBeenCalledTimes(1);
    expect(chartMocks.createPriceLine.mock.calls[0][0]).toMatchObject({
      price: 4810.25, title: 'AVG', axisLabelVisible: true, lineVisible: true, lineStyle: 0,
    });

    await view.rerender({ overlay: overlayOf([], basis(4815.5)) });
    expect(chartMocks.createPriceLine).toHaveBeenCalledTimes(1);          // no second line
    expect(chartMocks.createdLines[0].applyOptions).toHaveBeenCalledWith({ price: 4815.5 });
  });

  it('creates the STOP line once, dashed, and updates in place', async () => {
    const view = await render({ overlay: overlayOf([], basisAndStop(4810, 4790)) });
    expect(chartMocks.createPriceLine).toHaveBeenCalledTimes(2);
    expect(chartMocks.createPriceLine.mock.calls[1][0]).toMatchObject({
      price: 4790, title: 'RISK ANCHOR', axisLabelVisible: true, lineStyle: 2, color: SHORT,
    });

    await view.rerender({ overlay: overlayOf([], basisAndStop(4810, 4795)) });
    expect(chartMocks.createPriceLine).toHaveBeenCalledTimes(2);
    expect(chartMocks.createdLines[1].applyOptions).toHaveBeenCalledWith({ price: 4795 });
  });

  it('creates no stop primitive for a stopless episode', async () => {
    await render({ overlay: overlayOf([marker('entry_long')], basis(4810)) });
    expect(chartMocks.createPriceLine).toHaveBeenCalledTimes(1);
    expect(chartMocks.createPriceLine.mock.calls[0][0]).toMatchObject({ title: 'AVG' });
  });

  /*
   * B2e-d note: this cap is about the EXECUTION overlay pair alone. A working
   * pending order adds its own single line through a separate prop and a
   * separate reconcile, pinned in the B2e-d group below; it does not widen this
   * pair, and no overlay update can produce a third line here.
   */
  it('never holds more than two OVERLAY price lines across many overlay updates', async () => {
    const view = await render({ overlay: overlayOf([], basisAndStop(4810, 4790)) });
    for (const [basisPrice, stopPrice] of [[4811, 4791], [4812, 4792], [4813, 4793]]) {
      await view.rerender({ overlay: overlayOf([], basisAndStop(basisPrice, stopPrice)) });
    }
    expect(chartMocks.createPriceLine).toHaveBeenCalledTimes(2);
    expect(chartMocks.removePriceLine).not.toHaveBeenCalled();
  });

  it('removes both lines when the episode goes flat while markers remain', async () => {
    const markers = [marker('entry_long'), marker('final_long', { actionId: 'exit' })];
    const view = await render({ overlay: overlayOf(markers, basisAndStop(4810, 4790)) });
    await view.rerender({ overlay: overlayOf(markers) });
    expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(2);
    expect(chartMocks.removePriceLine.mock.calls.map((call) => call[0].title)).toEqual(['AVG', 'RISK ANCHOR']);
    // Historical markers survive a Final Exit; only the live lines disappear.
    expect(lastMarkerArray()).toHaveLength(2);
  });

  it('removes existing lines on unmount and never double-removes a cleared line', async () => {
    const view = await render({ overlay: overlayOf([], basisAndStop(4810, 4790)) });
    await view.rerender({ overlay: EMPTY_OVERLAY });
    expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(2);
    await view.unmount();
    expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(2);          // refs were already cleared
  });

  it('removes the lines it still holds when unmounted while open', async () => {
    const view = await render({ overlay: overlayOf([], basisAndStop(4810, 4790)) });
    expect(chartMocks.removePriceLine).not.toHaveBeenCalled();
    await view.unmount();
    expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(2);
  });
});

describe('ReplayChart — B2d Phase 3 overlay eligibility reconciliation', () => {
  it('clears every primitive for an empty overlay and restores them afterwards', async () => {
    const overlayA = overlayOf([marker('entry_long', { actionId: 'a1' })],
      [{ kind: 'basis', price: 4810 }, { kind: 'stop', price: 4790 }]);
    const view = await render({ overlay: overlayA });
    expect(chartMocks.setMarkers).toHaveBeenLastCalledWith([expect.objectContaining({ id: 'a1' })]);
    expect(chartMocks.createPriceLine).toHaveBeenCalledTimes(2);

    // Ineligible: session mismatch, loading, importing, error or an empty chart
    // all arrive here as EMPTY_OVERLAY — one declarative path, no teardown hook.
    await view.rerender({ overlay: EMPTY_OVERLAY });
    expect(chartMocks.setMarkers).toHaveBeenLastCalledWith([]);
    expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(2);

    const overlayB = overlayOf([marker('entry_short', { actionId: 'b1' })],
      [{ kind: 'basis', price: 5200 }, { kind: 'stop', price: 5250 }]);
    await view.rerender({ overlay: overlayB });
    expect(chartMocks.setMarkers).toHaveBeenLastCalledWith([expect.objectContaining({ id: 'b1' })]);
    expect(chartMocks.createPriceLine).toHaveBeenCalledTimes(4);          // fresh pair, no stale primitive
    expect(chartMocks.createPriceLine.mock.calls[2][0]).toMatchObject({ price: 5200, title: 'AVG' });
    expect(chartMocks.createPriceLine.mock.calls[3][0]).toMatchObject({ price: 5250, title: 'RISK ANCHOR' });
    expect(chartMocks.createSeriesMarkers).toHaveBeenCalledTimes(1);
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
  });
});

describe('ReplayChart — B2d Phase 6A Select Bar', () => {
  const clickHandler = () =>
    chartMocks.subscribeClick.mock.calls[0][0] as (params: { time?: unknown }) => void;
  const chartClick = async (params: { time?: unknown }) => {
    await act(async () => { clickHandler()(params); });
  };

  it('subscribes to chart clicks exactly once and never re-subscribes', async () => {
    const onSelectBar = vi.fn();
    const view = await render({ selectBarActive: false, onSelectBar });
    expect(chartMocks.subscribeClick).toHaveBeenCalledTimes(1);

    await view.rerender({ selectBarActive: true });
    await view.rerender({ selectBarActive: false });
    await view.rerender({ onSelectBar: vi.fn() });
    await view.rerender({ bars: [bar(T0, 100), bar(T0 + 60_000, 200)] });
    await view.rerender({ overlay: overlayOf([marker('entry_long')]) });
    await view.rerender({ fillHeight: true });
    expect(chartMocks.subscribeClick).toHaveBeenCalledTimes(1);
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
  });

  it('reports a clicked bar start in canonical milliseconds while active', async () => {
    const onSelectBar = vi.fn();
    await render({ selectBarActive: true, onSelectBar });
    await chartClick({ time: T0 / 1000 });
    expect(onSelectBar).toHaveBeenCalledWith(T0);      // chart seconds -> ms
  });

  it('ignores clicks while Select Bar is inactive', async () => {
    const onSelectBar = vi.fn();
    const view = await render({ selectBarActive: false, onSelectBar });
    await chartClick({ time: T0 / 1000 });
    expect(onSelectBar).not.toHaveBeenCalled();
    // The same subscription serves the active mode; no re-subscribe happens.
    await view.rerender({ selectBarActive: true });
    await chartClick({ time: T0 / 1000 });
    expect(onSelectBar).toHaveBeenCalledTimes(1);
    expect(chartMocks.subscribeClick).toHaveBeenCalledTimes(1);
  });

  it('ignores a click that resolves no numeric chart time', async () => {
    const onSelectBar = vi.fn();
    await render({ selectBarActive: true, onSelectBar });
    await chartClick({});
    await chartClick({ time: undefined });
    await chartClick({ time: '2016-03-01' });
    await chartClick({ time: { year: 2016, month: 3, day: 1 } });
    expect(onSelectBar).not.toHaveBeenCalled();
  });

  it('routes to the latest callback and unsubscribes exactly once on unmount', async () => {
    const first = vi.fn();
    const second = vi.fn();
    const view = await render({ selectBarActive: true, onSelectBar: first });
    await view.rerender({ onSelectBar: second });
    await chartClick({ time: T0 / 1000 });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith(T0);

    expect(chartMocks.unsubscribeClick).not.toHaveBeenCalled();
    await view.unmount();
    expect(chartMocks.unsubscribeClick).toHaveBeenCalledTimes(1);
    expect(chartMocks.unsubscribeClick.mock.calls[0][0]).toBe(chartMocks.subscribeClick.mock.calls[0][0]);
  });

  it('leaves the right-click contextmenu path unchanged', async () => {
    const requests: ReplayChartContextRequest[] = [];
    const onSelectBar = vi.fn();
    await render({ selectBarActive: true, onSelectBar, onContextRequest: (request) => requests.push(request) });
    const event = rightClick(350, 200);
    expect(event.defaultPrevented).toBe(true);
    expect(requests).toHaveLength(1);
    expect(onSelectBar).not.toHaveBeenCalled();       // right-click never selects a bar
  });
});

/**
 * UX-2B — the armed Select Bar scissors PLOT cursor.
 *
 * These prove the cursor is applied to the element actually under the pointer,
 * only while armed, only inside the SAME plot region the released right-click
 * accepts, and that every host is restored to the exact inline value it had.
 * `lightweight-charts` is mocked, so this proves TARGETING, GATING, GEOMETRY
 * DELEGATION and RESTORATION ONLY — it proves nothing about how the scissors
 * paints, which belongs to browser acceptance.
 *
 * jsdom ships no PointerEvent constructor, so these follow the file's existing
 * `rightClick` convention and dispatch a MouseEvent under the pointer type. The
 * production listener reads only `target`, `clientX` and `clientY`, all of which
 * a MouseEvent carries truthfully.
 */
describe('ReplayChart — UX-2B Select Bar scissors plot cursor', () => {
  /** A real child inside the chart element, so `event.target` is not the host. */
  const plotTarget = (existingCursor = '') => {
    const element = stubChartElementRect();
    const canvas = document.createElement('canvas');
    if (existingCursor !== '') canvas.style.cursor = existingCursor;
    element.appendChild(canvas);
    return canvas;
  };

  const pointerMove = (target: HTMLElement, clientX: number, clientY: number) => {
    const event = new MouseEvent('pointermove', { clientX, clientY, bubbles: true, cancelable: true });
    act(() => { target.dispatchEvent(event); });
    return event;
  };

  const pointerLeave = () => {
    const element = stubChartElementRect();
    act(() => { element.dispatchEvent(new MouseEvent('pointerleave', { bubbles: false })); });
  };

  /** Semantics, never the percent-encoded byte string. */
  const isScissors = (cursor: string) =>
    cursor.startsWith('url("data:image/svg+xml,') && cursor.endsWith(') 12 12, crosshair');

  // RECT is left 50 / top 20 / height 520; the mock plot is x <= 800, y <= 490.
  const IN_PLOT: [number, number] = [400, 300];        // local 350, 280
  const OVER_PRICE_SCALE: [number, number] = [900, 300];   // local x 850 > 800
  const OVER_TIME_SCALE: [number, number] = [400, 540];    // local y 520 > 490

  it('applies no scissors cursor while Select Bar is inactive', async () => {
    await render({ selectBarActive: false });
    const canvas = plotTarget();
    pointerMove(canvas, ...IN_PLOT);
    expect(canvas.style.cursor).toBe('');
  });

  it('gives the actual pointer target the scissors while armed inside the plot', async () => {
    await render({ selectBarActive: true });
    const canvas = plotTarget();
    pointerMove(canvas, ...IN_PLOT);
    expect(isScissors(canvas.style.cursor)).toBe(true);
  });

  it('applies no scissors over the price scale or the time scale while armed', async () => {
    await render({ selectBarActive: true });
    const overPrice = plotTarget();
    pointerMove(overPrice, ...OVER_PRICE_SCALE);
    expect(overPrice.style.cursor).toBe('');

    const overTime = plotTarget();
    pointerMove(overTime, ...OVER_TIME_SCALE);
    expect(overTime.style.cursor).toBe('');
  });

  it('restores the previous target and re-arms the next across plot -> scale -> plot', async () => {
    await render({ selectBarActive: true });
    const first = plotTarget();
    pointerMove(first, ...IN_PLOT);
    expect(isScissors(first.style.cursor)).toBe(true);

    // Leaving the plot releases the host even though the target is unchanged.
    pointerMove(first, ...OVER_PRICE_SCALE);
    expect(first.style.cursor).toBe('');

    const second = plotTarget();
    pointerMove(second, ...IN_PLOT);
    expect(first.style.cursor).toBe('');               // not re-scissored
    expect(isScissors(second.style.cursor)).toBe(true);
  });

  it('restores a host to the exact inline cursor it already carried', async () => {
    await render({ selectBarActive: true });
    const canvas = plotTarget('ew-resize');            // as Lightweight Charts might set
    pointerMove(canvas, ...IN_PLOT);
    expect(isScissors(canvas.style.cursor)).toBe(true);

    pointerMove(canvas, ...OVER_TIME_SCALE);
    expect(canvas.style.cursor).toBe('ew-resize');
  });

  it('never captures the scissors as a host\'s own previous cursor', async () => {
    await render({ selectBarActive: true });
    const canvas = plotTarget();
    pointerMove(canvas, ...IN_PLOT);
    pointerMove(canvas, 500, 350);                     // still in plot, same target
    pointerMove(canvas, ...OVER_TIME_SCALE);
    expect(canvas.style.cursor).toBe('');              // restored, not left as scissors
  });

  it('restores the cursor on disarm without any further pointer event', async () => {
    const view = await render({ selectBarActive: true });
    const canvas = plotTarget();
    pointerMove(canvas, ...IN_PLOT);
    expect(isScissors(canvas.style.cursor)).toBe(true);

    await view.rerender({ selectBarActive: false });   // no pointer movement at all
    expect(canvas.style.cursor).toBe('');
  });

  it('restores the cursor when the pointer leaves the chart', async () => {
    await render({ selectBarActive: true });
    const canvas = plotTarget('default');
    pointerMove(canvas, ...IN_PLOT);
    expect(isScissors(canvas.style.cursor)).toBe(true);

    pointerLeave();
    expect(canvas.style.cursor).toBe('default');
  });

  it('restores the active host and stops listening on unmount', async () => {
    const view = await render({ selectBarActive: true });
    const canvas = plotTarget();
    pointerMove(canvas, ...IN_PLOT);
    expect(isScissors(canvas.style.cursor)).toBe(true);

    await view.unmount();
    expect(canvas.style.cursor).toBe('');
    // The listener is gone, so a later move can never resurrect the cursor.
    pointerMove(canvas, ...IN_PLOT);
    expect(canvas.style.cursor).toBe('');
  });

  it('never preventDefaults, recreates the chart, or re-subscribes across toggles', async () => {
    const view = await render({ selectBarActive: true });
    const canvas = plotTarget();
    const event = pointerMove(canvas, ...IN_PLOT);
    expect(event.defaultPrevented).toBe(false);

    await view.rerender({ selectBarActive: false });
    await view.rerender({ selectBarActive: true });
    pointerMove(canvas, ...IN_PLOT);
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
    expect(chartMocks.subscribeClick).toHaveBeenCalledTimes(1);
    expect(chartMocks.addSeries).toHaveBeenCalledTimes(1);
  });

  it('leaves bar selection entirely to the chart click', async () => {
    const onSelectBar = vi.fn();
    await render({ selectBarActive: true, onSelectBar });
    pointerMove(plotTarget(), ...IN_PLOT);
    expect(onSelectBar).not.toHaveBeenCalled();
  });
});

describe('ReplayChart — B2d Phase 6A focus height', () => {
  const chartHost = (container: HTMLElement) => container.querySelector<HTMLElement>('[aria-label]')!;
  const measure = (container: HTMLElement, width: number, height: number) => {
    const host = chartHost(container);
    Object.defineProperty(host, 'clientWidth', { value: width, configurable: true });
    Object.defineProperty(host, 'clientHeight', { value: height, configurable: true });
    return host;
  };

  it('constructs at the released 520 px height and resizes width only in normal mode', async () => {
    const view = await render();
    expect(chartMocks.createChart).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({ height: 520 }));
    measure(view.container, 1200, 900);
    chartMocks.applyOptions.mockClear();
    act(() => { resizeCallbacks[0](); });
    expect(chartMocks.applyOptions).toHaveBeenCalledWith({ width: 1200 });
  });

  it('sends the measured container height to the chart in fill mode', async () => {
    const view = await render();
    measure(view.container, 1200, 900);
    chartMocks.applyOptions.mockClear();
    await view.rerender({ fillHeight: true });
    // Toggling focus resizes in place — no observer tick required.
    expect(chartMocks.applyOptions).toHaveBeenCalledWith({ width: 1200, height: 900 });
    chartMocks.applyOptions.mockClear();
    act(() => { resizeCallbacks[0](); });
    expect(chartMocks.applyOptions).toHaveBeenCalledWith({ width: 1200, height: 900 });
  });

  it('never recreates the chart, series, marker plugin or price lines across a focus toggle', async () => {
    const overlay = overlayOf([marker('entry_long')], [{ kind: 'basis', price: 4810 }, { kind: 'stop', price: 4790 }]);
    const view = await render({ overlay });
    measure(view.container, 1200, 900);
    const createdLines = chartMocks.createPriceLine.mock.calls.length;

    await view.rerender({ fillHeight: true });
    await view.rerender({ fillHeight: false });
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
    expect(chartMocks.addSeries).toHaveBeenCalledTimes(1);
    expect(chartMocks.createSeriesMarkers).toHaveBeenCalledTimes(1);
    expect(chartMocks.createPriceLine).toHaveBeenCalledTimes(createdLines);
    expect(chartMocks.removePriceLine).not.toHaveBeenCalled();
    expect(chartMocks.remove).not.toHaveBeenCalled();
    expect(chartMocks.detach).not.toHaveBeenCalled();

    // Back in normal mode the height is left alone again.
    chartMocks.applyOptions.mockClear();
    act(() => { resizeCallbacks[0](); });
    expect(chartMocks.applyOptions).toHaveBeenCalledWith({ width: 1200 });
  });
});

describe('ReplayChart — B2d Phase 3 right-click coordinate foundation', () => {
  it('resolves coordinates from the click alone, with no prior mouse movement', async () => {
    const requests: ReplayChartContextRequest[] = [];
    await render({ onContextRequest: (request) => requests.push(request) });
    const event = rightClick(350, 200);                 // local 300, 180 inside the plot
    expect(event.defaultPrevented).toBe(true);
    expect(chartMocks.coordinateToPrice).toHaveBeenCalledWith(180);
    expect(chartMocks.coordinateToTime).toHaveBeenCalledWith(300);
    expect(requests).toEqual([{
      clientX: 350, clientY: 200,
      price: 5000 - 180,
      barStartUtcMs: (1_456_790_400 + 300) * 1000,      // chart seconds -> canonical ms
    }]);
    expect(chartMocks.subscribeCrosshairMove).not.toHaveBeenCalled();
  });

  it('returns no coordinate payload over the price scale or the time scale', async () => {
    const requests: ReplayChartContextRequest[] = [];
    await render({ onContextRequest: (request) => requests.push(request) });
    rightClick(900, 200);                               // local x 850 > plot width 800
    rightClick(350, 540);                               // local y 520 > plot bottom 490
    expect(requests).toEqual([
      { clientX: 900, clientY: 200, price: null, barStartUtcMs: null },
      { clientX: 350, clientY: 540, price: null, barStartUtcMs: null },
    ]);
    expect(chartMocks.coordinateToPrice).not.toHaveBeenCalled();
    expect(chartMocks.coordinateToTime).not.toHaveBeenCalled();
  });

  it('passes through a null price and a null or non-numeric chart time', async () => {
    const requests: ReplayChartContextRequest[] = [];
    await render({ onContextRequest: (request) => requests.push(request) });
    chartMocks.coordinateToPrice.mockReturnValueOnce(null as unknown as number);
    rightClick(350, 200);
    expect(last(requests)).toMatchObject({ price: null, barStartUtcMs: (1_456_790_400 + 300) * 1000 });

    chartMocks.coordinateToTime.mockReturnValueOnce(null as unknown as number);
    rightClick(360, 210);
    expect(last(requests)).toMatchObject({ price: 5000 - 190, barStartUtcMs: null });

    chartMocks.coordinateToTime.mockReturnValueOnce('2016-03-01' as unknown as number);
    rightClick(360, 210);
    expect(last(requests).barStartUtcMs).toBeNull();    // display strings are never parsed
  });

  it('leaves the browser context menu alone while no consumer is attached', async () => {
    await render();                                     // no onContextRequest
    const event = rightClick(350, 200);
    expect(event.defaultPrevented).toBe(false);
    expect(chartMocks.coordinateToPrice).not.toHaveBeenCalled();
    expect(chartMocks.coordinateToTime).not.toHaveBeenCalled();
  });

  it('routes to the latest callback without recreating the chart, and stops on unmount', async () => {
    const first: ReplayChartContextRequest[] = [];
    const second: ReplayChartContextRequest[] = [];
    const view = await render({ onContextRequest: (request) => first.push(request) });
    rightClick(350, 200);
    await view.rerender({ onContextRequest: (request) => second.push(request) });
    rightClick(360, 210);
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
    expect(chartMocks.createSeriesMarkers).toHaveBeenCalledTimes(1);

    await view.unmount();
    rightClick(370, 220);
    expect(second).toHaveLength(1);                     // listener removed on teardown
  });
});

/**
 * Replay UX Refresh UX-4 — LIVE CANDLE APPEARANCE.
 *
 * The acceptance constraint of this milestone is not that the colours change;
 * it is WHAT MUST NOT HAPPEN when they do. A colour edit has to reach the bars
 * already on screen through the existing series, leaving the chart, the series,
 * the data, the marker plugin and every subscription exactly where they were.
 *
 * As everywhere else in this file the library is mocked, so this proves CALL
 * ROUTING and LIFECYCLE COUNTS only. That the applied colours actually paint is
 * browser acceptance, and is deliberately not claimed here.
 */
describe('ReplayChart — UX-4 candle appearance', () => {
  const appearanceOf = (over: Partial<ReplayCandleAppearance> = {}): ReplayCandleAppearance => ({
    upColor: '#111111', downColor: '#222222',
    borderUpColor: '#333333', borderDownColor: '#444444',
    wickUpColor: '#555555', wickDownColor: '#666666',
    borderVisible: true, ...over,
  });
  const seriesOptions = () => chartMocks.addSeries.mock.calls[0][1] as Record<string, unknown>;

  it('creates the series with the supplied appearance', async () => {
    await render({ appearance: appearanceOf() });
    expect(seriesOptions()).toMatchObject(appearanceOf());
  });

  /*
   * DEFAULT PARITY. A caller that supplies no appearance gets the RELEASED
   * colours — the same green and red the chart shipped with — so introducing
   * settings cannot recolour an existing user's chart by itself.
   */
  it('falls back to the released colours when none are supplied', async () => {
    await render();
    expect(seriesOptions()).toMatchObject({
      upColor: LONG, downColor: SHORT,
      borderUpColor: LONG, borderDownColor: SHORT,
      wickUpColor: LONG, wickDownColor: SHORT,
    });
  });

  /*
   * Borders are ON so the two border colours are reachable at all. With the
   * defaults above they equal the body colours, which is what keeps the released
   * appearance intact — see the renderer note in `replayAppearance.ts`.
   */
  it('enables candle borders', async () => {
    await render();
    expect(seriesOptions().borderVisible).toBe(true);
  });

  it('applies a later appearance to the EXISTING series', async () => {
    const view = await render({ appearance: appearanceOf() });
    await view.rerender({ appearance: appearanceOf({ upColor: '#00FF00' }) });
    expect(chartMocks.seriesApplyOptions).toHaveBeenCalledWith(appearanceOf({ upColor: '#00FF00' }));
  });

  it('does not apply options at mount, because addSeries already carried them', async () => {
    await render({ appearance: appearanceOf() });
    expect(chartMocks.seriesApplyOptions).not.toHaveBeenCalled();
  });

  it('applies once per change, not once per render', async () => {
    const view = await render({ appearance: appearanceOf() });
    await view.rerender({ appearance: appearanceOf({ upColor: '#00FF00' }) });
    expect(chartMocks.seriesApplyOptions).toHaveBeenCalledTimes(1);
  });

  /* A re-render that changes something else must not touch the series. */
  it('ignores a re-render that does not change the appearance', async () => {
    const appearance = appearanceOf();
    const view = await render({ appearance });
    await view.rerender({ bars: [bar(T0, 100), bar(T0 + 60_000, 101)] });
    expect(chartMocks.seriesApplyOptions).not.toHaveBeenCalled();
  });

  describe('preserves the chart it is drawing on', () => {
    async function changeAppearance() {
      const view = await render({ appearance: appearanceOf() });
      const before = {
        setData: chartMocks.setData.mock.calls.length,
        markers: chartMocks.setMarkers.mock.calls.length,
      };
      await view.rerender({ appearance: appearanceOf({ downColor: '#00FF00' }) });
      return before;
    }

    it('never recreates the chart', async () => {
      await changeAppearance();
      expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
    });

    it('never recreates the series', async () => {
      await changeAppearance();
      expect(chartMocks.addSeries).toHaveBeenCalledTimes(1);
    });

    it('never removes the chart', async () => {
      await changeAppearance();
      expect(chartMocks.remove).not.toHaveBeenCalled();
    });

    it('never re-sets the data', async () => {
      const before = await changeAppearance();
      expect(chartMocks.setData).toHaveBeenCalledTimes(before.setData);
    });

    it('never recreates the marker plugin', async () => {
      await changeAppearance();
      expect(chartMocks.createSeriesMarkers).toHaveBeenCalledTimes(1);
    });

    it('never re-sets the markers', async () => {
      const before = await changeAppearance();
      expect(chartMocks.setMarkers).toHaveBeenCalledTimes(before.markers);
    });

    /* UX-2B and Select Bar: one subscription for the chart's whole lifetime. */
    it('never re-subscribes the chart click', async () => {
      await changeAppearance();
      expect(chartMocks.subscribeClick).toHaveBeenCalledTimes(1);
      expect(chartMocks.unsubscribeClick).not.toHaveBeenCalled();
    });

    /* UX-3: the right-scale publication survives untouched. */
    it('never re-subscribes the time-scale size change', async () => {
      await changeAppearance();
      expect(chartMocks.subscribeSizeChange).toHaveBeenCalledTimes(1);
      expect(chartMocks.unsubscribeSizeChange).not.toHaveBeenCalled();
    });

    /*
     * The DOM listeners UX-2B installs (contextmenu, pointermove, pointerleave).
     * Counted on the real element rather than on a mock, because a duplicated
     * listener is the failure mode a re-running mount effect actually produces.
     */
    it('never duplicates the chart element listeners', async () => {
      const element = chartMocks.chartElement();
      const added: string[] = [];
      const originalAdd = element.addEventListener.bind(element);
      element.addEventListener = ((type: string, ...rest: unknown[]) => {
        added.push(type);
        return (originalAdd as (...args: unknown[]) => void)(type, ...rest);
      }) as typeof element.addEventListener;
      const view = await render({ appearance: appearanceOf() });
      const afterMount = added.length;
      await view.rerender({ appearance: appearanceOf({ downColor: '#00FF00' }) });
      expect(added.length).toBe(afterMount);
    });

    /* The price-line primitives are the series'; a repaint must not disturb them. */
    it('never removes a price line', async () => {
      await changeAppearance();
      expect(chartMocks.removePriceLine).not.toHaveBeenCalled();
    });
  });
});

/**
 * Replay UX Refresh UX-5B — SCALE DISPLAY, and the Auto command.
 *
 * WHAT THIS PROVES: that the two resolved halves reach the two APIs that own
 * them, that neither can erase the candle appearance, that a change is applied
 * IN PLACE — no chart, series, marker plugin, subscription or price line is
 * rebuilt — and that Auto is a command which changes no option.
 */
describe('ReplayChart — UX-5B scale display', () => {
  const displayOf = (over: Partial<ReplayScaleDisplay['priceScale']> = {},
    series: Partial<ReplayScaleDisplay['series']> = {}): ReplayScaleDisplay => ({
    priceScale: { mode: 1, invertScale: true, alignLabels: false, ...over },
    series: { lastValueVisible: false, priceLineVisible: false, ...series },
    reference: { symbolNameVisible: false, highLowLinesVisible: false, highLowLabelsVisible: false },
  });

  it('creates the chart with the supplied price-scale options', async () => {
    await render({ scaleDisplay: displayOf() });
    const options = chartMocks.createChart.mock.calls[0][1] as Record<string, unknown>;
    expect(options.rightPriceScale).toEqual({ mode: 1, invertScale: true, alignLabels: false });
  });

  it('creates the series carrying the supplied display options', async () => {
    await render({ scaleDisplay: displayOf() });
    const options = chartMocks.chart.addSeries.mock.calls[0][1] as Record<string, unknown>;
    expect(options.lastValueVisible).toBe(false);
    expect(options.priceLineVisible).toBe(false);
  });

  /* The released display when a caller supplies nothing — parity, not a fallback. */
  it('creates the chart with the released display by default', async () => {
    await render();
    const options = chartMocks.createChart.mock.calls[0][1] as Record<string, unknown>;
    expect(options.rightPriceScale).toEqual({ mode: 0, invertScale: false, alignLabels: true });
  });

  it('applies a changed mode to the existing price scale', async () => {
    const view = await render();
    await view.rerender({ scaleDisplay: displayOf({ mode: 2 }) });
    expect(chartMocks.priceScaleApplyOptions)
      .toHaveBeenCalledWith({ mode: 2, invertScale: true, alignLabels: false });
  });

  it('asks for the right price scale by its public id', async () => {
    const view = await render();
    await view.rerender({ scaleDisplay: displayOf() });
    expect(chartMocks.priceScale).toHaveBeenCalledWith('right');
  });

  it('applies the display half to the existing series', async () => {
    const view = await render();
    await view.rerender({ scaleDisplay: displayOf() });
    expect(chartMocks.seriesApplyOptions)
      .toHaveBeenCalledWith({ lastValueVisible: false, priceLineVisible: false });
  });

  /*
   * THE DISJOINTNESS GUARANTEE, at the only place it can actually be violated:
   * two effects calling `applyOptions` on one series. Neither call may carry a
   * key the other owns, or the later one would silently undo the earlier.
   */
  it('never carries a candle colour in the display apply', async () => {
    const view = await render();
    await view.rerender({ scaleDisplay: displayOf() });
    for (const [options] of chartMocks.seriesApplyOptions.mock.calls) {
      const keys = Object.keys(options as Record<string, unknown>);
      if (!keys.includes('priceLineVisible')) continue;
      expect(keys).toEqual(['lastValueVisible', 'priceLineVisible']);
    }
  });

  it('never carries a display key in the appearance apply', async () => {
    const view = await render();
    await view.rerender({ appearance: {
      upColor: '#111111', downColor: '#222222', borderUpColor: '#333333',
      borderDownColor: '#444444', wickUpColor: '#555555', wickDownColor: '#666666',
      borderVisible: true,
    } });
    for (const [options] of chartMocks.seriesApplyOptions.mock.calls) {
      const keys = Object.keys(options as Record<string, unknown>);
      if (!keys.includes('upColor')) continue;
      expect(keys).not.toContain('priceLineVisible');
      expect(keys).not.toContain('lastValueVisible');
    }
  });

  /* IN PLACE. A scale preference must never cost the chart its lifetime. */
  it('rebuilds nothing when the display changes', async () => {
    const view = await render();
    await view.rerender({ scaleDisplay: displayOf({ mode: 3 }) });
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
    expect(chartMocks.chart.addSeries).toHaveBeenCalledTimes(1);
    expect(chartMocks.createSeriesMarkers).toHaveBeenCalledTimes(1);
    expect(chartMocks.remove).not.toHaveBeenCalled();
    expect(chartMocks.detach).not.toHaveBeenCalled();
    expect(chartMocks.removePriceLine).not.toHaveBeenCalled();
  });

  it('does not re-subscribe to the chart on a display change', async () => {
    const view = await render();
    const before = chartMocks.subscribeClick.mock.calls.length;
    await view.rerender({ scaleDisplay: displayOf({ mode: 3 }) });
    expect(chartMocks.subscribeClick.mock.calls.length).toBe(before);
  });
});

describe('ReplayChart — UX-5B Auto command', () => {
  it('publishes an action into the supplied ref', async () => {
    const autoScaleRef = { current: null } as { current: (() => void) | null };
    await render({ autoScaleRef });
    expect(typeof autoScaleRef.current).toBe('function');
  });

  it('runs setAutoScale on the right price scale when invoked', async () => {
    const autoScaleRef = { current: null } as { current: (() => void) | null };
    await render({ autoScaleRef });
    autoScaleRef.current?.();
    expect(chartMocks.setAutoScale).toHaveBeenCalledWith(true);
  });

  /* A command, not a setting: nothing about the chart's options may change. */
  it('applies no option when invoked', async () => {
    const autoScaleRef = { current: null } as { current: (() => void) | null };
    await render({ autoScaleRef });
    chartMocks.priceScaleApplyOptions.mockClear();
    chartMocks.seriesApplyOptions.mockClear();
    autoScaleRef.current?.();
    expect(chartMocks.priceScaleApplyOptions).not.toHaveBeenCalled();
    expect(chartMocks.seriesApplyOptions).not.toHaveBeenCalled();
  });

  it('releases the action on unmount', async () => {
    const autoScaleRef = { current: null } as { current: (() => void) | null };
    const view = await render({ autoScaleRef });
    await view.unmount();
    expect(autoScaleRef.current).toBeNull();
  });

  it('builds the chart exactly once even though it publishes an action', async () => {
    const autoScaleRef = { current: null } as { current: (() => void) | null };
    await render({ autoScaleRef });
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
  });
});

/**
 * Replay UX Refresh UX-5B targeted completion — the SERIES TITLE.
 *
 * The chart neither reads a setting nor formats a symbol: it applies the string
 * the page resolved, and the library's own rule — a title renders only when it is
 * non-empty — is what makes "off" mean off.
 */
describe('ReplayChart — UX-5B series title', () => {
  it('creates the series with no title by default', async () => {
    await render();
    const options = chartMocks.chart.addSeries.mock.calls[0][1] as Record<string, unknown>;
    expect(options.title).toBe('');
  });

  it('creates the series with the supplied title', async () => {
    await render({ seriesTitle: 'NQ 03-16' });
    const options = chartMocks.chart.addSeries.mock.calls[0][1] as Record<string, unknown>;
    expect(options.title).toBe('NQ 03-16');
  });

  it('applies a changed title to the existing series', async () => {
    const view = await render();
    await view.rerender({ seriesTitle: 'ES 06-16' });
    expect(chartMocks.seriesApplyOptions).toHaveBeenCalledWith({ title: 'ES 06-16' });
  });

  it('clears it back to empty when the label is turned off', async () => {
    const view = await render({ seriesTitle: 'NQ 03-16' });
    await view.rerender({ seriesTitle: '' });
    expect(chartMocks.seriesApplyOptions).toHaveBeenCalledWith({ title: '' });
  });

  /* One key, disjoint from the candle colours and from the display options. */
  it('never carries another option alongside the title', async () => {
    const view = await render();
    await view.rerender({ seriesTitle: 'NQ 03-16' });
    for (const [options] of chartMocks.seriesApplyOptions.mock.calls) {
      const keys = Object.keys(options as Record<string, unknown>);
      if (!keys.includes('title')) continue;
      expect(keys).toEqual(['title']);
    }
  });

  it('rebuilds nothing when the title changes', async () => {
    const view = await render({ seriesTitle: 'NQ 03-16' });
    await view.rerender({ seriesTitle: 'ES 06-16' });
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
    expect(chartMocks.chart.addSeries).toHaveBeenCalledTimes(1);
  });
});

/**
 * Replay UX Refresh UX-5B targeted completion — VISIBLE-RANGE HIGH/LOW.
 *
 * The frozen definition is proved in `replayVisibleExtremes.test.ts`. What only
 * this file can prove is the WIRING: that the extremes are computed from exactly
 * the array the series is drawn from — which the runtime already revealed — that
 * the two primitives track the two settings independently, that a range with no
 * eligible bar leaves nothing behind, and that none of it costs the chart its
 * lifetime or leaks a subscription.
 */
describe('ReplayChart — UX-5B visible-range high/low', () => {
  const T = Date.parse('2016-03-01T00:00:00Z');
  const MIN = 60_000;
  const priced = (index: number, high: number, low: number): HistoricalBar =>
    ({ t: T + index * MIN, o: low, h: high, l: low, c: high, v: 1 });
  /** Highest high 130 at index 1, lowest low 70 at index 2. */
  const BARS = [priced(0, 105, 95), priced(1, 130, 100), priced(2, 110, 70)];

  const displayWith = (highLowLinesVisible: boolean, highLowLabelsVisible: boolean): ReplayScaleDisplay => ({
    priceScale: { mode: 0, invertScale: false, alignLabels: true },
    series: { lastValueVisible: true, priceLineVisible: true },
    reference: { symbolNameVisible: false, highLowLinesVisible, highLowLabelsVisible },
  });

  /** Only the two reference primitives, identified by their own titles. */
  const referenceLines = () => chartMocks.createPriceLine.mock.calls
    .map(([options]) => options as Record<string, unknown>)
    .filter((options) => options.title === 'H' || options.title === 'L');

  const publishRange = async (range: { from: number; to: number } | null) => {
    const handler = chartMocks.subscribeVisibleLogicalRangeChange.mock.calls[0][0] as
      (range: { from: number; to: number } | null) => void;
    await act(async () => { handler(range); });
  };

  it('draws nothing while both settings are off', async () => {
    await render({ bars: BARS });
    await publishRange({ from: 0, to: 2 });
    expect(referenceLines()).toHaveLength(0);
  });

  it('creates exactly two reference lines when they are turned on', async () => {
    await render({ bars: BARS, scaleDisplay: displayWith(true, true) });
    await publishRange({ from: 0, to: 2 });
    expect(referenceLines()).toHaveLength(2);
  });

  it('places them at the visible high and low', async () => {
    await render({ bars: BARS, scaleDisplay: displayWith(true, true) });
    await publishRange({ from: 0, to: 2 });
    const [high, low] = referenceLines();
    expect(high.price).toBe(130);
    expect(low.price).toBe(70);
  });

  /* The range decides, and only the range: a narrower window drops the 130. */
  it('follows a narrowed range without creating new primitives', async () => {
    await render({ bars: BARS, scaleDisplay: displayWith(true, true) });
    await publishRange({ from: 0, to: 2 });
    const line = chartMocks.createdLines.find((entry) => entry.title === 'H');
    await publishRange({ from: 2, to: 2 });
    expect(referenceLines()).toHaveLength(2);
    expect(line?.applyOptions).toHaveBeenCalledWith(
      expect.objectContaining({ price: 110 }));
  });

  it('uses its own reference colour, never a trading semantic one', async () => {
    await render({ bars: BARS, scaleDisplay: displayWith(true, true) });
    await publishRange({ from: 0, to: 2 });
    for (const line of referenceLines()) {
      expect(line.color).not.toBe('#22C55E');
      expect(line.color).not.toBe('#EF4444');
      expect(line.color).not.toBe('#C8D6E8');
    }
  });

  it.each([
    [true, true], [true, false], [false, true],
  ])('carries lineVisible=%s and axisLabelVisible=%s onto both lines', async (lines, labels) => {
    await render({ bars: BARS, scaleDisplay: displayWith(lines, labels) });
    await publishRange({ from: 0, to: 2 });
    expect(referenceLines()).toHaveLength(2);
    for (const line of referenceLines()) {
      expect(line.lineVisible).toBe(lines);
      expect(line.axisLabelVisible).toBe(labels);
    }
  });

  it('draws nothing at all when both are off, even with bars in range', async () => {
    await render({ bars: BARS, scaleDisplay: displayWith(false, false) });
    await publishRange({ from: 0, to: 2 });
    expect(referenceLines()).toHaveLength(0);
  });

  /* A viewport entirely in future space has no visible high — remove, never stale. */
  it('removes the pair when the range leaves the data', async () => {
    await render({ bars: BARS, scaleDisplay: displayWith(true, true) });
    await publishRange({ from: 0, to: 2 });
    chartMocks.removePriceLine.mockClear();
    await publishRange({ from: 40, to: 90 });
    expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(2);
  });

  /*
   * The mount seeds the range from the chart's own `getVisibleLogicalRange`, so a
   * pair already exists before any pan — that is the point of the seed. What must
   * hold is that panning into empty space leaves NOTHING drawn: nothing new is
   * created, and what existed is removed rather than left at a stale price.
   */
  it('creates nothing new when the range is empty space', async () => {
    await render({ bars: BARS, scaleDisplay: displayWith(true, true) });
    const before = referenceLines().length;
    await publishRange({ from: 40, to: 90 });
    expect(referenceLines()).toHaveLength(before);
  });

  it('seeds the pair from the range the chart already reports', async () => {
    await render({ bars: BARS, scaleDisplay: displayWith(true, true) });
    // The mock reports 0..100, which covers every bar.
    const [high, low] = referenceLines();
    expect(high.price).toBe(130);
    expect(low.price).toBe(70);
  });

  it('recomputes in place when newly revealed bars arrive', async () => {
    const view = await render({ bars: BARS, scaleDisplay: displayWith(true, true) });
    await publishRange({ from: 0, to: 10 });
    const line = chartMocks.createdLines.find((entry) => entry.title === 'H');
    await view.rerender({ bars: [...BARS, priced(3, 400, 300)], scaleDisplay: displayWith(true, true) });
    expect(referenceLines()).toHaveLength(2);
    expect(line?.applyOptions).toHaveBeenCalledWith(expect.objectContaining({ price: 400 }));
  });

  it('subscribes to the visible range exactly once', async () => {
    await render({ bars: BARS });
    expect(chartMocks.subscribeVisibleLogicalRangeChange).toHaveBeenCalledTimes(1);
  });

  it('does not re-subscribe when settings or bars change', async () => {
    const view = await render({ bars: BARS });
    await view.rerender({ bars: [...BARS], scaleDisplay: displayWith(true, true) });
    expect(chartMocks.subscribeVisibleLogicalRangeChange).toHaveBeenCalledTimes(1);
  });

  it('unsubscribes exactly once on unmount', async () => {
    const view = await render({ bars: BARS });
    await view.unmount();
    expect(chartMocks.unsubscribeVisibleLogicalRangeChange).toHaveBeenCalledTimes(1);
  });

  it('releases both reference lines on unmount', async () => {
    const view = await render({ bars: BARS, scaleDisplay: displayWith(true, true) });
    await publishRange({ from: 0, to: 2 });
    chartMocks.removePriceLine.mockClear();
    await view.unmount();
    expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(2);
  });

  it('rebuilds nothing when the high/low settings change', async () => {
    const view = await render({ bars: BARS });
    await view.rerender({ bars: BARS, scaleDisplay: displayWith(true, true) });
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
    expect(chartMocks.chart.addSeries).toHaveBeenCalledTimes(1);
    expect(chartMocks.createSeriesMarkers).toHaveBeenCalledTimes(1);
  });

  /* AVG and STOP belong to the overlay; the reference pair must not create them. */
  it('creates no overlay price line of its own', async () => {
    await render({ bars: BARS, scaleDisplay: displayWith(true, true) });
    await publishRange({ from: 0, to: 2 });
    const titles = chartMocks.createPriceLine.mock.calls
      .map(([options]) => (options as Record<string, unknown>).title);
    expect(titles.filter((title) => title === 'AVG')).toHaveLength(0);
    expect(titles.filter((title) => title === 'STOP')).toHaveLength(0);
  });
});

/**
 * UX-5C-a — THE CANVAS.
 *
 * Four chart-level options, applied with ONE `chart.applyOptions` call whose key
 * set nobody else owns. What matters here is not that a colour arrives — it is
 * that it arrives WITHOUT rebuilding anything and WITHOUT touching a key that
 * carries trading meaning.
 */
describe('ReplayChart — UX-5C-a canvas', () => {
  const canvasOf = (over: Partial<ReplayCanvas> = {}): ReplayCanvas => ({
    layout: { background: { type: 'solid' as never, color: '#111111' }, textColor: '#222222' },
    grid: {
      vertLines: { color: '#333333', visible: false },
      horzLines: { color: '#444444', visible: false },
    },
    ...over,
  });
  const chartOptions = () => chartMocks.createChart.mock.calls[0][1] as Record<string, unknown>;

  it('creates the chart with the supplied canvas options', async () => {
    await render({ canvas: canvasOf() });
    expect(chartOptions().layout).toEqual(canvasOf().layout);
    expect(chartOptions().grid).toEqual(canvasOf().grid);
  });

  /*
   * DEFAULT PARITY — the reason this phase can ship without changing a pixel.
   * A caller that supplies no canvas gets the RELEASED surface: the exact
   * background, foreground and grid colour `PALETTE` held before UX-5C-a.
   */
  it('falls back to the released surface when none is supplied', async () => {
    await render();
    expect(chartOptions().layout)
      .toEqual({ background: { type: 'solid', color: '#0D1421' }, textColor: NEUTRAL });
    expect(chartOptions().grid).toEqual({
      vertLines: { color: '#1A2535', visible: true },
      horzLines: { color: '#1A2535', visible: true },
    });
  });

  it('applies a changed canvas to the existing chart', async () => {
    const view = await render();
    chartMocks.applyOptions.mockClear();
    await view.rerender({ canvas: canvasOf() });
    expect(chartMocks.applyOptions)
      .toHaveBeenCalledWith({ layout: canvasOf().layout, grid: canvasOf().grid });
  });

  /* THE LIFETIME GUARANTEE. A grid colour must not cost the user their chart. */
  it('rebuilds nothing when the canvas changes', async () => {
    const view = await render();
    await view.rerender({ canvas: canvasOf() });
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
    expect(chartMocks.chart.addSeries).toHaveBeenCalledTimes(1);
    expect(chartMocks.createSeriesMarkers).toHaveBeenCalledTimes(1);
    expect(chartMocks.remove).not.toHaveBeenCalled();
  });

  it('adds no subscription when the canvas changes', async () => {
    const view = await render();
    const before = chartMocks.subscribeVisibleLogicalRangeChange.mock.calls.length;
    const sizeBefore = chartMocks.subscribeSizeChange.mock.calls.length;
    await view.rerender({ canvas: canvasOf() });
    expect(chartMocks.subscribeVisibleLogicalRangeChange.mock.calls).toHaveLength(before);
    expect(chartMocks.subscribeSizeChange.mock.calls).toHaveLength(sizeBefore);
  });

  /*
   * THE DISJOINTNESS GUARANTEE, stated for the third option set. The canvas
   * effect calls `chart.applyOptions`; the candle colours, the title, the two
   * series display flags and the price-scale mode do not. No key is shared, so
   * no ordering between the four effects can silently undo one of them.
   */
  it('touches no series option and no price-scale option', async () => {
    const view = await render();
    chartMocks.seriesApplyOptions.mockClear();
    chartMocks.priceScaleApplyOptions.mockClear();
    await view.rerender({ canvas: canvasOf() });
    expect(chartMocks.seriesApplyOptions).not.toHaveBeenCalled();
    expect(chartMocks.priceScaleApplyOptions).not.toHaveBeenCalled();
  });

  it('writes exactly the layout and grid keys and nothing else', async () => {
    const view = await render();
    chartMocks.applyOptions.mockClear();
    await view.rerender({ canvas: canvasOf() });
    const patch = chartMocks.applyOptions.mock.calls[0][0] as Record<string, unknown>;
    expect(Object.keys(patch).sort()).toEqual(['grid', 'layout']);
  });

  /*
   * COLOUR ISOLATION — the guarantee section 8 of the authorization asks for.
   * A recoloured canvas may not repaint anything that carries a MEANING, so the
   * overlay's own primitives keep the released palette exactly.
   */
  it('leaves AVG and STOP on the released palette', async () => {
    const overlay = overlayOf([], [
      { kind: 'basis', price: 4815.5 }, { kind: 'stop', price: 4795 },
    ] as ReplayOverlay['lines']);
    const view = await render({ overlay });
    chartMocks.createPriceLine.mockClear();
    await view.rerender({ overlay, canvas: canvasOf() });
    // Nothing was recreated at all, which is the strongest form of "not
    // recoloured": the two lines the overlay built are still the ones on screen.
    expect(chartMocks.createPriceLine).not.toHaveBeenCalled();
    expect(chartMocks.removePriceLine).not.toHaveBeenCalled();
  });

  it('leaves execution markers on the released palette', async () => {
    const overlay = overlayOf([marker('entry_long'), marker('entry_short')]);
    const view = await render({ overlay });
    await view.rerender({ overlay, canvas: canvasOf() });
    const colors = lastMarkerArray().map((m) => (m as unknown as { color: string }).color);
    expect(colors).toEqual([LONG, SHORT]);
  });
});

/**
 * PRICE-AXIS TICK FORMAT — the instrument's own price format.
 *
 * The library's default `minMove` of 0.01 lets a tight visible range compute
 * axis marks a quarter-tick instrument cannot trade at. This block proves the
 * component's HALF of the fix: it carries the page's already-resolved format
 * into the series at creation AND into the existing series afterwards, and it
 * does neither of those things by rebuilding anything.
 *
 * It deliberately proves nothing about WHICH tick size is correct — the page owns
 * that decision and `Replay.test.tsx` proves it. Here the format is an opaque
 * option object.
 */
describe('ReplayChart — instrument price format', () => {
  const formatOf = (minMove: number, decimals: number): PriceFormatCustom =>
    ({ type: 'custom', minMove, formatter: (price: number) => price.toFixed(decimals) });
  const QUARTER = formatOf(0.25, 2);
  const seriesOptionsAt = (call: number) =>
    chartMocks.addSeries.mock.calls[call][1] as Record<string, unknown>;

  /*
   * FIRST PAINT, and why it is not merely tidier than applying it afterwards.
   * The library derives a price range from the data as it arrives; a `minMove`
   * supplied only after `setData` does not necessarily make it recompute a range
   * it already has, so the very first painted axis would keep the default
   * lattice. The option therefore has to be in the creation call itself.
   */
  it('creates the series with the supplied price format', async () => {
    await render({ priceFormat: QUARTER });
    expect(seriesOptionsAt(0).priceFormat).toBe(QUARTER);
  });

  /*
   * DEFAULT PARITY. A caller that supplies no format gets the released chart, and
   * the key is ABSENT rather than present-and-undefined, so nothing can read as
   * an explicit decision nobody made.
   */
  it('carries no price format when none is supplied', async () => {
    await render();
    expect(seriesOptionsAt(0)).not.toHaveProperty('priceFormat');
  });

  /*
   * THE LIVE PATH, required because the series OUTLIVES a contract change: the
   * chart is built once, so a root with a different tick size would otherwise
   * keep the previous instrument's format for the rest of the session.
   */
  it('applies a changed price format to the existing series', async () => {
    const view = await render({ priceFormat: QUARTER });
    chartMocks.seriesApplyOptions.mockClear();
    const next = formatOf(0.01, 2);
    await view.rerender({ priceFormat: next });
    expect(chartMocks.seriesApplyOptions).toHaveBeenCalledWith({ priceFormat: next });
  });

  it('writes exactly the price-format key and nothing else', async () => {
    const view = await render({ priceFormat: QUARTER });
    chartMocks.seriesApplyOptions.mockClear();
    await view.rerender({ priceFormat: formatOf(0.5, 1) });
    const patch = chartMocks.seriesApplyOptions.mock.calls[0][0] as Record<string, unknown>;
    expect(Object.keys(patch)).toEqual(['priceFormat']);
  });

  /* THE LIFETIME GUARANTEE. A tick size must not cost the user their chart. */
  it('rebuilds nothing when the price format changes', async () => {
    const view = await render({ priceFormat: QUARTER });
    await view.rerender({ priceFormat: formatOf(0.5, 1) });
    expect(chartMocks.createChart).toHaveBeenCalledTimes(1);
    expect(chartMocks.addSeries).toHaveBeenCalledTimes(1);
    expect(chartMocks.createSeriesMarkers).toHaveBeenCalledTimes(1);
    expect(chartMocks.remove).not.toHaveBeenCalled();
  });

  it('adds no subscription when the price format changes', async () => {
    const view = await render({ priceFormat: QUARTER });
    const rangeBefore = chartMocks.subscribeVisibleLogicalRangeChange.mock.calls.length;
    const sizeBefore = chartMocks.subscribeSizeChange.mock.calls.length;
    const clickBefore = chartMocks.subscribeClick.mock.calls.length;
    await view.rerender({ priceFormat: formatOf(0.5, 1) });
    expect(chartMocks.subscribeVisibleLogicalRangeChange.mock.calls).toHaveLength(rangeBefore);
    expect(chartMocks.subscribeSizeChange.mock.calls).toHaveLength(sizeBefore);
    expect(chartMocks.subscribeClick.mock.calls).toHaveLength(clickBefore);
  });

  /*
   * DISJOINTNESS, stated for the fourth option set. This effect calls
   * `series.applyOptions` — the same API the candle colours and the title use —
   * so what matters is that its key set overlaps neither of theirs, which the key
   * assertion above states, and that it touches neither the chart nor the scale.
   */
  it('touches no chart option and no price-scale option', async () => {
    const view = await render({ priceFormat: QUARTER });
    chartMocks.applyOptions.mockClear();
    chartMocks.priceScaleApplyOptions.mockClear();
    await view.rerender({ priceFormat: formatOf(0.5, 1) });
    expect(chartMocks.applyOptions).not.toHaveBeenCalled();
    expect(chartMocks.priceScaleApplyOptions).not.toHaveBeenCalled();
  });

  /*
   * PRESENTATION ONLY — the guarantee the whole change rests on. A format decides
   * how a price is WRITTEN; it may never change what a price IS. The off-tick
   * 4230.20 and the between-ticks 4193.625 are the two values that would betray a
   * rounding path, so both are carried through `setData`.
   */
  it('passes canonical bar values to the library numerically unchanged', async () => {
    const bars: readonly HistoricalBar[] = [
      { t: T0, o: 4230.2, h: 4230.457775189284, l: 4193.625, c: 4193.75, v: 3 },
    ];
    await render({ bars, priceFormat: QUARTER });
    expect(chartMocks.setData.mock.calls[0][0]).toEqual([
      { time: T0 / 1000, open: 4230.2, high: 4230.457775189284, low: 4193.625, close: 4193.75 },
    ]);
  });

  it('re-sets no data when only the format changes', async () => {
    const bars: readonly HistoricalBar[] = [{ t: T0, o: 4230.2, h: 4231, l: 4230, c: 4230.2, v: 1 }];
    const view = await render({ bars, priceFormat: QUARTER });
    chartMocks.setData.mockClear();
    await view.rerender({ bars, priceFormat: formatOf(0.5, 1) });
    expect(chartMocks.setData).not.toHaveBeenCalled();
  });

  /*
   * OVERLAY ISOLATION. AVG, STOP and the two H/L reference lines carry trading
   * meaning; a price format may not recreate or move any of them.
   */
  it('leaves AVG and STOP untouched when the format changes', async () => {
    const overlay = overlayOf([], [
      { kind: 'basis', price: 4193.625 }, { kind: 'stop', price: 4193.75 },
    ] as ReplayOverlay['lines']);
    const view = await render({ overlay, priceFormat: QUARTER });
    chartMocks.createPriceLine.mockClear();
    await view.rerender({ overlay, priceFormat: formatOf(0.5, 1) });
    expect(chartMocks.createPriceLine).not.toHaveBeenCalled();
    expect(chartMocks.removePriceLine).not.toHaveBeenCalled();
    // The between-ticks AVG the overlay built is still the one on screen, at its
    // exact canonical price — never snapped onto the 0.25 lattice.
    const avg = chartMocks.createdLines.find((line) => line.title === 'AVG');
    expect(avg?.price).toBe(4193.625);
  });

  it('leaves execution markers untouched when the format changes', async () => {
    const overlay = overlayOf([marker('entry_long'), marker('entry_short')]);
    const view = await render({ overlay, priceFormat: QUARTER });
    const before = lastMarkerArray();
    await view.rerender({ overlay, priceFormat: formatOf(0.5, 1) });
    expect(lastMarkerArray()).toEqual(before);
  });
});

/**
 * B2e-d — the working pending-order price line.
 *
 * Native `createPriceLine` only: no custom primitive, no drag, no pointer
 * handler of its own. Exactly zero or one line exists at any moment.
 */
describe('ReplayChart — B2e-d working pending-order line', () => {
  const pending = (overrides: Partial<PendingOrderLine> = {}): PendingOrderLine => ({
    orderId: 'o1', type: 'buy_limit', side: 'buy', price: 20000.25, quantity: 2,
    title: 'BUY LIMIT 20000.25', ...overrides,
  });
  const basisAndStop = (basisPrice: number, stopPrice: number): ReplayOverlay['lines'] =>
    [{ kind: 'basis', price: basisPrice }, { kind: 'stop', price: stopPrice }];
  const pendingCalls = () => chartMocks.createPriceLine.mock.calls
    .map((call) => call[0] as { title: string; price: number; color: string })
    .filter((options) => /LIMIT|STOP \d/.test(options.title));

  it('draws nothing while no order is working', async () => {
    const view = await render({ pendingLine: null });
    await view.rerender({ bars: [bar(T0, 100), bar(T0 + 60_000, 200)] });
    expect(chartMocks.createPriceLine).not.toHaveBeenCalled();
  });

  it('creates ONE native price line titled with the type and the absolute price', async () => {
    await render({ pendingLine: pending() });
    expect(chartMocks.createPriceLine).toHaveBeenCalledTimes(1);
    expect(chartMocks.createPriceLine.mock.calls[0][0]).toMatchObject({
      price: 20000.25, title: 'BUY LIMIT 20000.25', lineVisible: true, axisLabelVisible: true,
    });
  });

  it('paints each of the four types in the released buy/sell language', async () => {
    const cases: Array<[PendingOrderLine['type'], PendingOrderLine['side'], string, string]> = [
      ['buy_limit', 'buy', 'BUY LIMIT 20000.25', '#22C55E'],
      ['sell_limit', 'sell', 'SELL LIMIT 20000.25', '#EF4444'],
      ['buy_stop', 'buy', 'BUY STOP 20000.25', '#22C55E'],
      ['sell_stop', 'sell', 'SELL STOP 20000.25', '#EF4444'],
    ];
    for (const [type, side, title, color] of cases) {
      chartMocks.createPriceLine.mockClear();
      await render({ pendingLine: pending({ type, side, title }) });
      expect(chartMocks.createPriceLine.mock.calls[0][0]).toMatchObject({ title, color });
    }
  });

  it('keeps the ABSOLUTE price in the title under a relative price scale', async () => {
    // The scale mode reaches `applyOptions` on the price scale and never the
    // title, so a percentage axis cannot make the line stop stating its price.
    await render({
      pendingLine: pending({ price: 19875.5, title: 'SELL STOP 19875.5', type: 'sell_stop', side: 'sell' }),
      scaleDisplay: resolveReplayScaleDisplay({ replayPriceScaleMode: 'percentage' }),
    });
    expect(chartMocks.createPriceLine.mock.calls[0][0]).toMatchObject({ title: 'SELL STOP 19875.5' });
  });

  it('holds EXACTLY ONE pending line across many updates of the same order', async () => {
    const view = await render({ pendingLine: pending() });
    for (const price of [20000.5, 20000.75, 20001]) {
      await view.rerender({ pendingLine: pending({ price, title: `BUY LIMIT ${String(price)}` }) });
    }
    expect(pendingCalls()).toHaveLength(1);           // updated in place, never a second primitive
    expect(chartMocks.removePriceLine).not.toHaveBeenCalled();
  });

  it('removes the line when the order fills, is cancelled, or rewinds out of view', async () => {
    // Three user-visible reasons, ONE code path: the derivation answers null.
    for (let occurrence = 0; occurrence < 3; occurrence += 1) {
      chartMocks.createPriceLine.mockClear(); chartMocks.removePriceLine.mockClear();
      const view = await render({ pendingLine: pending() });
      // Filled, cancelled and rewound-before-CREATED all arrive identically.
      // There is no per-reason teardown path, which is why one case cannot rot.
      await view.rerender({ pendingLine: null });
      expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(1);
      expect(chartMocks.removePriceLine.mock.calls[0][0]).toMatchObject({ title: 'BUY LIMIT 20000.25' });
    }
  });

  it('restores the line when the cursor moves forward through CREATED again', async () => {
    const view = await render({ pendingLine: null });
    await view.rerender({ pendingLine: pending() });
    await view.rerender({ pendingLine: null });
    await view.rerender({ pendingLine: pending() });
    expect(pendingCalls()).toHaveLength(2);
    expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(1);
  });

  it('replaces the primitive when a DIFFERENT order becomes the working one', async () => {
    const view = await render({ pendingLine: pending() });
    await view.rerender({ pendingLine: pending({ orderId: 'o2', type: 'sell_stop', side: 'sell', title: 'SELL STOP 19900' , price: 19900 }) });
    expect(pendingCalls()).toHaveLength(2);
    expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(1);
    expect(chartMocks.createPriceLine.mock.calls[1][0]).toMatchObject({ title: 'SELL STOP 19900', price: 19900 });
  });

  it('coexists with AVG and STOP without disturbing either', async () => {
    const view = await render({
      overlay: overlayOf([], basisAndStop(4810, 4790)), pendingLine: pending(),
    });
    expect(chartMocks.createPriceLine).toHaveBeenCalledTimes(3);
    await view.rerender({ overlay: overlayOf([], basisAndStop(4811, 4791)), pendingLine: pending({ price: 20000.5, title: 'BUY LIMIT 20000.5' }) });
    expect(chartMocks.createPriceLine).toHaveBeenCalledTimes(3);          // all three updated in place
    expect(chartMocks.removePriceLine).not.toHaveBeenCalled();
  });

  it('releases the line on unmount, and never double-removes a cleared one', async () => {
    const held = await render({ pendingLine: pending() });
    await held.unmount();
    expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(1);

    chartMocks.removePriceLine.mockClear();
    const cleared = await render({ pendingLine: pending() });
    await cleared.rerender({ pendingLine: null });
    expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(1);
    await cleared.unmount();
    expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(1);          // the ref was already cleared
  });

  it('installs NO drag, edit or pointer behaviour for the line', async () => {
    await render({ pendingLine: pending() });
    const created = chartMocks.createPriceLine.mock.calls[0][0] as Record<string, unknown>;
    // Nothing draggable and nothing custom: the library's own price line, with
    // presentation options only.
    for (const key of ['draggable', 'onDrag', 'onMove', 'editable', 'onDragEnd']) {
      expect(created).not.toHaveProperty(key);
    }
    expect(chartMocks.subscribeCrosshairMove).not.toHaveBeenCalled();
    expect(chartMocks.series).not.toHaveProperty('attachPrimitive');
  });
});

describe('ReplayChart protective lines', () => {
  const line = (protectiveOrderId: string, type: ProtectiveOrderLine['type'], price: number): ProtectiveOrderLine => ({
    protectiveOrderId, type, price,
    title: `${type === 'stop_loss' ? 'STOP LOSS' : 'TAKE PROFIT'} ${String(price)}`,
  });
  const pointer = (type: string, clientY: number, clientX = 400, init: PointerEventInit = {}) =>
    new PointerEvent(type, { clientX, clientY, bubbles: true, cancelable: true,
      button: 0, pointerId: 17, ...init });
  const down = (clientY: number, clientX = 400, init: PointerEventInit = {}) => {
    const event = pointer('pointerdown', clientY, clientX, init);
    act(() => { stubChartElementRect().dispatchEvent(event); });
    return event;
  };
  const move = (clientY: number, init: PointerEventInit = {}) =>
    act(() => { window.dispatchEvent(pointer('pointermove', clientY, 400, init)); });
  const up = (clientY: number, clientX = 400, init: PointerEventInit = {}) =>
    act(() => { window.dispatchEvent(pointer('pointerup', clientY, clientX, init)); });

  it('renders zero, one, or two native non-draggable lines with risk/reward colours', async () => {
    const view = await render({ protectiveLines: [] });
    expect(chartMocks.createPriceLine).not.toHaveBeenCalled();
    await view.rerender({ protectiveLines: [line('sl', 'stop_loss', 99), line('tp', 'take_profit', 102)] });
    expect(chartMocks.createPriceLine.mock.calls.map((call) => call[0])).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: 'STOP LOSS 99', price: 99, color: SHORT }),
      expect.objectContaining({ title: 'TAKE PROFIT 102', price: 102, color: LONG }),
    ]));
    for (const call of chartMocks.createPriceLine.mock.calls) {
      expect(call[0]).not.toHaveProperty('draggable');
    }
    await view.rerender({ protectiveLines: [line('tp', 'take_profit', 102)] });
    expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(1);
  });

  it('hits the unique closest actionable protective line and commits an outside release', async () => {
    const onProtectivePriceCommit = vi.fn();
    await render({
      protectiveLines: [line('sl', 'stop_loss', 4800), line('tp', 'take_profit', 4810)],
      protectiveDragEnabledIds: ['sl'], protectiveOwnerKey: 'session|series', protectiveTickSize: 0.25,
      protectiveCandidateValid: () => true, onProtectivePriceCommit,
    });
    const element = stubChartElementRect();
    act(() => { element.dispatchEvent(new PointerEvent('pointerdown', {
      clientX: 400, clientY: 220, bubbles: true, cancelable: true, button: 0, pointerId: 17,
    })); });
    act(() => { window.dispatchEvent(new PointerEvent('pointerup', {
      clientX: 5000, clientY: 320, bubbles: true, cancelable: true, button: 0, pointerId: 17,
    })); });
    expect(onProtectivePriceCommit).toHaveBeenCalledWith('sl', 4700);
  });

  it.each([
    ['positive four-pixel boundary', 224, true],
    ['negative four-pixel boundary', 216, true],
    ['positive five-pixel miss', 225, false],
    ['negative five-pixel miss', 215, false],
  ] as const)('%s', async (_label, clientY, grabbed) => {
    const commit = vi.fn();
    await render({ protectiveLines: [line('sl', 'stop_loss', 4800)],
      protectiveDragEnabledIds: ['sl'], protectiveTickSize: 0.25,
      protectiveCandidateValid: () => true, onProtectivePriceCommit: commit });
    expect(down(clientY).defaultPrevented).toBe(grabbed);
    up(320);
    expect(commit).toHaveBeenCalledTimes(grabbed ? 1 : 0);
  });

  it('selects none when two actionable lines are equally closest', async () => {
    const commit = vi.fn();
    await render({ protectiveLines: [line('sl', 'stop_loss', 4799), line('tp', 'take_profit', 4801)],
      protectiveDragEnabledIds: ['sl', 'tp'], protectiveTickSize: 0.25,
      protectiveCandidateValid: () => true, onProtectivePriceCommit: commit });
    expect(down(220).defaultPrevented).toBe(false);
    up(320);
    expect(commit).not.toHaveBeenCalled();
  });

  it('ignores a non-primary pointer and a non-left button', async () => {
    const commit = vi.fn();
    await render({ protectiveLines: [line('sl', 'stop_loss', 4800)],
      protectiveDragEnabledIds: ['sl'], protectiveTickSize: 0.25,
      protectiveCandidateValid: () => true, onProtectivePriceCommit: commit });
    expect(down(220, 400, { pointerType: 'touch', isPrimary: false }).defaultPrevented).toBe(false);
    expect(down(220, 400, { button: 2 }).defaultPrevented).toBe(false);
    expect(commit).not.toHaveBeenCalled();
  });

  it('renders an INVALID transient preview and refuses its commit', async () => {
    const commit = vi.fn();
    await render({ protectiveLines: [line('sl', 'stop_loss', 4800)],
      protectiveDragEnabledIds: ['sl'], protectiveTickSize: 0.25,
      protectiveCandidateValid: () => false, onProtectivePriceCommit: commit });
    down(220); move(320);
    expect(chartMocks.createPriceLine.mock.calls.map((call) => call[0]))
      .toContainEqual(expect.objectContaining({ price: 4700, title: 'INVALID 4700', color: SHORT }));
    up(320);
    expect(commit).not.toHaveBeenCalled();
  });

  it('removes the preview before invoking asynchronous persistence', async () => {
    const commit = vi.fn(() => {
      expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(1);
    });
    await render({ protectiveLines: [line('sl', 'stop_loss', 4800)],
      protectiveDragEnabledIds: ['sl'], protectiveTickSize: 0.25,
      protectiveCandidateValid: () => true, onProtectivePriceCommit: commit });
    down(220); move(320); up(320);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('commits nothing when released at the durable price', async () => {
    const commit = vi.fn();
    await render({ protectiveLines: [line('sl', 'stop_loss', 4800)],
      protectiveDragEnabledIds: ['sl'], protectiveTickSize: 0.25,
      protectiveCandidateValid: () => true, onProtectivePriceCommit: commit });
    chartMocks.coordinateToPrice.mockReturnValueOnce(4800);
    down(220); up(220);
    expect(commit).not.toHaveBeenCalled();
  });

  it.each(['pointercancel', 'Escape'] as const)('cleans up on %s without committing', async (ending) => {
    const commit = vi.fn();
    await render({ protectiveLines: [line('sl', 'stop_loss', 4800)],
      protectiveDragEnabledIds: ['sl'], protectiveTickSize: 0.25,
      protectiveCandidateValid: () => true, onProtectivePriceCommit: commit });
    down(220); move(320);
    act(() => {
      if (ending === 'pointercancel') window.dispatchEvent(pointer('pointercancel', 320));
      else window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(commit).not.toHaveBeenCalled();
    expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['eligibility loss', { protectiveDragEnabledIds: [] }],
    ['owner change', { protectiveOwnerKey: 'owner-2' }],
    ['target removal', { protectiveLines: [] }],
  ] as const)('cleans up on %s', async (_label, patch) => {
    const commit = vi.fn();
    const base: Partial<ReplayChartProps> = { protectiveLines: [line('sl', 'stop_loss', 4800)],
      protectiveDragEnabledIds: ['sl'], protectiveOwnerKey: 'owner-1', protectiveTickSize: 0.25,
      protectiveCandidateValid: () => true, onProtectivePriceCommit: commit };
    const view = await render(base);
    down(220); move(320);
    await view.rerender({ ...base, ...patch });
    up(320);
    expect(commit).not.toHaveBeenCalled();
    expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(_label === 'target removal' ? 2 : 1);
  });
});

/**
 * B2e-e — DRAGGING THE PENDING-ORDER LINE TO A NEW PRICE.
 *
 * `lightweight-charts` is mocked, so this proves POINTER AUTHORITY, HIT
 * TESTING, PRIMITIVE LIFECYCLE, GESTURE-OPTION RESTORATION, CLEANUP and the
 * COMMIT BOUNDARY only. It proves nothing about pixels or feel — those belong
 * to browser Runtime Acceptance.
 *
 * The mock's price mapping is one linear pair: `coordinateToPrice(y) = 5000 - y`
 * and `priceToCoordinate(p) = 5000 - p`. The chart element's rect has
 * `top: 20`, so a client Y of 220 is local Y 200, which is exactly where a line
 * at 4800 is drawn.
 */
describe('ReplayChart — B2e-e pending-order price drag', () => {
  const TICK = 0.25;
  const LINE_PRICE = 4800;
  /** Local Y where a line at LINE_PRICE is drawn, and the client Y that hits it. */
  const ON_LINE_CLIENT_Y = 220;

  const dragLine = (overrides: Partial<PendingOrderLine> = {}): PendingOrderLine => ({
    orderId: 'o1', type: 'buy_limit', side: 'buy', price: LINE_PRICE, quantity: 2,
    title: `BUY LIMIT ${String(LINE_PRICE)}`, ...overrides,
  });

  const pointer = (type: string, clientY: number, clientX = 400, init: PointerEventInit = {}) =>
    new PointerEvent(type, { clientX, clientY, bubbles: true, cancelable: true, button: 0, pointerId: 7, ...init });

  const down = (clientY: number, clientX = 400) => {
    const element = stubChartElementRect();
    const event = pointer('pointerdown', clientY, clientX);
    act(() => { element.dispatchEvent(event); });
    return event;
  };
  const move = (clientY: number) => act(() => { window.dispatchEvent(pointer('pointermove', clientY)); });
  const up = (clientY: number) => act(() => { window.dispatchEvent(pointer('pointerup', clientY)); });
  const cancel = (clientY: number) => act(() => { window.dispatchEvent(pointer('pointercancel', clientY)); });
  const escape = () => act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });

  /** Every price line created after the durable pending line: the previews. */
  const previewCalls = () => chartMocks.createPriceLine.mock.calls
    .map((call) => call[0] as { price: number; title: string; lineStyle: number })
    .filter((created) => created.title !== `BUY LIMIT ${String(LINE_PRICE)}`);

  const dragRender = async (props: Partial<ReplayChartProps> = {}) => render({
    pendingLine: dragLine(), pendingDragEnabled: true, pendingTickSize: TICK, ...props,
  });

  it('starts a drag only within ~4 CSS px of the line, using priceToCoordinate', async () => {
    const onPendingPriceCommit = vi.fn();
    await dragRender({ onPendingPriceCommit });
    // 4 px away is still a grab; 5 px away is a miss.
    for (const [clientY, grabbed] of [[ON_LINE_CLIENT_Y + 4, true], [ON_LINE_CLIENT_Y - 4, true],
      [ON_LINE_CLIENT_Y + 5, false], [ON_LINE_CLIENT_Y - 5, false]] as Array<[number, boolean]>) {
      const event = down(clientY);
      // A grab claims the event; a miss leaves it entirely alone, so the chart's
      // own pan gesture keeps working exactly as released.
      expect(event.defaultPrevented).toBe(grabbed);
      if (grabbed) up(clientY);
    }
    expect(chartMocks.priceToCoordinate).toHaveBeenCalledWith(LINE_PRICE);
    // No crosshair cache and no device-pixel interpolation is consulted at all.
    expect(chartMocks.subscribeCrosshairMove).not.toHaveBeenCalled();
  });

  it('does not drag on a miss, and commits nothing', async () => {
    const onPendingPriceCommit = vi.fn();
    await dragRender({ onPendingPriceCommit });
    down(ON_LINE_CLIENT_Y + 60);
    move(320);
    up(320);
    expect(previewCalls()).toHaveLength(0);
    expect(onPendingPriceCommit).not.toHaveBeenCalled();
    expect(chartMocks.applyOptions).not.toHaveBeenCalled();
  });

  it('derives the candidate through coordinateToPrice and the tick lattice', async () => {
    const onPendingPriceCommit = vi.fn();
    await dragRender({ onPendingPriceCommit });
    down(ON_LINE_CLIENT_Y);
    // Local Y 300.1 -> 4699.9 -> nearest 0.25 tick -> 4700.
    move(320.1);
    up(320.1);
    expect(chartMocks.coordinateToPrice).toHaveBeenCalledWith(300.1);
    expect(onPendingPriceCommit).toHaveBeenCalledTimes(1);
    expect(onPendingPriceCommit).toHaveBeenCalledWith('o1', 4700);
  });

  it('is unaffected by a relative, logarithmic, percentage or indexed price scale', async () => {
    // The scale mode reaches `priceScale().applyOptions` and NOTHING the drag
    // reads: the library keeps returning absolute canonical prices from
    // `coordinateToPrice` in every mode.
    for (const mode of ['logarithmic', 'percentage', 'indexed_to_100'] as const) {
      vi.clearAllMocks(); chartMocks.reset();
      const onPendingPriceCommit = vi.fn();
      await dragRender({
        onPendingPriceCommit, scaleDisplay: resolveReplayScaleDisplay({ replayPriceScaleMode: mode }),
      });
      down(ON_LINE_CLIENT_Y);
      move(320);
      up(320);
      expect(onPendingPriceCommit).toHaveBeenCalledWith('o1', 4700);
    }
  });

  it('previews on a SEPARATE transient line and never mutates the durable one', async () => {
    await dragRender();
    const durable = chartMocks.createdLines[0];
    expect(durable.title).toBe(`BUY LIMIT ${String(LINE_PRICE)}`);
    down(ON_LINE_CLIENT_Y);
    move(320);
    move(360);
    // ONE preview primitive, updated in place, distinct from the durable line.
    expect(previewCalls()).toHaveLength(1);
    expect(previewCalls()[0]).toMatchObject({ price: 4700, lineStyle: 1 });
    // The durable line was never re-priced, re-titled or removed by the drag.
    expect(durable.applyOptions).not.toHaveBeenCalled();
    expect(chartMocks.removePriceLine).not.toHaveBeenCalled();
    up(360);
  });

  it('removes the preview on every end path, leaving no orphan primitive', async () => {
    for (const end of [
      () => up(360), () => cancel(360), () => escape(),
    ]) {
      vi.clearAllMocks(); chartMocks.reset();
      await dragRender();
      down(ON_LINE_CLIENT_Y);
      move(360);
      expect(previewCalls()).toHaveLength(1);
      chartMocks.removePriceLine.mockClear();
      end();
      expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(1);
      // Idempotent: further end events remove nothing a second time.
      cancel(360); escape(); up(360);
      expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(1);
    }
  });

  it('installs the pointerdown listener in the CAPTURE phase', async () => {
    // Capture phase is what lets this handler claim the gesture before the chart
    // library starts its own pan from a bubble-phase pointerdown.
    const element = stubChartElementRect();
    const seen: boolean[] = [];
    const original = element.addEventListener.bind(element);
    element.addEventListener = ((type: string, listener: EventListener, opts?: boolean | AddEventListenerOptions) => {
      if (type === 'pointerdown') seen.push(opts === true);
      return original(type, listener, opts);
    }) as typeof element.addEventListener;
    await dragRender();
    expect(seen).toEqual([true]);
  });

  it('restores the EXACT captured handleScroll and handleScale on every end path', async () => {
    for (const end of [
      () => up(360), () => cancel(360), () => escape(),
    ]) {
      vi.clearAllMocks(); chartMocks.reset();
      // Distinctive, non-default options: a "restore the defaults" implementation
      // could not reproduce these.
      const captured = {
        handleScroll: { mouseWheel: false, pressedMouseMove: false, horzTouchDrag: true, vertTouchDrag: false },
        handleScale: { axisPressedMouseMove: false, mouseWheel: true, pinch: false, axisDoubleClickReset: true },
      };
      chartMocks.setChartOptions(captured);
      await dragRender();
      down(ON_LINE_CLIENT_Y);
      expect(chartMocks.options).toHaveBeenCalled();
      // Conflicting chart gestures are suppressed for the drag's duration.
      expect(chartMocks.applyOptions).toHaveBeenCalledWith({ handleScroll: false, handleScale: false });
      move(360);
      end();
      const restored = chartMocks.applyOptions.mock.calls
        .map((call) => call[0] as Record<string, unknown>)
        .filter((patch) => 'handleScroll' in patch);
      expect(restored[restored.length - 1]).toEqual(captured);
    }
  });

  it('commits nothing for an unchanged price or an unresolvable coordinate', async () => {
    const onPendingPriceCommit = vi.fn();
    await dragRender({ onPendingPriceCommit });
    // Dropped back exactly where it was picked up.
    down(ON_LINE_CLIENT_Y);
    move(ON_LINE_CLIENT_Y);
    up(ON_LINE_CLIENT_Y);
    expect(onPendingPriceCommit).not.toHaveBeenCalled();

    // A null coordinate answer is not a candidate, and neither is a
    // non-positive price.
    chartMocks.coordinateToPrice.mockReturnValueOnce(null as unknown as number);
    down(ON_LINE_CLIENT_Y);
    up(360);
    expect(onPendingPriceCommit).not.toHaveBeenCalled();
    chartMocks.coordinateToPrice.mockReturnValueOnce(-5);
    down(ON_LINE_CLIENT_Y);
    up(360);
    expect(onPendingPriceCommit).not.toHaveBeenCalled();
  });

  it('produces no committable candidate without a tick authority', async () => {
    const onPendingPriceCommit = vi.fn();
    await dragRender({ onPendingPriceCommit, pendingTickSize: undefined });
    down(ON_LINE_CLIENT_Y);
    move(360);
    up(360);
    expect(previewCalls()).toHaveLength(0);
    expect(onPendingPriceCommit).not.toHaveBeenCalled();
  });

  it('never infers or changes the order type or the quantity', async () => {
    for (const [type, side] of [['buy_limit', 'buy'], ['sell_limit', 'sell'],
      ['buy_stop', 'buy'], ['sell_stop', 'sell']] as Array<[PendingOrderLine['type'], PendingOrderLine['side']]>) {
      vi.clearAllMocks(); chartMocks.reset();
      const onPendingPriceCommit = vi.fn();
      await dragRender({
        onPendingPriceCommit,
        pendingLine: dragLine({ type, side, quantity: 9, title: `BUY LIMIT ${String(LINE_PRICE)}` }),
      });
      down(ON_LINE_CLIENT_Y);
      up(320);
      // The commit boundary carries an ORDER ID and a PRICE. Nothing else.
      expect(onPendingPriceCommit).toHaveBeenCalledWith('o1', 4700);
      expect(onPendingPriceCommit.mock.calls[0]).toHaveLength(2);
    }
  });

  it('refuses to drag while editing is not eligible, and ends a drag that loses it', async () => {
    const onPendingPriceCommit = vi.fn();
    const view = await dragRender({ onPendingPriceCommit, pendingDragEnabled: false });
    expect(down(ON_LINE_CLIENT_Y).defaultPrevented).toBe(false);
    up(320);
    expect(onPendingPriceCommit).not.toHaveBeenCalled();

    await view.rerender({ pendingDragEnabled: true });
    down(ON_LINE_CLIENT_Y);
    move(360);
    chartMocks.removePriceLine.mockClear();
    await view.rerender({ pendingDragEnabled: false });
    expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(1);
    up(360);
    expect(onPendingPriceCommit).not.toHaveBeenCalled();
  });

  it('ends the drag when the line disappears or becomes a DIFFERENT order', async () => {
    for (const next of [null, dragLine({ orderId: 'o2', price: 4900, title: 'BUY LIMIT 4900' })]) {
      vi.clearAllMocks(); chartMocks.reset();
      const onPendingPriceCommit = vi.fn();
      const view = await dragRender({ onPendingPriceCommit });
      down(ON_LINE_CLIENT_Y);
      move(360);
      await view.rerender({ pendingLine: next });
      up(360);
      // The drag committed to ONE order and is never retargeted onto another.
      expect(onPendingPriceCommit).not.toHaveBeenCalled();
    }
  });

  it('ends the drag on a session or series switch, which empties the line', async () => {
    // A switch reaches this component as an eligibility loss AND a null line;
    // both run through the one cleanup, so neither ordering can strand a preview.
    const onPendingPriceCommit = vi.fn();
    const view = await dragRender({ onPendingPriceCommit });
    down(ON_LINE_CLIENT_Y);
    move(360);
    chartMocks.removePriceLine.mockClear();
    await view.rerender({ pendingLine: null, pendingDragEnabled: false, bars: [bar(T0 + 60_000, 300)] });
    expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(2);   // preview + durable line
    up(360);
    expect(onPendingPriceCommit).not.toHaveBeenCalled();
  });

  it('releases the drag on unmount without leaving a listener or an orphan line', async () => {
    const onPendingPriceCommit = vi.fn();
    const view = await dragRender({ onPendingPriceCommit });
    down(ON_LINE_CLIENT_Y);
    move(360);
    await view.unmount();
    // Restored on the way out, exactly as on every other end path.
    const restored = chartMocks.applyOptions.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((patch) => 'handleScroll' in patch);
    expect(restored[restored.length - 1]).toEqual(chartMocks.chartOptions());
    up(360);
    expect(onPendingPriceCommit).not.toHaveBeenCalled();
  });

  it('handles a pointerup that lands OUTSIDE the chart element', async () => {
    const onPendingPriceCommit = vi.fn();
    await dragRender({ onPendingPriceCommit });
    down(ON_LINE_CLIENT_Y);
    // Released over the page, far from the chart. The window listener is the
    // correctness fallback and resolves it from the same rect arithmetic.
    act(() => { document.body.dispatchEvent(pointer('pointerup', 320, 5000)); });
    expect(onPendingPriceCommit).toHaveBeenCalledWith('o1', 4700);
  });

  it('uses setPointerCapture defensively when the environment offers it', async () => {
    const element = stubChartElementRect();
    const setPointerCapture = vi.fn();
    const releasePointerCapture = vi.fn();
    Object.assign(element, { setPointerCapture, releasePointerCapture });
    await dragRender();
    down(ON_LINE_CLIENT_Y);
    expect(setPointerCapture).toHaveBeenCalledWith(7);
    up(320);
    expect(releasePointerCapture).toHaveBeenCalledWith(7);
  });

  it('survives an environment with no pointer capture at all', async () => {
    // jsdom implements none, so the released path here is the one exercised by
    // every other test in this block: capture is an optimization, never a
    // precondition, and the window listeners carry the correctness.
    const element = stubChartElementRect();
    expect((element as Partial<Element>).setPointerCapture).toBeUndefined();
    const onPendingPriceCommit = vi.fn();
    await dragRender({ onPendingPriceCommit });
    down(ON_LINE_CLIENT_Y);
    up(320);
    expect(onPendingPriceCommit).toHaveBeenCalledWith('o1', 4700);
  });

  it('does not start a second drag while one is already in flight', async () => {
    const onPendingPriceCommit = vi.fn();
    await dragRender({ onPendingPriceCommit });
    down(ON_LINE_CLIENT_Y);
    expect(down(ON_LINE_CLIENT_Y).defaultPrevented).toBe(false);
    move(360);
    expect(previewCalls()).toHaveLength(1);
    up(360);
    expect(onPendingPriceCommit).toHaveBeenCalledTimes(1);
  });

  it('ignores a non-primary button and a pointerdown outside the plot', async () => {
    const onPendingPriceCommit = vi.fn();
    await dragRender({ onPendingPriceCommit });
    const element = stubChartElementRect();
    act(() => { element.dispatchEvent(pointer('pointerdown', ON_LINE_CLIENT_Y, 400, { button: 2 })); });
    up(320);
    expect(onPendingPriceCommit).not.toHaveBeenCalled();
    // x beyond the time scale's width is the price-scale gutter, not the plot.
    act(() => { element.dispatchEvent(pointer('pointerdown', ON_LINE_CLIENT_Y, 900)); });
    up(320);
    expect(onPendingPriceCommit).not.toHaveBeenCalled();
  });

  /*
   * DRAG IDENTITY IS OWNER + ORDER, NEVER AN ORDER ALONE.
   *
   * An order id is unique only WITHIN a session. Two sessions may legitimately
   * hold an order with the same id at the same price, and then NOTHING about the
   * drawn line changes across a switch — the owner is the only thing that does.
   */
  const OWNER_1 = 'session-1|NQ:2026:9:1m';
  const OWNER_2 = 'session-2|NQ:2026:9:1m';

  /** Every `handleScroll` patch the chart has been given, in order. */
  const gesturePatches = () => chartMocks.applyOptions.mock.calls
    .map((call) => call[0] as Record<string, unknown>)
    .filter((patch) => 'handleScroll' in patch);

  it('ends the drag when the OWNING SESSION changes, even onto the SAME order id', async () => {
    const onPendingPriceCommit = vi.fn();
    // Distinctive, non-default options: a 'restore the defaults' cleanup could
    // not reproduce these.
    const captured = {
      handleScroll: { mouseWheel: false, pressedMouseMove: false, horzTouchDrag: true, vertTouchDrag: false },
      handleScale: { axisPressedMouseMove: false, mouseWheel: true, pinch: false, axisDoubleClickReset: true },
    };
    chartMocks.setChartOptions(captured);
    const view = await dragRender({ onPendingPriceCommit, pendingOwnerKey: OWNER_1 });
    down(ON_LINE_CLIENT_Y);
    move(320);
    expect(previewCalls()).toHaveLength(1);
    chartMocks.removePriceLine.mockClear();
    // S2's working order carries the SAME id at the SAME price: the line is
    // indistinguishable, so only the owner can end this drag.
    await view.rerender({ pendingOwnerKey: OWNER_2, pendingLine: dragLine() });
    expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(1);      // the preview
    expect(gesturePatches()[gesturePatches().length - 1]).toEqual(captured);
    // The window listeners went with it: neither a move nor an up is felt, and
    // no replacement is fired for either session.
    move(360);
    up(360);
    expect(previewCalls()).toHaveLength(1);
    expect(onPendingPriceCommit).not.toHaveBeenCalled();
  });

  it('ends an S1 drag before a native pointerup after S2 COMMIT with the SAME order id', async () => {
    const onPendingPriceCommit = vi.fn();
    const captured = {
      handleScroll: { mouseWheel: false, pressedMouseMove: false, horzTouchDrag: true, vertTouchDrag: false },
      handleScale: { axisPressedMouseMove: false, mouseWheel: true, pinch: false, axisDoubleClickReset: true },
    };
    chartMocks.setChartOptions(captured);
    let switchOwner: (() => void) | null = null;

    function OwnerSwitchHarness() {
      const [ownerKey, setOwnerKey] = React.useState(OWNER_1);
      switchOwner = () => { setOwnerKey(OWNER_2); };
      React.useLayoutEffect(() => {
        // Parent layout effects run after the child has committed. This native
        // pointerup therefore lands after S2 is committed but before passive
        // effects can refresh refs or perform cleanup.
        if (ownerKey === OWNER_2) window.dispatchEvent(pointer('pointerup', 320));
      }, [ownerKey]);
      return <ReplayChart bars={[bar(T0, 100)]} overlay={EMPTY_OVERLAY}
        pendingLine={dragLine()} pendingDragEnabled pendingTickSize={TICK}
        pendingOwnerKey={ownerKey} onPendingPriceCommit={onPendingPriceCommit} />;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push({ root, container });
    await act(async () => { root.render(<OwnerSwitchHarness />); });
    down(ON_LINE_CLIENT_Y);
    move(320);
    expect(previewCalls()).toHaveLength(1);
    chartMocks.removePriceLine.mockClear();

    act(() => { switchOwner?.(); });

    expect(onPendingPriceCommit).not.toHaveBeenCalled();
    expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(1);
    expect(gesturePatches()[gesturePatches().length - 1]).toEqual(captured);
    const previewsAfterSwitch = previewCalls().length;
    move(360);
    up(360);
    expect(previewCalls()).toHaveLength(previewsAfterSwitch);
    expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(1);
    expect(onPendingPriceCommit).not.toHaveBeenCalled();
  });

  it('reads committed pending-line data before a native pointerup can consume the old price', async () => {
    const onPendingPriceCommit = vi.fn();
    let replaceLine: (() => void) | null = null;

    function LineSwitchHarness() {
      const [line, setLine] = React.useState(dragLine());
      replaceLine = () => { setLine(dragLine({ price: 4700, title: 'BUY LIMIT 4700' })); };
      React.useLayoutEffect(() => {
        if (line.price === 4700) window.dispatchEvent(pointer('pointerup', 320));
      }, [line]);
      return <ReplayChart bars={[bar(T0, 100)]} overlay={EMPTY_OVERLAY}
        pendingLine={line} pendingDragEnabled pendingTickSize={TICK}
        pendingOwnerKey={OWNER_1} onPendingPriceCommit={onPendingPriceCommit} />;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push({ root, container });
    await act(async () => { root.render(<LineSwitchHarness />); });
    down(ON_LINE_CLIENT_Y);
    move(320);

    act(() => { replaceLine?.(); });

    // The committed S2 price already equals the drop candidate. Reading the
    // old S1 line data here would incorrectly emit a replacement to 4700.
    expect(onPendingPriceCommit).not.toHaveBeenCalled();
    expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(1);
    up(360);
    expect(onPendingPriceCommit).not.toHaveBeenCalled();
  });

  it('still ends the drag on a different order id under the SAME owner', async () => {
    const onPendingPriceCommit = vi.fn();
    const view = await dragRender({ onPendingPriceCommit, pendingOwnerKey: OWNER_1 });
    down(ON_LINE_CLIENT_Y);
    move(320);
    await view.rerender({ pendingLine: dragLine({ orderId: 'o9', title: 'BUY LIMIT 4800' }) });
    up(320);
    expect(onPendingPriceCommit).not.toHaveBeenCalled();
  });

  it('keeps the drag alive across a re-render that changes no owner', async () => {
    // Owner identity must not be so eager that an ordinary re-render kills a
    // legitimate gesture.
    const onPendingPriceCommit = vi.fn();
    const view = await dragRender({ onPendingPriceCommit, pendingOwnerKey: OWNER_1 });
    down(ON_LINE_CLIENT_Y);
    await view.rerender({ pendingOwnerKey: OWNER_1, pendingLine: dragLine() });
    up(320);
    expect(onPendingPriceCommit).toHaveBeenCalledWith('o1', 4700);
  });

  /*
   * POINTER OWNERSHIP. A drag belongs to the ONE pointer that started it; a
   * second touch, stylus or mouse publishes on the same window listeners and may
   * not move the candidate, commit, cancel, or release the captured pointer.
   */
  const SECOND_POINTER = 2;
  const stranger = (type: string, clientY: number) => act(() => {
    window.dispatchEvent(pointer(type, clientY, 400, { pointerId: SECOND_POINTER }));
  });

  it('lets ONLY the initiating pointer preview, commit or cancel the drag', async () => {
    const onPendingPriceCommit = vi.fn();
    await dragRender({ onPendingPriceCommit });
    down(ON_LINE_CLIENT_Y);                       // pointerId 7 owns this drag
    move(320);
    expect(previewCalls()).toHaveLength(1);
    const preview = chartMocks.createdLines[chartMocks.createdLines.length - 1];
    preview.applyOptions.mockClear();

    stranger('pointermove', 460);                 // moves no candidate
    expect(preview.applyOptions).not.toHaveBeenCalled();
    expect(previewCalls()).toHaveLength(1);

    stranger('pointerup', 460);                   // commits nothing, ends nothing
    expect(onPendingPriceCommit).not.toHaveBeenCalled();
    expect(chartMocks.removePriceLine).not.toHaveBeenCalled();

    stranger('pointercancel', 460);               // and cancels nothing either
    expect(chartMocks.removePriceLine).not.toHaveBeenCalled();

    // The owning pointer still owns all three: preview, then the ONE commit.
    move(360);
    expect(preview.applyOptions).toHaveBeenCalledWith({ price: 4660, title: '4660' });
    up(360);
    expect(onPendingPriceCommit).toHaveBeenCalledTimes(1);
    expect(onPendingPriceCommit).toHaveBeenCalledWith('o1', 4660);
  });

  it('still cancels and cleans up for the OWNING pointer', async () => {
    const onPendingPriceCommit = vi.fn();
    await dragRender({ onPendingPriceCommit });
    down(ON_LINE_CLIENT_Y);
    move(320);
    stranger('pointercancel', 460);
    expect(chartMocks.removePriceLine).not.toHaveBeenCalled();
    cancel(320);
    expect(chartMocks.removePriceLine).toHaveBeenCalledTimes(1);
    expect(gesturePatches()[gesturePatches().length - 1]).toEqual(chartMocks.chartOptions());
    up(320);
    expect(onPendingPriceCommit).not.toHaveBeenCalled();
  });

  it('never releases the owning pointer capture for a second pointer', async () => {
    const element = stubChartElementRect();
    const setPointerCapture = vi.fn();
    const releasePointerCapture = vi.fn();
    Object.assign(element, { setPointerCapture, releasePointerCapture });
    await dragRender();
    down(ON_LINE_CLIENT_Y);
    expect(setPointerCapture).toHaveBeenCalledWith(7);
    stranger('pointerup', 460);
    stranger('pointercancel', 460);
    expect(releasePointerCapture).not.toHaveBeenCalled();
    up(320);
    expect(releasePointerCapture).toHaveBeenCalledTimes(1);
    expect(releasePointerCapture).toHaveBeenCalledWith(7);
  });
});
