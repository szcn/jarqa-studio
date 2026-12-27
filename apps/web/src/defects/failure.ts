import { ApiClientError } from '../api/client';
import { describeJiraFailure } from '../api/jira';
import { t, type MessageKey } from '../i18n';

/** Why the server refused a write step, in the app's words. */
const REASON: Record<string, MessageKey> = {
  writes_disabled: 'jira.defect.refused.writes_disabled',
  draft_closed: 'jira.defect.refused.draft_closed',
  credential_missing: 'jira.defect.refused.credential_missing',
  site_write_locked: 'jira.defect.refused.site_write_locked',
  not_approved: 'jira.defect.refused.not_approved',
  stale_approval: 'jira.defect.refused.stale_approval',
  target_mismatch: 'jira.defect.refused.target_mismatch',
  unsettled: 'jira.defect.refused.unsettled',
  timeout: 'jira.defect.refused.timeout',
  network: 'jira.defect.refused.network',
  server: 'jira.defect.refused.server',
};

/** One refusal reason in the app's words; a reason this build does not know is shown as sent. */
export function refusalText(reason: string): string {
  const key = Object.hasOwn(REASON, reason) ? REASON[reason] : undefined;
  return key === undefined ? reason : t(key);
}

export interface DefectFailure {
  /** One sentence of the app. */
  title: string;
  /** The server's own, secret-free message; null when there is none worth showing. */
  detail: string | null;
  /** `error.details.reason` as sent (`writes_disabled`, `unsettled`, …). */
  reason: string | null;
  /**
   * Every reason of a refusal, in the server's priority order (`error.details` `reasons`; the
   * first is `reason`), each in the app's words. Empty when the server named at most one.
   */
  reasons: { reason: string; text: string }[];
  /** Refused because a write's outcome is still unknown: show the pending write. */
  unsettled: boolean;
  /** `jira_write_refused` and the like, as the server named it. */
  code: string | null;
}

/**
 * A failed draft or write request. The refusal reason is named (`jira_write_refused` +
 * `reason`); the server's sentence is shown below it. Nothing is guessed about whether Jira
 * was written to: that is read from the approval afterwards.
 */
export function describeDefectFailure(error: unknown, fallback: MessageKey): DefectFailure {
  const failure = describeJiraFailure(error);
  const unreachable = error instanceof ApiClientError && error.isUnreachable;
  const known =
    failure.reason !== null && Object.hasOwn(REASON, failure.reason)
      ? REASON[failure.reason]
      : undefined;
  const title = unreachable
    ? t('jira.defect.refused.unreachable')
    : known !== undefined
      ? t(known)
      : failure.code === 'jira_write_refused'
        ? t('jira.defect.refused.generic')
        : t(fallback);
  const all =
    error instanceof ApiClientError
      ? (error.details ?? []).filter((entry) => entry.path === 'reasons').map((e) => e.message)
      : [];
  const reasons = [...new Set(all)].map((reason) => ({ reason, text: refusalText(reason) }));
  return {
    title,
    detail: unreachable || failure.message === '' ? null : failure.message,
    reason: failure.reason,
    reasons: reasons.length > 1 || reasons[0]?.reason !== failure.reason ? reasons : [],
    unsettled: failure.unsettled || all.includes('unsettled'),
    code: failure.code ?? (error instanceof ApiClientError ? (error.serverCode ?? null) : null),
  };
}
