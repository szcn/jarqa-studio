import type { JiraErrorCode } from '@studio/contracts';
import type { JiraFailure } from '../../api/jira';
import type { MessageKey } from '../../i18n';

/**
 * What a failed read is called in the conversation. One kind per thing the user can do about
 * it: nothing to retry (not found, no permission), fix the connection (session, no connection),
 * wait (rate limit), try again (outage), pick a site.
 */
export type JiraFailureKind =
  | 'not_found'
  | 'forbidden'
  | 'auth_invalid'
  | 'rate_limited'
  | 'unavailable'
  | 'bad_response'
  | 'scope_missing'
  | 'cloud_id_unresolved'
  | 'site_not_allowed'
  | 'site_ambiguous'
  | 'not_configured'
  | 'not_read'
  | 'server'
  | 'server_error'
  | 'unknown';

const BY_JIRA_CODE: Record<JiraErrorCode, JiraFailureKind> = {
  jira_issue_not_found: 'not_found',
  jira_forbidden: 'forbidden',
  jira_auth_invalid: 'auth_invalid',
  jira_rate_limited: 'rate_limited',
  jira_unavailable: 'unavailable',
  jira_bad_response: 'bad_response',
  jira_site_not_allowed: 'site_not_allowed',
  jira_site_ambiguous: 'site_ambiguous',
  jira_not_configured: 'not_configured',
  jira_scope_missing: 'scope_missing',
  jira_cloud_id_unresolved: 'cloud_id_unresolved',
  // B71-04: the issue was not read in this conversation; not a connection problem.
  jira_issue_not_read: 'not_read',
  // A read is never a write; should the server say so, it is told with its code.
  jira_write_refused: 'unknown',
};
const BY_CODE: Partial<Record<string, JiraFailureKind>> = BY_JIRA_CODE;

export function jiraFailureKind(failure: JiraFailure): JiraFailureKind {
  if (failure.code !== null) return BY_CODE[failure.code] ?? 'unknown';
  // A `jira_*` code this build does not know, or a failure of the request itself.
  if (failure.serverCode !== null) return 'unknown';
  // #152: Studio answered with its own error; that is not "Studio could not be reached".
  if (failure.serverError) return 'server_error';
  return failure.retryable ? 'server' : 'unknown';
}

export interface JiraFailureView {
  kind: JiraFailureKind;
  title: MessageKey;
  body: MessageKey;
  /** Why Jira did not answer, when the server said (`timeout`, `network`, `redirect`, …). */
  reason: MessageKey | null;
  /** Asking again may work without the user changing anything. */
  canRetry: boolean;
  /** The way out is on the Connections page (token, permission, no connection). */
  connections: boolean;
  tone: 'failure' | 'warning';
  /** The code to print beside the general text: only for a failure this build has no words for. */
  code: string | null;
}

const REASONS: Partial<Record<string, MessageKey>> = {
  timeout: 'jira.chat.error.reason.timeout',
  network: 'jira.chat.error.reason.network',
  server: 'jira.chat.error.reason.server',
  cancelled: 'jira.chat.error.reason.cancelled',
  redirect: 'jira.chat.error.reason.redirect',
  scheme: 'jira.chat.error.reason.scheme',
  unknown_site: 'jira.chat.error.reason.unknown_site',
  userinfo: 'jira.chat.error.reason.userinfo',
};

const RETRY: ReadonlySet<JiraFailureKind> = new Set([
  'rate_limited',
  'unavailable',
  'server',
  'server_error',
  'unknown',
]);
const CONNECTIONS: ReadonlySet<JiraFailureKind> = new Set([
  'forbidden',
  'auth_invalid',
  'not_configured',
  'site_not_allowed',
  'scope_missing',
  'cloud_id_unresolved',
]);
const WAITING: ReadonlySet<JiraFailureKind> = new Set([
  'rate_limited',
  'unavailable',
  'server',
  'server_error',
]);

export function jiraFailureView(failure: JiraFailure): JiraFailureView {
  const kind = jiraFailureKind(failure);
  return {
    kind,
    title: `jira.chat.error.title.${kind}`,
    body: `jira.chat.error.body.${kind}`,
    reason: failure.reason === null ? null : (REASONS[failure.reason] ?? null),
    canRetry: RETRY.has(kind),
    connections: CONNECTIONS.has(kind),
    tone: WAITING.has(kind) ? 'warning' : 'failure',
    code: kind === 'unknown' ? (failure.serverCode ?? null) : null,
  };
}
