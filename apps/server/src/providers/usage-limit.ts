/**
 * #653: a call that was refused because the Claude usage limit (the plan's window) is used up
 * says so as data, with the reset time when it is known. Nothing waits and nothing is refused
 * here; the failure only names its cause.
 */
import type { MessageError, ProviderStatus } from '@studio/contracts';
import type { RuntimeEvent } from './types.ts';

/** The rejection a turn or run saw last; null: none (or a later event lifted it). */
export interface SeenUsageLimit {
  resetsAt: string | null;
}

/** Follows the `rate_limit` events of one turn: a rejection is kept, anything after it lifts it. */
export function noteUsageLimit(
  seen: SeenUsageLimit | null,
  event: Extract<RuntimeEvent, { type: 'rate_limit' }>,
): SeenUsageLimit | null {
  return event.status === 'rejected' ? { resetsAt: event.resetsAt } : null;
}

/**
 * The failure with its cause. Only a `rate_limited` failure can be one, and only when a
 * rejection is known: the one this turn saw, else the provider's status (a rejection seen on
 * another call that still holds). A plain 429 without either stays what it was.
 */
export function withUsageLimit(
  error: MessageError,
  seen: SeenUsageLimit | null,
  status: ProviderStatus | undefined,
): MessageError {
  if (error.code !== 'rate_limited' || error.usageLimit !== undefined) return error;
  const known =
    seen ??
    (status?.state === 'rate_limited' && status.rateLimit?.status === 'rejected'
      ? { resetsAt: status.rateLimit.resetsAt }
      : null);
  return known === null ? error : { ...error, usageLimit: { resetsAt: known.resetsAt } };
}
