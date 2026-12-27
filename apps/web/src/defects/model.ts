import {
  JiraIssueKey,
  JiraProjectKey,
  type JiraConnection,
  type JiraDefectDraft,
  type JiraWriteApproval,
  type JiraWriteApprovalStatus,
  type JiraWriteOperation,
  type JiraWritePreview,
  type UpdateJiraDefectDraftRequest,
} from '@studio/contracts';
import type { JiraWriteTargetInput } from '../api/jira';
import type { Tone } from '../ds';
import type { MessageKey } from '../i18n';

/**
 * Pure rules of the local defect draft and its guarded write (FAZ 7, `docs/JIRA.md` §6).
 * Nothing here fetches or renders. The server decides every state; these helpers only read
 * what it answered and prepare what the user typed.
 */

/* ------------------------------------------------------------------ draft */

/**
 * The draft a failed test shows: its open or published one when there is one, else the most
 * recent cancelled one (so the screen can say "cancelled" and offer a new draft).
 */
export function draftForCase(
  drafts: readonly JiraDefectDraft[],
  caseId: string,
): JiraDefectDraft | null {
  const own = drafts
    .filter((draft) => draft.caseId === caseId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return own.find((draft) => draft.status !== 'cancelled') ?? own[0] ?? null;
}

/** What the user edits. Steps are one per line. */
export interface DraftForm {
  title: string;
  environment: string;
  preconditions: string;
  steps: string;
  expected: string;
  actual: string;
  reproduction: string;
}

export const stepsToText = (steps: readonly string[]) => steps.join('\n');

export const textToSteps = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

export function formOf(draft: JiraDefectDraft): DraftForm {
  return {
    title: draft.title,
    environment: draft.environment,
    preconditions: draft.preconditions,
    steps: stepsToText(draft.steps),
    expected: draft.expected,
    actual: draft.actual,
    reproduction: draft.reproduction,
  };
}

/** The contract's own limits, so the form refuses what the server would. */
export const DRAFT_LIMITS = {
  title: 255,
  environment: 500,
  preconditions: 2000,
  step: 500,
  steps: 50,
  expected: 2000,
  actual: 2000,
  reproduction: 1000,
} as const;

export type DraftFormProblem = 'title_empty' | 'too_many_steps' | 'step_too_long';

export function draftFormProblem(form: DraftForm): DraftFormProblem | null {
  if (form.title.trim() === '') return 'title_empty';
  const steps = textToSteps(form.steps);
  if (steps.length > DRAFT_LIMITS.steps) return 'too_many_steps';
  if (steps.some((step) => step.length > DRAFT_LIMITS.step)) return 'step_too_long';
  return null;
}

/** Only the fields that differ from the draft; null when nothing changed. */
export function draftPatch(
  draft: JiraDefectDraft,
  form: DraftForm,
): UpdateJiraDefectDraftRequest | null {
  const patch: UpdateJiraDefectDraftRequest = {};
  if (form.title.trim() !== draft.title) patch.title = form.title.trim();
  if (form.environment !== draft.environment) patch.environment = form.environment;
  if (form.preconditions !== draft.preconditions) patch.preconditions = form.preconditions;
  const steps = textToSteps(form.steps);
  if (steps.join('\n') !== draft.steps.join('\n')) patch.steps = steps;
  if (form.expected !== draft.expected) patch.expected = form.expected;
  if (form.actual !== draft.actual) patch.actual = form.actual;
  if (form.reproduction !== draft.reproduction) patch.reproduction = form.reproduction;
  return Object.keys(patch).length === 0 ? null : patch;
}

/* --------------------------------------------------------------- approvals */

export const APPROVAL_STATUS: Record<
  JiraWriteApprovalStatus,
  { tone: Tone; labelKey: MessageKey; noteKey: MessageKey }
> = {
  approved: {
    tone: 'brand',
    labelKey: 'jira.defect.approval.status.approved',
    noteKey: 'jira.defect.approval.note.approved',
  },
  executing: {
    tone: 'running',
    labelKey: 'jira.defect.approval.status.executing',
    noteKey: 'jira.defect.approval.note.executing',
  },
  // Never a success and never a failure: nobody knows whether Jira was written to.
  ambiguous: {
    tone: 'warning',
    labelKey: 'jira.defect.approval.status.ambiguous',
    noteKey: 'jira.defect.approval.note.ambiguous',
  },
  consumed: {
    tone: 'success',
    labelKey: 'jira.defect.approval.status.consumed',
    noteKey: 'jira.defect.approval.note.consumed',
  },
  invalidated: {
    tone: 'neutral',
    labelKey: 'jira.defect.approval.status.invalidated',
    noteKey: 'jira.defect.approval.note.invalidated',
  },
  failed: {
    tone: 'failure',
    labelKey: 'jira.defect.approval.status.failed',
    noteKey: 'jira.defect.approval.note.failed',
  },
};

const newestFirst = (approvals: readonly JiraWriteApproval[]) =>
  [...approvals].sort((a, b) => b.createdAt.localeCompare(a.createdAt));

/** Newest first, as the screen lists them. */
export const orderedApprovals = newestFirst;

/**
 * The write whose outcome is not known yet (`executing` or `ambiguous`). While there is one the
 * server refuses a new approval, another execute and an edit of the draft (`unsettled`).
 */
export function pendingWrite(approvals: readonly JiraWriteApproval[]): JiraWriteApproval | null {
  return (
    newestFirst(approvals).find(
      (approval) => approval.status === 'ambiguous' || approval.status === 'executing',
    ) ?? null
  );
}

/** The one approval that can still be executed (`approved`, or `ambiguous` to settle it). */
export function liveApproval(approvals: readonly JiraWriteApproval[]): JiraWriteApproval | null {
  return (
    pendingWrite(approvals) ??
    newestFirst(approvals).find((approval) => approval.status === 'approved') ??
    null
  );
}

/* ------------------------------------------------------------------ target */

export interface TargetForm {
  connectionId: string | null;
  operation: JiraWriteOperation;
  issueKey: string;
  projectKey: string;
  issueType: string;
}

/** Starts from what the draft suggests: its run's linked issue, as a comment. */
export function initialTarget(
  draft: Pick<JiraDefectDraft, 'connectionId' | 'issueKey'>,
  connections: readonly Pick<JiraConnection, 'id'>[],
): TargetForm {
  const known = connections.some((connection) => connection.id === draft.connectionId);
  return {
    connectionId: known ? draft.connectionId : (connections[0]?.id ?? null),
    operation: 'comment',
    issueKey: draft.issueKey ?? '',
    projectKey: draft.issueKey?.split('-')[0] ?? '',
    issueType: 'Bug',
  };
}

export type TargetProblem = 'no_connection' | 'issue_key' | 'project_key' | 'issue_type';

/** The exact target the form names, or what keeps it from being one. */
export function targetOf(
  form: TargetForm,
): { target: JiraWriteTargetInput; problem: null } | { target: null; problem: TargetProblem } {
  if (form.connectionId === null) return { target: null, problem: 'no_connection' };
  if (form.operation === 'comment') {
    const issueKey = JiraIssueKey.safeParse(form.issueKey.trim().toUpperCase());
    if (!issueKey.success) return { target: null, problem: 'issue_key' };
    return {
      target: { connectionId: form.connectionId, operation: 'comment', issueKey: issueKey.data },
      problem: null,
    };
  }
  const projectKey = JiraProjectKey.safeParse(form.projectKey.trim().toUpperCase());
  if (!projectKey.success) return { target: null, problem: 'project_key' };
  const issueType = form.issueType.trim();
  if (issueType === '' || issueType.length > 60) return { target: null, problem: 'issue_type' };
  return {
    target: {
      connectionId: form.connectionId,
      operation: 'create_issue',
      projectKey: projectKey.data,
      issueType,
    },
    problem: null,
  };
}

/** One identity per target, to tell "the preview shows another target than the form". */
export const targetKey = (target: {
  connectionId: string;
  operation: JiraWriteOperation;
  issueKey?: string | null;
  projectKey?: string | null;
  issueType?: string | null;
}) =>
  [
    target.connectionId,
    target.operation,
    target.issueKey ?? '',
    target.projectKey ?? '',
    target.issueType ?? '',
  ].join('|');

/**
 * A preview is what the user approves, so it must be of the draft as it is NOW and of the
 * target the form names NOW. Anything else is stale: no approval is offered for it.
 */
export function isPreviewCurrent(
  shown: { preview: JiraWritePreview; draftHash: string } | null,
  draft: Pick<JiraDefectDraft, 'contentHash'>,
  form: TargetForm,
): boolean {
  if (shown === null || shown.draftHash !== draft.contentHash) return false;
  const named = targetOf(form);
  return named.target !== null && targetKey(named.target) === targetKey(shown.preview.target);
}

/* ---------------------------------------------------------------- content */

/**
 * The text a write would put into Jira, read out of the exact request body: plain strings as
 * they are, Atlassian Document Format flattened to its text (one line per block). Shown as
 * plain text, never rendered. `null` when the body is not JSON (it is then shown as it is).
 */
export function writtenText(body: string): { label: string; text: string }[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const root = parsed as Record<string, unknown>;
  const fields =
    typeof root.fields === 'object' && root.fields !== null
      ? (root.fields as Record<string, unknown>)
      : null;
  const parts: { label: string; text: string }[] = [];
  const add = (label: string, value: unknown) => {
    if (value === undefined || value === null) return;
    const text = typeof value === 'string' ? value : flattenAdf(value);
    if (text !== '') parts.push({ label, text });
  };
  add('body', root.body);
  if (fields !== null) for (const [key, value] of Object.entries(fields)) add(key, describe(value));
  return parts.length === 0 ? null : parts;
}

/** A field value that is neither text nor a document (project, issue type, labels) as text. */
function describe(value: unknown): unknown {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((item) => typeof item === 'string'))
    return value.join(', ');
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    if (record.type === 'doc') return value;
    const named = record.key ?? record.name ?? record.id;
    if (typeof named === 'string') return named;
  }
  return value;
}

const BLOCKS = new Set(['paragraph', 'heading', 'listItem', 'codeBlock', 'blockquote']);

function flattenAdf(node: unknown): string {
  const lines: string[] = [];
  let line = '';
  const flush = () => {
    if (line !== '') lines.push(line);
    line = '';
  };
  const walk = (value: unknown) => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (typeof value !== 'object' || value === null) return;
    const record = value as Record<string, unknown>;
    if (typeof record.text === 'string') line += record.text;
    if (record.type === 'hardBreak') flush();
    walk(record.content);
    if (typeof record.type === 'string' && BLOCKS.has(record.type)) flush();
  };
  walk(node);
  flush();
  return lines.join('\n');
}

/* ------------------------------------------------------------ the issue */

/**
 * The address of the draft's issue, as a link only when it is on the registered site of the
 * draft's connection (`baseUrl`, context path included) and is plain http(s). The address is the
 * one Studio read (`JiraIssue.url`); null otherwise: the issue is then named, not linked.
 */
export function issueHref(url: string | null, baseUrl: string | null): string | null {
  if (url === null || baseUrl === null) return null;
  try {
    const address = new URL(url);
    const site = new URL(baseUrl);
    if (address.protocol !== 'https:' && address.protocol !== 'http:') return null;
    if (address.username !== '' || address.password !== '') return null;
    const root = site.pathname.replace(/\/+$/, '');
    if (address.origin !== site.origin || !address.pathname.startsWith(`${root}/`)) return null;
    return address.href;
  } catch {
    return null;
  }
}
