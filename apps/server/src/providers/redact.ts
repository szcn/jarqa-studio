import { homedir } from 'node:os';
import { maskCardNumbers } from '../jira/pii.ts';

const API_KEY: [RegExp, string] = [/sk-ant-[A-Za-z0-9_-]{8,}/g, 'sk-ant-***'];
const AUTH_SCHEME: [RegExp, string] = [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***'];
const JWT: [RegExp, string] = [
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
  '***',
];
/**
 * K-345: a token under a compound field name (`accessToken`, `refresh_token`, `x-auth-token`),
 * which the word-bounded pattern below does not see. Only the shapes a network dump has: a quoted
 * JSON field with a quoted value, and a query parameter. Source code (`token = sign(…)`) is not
 * touched.
 */
const TOKEN_FIELD: [RegExp, string] = [
  /(["'][A-Za-z0-9_.-]{0,40}(?:token|authorization)["']\s*:\s*["'])(?!\*\*\*|\{\{)[^"'\s]{16,}(?=["'])/gi,
  '$1***',
];
const TOKEN_QUERY: [RegExp, string] = [
  /([?&](?:[a-z_]{0,20}token|access_key|api_key)=)(?!\*\*\*)[^&\s"'#]{16,}/gi,
  '$1***',
];
/** K-345: an `Authorization`-like header line with any scheme or none. */
const AUTH_HEADER: [RegExp, string] = [
  /((?:proxy-)?authorization|x-(?:api-key|auth-token|access-token))(["']?\s*:\s*["']?)(?!\*\*\*)(?:[A-Za-z]{2,12}[ \t]+)?(?!\*\*\*)[^\s"',;]{8,}/gi,
  '$1$2***',
];

/**
 * K-368: a browser session is a credential too. The VALUES of cookies are masked, the names stay
 * (a dump is still readable, and the agent can say which cookie was sent).
 */
const COOKIE_ATTRIBUTES = new Set(['path', 'domain', 'expires', 'max-age', 'samesite', 'priority']);
/** Every `name=value` of a cookie string with its value masked; anything else as it is. */
export function maskCookiePairs(text: string): string {
  return text.replace(
    /([A-Za-z0-9_.%~!#$&*+^|-]{1,128})=([^;\s"',>=][^;\s"',]*)/g,
    (whole, name: string, value: string) =>
      value === '***' || COOKIE_ATTRIBUTES.has(name.toLowerCase()) ? whole : `${name}=***`,
  );
}
type Mask = [RegExp, string | ((...groups: string[]) => string)];
/** A `Cookie` / `Set-Cookie` header: a dump line, a JSON field, a `curl -H` argument. */
const COOKIE_HEADER: Mask = [
  /((?<![A-Za-z0-9_-])(?:set-)?cookie["']?[ \t]*:[ \t]*["']?)([^\r\n"']+)/gi,
  (_whole, head, value) => head! + maskCookiePairs(value!),
];
/** `curl -b 'a=b'` / `--cookie "a=b"`; a cookie FILE name has no `=` and is left alone. */
const COOKIE_ARGUMENT: Mask = [
  /((?:^|\s)(?:-b|--cookie)[ \t]+["'])([^"'\r\n]*=[^"'\r\n]*)(?=["'])/g,
  (_whole, head, value) => head! + maskCookiePairs(value!),
];
/** A cookie object of a browser state (`context.cookies()`, `storageState`): name, value, domain. */
const COOKIE_OBJECT: Mask = [
  /("name"\s*:\s*"[^"\\]{1,200}"\s*,\s*"value"\s*:\s*")(?!\*\*\*")(?:[^"\\]|\\.)*("\s*,\s*"domain"\s*:)/g,
  '$1***$2',
];
const COOKIES: Mask[] = [COOKIE_HEADER, COOKIE_ARGUMENT, COOKIE_OBJECT];

/**
 * K-345: what must not reach the model or a record whatever the tool: session and API
 * credentials in the shapes a network dump or a response body carries. Nothing else is touched
 * (no e-mail, no card number, no path), so a file the agent reads stays readable.
 */
const CREDENTIALS: Mask[] = [
  API_KEY,
  AUTH_SCHEME,
  AUTH_HEADER,
  TOKEN_FIELD,
  TOKEN_QUERY,
  JWT,
  ...COOKIES,
];

export function maskCredentials(text: string): string {
  let out = text;
  for (const [pattern, replacement] of CREDENTIALS)
    out = out.replace(pattern, replacement as never);
  return out;
}

const PATTERNS: Mask[] = [
  ...COOKIES,
  API_KEY,
  AUTH_SCHEME,
  TOKEN_FIELD,
  TOKEN_QUERY,
  [
    /(?<![\p{L}\p{N}_])((?:api[-_ ]?key|token|secret|password|parola|şifre|sifre|authorization)(?![\p{L}\p{N}_])(?:[ \t]{1,10}(?:de[ğg]er(?:[ıi]|ler[ıi])?|value)(?![\p{L}\p{N}]))?)(["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/giu,
    '$1$2***',
  ],
  JWT,
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<e-posta>'],
];

/**
 * Makes provider output safe to store, log and show: strips anything that looks like a
 * credential, an e-mail address or a payment card number, shortens the home directory, and bounds the length.
 */
export function redact(text: string, maxLength = 1000): string {
  const out = redactKeepLines(text, Number.POSITIVE_INFINITY).replace(/\s+/g, ' ').trim();
  return out.length > maxLength ? `${out.slice(0, maxLength - 1)}…` : out;
}

/**
 * K-330: the same masking as `redact`, but line breaks and indentation stay (a recorded tool
 * output is read as it was printed).
 */
export function redactKeepLines(text: string, maxLength = 20_000): string {
  let out = text;
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement as never);
  out = maskCardNumbers(out).text;
  const home = homedir();
  if (home.length > 1) out = out.split(home).join('~');
  return out.length > maxLength ? `${out.slice(0, maxLength - 1)}…` : out;
}
