/**
 * #653: the one sentence the engine records when the agent run that drove a test run ended
 * because the Claude usage limit was reached, and its reading (the way K-399 does it for an
 * address that does not answer). The run's state reason and the report's top line come from
 * here, so the report recognises the engine's own words and never an agent's.
 *
 * The reset time stands in it the way a report says a time: the server's zone, named.
 */
import { formatWhen } from '../reports/strings.ts';

const USAGE_LIMIT = 'Claude kullanım sınırına ulaşıldı';
const RESETS = ' · sıfırlanma: ';

/** The run's `stateReason` when the usage limit ended it; `resetsAt` null: not known. */
export const usageLimitReason = (resetsAt: string | null): string => {
  const known = resetsAt !== null && Number.isFinite(Date.parse(resetsAt));
  return `${USAGE_LIMIT}${known ? `${RESETS}${formatWhen(resetsAt)}` : ''}`;
};

/** The reset time of such a reason as it was written (null: unknown); null: another reason. */
export function readUsageLimit(
  reason: string | null | undefined,
): { resets: string | null } | null {
  if (typeof reason !== 'string' || !reason.startsWith(USAGE_LIMIT)) return null;
  const rest = reason.slice(USAGE_LIMIT.length);
  if (rest === '') return { resets: null };
  if (!rest.startsWith(RESETS)) return null;
  const resets = rest.slice(RESETS.length).trim();
  return { resets: resets === '' ? null : resets };
}
