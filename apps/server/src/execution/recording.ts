/**
 * What a recorded action may keep. A recording is persisted (`run_steps`, the `test_definition`
 * evidence) and shown to the user, so a credential the agent passed as a literal must not be
 * in it: values under sensitive names become `••••••`. `{{secret:…}}` and `{{var:…}}`
 * references stay, since they carry no value. The names are the HTTP engine's own
 * (`http/mask.ts`), so the record and the HTTP evidence hide the same things.
 */
import type { ApiAssertionSpec, HttpRequestSpec, Json, RecordedAction } from '@studio/contracts';
import { isSensitiveField, isSensitiveHeader, MASK } from './http/mask.ts';
import { isHeaderReference, isWholeReference } from './secrets.ts';

export interface Masked<T> {
  value: T;
  /** A literal was replaced: the record alone can no longer be replayed. */
  masked: boolean;
}

/**
 * A value that may stay under a sensitive name: one that IS a reference. A literal that
 * merely contains one (`abc{{var:x}}`) is masked like any other literal.
 */
const isReference = isWholeReference;

function decode(raw: string): string {
  try {
    return decodeURIComponent(raw.replaceAll('+', ' '));
  } catch {
    return raw;
  }
}

function maskPairs(text: string, state: { masked: boolean }): string {
  return text
    .split('&')
    .map((part) => {
      const eq = part.indexOf('=');
      if (eq < 0) return part;
      const key = part.slice(0, eq);
      const value = part.slice(eq + 1);
      if (!isSensitiveField(decode(key)) || value === '' || isReference(decode(value))) return part;
      state.masked = true;
      return `${key}=${MASK}`;
    })
    .join('&');
}

/** Hides user info and the values of sensitive query/fragment parameters of an address. */
export function maskRecordedUrl(raw: string): Masked<string> {
  const state = { masked: false };
  const hashAt = raw.indexOf('#');
  const beforeHash = hashAt >= 0 ? raw.slice(0, hashAt) : raw;
  const hash = hashAt >= 0 ? raw.slice(hashAt + 1) : null;
  const queryAt = beforeHash.indexOf('?');
  const base = queryAt >= 0 ? beforeHash.slice(0, queryAt) : beforeHash;
  const query = queryAt >= 0 ? beforeHash.slice(queryAt + 1) : null;

  let value = base.replace(
    /^([a-z][a-z0-9+.-]*:\/\/)([^/@]*)@/i,
    (all, scheme: string, user: string) => {
      if (isReference(user)) return all;
      state.masked = true;
      return `${scheme}${MASK}@`;
    },
  );
  if (query !== null) value += `?${maskPairs(query, state)}`;
  if (hash !== null) value += `#${hash.includes('=') ? maskPairs(hash, state) : hash}`;
  return { value, masked: state.masked };
}

function maskJsonBody(value: Json, state: { masked: boolean }): Json {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => maskJsonBody(item, state));
  const out: { [key: string]: Json } = {};
  for (const [key, inner] of Object.entries(value)) {
    if (!isSensitiveField(key)) out[key] = maskJsonBody(inner, state);
    else if (isReference(inner) || inner === null || inner === '') out[key] = inner;
    else {
      state.masked = true;
      out[key] = MASK;
    }
  }
  return out;
}

function maskRecord(
  record: Record<string, string>,
  sensitive: (name: string) => boolean,
  state: { masked: boolean },
  reference: (value: string) => boolean = isReference,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(record)) {
    if (!sensitive(name) || value === '' || reference(value)) out[name] = value;
    else {
      state.masked = true;
      out[name] = MASK;
    }
  }
  return out;
}

function maskAssertion(spec: ApiAssertionSpec, state: { masked: boolean }): ApiAssertionSpec {
  if (
    spec.type === 'field_equals' &&
    spec.path.split(/[.[\]]/).some((segment) => segment !== '' && isSensitiveField(segment)) &&
    spec.expected !== null &&
    !isReference(spec.expected)
  ) {
    state.masked = true;
    return { ...spec, expected: MASK };
  }
  if (spec.type === 'header' && isSensitiveHeader(spec.name) && !isReference(spec.expected)) {
    state.masked = true;
    return { ...spec, expected: MASK };
  }
  return spec;
}

export function maskHttpSpec(spec: HttpRequestSpec): Masked<HttpRequestSpec> {
  const state = { masked: false };
  const url = maskRecordedUrl(spec.url);
  if (url.masked) state.masked = true;
  const value: HttpRequestSpec = {
    ...spec,
    url: url.value,
    ...(spec.query ? { query: maskRecord(spec.query, isSensitiveField, state) } : {}),
    ...(spec.headers
      ? { headers: maskRecord(spec.headers, isSensitiveHeader, state, isHeaderReference) }
      : {}),
    ...(spec.json !== undefined ? { json: maskJsonBody(spec.json, state) } : {}),
    ...(spec.form ? { form: maskRecord(spec.form, isSensitiveField, state) } : {}),
  };
  return { value, masked: state.masked };
}

/** The action as it may be stored. Password-field values are handled where the field is known. */
export function maskRecordedAction(action: RecordedAction): Masked<RecordedAction> {
  if (action.type === 'http') {
    const state = { masked: false };
    const spec = maskHttpSpec(action.spec);
    const assertions = action.assertions.map((assertion) => maskAssertion(assertion, state));
    return {
      value: { type: 'http', spec: spec.value, assertions },
      masked: spec.masked || state.masked,
    };
  }
  if (action.type === 'browser' && action.spec.action === 'goto') {
    const url = maskRecordedUrl(action.spec.url);
    return {
      value: { type: 'browser', spec: { action: 'goto', url: url.value } },
      masked: url.masked,
    };
  }
  return { value: action, masked: false };
}

/** Whether the value read at this path is a credential by name (`data.token`, `user.password`). */
export function isSensitivePath(path: string): boolean {
  return path.split(/[.[\]]/).some((segment) => segment !== '' && isSensitiveField(segment));
}
