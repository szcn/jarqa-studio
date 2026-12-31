const LOCALE = 'tr-TR';

const timeFormat = new Intl.DateTimeFormat(LOCALE, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
const dateTimeFormat = new Intl.DateTimeFormat(LOCALE, { dateStyle: 'medium', timeStyle: 'short' });
const numberFormat = new Intl.NumberFormat(LOCALE);

export const formatTime = (value: number | Date) => timeFormat.format(value);
export const formatDateTime = (value: string | number | Date) =>
  dateTimeFormat.format(new Date(value));
/** #653: the hour and minute only ("17:05"), in the browser's time zone. */
const clockFormat = new Intl.DateTimeFormat(LOCALE, { hour: '2-digit', minute: '2-digit' });
export const formatClock = (value: string | number | Date) => clockFormat.format(new Date(value));
export const formatNumber = (value: number) => numberFormat.format(value);

/** Compact duration in Turkish units: "42 sn", "3 dk 5 sn", "2 sa 14 dk", "3 g 4 sa". */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (days > 0) return `${days} g ${hours} sa`;
  if (hours > 0) return `${hours} sa ${minutes} dk`;
  if (minutes > 0) return `${minutes} dk ${seconds} sn`;
  return `${seconds} sn`;
}

const isApple = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

/** Renders a shortcut for the current platform: mod('B') is "⌘B" on macOS, "Ctrl+B" elsewhere. */
export const mod = (key: string) => (isApple ? `⌘${key}` : `Ctrl+${key}`);
