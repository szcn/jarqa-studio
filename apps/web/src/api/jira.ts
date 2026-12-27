/**
 * FAZ 7 — the ONE typed Jira client of the web app. J2–J4 bunu kullanır: sohbet (J2), Jira
 * paneli (J3), rapor ve hata taslağı (J4) Jira uçlarına yalnız buradan gider. Eksik bir yöntem
 * gerekiyorsa bu dosyaya KÜÇÜK bir ek yazılır (önce dosya yeniden okunur); ikinci bir istemci
 * açılmaz. Kancalar ve `jira.*` olaylarıyla tazeleme: `jiraQueries.ts`.
 *
 * Rules this client keeps (`docs/JIRA.md`, `packages/contracts/src/jira.ts`):
 *  - The token (API token / PAT) exists only in the body of `connections.create` and
 *    `connections.putCredential`. It is never returned, cached, logged or kept by this module.
 *    Callers must not route those two calls through a mutation/query cache.
 *  - "Connected" is `connection.status.state === 'connected'` and nothing else (`isJiraConnected`).
 *  - Jira text in the answers (summary, description, comments, criteria) is untrusted DATA.
 *  - Failures are `ApiClientError`s; read them with the helpers at the bottom (`jiraErrorCode`,
 *    `jiraErrorReason`, `jiraRetryAfterSec`, `isJiraUnsettled`, `isJiraError`).
 */
import {
  ConversationJiraContext,
  JiraConnection,
  JiraConnectionListResponse,
  JiraDefectDraft,
  JiraDefectDraftListResponse,
  JiraErrorCode,
  JiraFieldListResponse,
  JiraIssueDiff,
  JiraIssueRead,
  JiraIssueReadListResponse,
  JiraProjectListResponse,
  JiraRecheckResponse,
  JiraRegressionCandidateListResponse,
  JiraRelated,
  JiraResolveResponse,
  JiraRunLink,
  JiraWriteApproval,
  JiraWriteApprovalListResponse,
  JiraWritePreview,
  JiraWriteResult,
  type CreateJiraConnectionRequest,
  type CreateJiraDefectDraftRequest,
  type CreateJiraWriteApprovalRequest,
  type JiraReadIssueRequest,
  type JiraRelatedRequest,
  type JiraWriteTarget,
  type PutJiraCredentialRequest,
  type UpdateJiraConnectionRequest,
  type UpdateJiraDefectDraftRequest,
} from '@studio/contracts';
import type { z } from 'zod';
import {
  ApiClientError,
  createApiClient,
  type ApiClientOptions,
  type ReadOptions,
  type RequestOptions,
} from './client';
import { queryString, seg } from './request';

/** What the callers send (fields with a contract default may be left out). */
export type CreateJiraConnectionInput = z.input<typeof CreateJiraConnectionRequest>;
export type PutJiraCredentialInput = z.input<typeof PutJiraCredentialRequest>;
export type UpdateJiraConnectionInput = z.input<typeof UpdateJiraConnectionRequest>;
export type JiraReadIssueInput = z.input<typeof JiraReadIssueRequest>;
export type JiraRelatedInput = z.input<typeof JiraRelatedRequest>;
export type CreateJiraDefectDraftInput = z.input<typeof CreateJiraDefectDraftRequest>;
export type UpdateJiraDefectDraftInput = z.input<typeof UpdateJiraDefectDraftRequest>;
export type JiraWriteTargetInput = z.input<typeof JiraWriteTarget>;
export type CreateJiraWriteApprovalInput = z.input<typeof CreateJiraWriteApprovalRequest>;

/**
 * Deadline of a request during which the SERVER talks to Jira (check, fields, read, related,
 * recheck, a credential write that re-checks, a write). The server has its own, shorter
 * deadlines and retries; this only keeps the short read deadline from cutting the answer off.
 */
export const JIRA_REMOTE_TIMEOUT_MS = 45_000;
/** Deadline of a local write (no request to Jira). */
export const JIRA_LOCAL_WRITE_TIMEOUT_MS = 15_000;

export type JiraApi = ReturnType<typeof createJiraApi>;

export function createJiraApi(options: ApiClientOptions = {}) {
  const { request, requestEmpty } = createApiClient(options);
  const JIRA = '/api/jira';
  const connection = (id: string) => `${JIRA}/connections/${seg(id)}`;
  const draft = (id: string) => `${JIRA}/defect-drafts/${seg(id)}`;
  const runJira = (runId: string) => `/api/test-runs/${seg(runId)}/jira`;
  const conversationJira = (id: string) => `/api/conversations/${seg(id)}/jira`;

  const send = (
    method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    body: unknown,
    timeoutMs: number,
    read: ReadOptions = {},
  ): RequestOptions => ({
    method,
    timeoutMs,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(read.signal ? { signal: read.signal } : {}),
  });
  const remote = (method: 'POST' | 'PUT', body?: unknown, read?: ReadOptions) =>
    send(method, body, JIRA_REMOTE_TIMEOUT_MS, read);
  const local = (method: 'POST' | 'PATCH' | 'DELETE', body?: unknown) =>
    send(method, body, JIRA_LOCAL_WRITE_TIMEOUT_MS);
  const get = (read: ReadOptions = {}, timeoutMs?: number): RequestOptions => ({
    ...(read.signal ? { signal: read.signal } : {}),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });

  return {
    connections: {
      /** `{items, secureStoreAvailable, testMode}`. Never carries a token. */
      list: (read?: ReadOptions) =>
        request(JiraConnectionListResponse, `${JIRA}/connections`, get(read)),
      get: (id: string, read?: ReadOptions) => request(JiraConnection, connection(id), get(read)),
      /**
       * 201; the server stores the token in the OS keychain and checks the connection at once.
       * The ONLY call (with `putCredential`) whose body carries the token.
       */
      create: (body: CreateJiraConnectionInput) =>
        request(JiraConnection, `${JIRA}/connections`, remote('POST', body)),
      /**
       * `accountLabel`, `criteriaFields`, `writesEnabled`, `contentPolicy`, `extraFields` (the
       * WHOLE allow list: it replaces). Address and deployment never change.
       */
      update: (id: string, patch: UpdateJiraConnectionInput) =>
        request(JiraConnection, connection(id), local('PATCH', patch)),
      /**
       * 204. Refused with 409 `jira_write_refused` + reason `unsettled` while a write of this
       * connection has an unknown outcome (`isJiraUnsettled`).
       */
      remove: (id: string) => requestEmpty(connection(id), local('DELETE')),
      /** Replaces the token; answers the re-checked connection. */
      putCredential: (id: string, body: PutJiraCredentialInput) =>
        request(JiraConnection, `${connection(id)}/credential`, remote('PUT', body)),
      /** Asks Jira `myself` now. A failed check is DATA (`status.state`), not an error. */
      check: (id: string, read?: ReadOptions) =>
        request(JiraConnection, `${connection(id)}/check`, remote('POST', undefined, read)),
      /** The site's fields, for the acceptance-criteria field mapping. */
      fields: (id: string, read?: ReadOptions) =>
        request(
          JiraFieldListResponse,
          `${connection(id)}/fields`,
          get(read, JIRA_REMOTE_TIMEOUT_MS),
        ),
      /**
       * The projects the account can see (`{items, truncated}`, at most 50). The server asks
       * Jira (read-only); project names are Jira text.
       */
      projects: (id: string, read?: ReadOptions) =>
        request(
          JiraProjectListResponse,
          `${connection(id)}/projects`,
          get(read, JIRA_REMOTE_TIMEOUT_MS),
        ),
      /** Stored reads of one issue, newest first (at most 50). No request to Jira. */
      issueReads: (id: string, issueKey: string, read?: ReadOptions) =>
        request(
          JiraIssueReadListResponse,
          `${connection(id)}/issues/${seg(issueKey)}/reads`,
          get(read),
        ),
    },

    /** Recognises keys and issue URLs in a text. No request to Jira. */
    resolve: (text: string, read?: ReadOptions) =>
      request(JiraResolveResponse, `${JIRA}/resolve`, {
        ...send('POST', { text }, JIRA_LOCAL_WRITE_TIMEOUT_MS, read),
      }),

    issues: {
      /** 201: a new, immutable read. `connectionId` is required when the key is ambiguous. */
      read: (body: JiraReadIssueInput, read?: ReadOptions) =>
        request(JiraIssueRead, `${JIRA}/issues/read`, remote('POST', body, read)),
      /** Comments, subtasks, links: only what is asked for, at most `JIRA_RELATED_MAX` each. */
      related: (body: JiraRelatedInput, read?: ReadOptions) =>
        request(JiraRelated, `${JIRA}/issues/related`, remote('POST', body, read)),
      /**
       * Finished runs linked to the issue or to an issue it links to (at most 50), each with its
       * FAZ 6 verdict. Studio's own records: no request to Jira.
       */
      regressionCandidates: (issueKey: string, connectionId?: string, read?: ReadOptions) =>
        request(
          JiraRegressionCandidateListResponse,
          `${JIRA}/issues/${seg(issueKey)}/regression-candidates${queryString({ connectionId })}`,
          get(read),
        ),
    },

    reads: {
      get: (readId: string, read?: ReadOptions) =>
        request(JiraIssueRead, `${JIRA}/reads/${seg(readId)}`, get(read)),
      /** Difference to `against`, or to the previous read of the same issue when left out. */
      diff: (readId: string, against?: string, read?: ReadOptions) =>
        request(
          JiraIssueDiff,
          `${JIRA}/reads/${seg(readId)}/diff${queryString({ against })}`,
          get(read),
        ),
    },

    conversation: {
      /** The conversation's Jira context (focus, read, proposals, questions, linked runs). */
      context: (conversationId: string, read?: ReadOptions) =>
        request(ConversationJiraContext, conversationJira(conversationId), get(read)),
      /** 204. Runs opened afterwards are no longer linked to an issue. */
      clearFocus: (conversationId: string) =>
        requestEmpty(`${conversationJira(conversationId)}/focus`, local('DELETE')),
    },

    runs: {
      /** The run's linked issue and criterion → scenario → test → assertion → evidence. 404: none. */
      link: (runId: string, read?: ReadOptions) => request(JiraRunLink, runJira(runId), get(read)),
      /** Reads the issue again; the run's frozen copy is untouched. */
      recheck: (runId: string, read?: ReadOptions) =>
        request(JiraRecheckResponse, `${runJira(runId)}/recheck`, remote('POST', undefined, read)),
    },

    defectDrafts: {
      list: (params: { runId?: string } = {}, read?: ReadOptions) =>
        request(
          JiraDefectDraftListResponse,
          `${JIRA}/defect-drafts${queryString({ runId: params.runId })}`,
          get(read),
        ),
      /** 201. The test must have failed with deterministic evidence. Local only. */
      create: (body: CreateJiraDefectDraftInput) =>
        request(JiraDefectDraft, `${JIRA}/defect-drafts`, local('POST', body)),
      get: (id: string, read?: ReadOptions) => request(JiraDefectDraft, draft(id), get(read)),
      /** Every change invalidates the draft's existing write approvals. */
      update: (id: string, patch: UpdateJiraDefectDraftInput) =>
        request(JiraDefectDraft, draft(id), local('PATCH', patch)),
      cancel: (id: string) => request(JiraDefectDraft, `${draft(id)}/cancel`, local('POST')),
      /** The exact request a write WOULD send. Sends nothing to Jira. */
      writePreview: (id: string, target: JiraWriteTargetInput) =>
        request(JiraWritePreview, `${draft(id)}/write-preview`, local('POST', target)),
      approvals: (id: string, read?: ReadOptions) =>
        request(JiraWriteApprovalListResponse, `${draft(id)}/approvals`, get(read)),
      /**
       * 201. Binds the exact target and the previewed `contentHash`. `comment` needs `issueKey`,
       * `create_issue` needs `projectKey` (else 400 `validation_failed`). A new approval
       * invalidates the draft's previous one; refused with reason `unsettled` while a write's
       * outcome is unknown.
       */
      approve: (id: string, body: CreateJiraWriteApprovalInput) =>
        request(JiraWriteApproval, `${draft(id)}/approvals`, local('POST', body)),
    },

    approvals: {
      /**
       * Executes ONE approved write. The answer's `approval.status` may be `ambiguous`: that is
       * shown as it is, never as success.
       */
      execute: (approvalId: string) =>
        request(JiraWriteResult, `${JIRA}/approvals/${seg(approvalId)}/execute`, remote('POST')),
    },
  };
}

export const jiraApi = createJiraApi();

/* ------------------------------------------------------------------ state */

/** The ONLY test for "bağlı". `not_checked` and everything else is not connected. */
export function isJiraConnected(connection: Pick<JiraConnection, 'status'>): boolean {
  return connection.status.state === 'connected';
}

/* ------------------------------------------------------------------ errors */

/**
 * Reasons the server gives in `error.details` (`{path: 'reason', message}`): why Jira did not
 * answer, or what refused a request. Open-ended: a newer server may send one not listed here.
 */
export const JIRA_FAILURE_REASONS = [
  'timeout',
  'network',
  'server',
  'cancelled',
  'redirect',
  'scheme',
  'unknown_site',
  'userinfo',
  'writes_disabled',
  'not_approved',
  'stale_approval',
  'target_mismatch',
  'unsettled',
] as const;
export type JiraFailureReason = (typeof JIRA_FAILURE_REASONS)[number];

/** The Jira error code of a failed request, or null when it is not a Jira failure. */
export function jiraErrorCode(error: unknown): JiraErrorCode | null {
  if (!(error instanceof ApiClientError) || error.kind !== 'api') return null;
  const parsed = JiraErrorCode.safeParse(error.serverCode ?? error.code);
  return parsed.success ? parsed.data : null;
}

/**
 * The server's code exactly as sent when it is a Jira one (`jira_*`), whether this build knows
 * it or not. A newer server may add codes (a new credential kind, say): show those with a
 * general text plus this code, never as an unreadable failure. `jiraErrorCode` is null then.
 */
export function jiraServerCode(error: unknown): string | null {
  if (!(error instanceof ApiClientError) || error.kind !== 'api') return null;
  const code = error.serverCode ?? error.code;
  return code !== undefined && /^jira_[a-z0-9_]{1,58}$/.test(code) ? code : null;
}

export function isJiraError(error: unknown, code?: JiraErrorCode): boolean {
  const actual = jiraErrorCode(error);
  return code === undefined ? actual !== null : actual === code;
}

function detail(error: unknown, path: string): string | null {
  if (!(error instanceof ApiClientError)) return null;
  return error.details?.find((entry) => entry.path === path)?.message ?? null;
}

/** The `reason` detail exactly as sent (see `JIRA_FAILURE_REASONS`); null when there is none. */
export function jiraErrorReason(error: unknown): JiraFailureReason | (string & {}) | null {
  return detail(error, 'reason');
}

/** Seconds to wait after `jira_rate_limited` (429); null when Jira did not say. */
export function jiraRetryAfterSec(error: unknown): number | null {
  const raw = detail(error, 'retryAfterSec');
  if (raw === null || !/^\d{1,9}$/.test(raw.trim())) return null;
  return Number(raw);
}

/**
 * Refused because a write's outcome is still unknown (reason `unsettled`): a new approval, an
 * execute beside another one, or deleting a connection with such a write. Show the pending
 * write and why; never retry silently.
 */
export function isJiraUnsettled(error: unknown): boolean {
  return error instanceof ApiClientError && jiraErrorReason(error) === 'unsettled';
}

/** One predicate per code, for call sites that branch (`jiraErrors.rateLimited(error)`). */
export const jiraErrors = {
  notConfigured: (error: unknown) => isJiraError(error, 'jira_not_configured'),
  siteAmbiguous: (error: unknown) => isJiraError(error, 'jira_site_ambiguous'),
  writeRefused: (error: unknown) => isJiraError(error, 'jira_write_refused'),
  siteNotAllowed: (error: unknown) => isJiraError(error, 'jira_site_not_allowed'),
  issueNotFound: (error: unknown) => isJiraError(error, 'jira_issue_not_found'),
  rateLimited: (error: unknown) => isJiraError(error, 'jira_rate_limited'),
  forbidden: (error: unknown) => isJiraError(error, 'jira_forbidden'),
  authInvalid: (error: unknown) => isJiraError(error, 'jira_auth_invalid'),
  unavailable: (error: unknown) => isJiraError(error, 'jira_unavailable'),
  badResponse: (error: unknown) => isJiraError(error, 'jira_bad_response'),
  unsettled: isJiraUnsettled,
} as const;

/**
 * Everything a view needs to tell one failure from another, in one read. `retryable`: trying
 * the same request again may succeed without the user changing anything.
 */
export interface JiraFailure {
  code: JiraErrorCode | null;
  /** Any `jira_*` code, also one this build does not know (then `code` is null). */
  serverCode: string | null;
  reason: string | null;
  retryAfterSec: number | null;
  unsettled: boolean;
  retryable: boolean;
  /** The server's Turkish, secret-free message; for a non-API failure the client's own. */
  message: string;
  requestId: string | null;
  /**
   * #152: Studio's server answered, with an error of its own (HTTP 5xx), as opposed to not
   * answering at all (`unreachable`). Both may be worth a retry; they are not the same story.
   */
  serverError: boolean;
  /** The request never got an answer (network, timeout). */
  unreachable: boolean;
  /** The HTTP status Studio's server answered with; null when it did not answer. */
  status: number | null;
}

export function describeJiraFailure(error: unknown): JiraFailure {
  const code = jiraErrorCode(error);
  const api = error instanceof ApiClientError ? error : null;
  const unreachable = api !== null && api.isUnreachable;
  const noAnswer = api !== null && (api.kind === 'network' || api.kind === 'timeout');
  const status = api === null || noAnswer ? null : (api.status ?? null);
  return {
    code,
    serverCode: jiraServerCode(error),
    reason: jiraErrorReason(error),
    retryAfterSec: jiraRetryAfterSec(error),
    unsettled: isJiraUnsettled(error),
    retryable: code === 'jira_rate_limited' || code === 'jira_unavailable' || unreachable,
    message: error instanceof Error ? error.message : String(error),
    requestId: error instanceof ApiClientError ? (error.requestId ?? null) : null,
    serverError: code === null && status !== null && status >= 500,
    unreachable: noAnswer,
    status,
  };
}
