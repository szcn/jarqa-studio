import type {
  ConversationJiraContext,
  JiraCriterion,
  JiraCriterionKind,
  JiraCriterionTrace,
  JiraIssue,
  JiraIssueAnalysis,
  JiraIssueRead,
  JiraOpenQuestion,
  JiraRiskAssessment,
  JiraRiskLevel,
  JiraRunLink,
  WorkspacePanel,
} from '@studio/contracts';
import type { JiraErrorCode } from '@studio/contracts';
import type { Tone } from '../../../ds';
import type { MessageKey } from '../../../i18n';
import { unescapeJiraMarkdown } from '../../../jira/markdown';

/*
 * What the Jira panel decides without the server: which of its references it follows, how the
 * criteria are grouped, when a newer read counts as "the issue changed", and what a coverage
 * figure may be computed from. Everything here is pure; the panel only draws the answers.
 */

type Target = WorkspacePanel['target'];

/** The one thing a panel follows; the most specific reference of its target wins. */
export type JiraPanelSource =
  | { via: 'read'; readId: string }
  | { via: 'issue'; connectionId: string; issueKey: string }
  | { via: 'run'; runId: string }
  | { via: 'conversation'; conversationId: string }
  | { via: 'none' };

export function panelSource(target: Target): JiraPanelSource {
  if (target.readId !== undefined) return { via: 'read', readId: target.readId };
  if (target.connectionId !== undefined && target.issueKey !== undefined)
    return { via: 'issue', connectionId: target.connectionId, issueKey: target.issueKey };
  if (target.runId !== undefined) return { via: 'run', runId: target.runId };
  if (target.conversationId !== undefined)
    return { via: 'conversation', conversationId: target.conversationId };
  return { via: 'none' };
}

/** Stable text of a source: the panel forgets its picks when this changes. */
export const sourceKey = (source: JiraPanelSource): string => JSON.stringify(source);

/* ---- Criteria ---- */

export const CRITERION_KINDS: readonly JiraCriterionKind[] = [
  'explicit',
  'ai_suggested',
  'assumption',
];

export type CriteriaGroups = Record<JiraCriterionKind, JiraCriterion[]>;

/**
 * The three groups, never mixed: what the issue itself says, what the agent suggested, and
 * what was only assumed. A criterion keeps the kind the server gave it; one that appears in
 * several lists (the read, the conversation's proposals, a run's frozen copy) is shown once.
 */
export function groupCriteria(...lists: readonly (readonly JiraCriterion[])[]): CriteriaGroups {
  const groups: CriteriaGroups = { explicit: [], ai_suggested: [], assumption: [] };
  const seen = new Set<string>();
  for (const list of lists) {
    for (const criterion of list) {
      if (seen.has(criterion.id)) continue;
      seen.add(criterion.id);
      groups[criterion.kind].push(criterion);
    }
  }
  for (const kind of CRITERION_KINDS) groups[kind].sort((a, b) => a.order - b.order);
  return groups;
}

export const criteriaCount = (groups: CriteriaGroups): number =>
  groups.explicit.length + groups.ai_suggested.length + groups.assumption.length;

/** How each kind is named and toned. Purple is the agent's only; an assumption is a warning. */
export const CRITERION_KIND: Record<
  JiraCriterionKind,
  { tone: Tone; labelKey: MessageKey; titleKey: MessageKey; noteKey: MessageKey }
> = {
  explicit: {
    tone: 'neutral',
    labelKey: 'jira.panel.criteria.kind.explicit',
    titleKey: 'jira.panel.criteria.explicitTitle',
    noteKey: 'jira.panel.criteria.explicitNote',
  },
  ai_suggested: {
    tone: 'ai',
    labelKey: 'jira.panel.criteria.kind.ai_suggested',
    titleKey: 'jira.panel.criteria.aiTitle',
    noteKey: 'jira.panel.criteria.aiNote',
  },
  assumption: {
    tone: 'warning',
    labelKey: 'jira.panel.criteria.kind.assumption',
    titleKey: 'jira.panel.criteria.assumptionTitle',
    noteKey: 'jira.panel.criteria.assumptionNote',
  },
};

/* ---- Questions ---- */

/** Open questions of several sources, each once (by id), in the order given. */
export function mergeQuestions(
  ...lists: readonly (readonly JiraOpenQuestion[])[]
): JiraOpenQuestion[] {
  const seen = new Set<string>();
  const merged: JiraOpenQuestion[] = [];
  for (const list of lists) {
    for (const question of list) {
      if (seen.has(question.id)) continue;
      seen.add(question.id);
      merged.push(question);
    }
  }
  return merged;
}

/** The conversation's context, only when it is about the issue the panel shows. */
export function contextFor(
  context: ConversationJiraContext | undefined,
  read: Pick<JiraIssueRead, 'connectionId' | 'issueKey'>,
): ConversationJiraContext | null {
  if (context === undefined || context.focus === null) return null;
  return context.focus.connectionId === read.connectionId &&
    context.focus.issueKey === read.issueKey
    ? context
    : null;
}

/** Runs of the conversation linked to this issue, newest link first. */
export function linkedRuns(
  context: ConversationJiraContext | null,
  issueKey: string,
): ConversationJiraContext['runs'] {
  if (context === null) return [];
  return context.runs
    .filter((run) => run.issueKey === issueKey)
    .sort((a, b) => (a.linkedAt < b.linkedAt ? 1 : a.linkedAt > b.linkedAt ? -1 : 0));
}

/* ---- "The issue changed" ---- */

type ReadStamp = Pick<JiraIssueRead, 'id' | 'readAt' | 'contentHash'>;

/**
 * The newest stored read, when it is later than the one shown AND its content differs. A newer
 * read with the same content is not a change: nothing is announced.
 */
export function newerChangedRead<T extends ReadStamp>(
  shown: ReadStamp,
  history: readonly T[],
): T | null {
  let newest: T | null = null;
  for (const item of history) if (newest === null || item.readAt > newest.readAt) newest = item;
  if (newest === null || newest.id === shown.id) return null;
  if (newest.readAt <= shown.readAt) return null;
  return newest.contentHash === shown.contentHash ? null : newest;
}

/* ---- Coverage ---- */

export interface TraceCoverage {
  total: number;
  verified: number;
  /** Whole percent of verified criteria; null when there is nothing to divide by. */
  percent: number | null;
}

/**
 * Verified criteria over all criteria of the run's link. An issue without criteria has no
 * percentage at all (not 0 %, not 100 %): there is nothing that was or was not covered.
 */
export function traceCoverage(trace: readonly JiraCriterionTrace[]): TraceCoverage {
  const total = trace.length;
  const verified = trace.filter((item) => item.status === 'verified').length;
  return { total, verified, percent: total === 0 ? null : Math.round((verified / total) * 100) };
}

export const traceById = (link: JiraRunLink | null | undefined): Map<string, JiraCriterionTrace> =>
  new Map((link?.traceability ?? []).map((item) => [item.criterionId, item]));

/* ---- Values from Jira ---- */

const ISO_DATE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * A date Jira sent, as a time, or null when it is not one. Jira's own `+0300` offset is
 * accepted; anything else (free text, markup, an address) is never handed to the date parser
 * and never shown as if it were a date.
 */
export function jiraDate(value: string | null | undefined): Date | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!ISO_DATE.test(trimmed)) return null;
  const date = new Date(trimmed.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isNaN(date.getTime()) ? null : date;
}

/** The site of an issue address (`https://ornek.atlassian.net`), or null when it is not http(s). */
export function siteOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username !== '' || parsed.password !== '') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/* ---- Failures ---- */

/** One sentence per Jira failure; a failure without a Jira code falls back to the general one. */
export const JIRA_ERROR_TEXT: Record<JiraErrorCode, MessageKey> = {
  jira_not_configured: 'jira.panel.errors.jira_not_configured',
  jira_site_not_allowed: 'jira.panel.errors.jira_site_not_allowed',
  jira_site_ambiguous: 'jira.panel.errors.jira_site_ambiguous',
  jira_issue_not_found: 'jira.panel.errors.jira_issue_not_found',
  jira_forbidden: 'jira.panel.errors.jira_forbidden',
  jira_auth_invalid: 'jira.panel.errors.jira_auth_invalid',
  jira_rate_limited: 'jira.panel.errors.jira_rate_limited',
  jira_unavailable: 'jira.panel.errors.jira_unavailable',
  jira_bad_response: 'jira.panel.errors.jira_bad_response',
  jira_write_refused: 'jira.panel.errors.jira_write_refused',
  jira_scope_missing: 'jira.panel.errors.jira_scope_missing',
  jira_cloud_id_unresolved: 'jira.panel.errors.jira_cloud_id_unresolved',
  jira_issue_not_read: 'jira.panel.errors.jira_issue_not_read',
};

/* ---- Description, scope and risk (FAZ 7 wave 2) ---- */

/**
 * The description the panel and the chat card show: the server's cleaned Markdown when the read
 * has one (headings, lists and line breaks survive as the characters they are), else the older
 * plain text. Either way it is drawn as a text node, never laid out as Markdown: the Markdown's
 * backslash escapes are undone first (`jira/markdown`), so `\[maskeli:telefon\]` reads
 * `[maskeli:telefon]` and `\<script\>` reads `<script>`, as text.
 */
export function descriptionText(
  issue: Pick<JiraIssue, 'description' | 'descriptionMarkdown'>,
): string {
  return issue.descriptionMarkdown.trim() === ''
    ? issue.description
    : unescapeJiraMarkdown(issue.descriptionMarkdown);
}

/**
 * The rule-based analysis the server computed, for the read on screen. It exists only for the
 * focus read of a conversation; for any other read the panel says so instead of showing the
 * figures of a different version of the issue.
 */
export type AnalysisState =
  { state: 'ready'; analysis: JiraIssueAnalysis } | { state: 'other_read' } | { state: 'none' };

export function analysisFor(
  context: ConversationJiraContext | null,
  read: Pick<JiraIssueRead, 'id'>,
): AnalysisState {
  const analysis = context?.analysis ?? null;
  if (analysis === null) return { state: 'none' };
  return analysis.readId === read.id ? { state: 'ready', analysis } : { state: 'other_read' };
}

/** The number the level comes from: the sum of the factor weights, capped at 100 (server rule). */
export function riskScore(risk: Pick<JiraRiskAssessment, 'factors'>): number {
  return Math.min(
    100,
    risk.factors.reduce((sum, factor) => sum + factor.weight, 0),
  );
}

export const RISK_TONE: Record<JiraRiskLevel, Tone> = {
  low: 'neutral',
  medium: 'warning',
  high: 'failure',
};
