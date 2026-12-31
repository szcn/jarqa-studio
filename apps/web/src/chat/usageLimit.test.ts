import { describe, expect, it } from 'vitest';
import { clockLocative, usageLimitText } from './usageLimit';

/** A local time: the sentence is said in the browser's zone, whatever that is. */
const local = (hour: number, minute: number, day = 31) => new Date(2026, 11, day, hour, minute);
const NOW = local(12, 0);
const refused = (at: Date | null) => ({
  usageLimit: { resetsAt: at === null ? null : at.toISOString() },
});

describe('#653: the usage limit sentence', () => {
  it('says the hour and minute of a reset later today, with the ending the time takes', () => {
    expect(usageLimitText(refused(local(17, 0)), NOW)).toBe(
      'Claude kullanım sınırın 17:00’de sıfırlanıyor.',
    );
    expect(usageLimitText(refused(local(17, 30)), NOW)).toBe(
      'Claude kullanım sınırın 17:30’da sıfırlanıyor.',
    );
  });

  it('the ending follows the last number read aloud', () => {
    const ending = (hour: number, minute: number) => clockLocative(local(hour, minute));
    // Whole hours: the hour is the last word.
    expect([1, 2, 7, 8, 11, 12, 17, 18, 20, 21, 22].map((hour) => ending(hour, 0))).toEqual(
      Array(11).fill('de'),
    );
    expect([6, 9, 10, 16, 19, 0].map((hour) => ending(hour, 0))).toEqual(Array(6).fill('da'));
    expect([3, 4, 5, 13, 14, 15, 23].map((hour) => ending(hour, 0))).toEqual(Array(7).fill('te'));
    // Otherwise the minute is.
    expect(ending(17, 5)).toBe('te');
    expect(ending(17, 10)).toBe('da');
    expect(ending(17, 20)).toBe('de');
    expect(ending(17, 40)).toBe('ta');
    expect(ending(17, 45)).toBe('te');
    expect(ending(17, 50)).toBe('de');
    expect(ending(17, 59)).toBe('da');
  });

  it('a reset on another day is said with its date, like the notice above the composer', () => {
    const text = usageLimitText(refused(local(9, 0, 30)), local(12, 0, 29))!;
    expect(text).toMatch(/^Claude kullanım sınırın 30 Ara 2026 09:00’da sıfırlanıyor\.$/);
  });

  it('says nothing without a known reset time', () => {
    expect(usageLimitText(refused(null), NOW)).toBeNull();
    expect(usageLimitText({}, NOW)).toBeNull();
    expect(usageLimitText(null, NOW)).toBeNull();
    expect(usageLimitText({ usageLimit: { resetsAt: 'yarın' } }, NOW)).toBeNull();
  });
});
