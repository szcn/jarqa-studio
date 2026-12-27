import { tr } from './tr';

/** Widens literal message types so another locale can provide different text for the same keys. */
type Shape<T> = { readonly [K in keyof T]: T[K] extends string ? string : Shape<T[K]> };
export type Messages = Shape<typeof tr>;

type Leaves<T, P extends string = ''> = T extends string
  ? P
  : { [K in keyof T & string]: Leaves<T[K], P extends '' ? K : `${P}.${K}`> }[keyof T & string];

/** Dotted path of every message, checked at compile time. */
export type MessageKey = Leaves<typeof tr>;

export const DEFAULT_LOCALE = 'tr';
export const locales = { tr } satisfies Record<string, Messages>;
export type Locale = keyof typeof locales;

let active: Messages = locales[DEFAULT_LOCALE];

export function setLocale(locale: Locale): void {
  active = locales[locale];
  document.documentElement.lang = locale;
}

export function flattenMessages(messages: object, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(messages)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') out[path] = value;
    else Object.assign(out, flattenMessages(value as object, path));
  }
  return out;
}

function lookup(messages: Messages, key: string): string | undefined {
  let node: unknown = messages;
  for (const part of key.split('.')) {
    if (typeof node !== 'object' || node === null) return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return typeof node === 'string' ? node : undefined;
}

export type MessageParams = Record<string, string | number>;

/** Translates `key`, replacing `{name}` parameters. A missing key renders as the key itself. */
export function t(key: MessageKey, params?: MessageParams): string {
  const message = lookup(active, key) ?? lookup(locales[DEFAULT_LOCALE], key) ?? key;
  if (!params) return message;
  return message.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : match,
  );
}
