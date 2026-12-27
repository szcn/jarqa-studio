import {
  DefinitionName,
  Id,
  isRunTerminal,
  JiraIssueKey,
  RunState,
  TestResult,
  type TestRun,
} from '@studio/contracts';

/**
 * The filter of `/runs` and its one mapping to the address bar. Nothing here renders or
 * fetches. The filter lives in the URL's search parameters, so a link opens the same list and
 * back/forward walk through the filters that were applied.
 *
 * The parameter names are the list endpoint's own (`TestRunListQuery`): `q, from, to,
 * environmentId, phase, state, result, agentId, skill`. `state` and `result` take several
 * values, comma separated. `from` / `to` are whole days of the viewer's calendar in the
 * address; `adapter.ts` turns them into the UTC instants the endpoint takes. `jira` (FAZ 7) is
 * the key of the Jira issue a run is linked to, an exact match.
 */

/** `live`: not ended yet. `ended`: `completed | cancelled | failed | error`. */
export type PhaseFilter = 'live' | 'ended';
/** `none`: runs without a result (still running, or ended without one). */
export type ResultValue = TestResult | 'none';

export interface RunListFilter {
  /** Free text; the server searches titles, tasks, test titles and run ids. */
  q: string;
  /** First day, `YYYY-MM-DD` in the viewer's time zone, inclusive. */
  from: string | null;
  /** Last day, `YYYY-MM-DD` in the viewer's time zone, inclusive. */
  to: string | null;
  environmentId: string | null;
  phase: PhaseFilter | null;
  /** Lifecycle states, any of; empty: every state. In `RunState` order. */
  state: RunState[];
  /** Results, any of; empty: every result. In `RESULT_VALUES` order. */
  result: ResultValue[];
  agentId: string | null;
  /** Skill name. */
  skill: string | null;
  /** Key of the linked Jira issue (`DEMO-1`), exact match. */
  jira: string | null;
}

export const EMPTY_FILTER: RunListFilter = {
  q: '',
  from: null,
  to: null,
  environmentId: null,
  phase: null,
  state: [],
  result: [],
  agentId: null,
  skill: null,
  jira: null,
};

export const RESULT_VALUES: readonly ResultValue[] = [...TestResult.options, 'none'];

const MAX_TEXT = 200;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Local midnight at the start of `day`, or null when `day` is not a real calendar date. */
export function dayStart(day: string): number | null {
  const match = DAY.exec(day);
  if (match === null) return null;
  const [year, month, date] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const value = new Date(year, month - 1, date);
  if (value.getFullYear() !== year || value.getMonth() !== month - 1 || value.getDate() !== date)
    return null;
  return value.getTime();
}

/** Local midnight at the END of `day` (exclusive bound), DST-safe. */
export function dayEnd(day: string): number | null {
  const match = DAY.exec(day);
  if (match === null || dayStart(day) === null) return null;
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + 1).getTime();
}

/**
 * The router parses search values as JSON where it can (`?q=123` arrives as a number), so a
 * value is read back as the text that was in the address.
 */
function text(value: unknown): string | null {
  if (typeof value === 'string') return value.slice(0, MAX_TEXT);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
}

const trimmed = (value: unknown): string | null => {
  const read = text(value)?.trim() ?? '';
  return read === '' ? null : read;
};

/** A value the endpoint would refuse (400) is no filter at all. */
const valid = (schema: { safeParse(value: unknown): { success: boolean } }, value: unknown) => {
  const read = trimmed(value);
  return read !== null && schema.safeParse(read).success ? read : null;
};

/**
 * A Jira issue key as it is typed or linked: upper-cased, and only when it is a key
 * (`JiraIssueKey`). Anything else is no filter: the endpoint matches exactly, so a half-typed
 * key would only ever answer "no run".
 */
export function jiraKeyOf(value: unknown): string | null {
  const read = trimmed(value)?.toUpperCase() ?? null;
  return read !== null && JiraIssueKey.safeParse(read).success ? read : null;
}

const day = (value: unknown): string | null => {
  const read = trimmed(value);
  return read !== null && dayStart(read) !== null ? read : null;
};

/** `a,b` or `["a","b"]` → the known values among them, once each, in the order of `known`. */
function many<T extends string>(value: unknown, known: readonly T[]): T[] {
  const parts = (Array.isArray(value) ? value : [value])
    .flatMap((item) => (text(item) ?? '').split(','))
    .map((part) => part.trim());
  return known.filter((item) => parts.includes(item));
}

/** Search parameters → filter. Unknown or malformed values fall back to "no filter". */
export function parseRunSearch(search: Readonly<Record<string, unknown>>): RunListFilter {
  const phase = text(search.phase);
  // Addresses written before the endpoint had `phase` carried the group in `state`.
  const legacy = text(search.state);
  return {
    q: text(search.q) ?? '',
    from: day(search.from),
    to: day(search.to),
    environmentId: valid(Id, search.environmentId),
    phase:
      phase === 'live' || phase === 'ended'
        ? phase
        : legacy === 'live' || legacy === 'ended'
          ? legacy
          : null,
    state: many(search.state, RunState.options),
    result: many(search.result, RESULT_VALUES),
    agentId: valid(DefinitionName, search.agentId),
    skill: valid(DefinitionName, search.skill),
    jira: jiraKeyOf(search.jira),
  };
}

/**
 * Filter → search parameters, in one fixed order and without the defaults, so the same filter
 * always gives the same address.
 */
export function toRunSearch(filter: RunListFilter): Record<string, string> {
  const search: Record<string, string> = {};
  if (filter.q.trim() !== '') search.q = filter.q;
  if (filter.from !== null) search.from = filter.from;
  if (filter.to !== null) search.to = filter.to;
  if (filter.environmentId !== null) search.environmentId = filter.environmentId;
  if (filter.phase !== null) search.phase = filter.phase;
  if (filter.state.length > 0) search.state = filter.state.join(',');
  if (filter.result.length > 0) search.result = filter.result.join(',');
  if (filter.agentId !== null) search.agentId = filter.agentId;
  if (filter.skill !== null) search.skill = filter.skill;
  if (filter.jira !== null) search.jira = filter.jira;
  return search;
}

/** Stable identity of a filter (query key, "did the filter change"). */
export const filterKey = (filter: RunListFilter) => JSON.stringify(toRunSearch(filter));

/** How many filters narrow the list. */
export const activeFilterCount = (filter: RunListFilter) => Object.keys(toRunSearch(filter)).length;

/** `from` after `to`: a range no run can be in. */
export function isRangeInverted(filter: Pick<RunListFilter, 'from' | 'to'>): boolean {
  if (filter.from === null || filter.to === null) return false;
  return (dayStart(filter.from) ?? 0) > (dayStart(filter.to) ?? 0);
}

/* ---------------- where a row opens ---------------- */

export type RunOpenTarget =
  /** The run is still going: the live run screen (FAZ 5 workspace panels). */
  | { kind: 'live'; to: '/runs/$runId'; href: string }
  /** The run has ended: its report. */
  | { kind: 'report'; to: '/runs/$runId/report'; href: string };

export function runOpenTarget(run: Pick<TestRun, 'id' | 'state'>): RunOpenTarget {
  const base = `/runs/${encodeURIComponent(run.id)}`;
  return isRunTerminal(run.state)
    ? { kind: 'report', to: '/runs/$runId/report', href: `${base}/report` }
    : { kind: 'live', to: '/runs/$runId', href: base };
}
