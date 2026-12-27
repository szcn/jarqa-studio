import { ExecutionRefusal } from './engine-api.ts';
import { createValueMasker } from './http/mask.ts';
import type { ValueMasker } from './http/mask.ts';

/**
 * The one reference pattern of the execution side: `{{secret:NAME}}` / `{{var:name}}`, with the
 * optional inner whitespace the HTTP template resolver also accepts. Strict: no nesting, no
 * whitespace inside the name.
 */
const REFERENCE_SOURCE = String.raw`\{\{\s*(secret|var):([^{}\s]+)\s*\}\}`;
/** Every reference in a text. Global: reset `lastIndex` or use `matchAll`/`replace`. */
export const REFERENCE = new RegExp(REFERENCE_SOURCE, 'g');
const WHOLE_REFERENCE = new RegExp(`^${REFERENCE_SOURCE}$`);
const SCHEME_AND_REFERENCE = new RegExp(`^[A-Za-z][A-Za-z0-9-]{0,19} ${REFERENCE_SOURCE}$`);

/** What a recording shows instead of a value typed into a password field. */
export const MASKED_VALUE = '••••••';

/** Names of the `{{secret:NAME}}` references in a text (the whitespace form included). */
export function secretRefs(text: string): string[] {
  return [...text.matchAll(REFERENCE)]
    .filter((match) => match[1] === 'secret')
    .map((match) => match[2] ?? '');
}

/** Names of the `{{var:name}}` references in a text. */
export function varRefs(text: string): string[] {
  return [...text.matchAll(REFERENCE)]
    .filter((match) => match[1] === 'var')
    .map((match) => match[2] ?? '');
}

/**
 * The value IS a reference (nothing else), so it carries no literal: `{{secret:TOKEN}}`.
 * A text that merely contains one (`abc{{var:x}}`) is a literal.
 */
export function isWholeReference(value: unknown): boolean {
  return typeof value === 'string' && WHOLE_REFERENCE.test(value);
}

/** `isWholeReference`, or an auth scheme word in front of one (`Bearer {{var:token}}`). */
export function isHeaderReference(value: string): boolean {
  return WHOLE_REFERENCE.test(value) || SCHEME_AND_REFERENCE.test(value);
}

/**
 * A run's secrets. They live in this object only: never in SQLite, events, logs, evidence
 * metadata or chat. Tool inputs and recordings carry `{{secret:NAME}}` references.
 */
export class SecretVault {
  readonly #values = new Map<string, string>();
  #masker: ValueMasker = (text) => text;

  #rebuild(): void {
    const entries: { value: string; replacement: string }[] = [];
    for (const [name, value] of this.#values) {
      if (value === '') continue;
      const replacement = `{{secret:${name}}}`;
      const base64 = Buffer.from(value, 'utf8').toString('base64');
      // The masker adds the JSON-escaped and URL/form-encoded forms of every entry.
      entries.push({ value, replacement });
      // Encoded forms of a very short value would match ordinary text.
      if (value.length >= 4)
        entries.push(
          { value: base64, replacement },
          { value: base64.replace(/=+$/, ''), replacement },
          { value: Buffer.from(value, 'utf8').toString('base64url'), replacement },
        );
    }
    this.#masker = createValueMasker(entries);
  }

  set(name: string, value: string): void {
    if (this.#values.get(name) === value) return;
    this.#values.set(name, value);
    this.#rebuild();
  }

  delete(name: string): void {
    this.#values.delete(name);
    this.#rebuild();
  }

  has(name: string): boolean {
    return this.#values.has(name);
  }

  /** The name holds exactly this value (the value is never handed out). */
  holds(name: string, value: string): boolean {
    return this.#values.get(name) === value;
  }

  get size(): number {
    return this.#values.size;
  }

  /** The names in the vault (names are not secret; values are never listed). */
  names(): string[] {
    return [...this.#values.keys()];
  }

  /** Replaces every secret reference with its value; an unknown name is a refusal, never an empty value. */
  resolve(text: string): string {
    return text.replace(REFERENCE, (all: string, kind: string, name: string) => {
      if (kind !== 'secret') return all;
      const value = this.#values.get(name);
      if (value === undefined)
        throw new ExecutionRefusal(
          'secret_unknown',
          `"${name}" adında bir gizli girdi yok. Önce user.ask ile (kind: secret) isteyin.`,
          { name },
        );
      return value;
    });
  }

  /**
   * Replaces secret values with their references in text that is about to be stored or shown:
   * the raw value and its JSON-escaped, URL-encoded, form-encoded and base64 forms.
   */
  mask(text: string): string {
    return this.#masker(text);
  }

  /**
   * K-330: the masker as it is now; it keeps masking after `clear()`. For the files an agent
   * writes after its run closed (`attachAgentFile`), held for a short while only.
   */
  masker(): ValueMasker {
    return this.#masker;
  }

  /** `mask` applied to every string inside a JSON-like value. */
  maskDeep<T>(value: T): T {
    if (this.#values.size === 0) return value;
    if (typeof value === 'string') return this.mask(value) as T;
    if (Array.isArray(value)) return value.map((item) => this.maskDeep(item as unknown)) as T;
    if (typeof value === 'object' && value !== null) {
      const out: Record<string, unknown> = {};
      for (const [key, inner] of Object.entries(value)) out[key] = this.maskDeep(inner);
      return out as T;
    }
    return value;
  }

  clear(): void {
    this.#values.clear();
    this.#rebuild();
  }
}

/** K-325: vault name of the bearer a run took from its browser session for an origin. */
export const browserSessionSecretName = (origin: string): string => `browser_session:${origin}`;

/** Shorter cookie values are not vaulted: masking them would rewrite ordinary text. */
const MIN_VAULTED_COOKIE = 16;

/**
 * K-325: the bearer taken from the browser session goes into the run's vault, so its value is
 * masked in everything the run stores or shows (it never needs resolving: the HTTP engine gets
 * the header directly).
 */
export function vaultSessionBearer(vault: SecretVault, origin: string, header: string): void {
  const token = header.replace(/^Bearer\s+/i, '').trim();
  if (token.length === 0) return;
  // A refreshed token gets the next name: the earlier one stays masked too.
  const base = browserSessionSecretName(origin);
  for (let n = 1; n <= 100; n += 1) {
    const name = n === 1 ? base : `${base}:${n}`;
    if (vault.holds(name, token)) return;
    if (!vault.has(name)) {
      vault.set(name, token);
      return;
    }
  }
}

/** K-325: the session-like (long) cookie values handed to an HTTP request, vaulted the same way. */
export function vaultSessionCookies(
  vault: SecretVault,
  origin: string,
  cookieHeader: string,
): void {
  for (const pair of cookieHeader.split(';')) {
    const at = pair.indexOf('=');
    if (at <= 0) continue;
    const name = pair.slice(0, at).trim();
    const value = pair.slice(at + 1).trim();
    if (value.length >= MIN_VAULTED_COOKIE)
      vault.set(`${browserSessionSecretName(origin)}:cookie:${name}`, value);
  }
}
