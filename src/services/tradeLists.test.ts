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

it('keeps custom rating and plan labels without coercing them into different analytics', () => {
  for (const personalRating of ['A+', '5 stars', '01', '999999999999999999']) {
    const trade = { personalRating, planFollowed: 'Partial', listValues: { 'custom:Zone': 'North' } };
    const row = tradeContentToRow(trade);
    expect(row.personal_rating).toBeNull();
    expect(row.plan_followed).toBeNull();
    expect(tradeRowToContent(row)).toMatchObject(trade);
  }
  const normal = tradeContentToRow({ personalRating: '5', planFollowed: 'Yes' });
  expect(normal).toMatchObject({ personal_rating: 5, plan_followed: true });
  expect(tradeRowToContent(normal)).toMatchObject({ personalRating: '5', planFollowed: 'Yes' });
});

it('rejects invalid custom values instead of silently dropping them on pull', () => {
  for (const listValues of ['[', '[]', '{"custom:Zone":1}', null]) {
    expect(() => tradeRowToContent({ extra: { listValues } })).toThrow();
  }
});
