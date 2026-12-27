/**
 * Export sanitisation (`docs/REPORTS.md`, "Dışa aktarım temizliği"). Everything a run records
 * is masked when it is written (`execution/secrets.ts`, `http/mask.ts`, `recording.ts`). An
 * export leaves the machine, so the same maskers run over the whole report once more, together
 * with pattern rules for credentials that sit in free text. Masking twice is harmless; a value
 * that slipped through once is caught here.
 */
import type { Json } from '@studio/contracts';
import {
  isSensitiveField,
  isSensitiveHeader,
  MASK,
  maskBodyText,
  maskUrl,
} from '../execution/http/mask.ts';
import { isHeaderReference, isWholeReference } from '../execution/secrets.ts';
import { maskCardNumbers } from '../jira/pii.ts';

const identity = (text: string): string => text;

const URL_IN_TEXT = /\bhttps?:\/\/[^\s"'<>`]+/gi;
/** `?name=value` / `&name=value` outside a full URL (a relative address in a title). */
const QUERY_PAIR = /([?&])([A-Za-z0-9_.%~-]{1,80})=([^&#\s"'<>`]*)/g;
const PATTERNS: [RegExp, string][] = [
  // Private key blocks (also a truncated one without its END line).
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|[\s\S]*)/g,
    MASK,
  ],
  // Token formats that say what they are: Anthropic, OpenAI/Stripe, GitHub, AWS, Slack, Google.
  [/sk-ant-[A-Za-z0-9_-]{8,}/g, MASK],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/g, MASK],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, MASK],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, MASK],
  [/\b(?:AKIA|ASIA|AGPA|AIDA|AROA)[A-Z0-9]{16}\b/g, MASK],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, MASK],
  [/\bAIza[A-Za-z0-9_-]{30,}/g, MASK],
  // `Authorization: Digest username="…", response="…"`: every parameter goes.
  [/\b(Digest|Negotiate|NTLM)\s+(?!•|\{\{)[^\r\n]+/g, `$1 ${MASK}`],
  [/\b(Bearer|Basic|Token)\s+(?!\{\{)[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${MASK}`],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, MASK],
  // `Cookie: a=b; c=d` and `Set-Cookie: …` written out in a text: the rest of the line.
  [/\b((?:set-)?cookie)\b(["']?\s*[:=]\s*["']?)(?!\{\{)[^\r\n"']+/gi, `$1$2${MASK}`],
  [
    /(?<!\{\{)(?<![\p{L}\p{N}_])((?:x-api-key|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|token|secret|password|passwd|parola|şifre|sifre|authorization)(?![\p{L}\p{N}_])(?:[ \t]{1,10}(?:de[ğg]er(?:[ıi]|ler[ıi])?|value)(?![\p{L}\p{N}]))?)(["']?\s*[:=]\s*["']?)(?!\{\{|Bearer\b|Basic\b|•)[^\s"',;&<>]{3,}/giu,
    `$1$2${MASK}`,
  ],
];

/**
 * `name: value`, `name=value`, `"name": "value"` anywhere in a text, the name judged by the same
 * rule as structured fields (`isSensitiveField`: `client_secret`, `private_key`, `sessionid`,
 * `pwd`, `user_password` …) and headers (`isSensitiveHeader`).
 */
const KEY_VALUE =
  /(?<![\p{L}\p{N}_.{-])(["']?)([\p{L}_][\p{L}\p{N}_.-]{0,60})\1(\s*[:=]\s*)(?!["']?\{\{)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"',;&<>)\]}]+))/gu;

function maskKeyValues(text: string): string {
  return text.replace(
    KEY_VALUE,
    (
      match: string,
      quote: string,
      key: string,
      sep: string,
      dq: string | undefined,
      sq: string | undefined,
      bare: string | undefined,
    ) => {
      const value = dq ?? sq ?? bare ?? '';
      if (
        value === '' ||
        value.startsWith(MASK) ||
        isWholeReference(value) ||
        isHeaderReference(value) ||
        // `Authorization: Bearer x` keeps the scheme; the token pattern masks the rest.
        /^(Bearer|Basic|Token|Digest|Negotiate|NTLM)$/i.test(value) ||
        !(isSensitiveField(key) || isSensitiveHeader(key))
      )
        return match;
      const wrapped = dq !== undefined ? `"${MASK}"` : sq !== undefined ? `'${MASK}'` : MASK;
      return `${quote}${key}${quote}${sep}${wrapped}`;
    },
  );
}

function decode(raw: string): string {
  try {
    return decodeURIComponent(raw.replaceAll('+', ' '));
  } catch {
    return raw;
  }
}

/** One text leaf: addresses, loose query pairs and credential-looking fragments are masked. */
export function sanitizeText(text: string): string {
  if (text === '' || text === MASK) return text;
  let out = text.replace(URL_IN_TEXT, (url) => maskUrl(url, identity));
  out = out.replace(QUERY_PAIR, (match, sep: string, key: string, value: string) =>
    value !== '' &&
    value !== MASK &&
    !isWholeReference(decode(value)) &&
    isSensitiveField(decode(key))
      ? `${sep}${key}=${MASK}`
      : match,
  );
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  // Payment card numbers (Luhn-checked, scheme prefix): a run's chat, page text or body may carry one.
  return maskKeyValues(maskCardNumbers(out).text);
}

const sensitiveKey = (key: string): boolean => isSensitiveField(key) || isSensitiveHeader(key);

const isReference = (value: unknown): boolean =>
  typeof value === 'string' && (isWholeReference(value) || isHeaderReference(value));

/**
 * Every text that names the element a recorded browser action targets (label, placeholder,
 * test id, CSS, role name). A field whose name says "password" may still be a plain text input
 * (no `type=password`, so the recorder did not mask it): the export masks its value anyway.
 */
function targetNames(target: unknown, depth = 0): string[] {
  if (typeof target === 'string') return [target];
  if (target === null || typeof target !== 'object' || depth > 6) return [];
  return Object.values(target as Record<string, unknown>).flatMap((inner) =>
    targetNames(inner, depth + 1),
  );
}

const SENSITIVE_TARGET =
  /password|parola|[sş][iİı]fre|passwd|passcode|secret|token|api[-_ ]?key|\bpin\b|otp|cvv|cvc/i;

/**
 * The whole value, recursively: a value under a sensitive NAME is replaced whatever it is
 * (references such as `{{secret:AD}}` stay: they carry no value), the `value` typed into a
 * field whose target names a credential is replaced too, every other text leaf goes through
 * `sanitizeText`. Keys are kept as they are.
 */
export const SANITIZE_MAX_DEPTH = 40;

export function sanitizeDeep<T>(value: T, depth = 0): T {
  if (typeof value === 'string') return sanitizeText(value) as T;
  if (value === null || typeof value !== 'object') return value;
  // Fail closed: what is nested deeper than any record needs is not shown at all.
  if (depth > SANITIZE_MAX_DEPTH) return MASK as T;
  if (Array.isArray(value))
    return value.map((item) => sanitizeDeep(item as unknown, depth + 1)) as T;
  const record = value as Record<string, unknown>;
  const typedIntoSecret =
    'target' in record && targetNames(record.target).some((name) => SENSITIVE_TARGET.test(name));
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(record)) {
    const masked =
      (sensitiveKey(key) || (typedIntoSecret && (key === 'value' || key === 'values'))) &&
      inner !== null &&
      typeof inner !== 'boolean';
    if (masked) out[key] = isReference(inner) ? inner : MASK;
    else out[key] = sanitizeDeep(inner, depth + 1);
  }
  return out as T;
}

/** A header map as an export may show it. */
export function sanitizeHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers))
    out[name] = isSensitiveHeader(name) && !isHeaderReference(value) ? MASK : sanitizeText(value);
  return out;
}

/** A request or response body: by structure when it is JSON or a form, then by pattern. */
export function sanitizeBody(body: string, contentType: string | null): string {
  let json: Json | undefined;
  try {
    json = JSON.parse(body) as Json;
  } catch {
    json = undefined;
  }
  return sanitizeText(maskBodyText(body, contentType, json, identity));
}

export function sanitizeUrl(url: string): string {
  return sanitizeText(maskUrl(url, identity));
}
