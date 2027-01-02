/**
 * K-438: the Slack Web API client and the place of the two tokens.
 *
 * - It sends only POST with a form body, only to the configured API address (`https://slack.com/api`
 *   or, in test mode, the loopback mock); a redirect is an error, not followed.
 * - A token is sent as the `Authorization: Bearer` value and appears nowhere else. Slack's answers
 *   carry people's names, e-mail addresses and message text: only the fields a caller names leave
 *   this file; a body is never logged and never part of an error.
 * - 429 is waited out (`Retry-After`, bounded) and tried again: Slack did not carry the call out.
 *   A network failure or a 5xx says nothing about that, so it is tried once more only where a
 *   repeat changes nothing (`REPEATABLE`); a message is never sent a second time (K-440).
 */
import { setTimeout as delay } from 'node:timers/promises';
import type { SlackProblem } from '@studio/contracts';
import { parseRetryAfter } from '../jira/client.ts';
import type { JiraSecretStore } from '../jira/credentials.ts';

/* ---------------------------------------------------------------------- tokens */

/** The tokens' names in the secret store; also carried to the pod (`secrets/export.ts`). */
export const SLACK_BOT_TOKEN_ACCOUNT = 'slack-bot-token';
export const SLACK_APP_TOKEN_ACCOUNT = 'slack-app-token';
/** Local installation: who may start work from Slack (a JSON list of e-mail addresses). */
export const SLACK_ALLOWED_ACCOUNT = 'slack-allowed-emails';

export type SlackTokenKind = 'bot' | 'app';
const ACCOUNT: Record<SlackTokenKind, string> = {
  bot: SLACK_BOT_TOKEN_ACCOUNT,
  app: SLACK_APP_TOKEN_ACCOUNT,
};

/** The installation's Slack secrets. Values go to the client below and nowhere else. */
export class SlackSecrets {
  readonly #store: JiraSecretStore;

  constructor(store: JiraSecretStore) {
    this.#store = store;
  }

  get available(): boolean {
    return this.#store.available;
  }

  /** Whether one is stored, without reading its value where the store can tell. */
  async stored(kind: SlackTokenKind): Promise<boolean> {
    const account = ACCOUNT[kind];
    return this.#store.has ? this.#store.has(account) : (await this.#store.get(account)) !== null;
  }

  read(kind: SlackTokenKind): Promise<string | null> {
    return this.#store.get(ACCOUNT[kind]);
  }

  async save(tokens: { bot: string; app: string }): Promise<void> {
    await this.#store.set(ACCOUNT.bot, tokens.bot);
    await this.#store.set(ACCOUNT.app, tokens.app);
  }

  async remove(): Promise<void> {
    await this.#store.delete(ACCOUNT.bot);
    await this.#store.delete(ACCOUNT.app);
  }

  /** Lower case, as Slack's profile e-mail is compared. Empty when none or unreadable. */
  async allowed(): Promise<string[]> {
    const raw = await this.#store.get(SLACK_ALLOWED_ACCOUNT).catch(() => null);
    if (raw === null) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === 'string')
        : [];
    } catch {
      return [];
    }
  }

  async saveAllowed(emails: readonly string[]): Promise<void> {
    if (emails.length === 0) await this.#store.delete(SLACK_ALLOWED_ACCOUNT);
    else await this.#store.set(SLACK_ALLOWED_ACCOUNT, JSON.stringify(emails));
  }
}

/* ---------------------------------------------------------------------- errors */

export type SlackFailure = 'api' | 'unreachable' | 'rate_limited' | 'no_token';

/** `code`: Slack's own error word for `api` (`invalid_auth`, `channel_not_found` ...), else ours. */
export class SlackError extends Error {
  override name = 'SlackError';
  readonly failure: SlackFailure;
  readonly code: string;

  constructor(failure: SlackFailure, code: string) {
    // Never Slack's body: the code is one of its documented words, checked to be a plain word.
    super(`Slack: ${failure} (${code})`);
    this.failure = failure;
    this.code = code;
  }
}

const REJECTED = new Set([
  'invalid_auth',
  'not_authed',
  'account_inactive',
  'token_revoked',
  'token_expired',
  'not_allowed_token_type',
]);

/** What a failed call says about the connection; `token`: whose call it was. */
export function problemOf(err: unknown, token: SlackTokenKind): SlackProblem {
  if (!(err instanceof SlackError)) return 'unreachable';
  if (err.failure === 'rate_limited') return 'rate_limited';
  if (err.failure === 'no_token' || REJECTED.has(err.code))
    return token === 'bot' ? 'bot_token_rejected' : 'app_token_rejected';
  if (err.failure === 'api' && err.code === 'missing_scope')
    return token === 'bot' ? 'scope_missing' : 'app_token_rejected';
  return 'unreachable';
}

/** A failure whose meaning for the connection the thrower already knows. */
export class SlackProblemError extends Error {
  override name = 'SlackProblemError';
  readonly problem: SlackProblem;

  constructor(problem: SlackProblem) {
    super(`Slack: ${problem}`);
    this.problem = problem;
  }
}

/* ---------------------------------------------------------------------- client */

const LOOPBACK = /^http:\/\/127\.0\.0\.1:\d{1,5}$/;
/** What a header can carry; anything else would come back inside the runtime's own error text. */
const HEADER_SAFE = /^[\x21-\x7e]+$/;
const WORD = /^[a-z0-9_]{1,80}$/;
/**
 * K-440: methods whose repeat leaves Slack as it was (a read, an edit to the same text, the same
 * reaction). Everything else (`chat.postMessage`, `chat.postEphemeral`, `views.open` ...) may have
 * been carried out when no answer came, and is not sent again.
 */
const REPEATABLE: ReadonlySet<string> = new Set([
  'auth.test',
  'apps.connections.open',
  'users.info',
  'conversations.info',
  'chat.update',
  'reactions.add',
]);

export interface SlackClientOptions {
  /** `https://slack.com/api` or, only in test mode, `http://127.0.0.1:<port>`. */
  apiBase: string;
  testMode: boolean;
  token: (kind: SlackTokenKind) => Promise<string | null>;
  /** Per attempt, the body included. Default 15 s. */
  timeoutMs?: number | undefined;
  /** A longer `Retry-After` is not waited for. Default 30 s. */
  maxWaitMs?: number | undefined;
  /** How often a 429 is tried again. Default 3. */
  maxRetries?: number | undefined;
  /** Largest answer read. Default 1 MB. */
  maxBodyBytes?: number | undefined;
  /** For tests. */
  sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
}

export type SlackArgs = Record<string, string | number | boolean | object | undefined>;

export class SlackClient {
  readonly #options: SlackClientOptions;

  constructor(options: SlackClientOptions) {
    if (
      options.apiBase !== 'https://slack.com/api' &&
      !(options.testMode && LOOPBACK.test(options.apiBase))
    )
      throw new Error('Slack adresi kabul edilmiyor');
    this.#options = options;
  }

  /**
   * One Web API method. Objects (blocks, a view) are sent JSON-encoded, as the form encoding asks.
   * Returns Slack's answer object when it says `ok`; throws `SlackError` otherwise.
   */
  async call(
    method: string,
    kind: SlackTokenKind,
    args: SlackArgs = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return (await this.ask(method, kind, args, signal)).answer;
  }

  /**
   * `call`, with the scopes Slack names for the token (`x-oauth-scopes`, sent with every answer).
   * Null: the header was not there; nothing is known then, which is not "no scope is missing".
   */
  async ask(
    method: string,
    kind: SlackTokenKind,
    args: SlackArgs = {},
    signal?: AbortSignal,
  ): Promise<{ answer: Record<string, unknown>; scopes: string[] | null }> {
    if (!/^[a-zA-Z.]{3,60}$/.test(method)) throw new SlackError('api', 'bad_method');
    const token = await this.#options.token(kind).catch(() => null);
    if (token === null || !HEADER_SAFE.test(token)) throw new SlackError('no_token', kind);
    const body = new URLSearchParams();
    for (const [name, value] of Object.entries(args)) {
      if (value === undefined) continue;
      body.set(name, typeof value === 'object' ? JSON.stringify(value) : String(value));
    }
    const maxRetries = this.#options.maxRetries ?? 3;
    for (let attempt = 0; ; attempt += 1) {
      const answer = await this.#send(method, token, body, signal);
      if (answer.status === 429 || (answer.status === 200 && answer.error === 'ratelimited')) {
        const waitMs = Math.max(1000, (answer.retryAfterSec ?? 1) * 1000);
        if (attempt >= maxRetries || waitMs > (this.#options.maxWaitMs ?? 30_000))
          throw new SlackError('rate_limited', 'ratelimited');
        try {
          await (this.#options.sleep ?? wait)(waitMs, signal);
        } catch {
          throw new SlackError('unreachable', 'aborted');
        }
        continue;
      }
      if (answer.status !== 200 || answer.json === null) {
        // A 5xx, or a network failure: once more after a short wait, where a repeat is harmless.
        if (
          attempt === 0 &&
          REPEATABLE.has(method) &&
          (answer.status === 0 || answer.status >= 500) &&
          !signal?.aborted
        ) {
          await (this.#options.sleep ?? wait)(500, signal).catch(() => undefined);
          continue;
        }
        throw new SlackError('unreachable', answer.status === 0 ? 'network' : 'http');
      }
      if (answer.json.ok === true) return { answer: answer.json, scopes: answer.scopes };
      throw new SlackError('api', answer.error ?? 'unknown');
    }
  }

  /** One attempt. `status` 0: nothing came back. The runtime's error is dropped (it names the address). */
  async #send(
    method: string,
    token: string,
    body: URLSearchParams,
    signal: AbortSignal | undefined,
  ): Promise<{
    status: number;
    retryAfterSec: number | null;
    json: Record<string, unknown> | null;
    error: string | null;
    scopes: string[] | null;
  }> {
    const timeout = AbortSignal.timeout(this.#options.timeoutMs ?? 15_000);
    try {
      const response = await fetch(`${this.#options.apiBase}/${method}`, {
        method: 'POST',
        redirect: 'manual',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
          authorization: `Bearer ${token}`,
        },
        body: body.toString(),
      });
      const retryAfterSec = parseRetryAfter(response.headers.get('retry-after'));
      const text = response.status === 200 ? await this.#bodyOf(response) : '';
      if (response.status !== 200) await response.body?.cancel().catch(() => undefined);
      const json = jsonOf(text);
      const word = json !== null && typeof json.error === 'string' ? json.error : null;
      return {
        status: response.status,
        retryAfterSec,
        json,
        error: word !== null && WORD.test(word) ? word : null,
        scopes: scopesOf(response.headers.get('x-oauth-scopes')),
      };
    } catch {
      return { status: 0, retryAfterSec: null, json: null, error: null, scopes: null };
    }
  }

  async #bodyOf(response: Response): Promise<string> {
    const max = this.#options.maxBodyBytes ?? 1024 * 1024;
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > max) return '';
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }
}

/** `a,b, c` → the scope words; anything that is not one is dropped. Null: no header. */
const scopesOf = (header: string | null): string[] | null =>
  header === null
    ? null
    : header
        .split(',')
        .map((scope) => scope.trim())
        .filter((scope) => /^[a-z0-9_.:-]{1,80}$/i.test(scope))
        .slice(0, 200);

const wait = async (ms: number, signal?: AbortSignal): Promise<void> => {
  await delay(ms, undefined, { signal });
};

const jsonOf = (text: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

/** A text field of an answer, bounded; null when it is not one. */
export const textOf = (value: unknown, max = 300): string | null =>
  typeof value === 'string' && value !== '' ? value.slice(0, max) : null;
