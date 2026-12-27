import {
  JIRA_AUTH_METHODS_FOR,
  JIRA_AUTH_NEEDS_EMAIL,
  type JiraApiRoute,
  type JiraAuthMethod,
  type JiraConnection,
  type JiraConnectionState,
  type JiraCriteriaField,
  type JiraDeployment,
  type JiraErrorCode,
  type JiraFieldInfo,
} from '@studio/contracts';
import { ApiClientError } from '../../api/client';
import { describeJiraFailure } from '../../api/jira';
import type { Tone } from '../../ds';
import { t, type MessageKey } from '../../i18n';

/* ------------------------------------------------------------------ states */

export interface JiraStateInfo {
  tone: Tone;
  /** Short status label, shown next to the status dot. */
  labelKey: MessageKey;
  /** What the state means. */
  bodyKey: MessageKey;
  /** What the user can do about it. */
  actionKey: MessageKey;
}

const state = (name: JiraConnectionState, tone: Tone): JiraStateInfo => ({
  tone,
  labelKey: `jira.connection.state.${name}.label`,
  bodyKey: `jira.connection.state.${name}.body`,
  actionKey: `jira.connection.state.${name}.action`,
});

/**
 * The single mapping from a connection state to how it is drawn and explained. Only
 * `connected` is drawn as connected (`isJiraConnected`); `not_checked` is neutral, not green.
 */
export const jiraStateInfo: Record<JiraConnectionState, JiraStateInfo> = {
  not_checked: state('not_checked', 'neutral'),
  connected: state('connected', 'success'),
  invalid_credentials: state('invalid_credentials', 'failure'),
  forbidden: state('forbidden', 'warning'),
  unreachable: state('unreachable', 'warning'),
  rate_limited: state('rate_limited', 'warning'),
  site_not_allowed: state('site_not_allowed', 'warning'),
  no_credential: state('no_credential', 'warning'),
  error: state('error', 'failure'),
  scope_missing: state('scope_missing', 'warning'),
};

/* --------------------------------------------------------- credential kinds */

/**
 * A way to sign in to a Jira site, as the user picks it. The form is the same for every kind
 * (site, optional e-mail, token); only what is sent as `deployment` + `authMethod` differs.
 * A new kind (for example a scoped Cloud token, once the contract has it) is ONE more entry
 * here plus its two texts; the form and the card need no change.
 */
export interface JiraCredentialKind {
  id: string;
  deployment: JiraDeployment;
  authMethod: JiraAuthMethod;
  /** The account's e-mail is sent with the token (`JIRA_AUTH_NEEDS_EMAIL`). */
  email: boolean;
  labelKey: MessageKey;
  tokenLabelKey: MessageKey;
  /** Where to make this kind of token, when the form says it. */
  helpKey?: MessageKey;
  /** The site must be a bare `https://<name>.atlassian.net` (no path, no port). */
  atlassianSiteOnly?: boolean;
}

export const JIRA_CREDENTIAL_KINDS = [
  {
    id: 'cloud_api_token',
    deployment: 'cloud',
    authMethod: 'api_token',
    email: JIRA_AUTH_NEEDS_EMAIL.api_token,
    labelKey: 'jira.connection.kind.cloud_api_token.label',
    tokenLabelKey: 'jira.connection.kind.cloud_api_token.token',
  },
  {
    id: 'cloud_scoped_api_token',
    deployment: 'cloud',
    authMethod: 'scoped_api_token',
    email: JIRA_AUTH_NEEDS_EMAIL.scoped_api_token,
    labelKey: 'jira.connection.kind.cloud_scoped_api_token.label',
    tokenLabelKey: 'jira.connection.kind.cloud_scoped_api_token.token',
    helpKey: 'jira.connection.kind.cloud_scoped_api_token.help',
    atlassianSiteOnly: true,
  },
  {
    id: 'data_center_pat',
    deployment: 'data_center',
    authMethod: 'pat',
    email: JIRA_AUTH_NEEDS_EMAIL.pat,
    labelKey: 'jira.connection.kind.data_center_pat.label',
    tokenLabelKey: 'jira.connection.kind.data_center_pat.token',
  },
] as const satisfies readonly JiraCredentialKind[];

export type JiraCredentialKindId = (typeof JIRA_CREDENTIAL_KINDS)[number]['id'];

/** Every method the contract allows has a kind here, and nothing else is offered. */
export function credentialKindsMatchContract(): boolean {
  const offered = JIRA_CREDENTIAL_KINDS.map((kind) => `${kind.deployment}:${kind.authMethod}`);
  const allowed = (Object.keys(JIRA_AUTH_METHODS_FOR) as JiraDeployment[]).flatMap((deployment) =>
    JIRA_AUTH_METHODS_FOR[deployment].map((method) => `${deployment}:${method}`),
  );
  return [...offered].sort().join() === [...allowed].sort().join();
}

export function credentialKind(id: string): JiraCredentialKind {
  return JIRA_CREDENTIAL_KINDS.find((kind) => kind.id === id) ?? JIRA_CREDENTIAL_KINDS[0];
}

/** The kind a stored connection was made with; null for one this build does not know. */
export function credentialKindOf(
  connection: Pick<JiraConnection, 'deployment' | 'authMethod'>,
): JiraCredentialKind | null {
  return (
    JIRA_CREDENTIAL_KINDS.find(
      (kind) =>
        kind.deployment === connection.deployment && kind.authMethod === connection.authMethod,
    ) ?? null
  );
}

/* --------------------------------------------------------------- validation */

/** Same rule as the contract's token: 8–300 printable ASCII characters, no whitespace. */
export function isPlausibleJiraToken(token: string): boolean {
  return /^[\x21-\x7e]{8,300}$/.test(token);
}

export function isPlausibleEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

/** Only the shape; the server decides (https, the allowed loopback in test mode, …). */
export function isPlausibleSiteUrl(text: string): boolean {
  if (text.length < 8 || text.length > 300) return false;
  try {
    const url = new URL(text);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * The site of a scoped Cloud token: exactly `https://<name>.atlassian.net`, no path, port,
 * query or user. In test mode the server also takes the local mock, so that is let through.
 */
export function isAtlassianSiteUrl(text: string, testMode = false): boolean {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return false;
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '')
    return false;
  if (url.pathname !== '/' && url.pathname !== '') return false;
  if (testMode && url.protocol === 'http:' && url.hostname === '127.0.0.1') return true;
  return (
    url.protocol === 'https:' &&
    url.port === '' &&
    /^[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$/i.test(url.hostname)
  );
}

/* -------------------------------------------------------------------- route */

export interface JiraRouteInfo {
  route: JiraApiRoute;
  labelKey: MessageKey;
  /** The root the REST requests go to (not a secret). */
  apiBaseUrl: string;
  cloudId: string | null;
}

/** The way a connection's requests travel, as the server reported it (absent = the site). */
export function jiraRouteInfo(
  connection: Pick<JiraConnection, 'apiRoute' | 'apiBaseUrl' | 'cloudId' | 'baseUrl'>,
): JiraRouteInfo {
  const route = connection.apiRoute ?? 'site';
  return {
    route,
    labelKey: `jira.connection.route.${route}`,
    apiBaseUrl: connection.apiBaseUrl ?? connection.baseUrl,
    cloudId: connection.cloudId ?? null,
  };
}

export const JIRA_PROJECT_KEY = /^[A-Z][A-Z0-9_]+$/;
const MAPPABLE_FIELD = /^(customfield_\d{1,12}|description|environment)$/;
export const JIRA_CRITERIA_FIELDS_MAX = 20;

const TEXT_CUSTOM_TYPE = /:(textarea|textfield|readonlyfield)$/;

/**
 * Whether a Jira field holds text. `schemaType` is Jira's custom type when the field has one
 * (`…customfieldtypes:textarea`), otherwise its plain type (`string`). A field whose type the
 * site did not tell (null) is NOT taken for text: acceptance criteria are read as plain text,
 * and a panel field such as "Development" mapped by mistake gives wrong criteria.
 */
export function isTextField(field: Pick<JiraFieldInfo, 'schemaType'>): boolean {
  const type = field.schemaType;
  return type !== null && (type === 'string' || TEXT_CUSTOM_TYPE.test(type));
}

/** The type as it is shown in a warning: the part after the plugin prefix, or the plain type. */
export function fieldTypeText(field: Pick<JiraFieldInfo, 'schemaType'>): string | null {
  const type = field.schemaType;
  if (type === null || type.trim() === '') return null;
  return type.slice(type.lastIndexOf(':') + 1) || type;
}

/** The fields the contract lets a criteria mapping point at: custom first, text before the rest. */
export function mappableFields(fields: readonly JiraFieldInfo[]): JiraFieldInfo[] {
  return fields
    .filter((field) => MAPPABLE_FIELD.test(field.id) && field.name.trim() !== '')
    .sort(
      (a, b) =>
        Number(b.custom) - Number(a.custom) ||
        Number(isTextField(b)) - Number(isTextField(a)) ||
        a.name.localeCompare(b.name, 'tr'),
    );
}

/** Same rule as the contract's `JiraCustomFieldId`. */
export const JIRA_CUSTOM_FIELD_ID = /^customfield_\d{1,12}$/;
export const JIRA_EXTRA_FIELDS_MAX = 20;

/**
 * The fields that can still be added to a connection's extra-field allow list: custom fields
 * only, without the ones already on it. Any type may be picked; the server turns the value
 * into plain text.
 */
export function extraFieldOptions(
  fields: readonly JiraFieldInfo[],
  chosen: readonly string[],
): JiraFieldInfo[] {
  return fields
    .filter(
      (field) =>
        JIRA_CUSTOM_FIELD_ID.test(field.id) &&
        field.name.trim() !== '' &&
        !chosen.includes(field.id),
    )
    .sort((a, b) => a.name.localeCompare(b.name, 'tr') || a.id.localeCompare(b.id));
}

export function sameMapping(a: JiraCriteriaField, b: JiraCriteriaField): boolean {
  return a.fieldId === b.fieldId && a.projectKey === b.projectKey;
}

/* ------------------------------------------------------------------- errors */

const KNOWN: Record<JiraErrorCode, MessageKey> = {
  jira_not_configured: 'jira.connection.error.jira_not_configured',
  jira_site_not_allowed: 'jira.connection.error.jira_site_not_allowed',
  jira_site_ambiguous: 'jira.connection.error.jira_site_ambiguous',
  jira_issue_not_found: 'jira.connection.error.jira_issue_not_found',
  jira_forbidden: 'jira.connection.error.jira_forbidden',
  jira_auth_invalid: 'jira.connection.error.jira_auth_invalid',
  jira_rate_limited: 'jira.connection.error.jira_rate_limited',
  jira_unavailable: 'jira.connection.error.jira_unavailable',
  jira_bad_response: 'jira.connection.error.jira_bad_response',
  jira_write_refused: 'jira.connection.error.jira_write_refused',
  jira_scope_missing: 'jira.connection.error.jira_scope_missing',
  jira_cloud_id_unresolved: 'jira.connection.error.jira_cloud_id_unresolved',
  jira_issue_not_read: 'jira.connection.error.jira_issue_not_read',
};

export interface JiraFailureText {
  /** One sentence for the kind of failure. */
  summary: string;
  /** Plain technical text: the server's message, code, reason, request id. */
  detail: string;
}

/** Replaces every occurrence of a secret in text that is about to be shown. */
export function withoutSecret(text: string, secret: string): string {
  return secret === '' ? text : text.split(secret).join('•••');
}

/**
 * How a failed Jira request is told to the user. A `jira_*` code this build does not know (a
 * newer server) gets the general sentence and its code; nothing is guessed from its name.
 * `secret`: a token that was in the request, removed from everything returned.
 */
export function jiraFailureText(error: unknown, secret = ''): JiraFailureText {
  const failure = describeJiraFailure(error);
  const api = error instanceof ApiClientError ? error : null;
  const summary =
    failure.code !== null
      ? t(KNOWN[failure.code])
      : failure.serverCode !== null
        ? t('jira.connection.error.unknownJira')
        : failure.unreachable
          ? t('jira.connection.error.server')
          : failure.serverError
            ? // #152: the server answered, with an error of its own.
              t('jira.connection.error.serverError', { status: failure.status ?? 500 })
            : api?.kind === 'api' && api.status === 409
              ? // #151: a refusal because of what is stored (a second connection to one site).
                withoutSecret(t('jira.connection.error.conflict', { reason: api.message }), secret)
              : t('jira.connection.error.other');
  const code = failure.serverCode ?? api?.serverCode ?? null;
  const fields = (api?.details ?? [])
    .filter((entry) => entry.path !== 'reason' && entry.path !== 'retryAfterSec')
    .map((entry) => `${entry.path}: ${entry.message}`);
  const lines = [
    failure.message,
    ...fields,
    code === null ? null : t('jira.connection.error.code', { code }),
    failure.reason === null ? null : t('jira.connection.error.reason', { reason: failure.reason }),
    failure.retryAfterSec === null
      ? null
      : t('jira.connection.retryAfter', { n: failure.retryAfterSec }),
    failure.requestId === null
      ? null
      : t('jira.connection.error.request', { id: failure.requestId }),
  ].filter((line): line is string => line !== null && line !== '');
  return { summary, detail: withoutSecret(lines.join('\n'), secret) };
}
