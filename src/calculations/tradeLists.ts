import type { RawTradeContent } from '@apptypes/trade.js';

export const tradeLists = [
  ['EntrySetup', 'entrySetup', 'Entry Setup'],
  ['DailySetup', 'dailySetup', 'Daily Setup'],
  ['Session', 'session', 'Session'],
  ['SetupType', 'setupType', 'Setup Type'],
  ['DaySwing', 'daySwing', 'Day/Swing'],
  ['Liquidity', 'liquidity', 'Liquidity'],
  ['IntraDaySetup', 'intraDaySetup', 'Intraday Setup'],
  ['IntraDayTF', 'intraDayTF', 'Intraday TF'],
  ['Direction', 'direction', 'Direction'],
  ['Broker', 'broker', 'Broker'],
  ['Account', 'account', 'Account Type'],
  ['Rating', 'personalRating', 'Rating'],
  ['PlanFollowed', 'planFollowed', 'Plan Followed'],
  ['Emotions', 'emotions', 'Emotions'],
] as const;

export function customKeys(lists: Record<string, string[]>, trades: Partial<RawTradeContent>[] = []) {
  return [...new Set([...Object.keys(lists), ...trades.flatMap(t => Object.keys(t.listValues ?? {}))])]
    .filter(k => k.startsWith('custom:'));
}

export function directionSide(lists: Record<string, string[]>, name: string) {
  if (name === 'Long' || name === 'Short') return name;
  if (lists._long?.includes(name)) return 'Long';
  if (lists._short?.includes(name)) return 'Short';
  return '';
}

export function assignSide(lists: Record<string, string[]>, name: string, side: string) {
  if (!name.trim() || directionSide(lists, name) || (side !== 'Long' && side !== 'Short')) return lists;
  const key = side === 'Long' ? '_long' : '_short';
  return { ...lists, [key]: [...(lists[key] ?? []), name] };
}
