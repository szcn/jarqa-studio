import type {
  JiraCriterionKind,
  JiraCriterionTrace,
  JiraIssueDiff,
  JiraRunLink,
} from '@studio/contracts';
import type { Tone } from '../../ds';
import type { MessageKey } from '../../i18n';
import { formatDateTime } from '../../lib/format';
import { REQUIREMENT_STATUS, type Label } from '../labels';

/** Pure rules of the report's Jira source. Nothing here fetches or renders. */

export type CriterionStatus = JiraCriterionTrace['status'];

/**
 * A criterion's status is the report's requirement status, plus `not_in_plan`: the issue has
 * the criterion, the run's plan does not. That is a gap of the plan, not a failure.
 */
export const CRITERION_STATUS: Record<CriterionStatus, Label> = {
  ...REQUIREMENT_STATUS,
  not_in_plan: { tone: 'warning', labelKey: 'report.trace.status.not_in_plan' },
};

export const CRITERION_ORDER: readonly CriterionStatus[] = [
  'verified',
  'failed',
  'executed_unverified',
  'planned_not_run',
  'not_covered',
  'not_in_plan',
];

/** Where a criterion comes from. Only `explicit` is the issue's own text. */
export const CRITERION_KIND: Record<JiraCriterionKind, { tone: Tone; labelKey: MessageKey }> = {
  explicit: { tone: 'neutral', labelKey: 'jira.report.kind.explicit' },
  ai_suggested: { tone: 'ai', labelKey: 'jira.report.kind.ai_suggested' },
  assumption: { tone: 'warning', labelKey: 'jira.report.kind.assumption' },
};

/** The criteria in the order the groups are shown; inside a group, the server's order. */
export function orderedCriteria(traceability: readonly JiraCriterionTrace[]): JiraCriterionTrace[] {
  return CRITERION_ORDER.flatMap((status) =>
    traceability.filter((criterion) => criterion.status === status),
  );
}

export const countByStatus = (
  traceability: readonly JiraCriterionTrace[],
  status: CriterionStatus,
) => traceability.filter((criterion) => criterion.status === status).length;

/**
 * Jira's `updated` is Jira's own text and may be anything (a hostile issue sends no ISO date).
 * A real instant is shown in the viewer's format; anything else is shown as the text it is.
 */
export function jiraInstant(value: string): { text: string; iso: string | null } {
  const ms = /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : Number.NaN;
  return Number.isNaN(ms)
    ? { text: value, iso: null }
    : { text: formatDateTime(ms), iso: new Date(ms).toISOString() };
}

/** `http(s)` addresses only become links; anything else stays text. */
export function safeHttpUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

export type RecheckState = 'never' | 'unchanged' | 'changed';

/**
 * Whether the issue was read again after the run, and what that read found. The run's own copy
 * (`snapshot`) never changes; `latest` + `diff` only say what Jira holds now.
 */
export function recheckState(link: Pick<JiraRunLink, 'latest' | 'diff'>): RecheckState {
  if (link.latest === null || link.diff === null) return 'never';
  return link.diff.changed ? 'changed' : 'unchanged';
}

export interface DiffSummary {
  fields: string[];
  added: number;
  removed: number;
}

export function diffSummary(diff: JiraIssueDiff): DiffSummary {
  return {
    fields: diff.fields.map((change) => change.field),
    added: diff.criteria.added.length,
    removed: diff.criteria.removed.length,
  };
}
