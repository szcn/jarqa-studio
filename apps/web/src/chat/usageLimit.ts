import type { MessageError } from '@studio/contracts';
import { t } from '../i18n';
import { formatClock, formatDateTime } from '../lib/format';

const UNIT = ['', 'de', 'de', 'te', 'te', 'te', 'da', 'de', 'de', 'da'] as const;
const TEN = ['da', 'da', 'de', 'da', 'ta', 'de'] as const;

/** The locative ending a number takes when read aloud: 7 "yedi'de", 30 "otuz'da", 40 "kırk'ta". */
function locativeOf(n: number): string {
  const unit = n % 10;
  return unit !== 0 ? UNIT[unit]! : (TEN[Math.floor(n / 10) % 6] ?? 'da');
}

/** #653: the ending of a clock time as it is read: 17:00 "on yedi'de", 17:30 "on yedi otuz'da". */
export function clockLocative(at: Date): string {
  const minutes = at.getMinutes();
  return locativeOf(minutes !== 0 ? minutes : at.getHours());
}

/**
 * #653: "Claude kullanım sınırın 17:00’de sıfırlanıyor." for a reply or run that was refused
 * because the usage limit is used up and whose reset time is known; null otherwise. The time is
 * the browser's, formatted like the composer's notice; another day is said with its date.
 */
export function usageLimitText(
  error: Pick<MessageError, 'usageLimit'> | null | undefined,
  now: Date = new Date(),
): string | null {
  const resetsAt = error?.usageLimit?.resetsAt ?? null;
  if (resetsAt === null) return null;
  const at = new Date(resetsAt);
  if (Number.isNaN(at.getTime())) return null;
  const today = at.toDateString() === now.toDateString();
  return t('chat.usageLimit.resets', {
    time: today ? formatClock(at) : formatDateTime(at),
    suffix: clockLocative(at),
  });
}
