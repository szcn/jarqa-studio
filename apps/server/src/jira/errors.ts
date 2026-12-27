import type { JiraErrorCode } from '@studio/contracts';
import { AppError } from '../errors.ts';
import type { ErrorDetail } from '../errors.ts';

/** Why a request did not get an answer (`jira_unavailable`) or what refused it. */
export type JiraFailureReason =
  | 'timeout'
  | 'network'
  | 'server'
  | 'cancelled'
  | 'redirect'
  | 'scheme'
  | 'unknown_site'
  | 'userinfo'
  | 'writes_disabled'
  | 'not_approved'
  | 'stale_approval'
  | 'target_mismatch'
  | 'unsettled'
  /** An approval was asked for a cancelled or published draft. */
  | 'draft_closed'
  /** An approval was asked for a connection without a stored token. */
  | 'credential_missing'
  /** K-122: writes go only to the local mock (loopback origin, test mode); this site is locked. */
  | 'site_write_locked'
  /** The gateway said the scoped token lacks the operation's scope. */
  | 'scope'
  /** `tenant_info` did not give a canonical UUID. */
  | 'invalid_cloud_id';

const STATUS: Record<JiraErrorCode, number> = {
  jira_not_configured: 409,
  jira_site_not_allowed: 400,
  jira_site_ambiguous: 409,
  jira_issue_not_found: 404,
  jira_forbidden: 502,
  jira_auth_invalid: 502,
  jira_rate_limited: 429,
  jira_unavailable: 502,
  jira_bad_response: 502,
  jira_write_refused: 409,
  jira_scope_missing: 502,
  jira_cloud_id_unresolved: 502,
  jira_issue_not_read: 409,
};

/**
 * Every Jira failure. `message` is Turkish, safe to show and to give to the model: it never
 * carries a response body, a header value or a credential.
 */
export class JiraError extends AppError {
  override name = 'JiraError';
  readonly jiraCode: JiraErrorCode;
  readonly reason: JiraFailureReason | null;
  readonly httpStatus: number | null;
  readonly retryAfterSec: number | null;

  constructor(
    code: JiraErrorCode,
    message: string,
    options: {
      reason?: JiraFailureReason | null;
      /** Every reason that applies, most specific first (`reason` is the first): one detail each. */
      reasons?: readonly JiraFailureReason[];
      httpStatus?: number | null;
      retryAfterSec?: number | null;
      details?: ErrorDetail[];
    } = {},
  ) {
    const details = [...(options.details ?? [])];
    if (options.retryAfterSec !== undefined && options.retryAfterSec !== null)
      details.push({ path: 'retryAfterSec', message: String(options.retryAfterSec) });
    if (options.reason) details.push({ path: 'reason', message: options.reason });
    for (const reason of options.reasons ?? []) details.push({ path: 'reasons', message: reason });
    super(code, STATUS[code], message, details.length > 0 ? details : undefined);
    this.jiraCode = code;
    this.reason = options.reason ?? null;
    this.httpStatus = options.httpStatus ?? null;
    this.retryAfterSec = options.retryAfterSec ?? null;
  }
}

export function isJiraError(err: unknown): err is JiraError {
  return err instanceof JiraError;
}
