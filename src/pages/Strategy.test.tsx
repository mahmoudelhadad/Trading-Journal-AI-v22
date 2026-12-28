// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { enrichTrades } from '@calculations/tradeCalc.js';
import { directionSide } from '@calculations/tradeLists.js';
import { createSyncMetadata } from '@sync/record.js';
import { useLists, type UseListsReturn } from '@hooks/useLists.js';
import { ListEditor } from '@components/settings/ListEditor.js';
import { TradeForm } from '@components/trade/TradeForm.js';
import { DEFAULT_LISTS } from '@constants/lists.js';
import { StrategyPage } from './Strategy.js';

const db = vi.hoisted(() => ({ loadLists: vi.fn(), saveLists: vi.fn(async (_record: unknown) => {}) }));
vi.mock('@contexts/UserStorageContext.js', () => ({ useUserStorage: () => ({ database: db }) }));
vi.mock('@sync/syncEngine.js', () => ({ notifyLocalMutation: vi.fn() }));
vi.mock('@components/charts/DayOfWeekRChart.js', () => ({ DayOfWeekRChart: () => null }));
vi.mock('@components/charts/EntrySetupWinRateChart.js', () => ({ EntrySetupWinRateChart: () => null }));

it('uses the same valid samples for N, total and average and retains historical options', () => {
  const trades = enrichTrades([
    { sl1: '1', tm6: '-2', intraDayTF: '5M', listValues: { 'custom:Zone': 'North' } },
    { sl1: '10', tm6: '0' }, { sl1: '', tm6: '5' },
  ], []);
  const div = document.createElement('div');
  div.innerHTML = renderToStaticMarkup(<StrategyPage trades={trades} lists={{ IntraDayTF: ['30M'] }} />);
  const rows = Array.from(div.querySelectorAll('tr'), r => Array.from(r.cells, c => c.textContent));
  expect(rows).toContainEqual(['SL 1', '2', '11', '5.5', '10', '1']);
  expect(rows).toContainEqual(['TM 6', '3', '3', '1', '5']);
  expect(rows.map(r => r[0])).toEqual(expect.arrayContaining(['North', '5M']));
  expect(div.querySelectorAll('option[value="custom:Zone"]')).toHaveLength(2);
});

it('hydrates legacy and new lists without dropping empty arrays or side mappings', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let state!: UseListsReturn;
  function Probe() { state = useLists(); return null; }
  const root = createRoot(document.createElement('div'));
  const previous = { ...createSyncMetadata(), data: { Session: [] } };
  db.loadLists.mockResolvedValue(previous);
  try {
    await act(async () => root.render(<Probe />));
    expect(state.lists.Session).toEqual([]);
    expect(state.lists.IntraDaySetup).toHaveLength(4);
    const next = { ...state.lists, 'custom:Zone': ['North'], _hidden: ['Session'], _short: ['Sell'] };
    await act(async () => state.saveLists(next));
    const stored = db.saveLists.mock.calls[db.saveLists.mock.calls.length - 1]?.[0];
    expect(stored).toMatchObject({ syncId: previous.syncId, data: next });
    db.loadLists.mockResolvedValue(stored);
    await act(async () => root.render(<Probe key="reload" />));
    expect(state.lists).toEqual(next);
    expect(directionSide(state.lists, 'Sell')).toBe('Short');
    db.loadLists.mockResolvedValue(previous);
    await act(async () => root.render(<Probe key="rollback" />));
    expect(state.lists).not.toHaveProperty('custom:Zone');
    expect(state.lists.Session).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('edits the form without saving a trade, then saves a custom selection and canonical side', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const div = document.createElement('div');
  const root = createRoot(div);
  const saved = vi.fn();
  const accounts = [{ ...createSyncMetadata(), id: 'a', capital: 100, color: 'red', name: 'A' }];
  function Form() {
    const [lists, setLists] = React.useState<Record<string, string[]>>({ ...DEFAULT_LISTS, Direction: ['Long', 'Short', 'Legacy Sell'] });
    return <TradeForm accounts={accounts} defaultAccId="a" lists={lists} onSaveLists={setLists}
      onSave={saved} onClose={() => {}} />;
  }
  const click = (text: string) => act(() => {
    const button = Array.from(div.querySelectorAll('button')).find(b => b.textContent?.trim().endsWith(text));
    if (!button) throw new Error(text);
    button.click();
  });
  const fill = (label: string, value: string) => act(() => {
    const input = div.querySelector('input[aria-label="' + label + '"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const choose = (value: string) => act(() => {
    const select = div.querySelector<HTMLOptionElement>('option[value="' + value + '"]')!.closest('select')!;
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  try {
    await act(async () => root.render(<Form />));
    click('Edit lists');
    fill('New option', 'Fifth');
    click('+ Add option');
    fill('New list name', 'Zone');
    click('+ Add list');
    fill('New option', 'North');
    click('+ Add option');
    click('Direction');
    fill('New option', 'Sell');
    act(() => {
      const select = div.querySelector<HTMLSelectElement>('select[aria-label="Calculation side"]')!;
      select.value = 'Short';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    click('+ Add option');
    click('Save lists');
    expect(saved).not.toHaveBeenCalled();
    expect(div.querySelector('option[value="Legacy Sell"]')).toBeTruthy();
    choose('US100');
    choose('Legacy Sell');
    click('Save Trade');
    expect(saved).not.toHaveBeenCalled();
    const side = Array.from(div.querySelectorAll('select')).find(el => el.options[0]?.text === 'Choose calculation side')!;
    act(() => {
      side.value = 'Short';
      side.dispatchEvent(new Event('change', { bubbles: true }));
    });
    click('Save Trade');
    expect(saved).toHaveBeenCalledWith(expect.objectContaining({
      direction: 'Short', listValues: { direction: 'Legacy Sell' },
    }));
    saved.mockClear();
    choose('Fifth');
    choose('North');
    choose('Sell');
    click('Save Trade');
    expect(saved).toHaveBeenCalledWith(expect.objectContaining({
      intraDaySetup: 'Fifth', direction: 'Short', listValues: { 'custom:Zone': 'North', direction: 'Sell' },
    }));
    click('Edit lists');
    click('Remove list');
    click('Cancel');
    expect(div.querySelector('option[value="Fifth"]')).toBeTruthy();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('persists aliases from Settings, requires a side, and uses it in a fresh trade', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const div = document.createElement('div');
  const root = createRoot(div);
  const saved = vi.fn();
  const save = vi.fn();
  const accounts = [{ ...createSyncMetadata(), id: 'a', capital: 100, color: 'red', name: 'A' }];
  const select = (el: HTMLSelectElement, value: string) => act(() => {
    el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  try {
    await act(async () => root.render(<ListEditor lists={DEFAULT_LISTS} onSaveLists={save}
      onChange={vi.fn()} onReset={vi.fn()} onClose={vi.fn()} />));
    select(div.querySelector('select')!, 'Direction');
    const input = div.querySelector('input[placeholder="Add new item..."]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Custom Sell');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const add = Array.from(div.querySelectorAll('button')).find(b => b.textContent === '+Add')!;
    expect(add.disabled).toBe(true);
    select(div.querySelector('select[aria-label="Calculation side"]')!, 'Short');
    act(() => add.click());
    const next = save.mock.calls[0][0];
    expect(next.Direction).toEqual(['Long', 'Short', 'Custom Sell']);
    expect(next._short).toEqual(['Custom Sell']);
    await act(async () => root.render(<TradeForm lists={next} accounts={accounts} defaultAccId="a"
      onSave={saved} onClose={vi.fn()} />));
    for (const name of ['US100', 'Custom Sell']) {
      select(div.querySelector('option[value="' + name + '"]')!.closest('select')!, name);
    }
    act(() => Array.from(div.querySelectorAll('button')).find(b => b.textContent?.endsWith('Save Trade'))!.click());
    expect(saved).toHaveBeenCalledWith(expect.objectContaining({
      direction: 'Short', listValues: { direction: 'Custom Sell' },
    }));
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
