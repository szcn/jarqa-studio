import { useSyncExternalStore } from 'react';
import { t } from '../i18n';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const dayMonth = new Intl.DateTimeFormat('tr-TR', { day: 'numeric', month: 'short' });
const dayMonthYear = new Intl.DateTimeFormat('tr-TR', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});

const startOfDay = (value: number) => {
  const date = new Date(value);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
};

/**
 * K-450: when a conversation last changed, short enough for a list column: "şimdi", "4 dk",
 * "2 sa", "dün", "3 g", then the date ("12 Ara", with the year once it is another year). The
 * exact time is the element's `title` and `dateTime` (see `ChatTime`).
 */
export function formatAgo(value: string | number | Date, now: number = Date.now()): string {
  const then = new Date(value).getTime();
  if (Number.isNaN(then)) return '';
  const elapsed = Math.max(0, now - then);
  if (elapsed < MINUTE) return t('chats.time.now');
  if (elapsed < HOUR) return t('chats.time.minutes', { count: Math.floor(elapsed / MINUTE) });
  const days = Math.round((startOfDay(now) - startOfDay(then)) / DAY);
  if (days === 0 || elapsed < 6 * HOUR)
    return t('chats.time.hours', { count: Math.floor(elapsed / HOUR) });
  if (days === 1) return t('chats.time.yesterday');
  if (days < 7) return t('chats.time.days', { count: days });
  return new Date(then).getFullYear() === new Date(now).getFullYear()
    ? dayMonth.format(then)
    : dayMonthYear.format(then);
}

/** How often a relative time is read again; a minute is the smallest step it shows. */
const TICK_MS = 30_000;
const watchers = new Set<() => void>();
let ticks = 0;
let timer: ReturnType<typeof setInterval> | undefined;

function tick(): void {
  ticks += 1;
  for (const watcher of watchers) watcher();
}

function watch(watcher: () => void): () => void {
  watchers.add(watcher);
  if (timer === undefined) {
    timer = setInterval(tick, TICK_MS);
    // A hidden tab's timers are held back: the page is read again the moment it is looked at.
    document.addEventListener('visibilitychange', tick);
  }
  return () => {
    watchers.delete(watcher);
    if (watchers.size > 0 || timer === undefined) return;
    clearInterval(timer);
    timer = undefined;
    document.removeEventListener('visibilitychange', tick);
  };
}

/**
 * K-469: a relative time ("şimdi", "4 dk") is true only for the moment it was written. A list
 * that rests (no conversation at work, so nothing is read again) would go on saying "4 dk" for
 * an hour. Whoever shows such a time reads this: one clock for the whole page, running only
 * while something shows a time, that draws them again twice a minute.
 */
export function useClockTick(): number {
  return useSyncExternalStore(
    watch,
    () => ticks,
    () => 0,
  );
}
