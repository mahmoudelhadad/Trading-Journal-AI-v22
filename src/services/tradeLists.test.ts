import { expect, it } from 'vitest';
import { tradeContentToRow, tradeRowToContent } from './syncMappers.js';

it('preserves historical study fields and optional leg absence through sync', () => {
  const saved = tradeRowToContent(tradeContentToRow({ sl1: '0', tm6: '-2.5', direction: 'Short' }));
  expect(saved).toMatchObject({ sl1: '0', tm6: '-2.5', direction: 'Short' });
  expect(saved).not.toHaveProperty('legs');
  expect(saved).not.toHaveProperty('listValues');
});

it('round trips additional dropdowns through the existing extra bucket', () => {
  const listValues = { 'custom:Zone': 'A', direction: 'Sell' };
  expect(tradeRowToContent(tradeContentToRow({ listValues }))).toMatchObject({ listValues });
});
