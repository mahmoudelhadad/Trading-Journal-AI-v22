// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ImportWizard } from './ImportWizard.js';
import type { Account } from '@apptypes/account.js';

it('maps legacy data per source, explains errors and skips only valid same-account duplicates', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const onImport = vi.fn();
  const accounts = [{ id: 'a', name: 'First' }, { id: 'b', name: 'Second' }] as Account[];
  const button = () => Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('Trades Now') || b.textContent === 'No trades ready to import')!;
  async function upload() {
    const input = host.querySelector<HTMLInputElement>('input[type=file]')!;
    const csv = ['Date,Symbol,Direction,Entry,Setup,Type,Broker,Account',
      '2026-07-24,MNQ,Long,123,IFVG,A,Firm,Funded',
      '2026-07-24,MNQ,Long,123.00,IFVG,A,Firm,Funded',
      '2026-07-24,MNQ,Long,123,IFVG,A,Other,Demo',
      '02/03/2026,MNQ,Long,123,IFVG,A,Other,Demo'].join('\n');
    Object.defineProperty(input, 'files', { configurable: true, value: [new File([csv], 'old.csv')] });
    const read = new Promise<void>(resolve => {
      const original = FileReader.prototype.readAsText;
      vi.spyOn(FileReader.prototype, 'readAsText').mockImplementationOnce(function(this: FileReader, file) {
        this.addEventListener('loadend', () => resolve());
        original.call(this, file);
      });
    });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); await read; });
  }
  try {
    act(() => root.render(<ImportWizard accounts={accounts} trades={[]} rawTrades={[]} onImport={onImport} onClose={() => {}} />));
    await upload();
    expect(button().disabled).toBe(true);
    expect(host.textContent).toContain('Choose an active destination');
    const selectors = host.querySelectorAll<HTMLSelectElement>('select[aria-label^="Destination"]');
    expect(selectors.length).toBe(2);
    selectors.forEach((el, i) => act(() => {
      el.value = accounts[i].id;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }));
    expect(host.textContent).toContain('Data row 4');
    expect(host.textContent).toContain('YYYY-MM-DD');
    expect(button().textContent).toContain('Import 2 Trades');
    act(() => host.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
    expect(button().textContent).toContain('Import 3 Trades');
    act(() => host.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
    act(() => button().click());
    expect(onImport).toHaveBeenCalledTimes(1);
    const batch = onImport.mock.calls[0][0];
    expect(batch).toMatchObject([{ accountId: 'a', broker: 'Firm', account: 'Funded' }, { accountId: 'b', account: 'Demo' }]);
    expect(batch[0]._tid).not.toEqual(batch[1]._tid);
    await upload();
    expect(button().disabled).toBe(true);
  } finally {
    act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
