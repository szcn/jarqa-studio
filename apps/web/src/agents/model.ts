import {
  AGENT_DEFAULT_LIMITS,
  AgentDefinition,
  DefinitionName,
  type AgentRun,
  type AgentRunStatus,
  type AgentStatus,
  type ToolCallRecord,
} from '@studio/contracts';
import { ApiClientError } from '../api/client';
import { conflictKind, type ConflictKind } from '../api/conflict';
import type { Tone } from '../ds';
import { t, type MessageKey } from '../i18n';

/**
 * Pure helpers of the agent pages: nothing here renders or fetches. The interface edits a
 * structured `AgentDefinition`; the `AGENT.md` text is always the server's (`preview`).
 */

export type DefinitionField = keyof AgentDefinition;

/** Fields the server derives or that have their own action; the form never edits them. */
const FIELDS = Object.keys(AgentDefinition.shape) as DefinitionField[];

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The fields in which two definitions differ, in schema order. */
export function changedFields(a: AgentDefinition, b: AgentDefinition): DefinitionField[] {
  return FIELDS.filter((field) => !same(a[field], b[field]));
}

export const sameDefinition = (a: AgentDefinition, b: AgentDefinition) =>
  changedFields(a, b).length === 0;

/**
 * Carries unsaved edits over to a newer saved definition: a field the user changed keeps the
 * user's value, every other field takes the new saved value. Used after the page's own side
 * writes (status, skill assignment) and when the user asks to keep edits over a newer revision.
 */
export function rebaseDefinition(
  draft: AgentDefinition,
  oldBase: AgentDefinition,
  newBase: AgentDefinition,
): AgentDefinition {
  const next: Record<string, unknown> = { ...newBase };
  for (const field of changedFields(draft, oldBase)) next[field] = draft[field];
  return next as AgentDefinition;
}

/** The smallest definition the server accepts; everything else is filled in the editor. */
export function blankDefinition(input: {
  id: string;
  name: string;
  role: string;
  description: string;
  instructions: string;
}): AgentDefinition {
  return {
    id: input.id,
    name: input.name.trim(),
    description: input.description.trim(),
    role: input.role.trim(),
    expertise: [],
    instructions: input.instructions.trim(),
    capabilities: [],
    supportedTasks: ['general'],
    allowedTools: [],
    skills: [],
    provider: null,
    model: null,
    inputs: [],
    outputFormat: [],
    qualityCriteria: [],
    evidenceRequirements: [],
    limits: { ...AGENT_DEFAULT_LIMITS },
    version: '1.0.0',
    status: 'enabled',
  };
}

/** One list item per non-empty line. */
export const parseLines = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

/** Adds or removes `value`, keeping the order of what is already there. */
export function toggleIn<T>(list: readonly T[], value: T, on: boolean): T[] {
  const without = list.filter((item) => item !== value);
  return on ? [...without, value] : without;
}

const TURKISH: Record<string, string> = {
  ç: 'c',
  ğ: 'g',
  ı: 'i',
  ö: 'o',
  ş: 's',
  ü: 'u',
};

/** A `DefinitionName` suggested from a display name: "Ödeme Uzmanı" → "odeme-uzmani". */
export function suggestId(name: string): string {
  return name
    .toLocaleLowerCase('tr-TR')
    .replace(/[çğıöşü]/g, (letter) => TURKISH[letter] ?? letter)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/, '');
}

export const isValidId = (id: string) => DefinitionName.safeParse(id).success;

/** Client-side schema problems of a draft, by top-level field (first problem of each). */
export function fieldProblems(draft: AgentDefinition): Partial<Record<DefinitionField, string>> {
  const result = AgentDefinition.safeParse(draft);
  if (result.success) return {};
  const problems: Partial<Record<DefinitionField, string>> = {};
  for (const issue of result.error.issues) {
    const field = String(issue.path[0]) as DefinitionField;
    problems[field] ??= issue.message;
  }
  return problems;
}

/* ---------------- status and runs ---------------- */

export const STATUS_TONE: Record<AgentStatus, Tone> = {
  enabled: 'success',
  disabled: 'neutral',
  archived: 'warning',
};

export const RUN_TONE: Record<AgentRunStatus, Tone> = {
  running: 'running',
  completed: 'success',
  failed: 'failure',
  cancelled: 'neutral',
  interrupted: 'warning',
};

export const TOOL_CALL_TONE: Record<ToolCallRecord['status'], Tone> = {
  running: 'running',
  completed: 'success',
  failed: 'failure',
  denied: 'warning',
};

/** The most recently started run, or null. */
export function latestRun(runs: readonly AgentRun[]): AgentRun | null {
  let latest: AgentRun | null = null;
  for (const run of runs) if (latest === null || run.startedAt > latest.startedAt) latest = run;
  return latest;
}

export const runDurationMs = (run: AgentRun): number | null =>
  run.finishedAt === null ? null : Date.parse(run.finishedAt) - Date.parse(run.startedAt);

export const deniedCalls = (run: AgentRun) =>
  run.toolCalls.filter((call) => call.status === 'denied');

/* ---------------- errors ---------------- */

const CONFLICT_KEY: Record<ConflictKind | 'other', MessageKey> = {
  stale_revision: 'agents.errors.staleRevision',
  name_conflict: 'agents.errors.nameConflict',
  version_conflict: 'agents.errors.versionConflict',
  builtin_read_only: 'agents.errors.builtinReadOnly',
  run_limit: 'agents.errors.runLimit',
  agent_unusable: 'agents.errors.agentUnusable',
  // A draft write's reason (FAZ 8); an agent definition write never answers it.
  stale_iteration: 'agents.errors.conflict',
  graph_started: 'agents.errors.conflict',
  review_round_limit: 'agents.errors.conflict',
  other: 'agents.errors.conflict',
};

export interface WriteFailure {
  /** The conflict reason, or null when the failure is not a conflict. */
  conflict: ConflictKind | 'other' | null;
  /** One sentence for the user. */
  message: string;
  /** What the server said, line by line (validation details, request id). */
  detail: string | null;
}

/** Turns a failed write into text a user can act on. Conflicts are named by their reason. */
export function describeFailure(error: unknown): WriteFailure {
  const conflict = conflictKind(error);
  if (!(error instanceof ApiClientError)) {
    return {
      conflict,
      message: t('agents.errors.unexpected'),
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  const requestId = error.requestId ? t('common.failure.request', { id: error.requestId }) : null;
  const details = (error.details ?? [])
    .filter((entry) => entry.path !== 'kind')
    .map((entry) => `${entry.path}: ${entry.message}`);
  const detail = (extra: (string | null)[]) => {
    const lines = [...extra, ...details, requestId].filter((line) => line !== null);
    return lines.length === 0 ? null : lines.join('\n');
  };
  if (conflict !== null)
    return { conflict, message: t(CONFLICT_KEY[conflict]), detail: detail([]) };
  if (error.isUnreachable)
    return { conflict, message: t('agents.errors.unreachable'), detail: detail([]) };
  if (error.kind === 'api' && error.code === 'validation_failed')
    return {
      conflict,
      message: t('agents.errors.invalid'),
      // The details name the problems; the server's summary line is only needed without them.
      detail: detail(details.length > 0 ? [] : [error.message]),
    };
  if (error.kind === 'api' && error.code === 'not_found')
    return { conflict, message: t('agents.errors.notFound'), detail: detail([]) };
  // K-429: the role's refusal is the message itself, not "unexpected".
  if (error.isRoleForbidden) return { conflict, message: error.message, detail: detail([]) };
  if (error.isProviderUnavailable)
    return {
      conflict,
      message: t('agents.errors.providerUnavailable'),
      detail: detail([error.message]),
    };
  // B71-08: Studio answered with an error of its own; that is neither "no answer" nor a refusal.
  if ((error.status ?? 0) >= 500)
    return {
      conflict,
      message: t('common.failure.server', { status: error.status ?? 500 }),
      detail: detail([error.message]),
    };
  return { conflict, message: t('agents.errors.unexpected'), detail: detail([error.message]) };
}
