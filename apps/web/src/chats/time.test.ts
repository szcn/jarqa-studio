import { describe, expect, it } from 'vitest';
import { formatAgo } from './time';

const now = new Date(2026, 11, 19, 15, 0, 0).getTime();
const ago = (ms: number) => new Date(now - ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;

describe('K-450: formatAgo', () => {
  it('seconds are "now", then minutes and hours', () => {
    expect(formatAgo(ago(20_000), now)).toBe('Şimdi');
    expect(formatAgo(ago(4 * MIN), now)).toBe('4 dk');
    expect(formatAgo(ago(59 * MIN), now)).toBe('59 dk');
    expect(formatAgo(ago(2 * HOUR), now)).toBe('2 sa');
    // Earlier today stays in hours.
    expect(formatAgo(ago(14 * HOUR), now)).toBe('14 sa');
  });

  it('yesterday by the calendar, but a few hours across midnight are still hours', () => {
    expect(formatAgo(ago(20 * HOUR), now)).toBe('Dün');
    const justPastMidnight = new Date(2026, 11, 19, 1, 0, 0).getTime();
    expect(formatAgo(new Date(justPastMidnight - 2 * HOUR).toISOString(), justPastMidnight)).toBe(
      '2 sa',
    );
  });

  it('days within a week, then the date; the year once it is another year', () => {
    expect(formatAgo(ago(3 * 24 * HOUR), now)).toBe('3 g');
    expect(formatAgo(new Date(2026, 11, 9, 10).toISOString(), now)).toBe('9 Ara');
    expect(formatAgo(new Date(2025, 10, 3, 10).toISOString(), now)).toBe('3 Kas 2025');
  });

  it('a time ahead of the clock (another machine) is "now"; a bad value is empty', () => {
    expect(formatAgo(new Date(now + 5 * MIN).toISOString(), now)).toBe('Şimdi');
    expect(formatAgo('yok', now)).toBe('');
  });
});
