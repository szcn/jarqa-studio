/**
 * K-342: each person's Claude subscription token (`claude setup-token`). The token lives only in
 * the secret store (`claude-token-<userId>`) and, while a turn runs, in that turn's Claude Code
 * process environment. It is never logged, published or returned; clients see a status.
 */
import type { ClaudeAccountRefusal, ClaudeAccountStatus } from '@studio/contracts';
import { ValidationError } from '../errors.ts';
import type { JiraSecretStore } from '../jira/credentials.ts';
import type { IdentityStore } from './store.ts';

const account = (userId: string): string => `claude-token-${userId}`;

/** `claude setup-token` prints `sk-ant-oat<nn>-…`. */
const TOKEN_PATTERN = /^sk-ant-oat\d{2}-[A-Za-z0-9_-]{20,1900}$/;
const API_KEY_PREFIX = 'sk-ant-api';
/** A setup token's lifetime; the default expiry when the user gives none. */
const DEFAULT_LIFETIME_MS = 365 * 24 * 60 * 60_000;

const ABSENT: ClaudeAccountStatus = {
  state: 'absent',
  savedAt: null,
  expiresAt: null,
  lastUsedAt: null,
  rejectedAt: null,
};

const refuse = (path: string, reason: ClaudeAccountRefusal, message: string): never => {
  throw new ValidationError([{ path, message: reason }], message);
};

/** Why a person has no usable token, in words for that person. */
export const ACCOUNT_MISSING_TEXT: Record<
  Exclude<ClaudeAccountStatus['state'], 'connected'>,
  string
> = {
  absent:
    'Claude hesabın tanımlı değil. Ayarlar → Claude hesabım bölümünden `claude setup-token` ile aldığın jetonu ekle.',
  rejected:
    'Claude jetonun reddedildi. `claude setup-token` ile yeni bir jeton alıp Ayarlar → Claude hesabım bölümünden değiştir.',
  expired:
    'Claude jetonunun süresi doldu. Yeni bir jeton alıp Ayarlar → Claude hesabım bölümünden değiştir.',
  unreadable: 'Claude jetonun okunamıyor. Ayarlar → Claude hesabım bölümünden jetonu yeniden gir.',
};

export class ClaudeAccounts {
  readonly #store: IdentityStore;
  readonly #secrets: JiraSecretStore;
  readonly #now: () => Date;
  readonly #verify: ((token: string) => Promise<'ok' | 'rejected' | 'unknown'>) | undefined;
  readonly #listeners = new Set<() => void>();

  constructor(options: {
    store: IdentityStore;
    secrets: JiraSecretStore;
    now?: () => Date;
    /**
     * K-358: a short trial call with the token before it is stored. `rejected` refuses the
     * save; `unknown` (Claude could not be asked just now) stores it: the first run decides.
     */
    verify?: (token: string) => Promise<'ok' | 'rejected' | 'unknown'>;
  }) {
    this.#store = options.store;
    this.#secrets = options.secrets;
    this.#now = options.now ?? (() => new Date());
    this.#verify = options.verify;
  }

  /** Called after an account was saved or removed (no value is passed). */
  onChanged(listener: () => void): void {
    this.#listeners.add(listener);
  }

  async status(userId: string): Promise<ClaudeAccountStatus> {
    const row = this.#store.account(userId);
    if (row === null) return ABSENT;
    const present = this.#secrets.has
      ? await this.#secrets.has(account(userId))
      : (await this.#secrets.get(account(userId))) !== null;
    return {
      state: !present
        ? 'unreadable'
        : row.rejected_at !== null
          ? 'rejected'
          : Date.parse(row.expires_at) <= this.#now().getTime()
            ? 'expired'
            : 'connected',
      savedAt: row.saved_at,
      expiresAt: row.expires_at,
      lastUsedAt: row.last_used_at,
      rejectedAt: row.rejected_at,
    };
  }

  async save(
    userId: string,
    input: { token: string; expiresAt?: string | undefined },
  ): Promise<ClaudeAccountStatus> {
    const token = input.token.trim();
    if (token.startsWith(API_KEY_PREFIX))
      refuse(
        'body.token',
        'api_key',
        'Bu bir API anahtarı. Burada yalnız `claude setup-token` jetonu kabul edilir.',
      );
    if (!TOKEN_PATTERN.test(token))
      refuse('body.token', 'malformed', 'Bu, `claude setup-token` jetonu biçiminde değil.');
    const now = this.#now();
    const expiresAt =
      input.expiresAt ?? new Date(now.getTime() + DEFAULT_LIFETIME_MS).toISOString();
    if (Date.parse(expiresAt) <= now.getTime())
      refuse('body.expiresAt', 'expired', 'Bitiş tarihi geçmişte.');
    if (!this.#secrets.available)
      throw new ValidationError(
        [{ path: 'body.token', message: 'Güvenli kasa yok' }],
        'Bu sunucuda güvenli kasa yok; jeton saklanamaz',
      );
    if (this.#verify !== undefined && (await this.#verify(token)) === 'rejected')
      refuse(
        'body.token',
        'rejected',
        'Claude bu jetonu kabul etmedi. `claude setup-token` ile yeni bir jeton alıp yeniden deneyin.',
      );
    await this.#secrets.set(account(userId), token);
    this.#store.saveAccount(userId, now.toISOString(), expiresAt);
    this.#changed();
    return this.status(userId);
  }

  async remove(userId: string): Promise<void> {
    await this.#secrets.delete(account(userId));
    this.#store.deleteAccount(userId);
    this.#changed();
  }

  /** The person's token when the account is usable; otherwise why not. */
  async tokenOf(userId: string): Promise<{ token: string } | { missing: string }> {
    const status = await this.status(userId);
    if (status.state !== 'connected') return { missing: ACCOUNT_MISSING_TEXT[status.state] };
    const token = await this.#secrets.get(account(userId));
    return token === null ? { missing: ACCOUNT_MISSING_TEXT.unreadable } : { token };
  }

  /** Any usable token (for discovery only: which models exist, is the CLI working). */
  async anyToken(): Promise<string | null> {
    for (const userId of this.#store.usableAccountUsers(this.#now().toISOString())) {
      const token = await this.#secrets.get(account(userId));
      if (token !== null) return token;
    }
    return null;
  }

  used(userId: string): void {
    this.#store.markUsed(userId, this.#now().toISOString());
  }

  rejected(userId: string): void {
    this.#store.markRejected(userId, this.#now().toISOString());
    this.#changed();
  }

  #changed(): void {
    for (const listener of this.#listeners) listener();
  }
}
