import {
  Id,
  JiraIssueKey,
  KnowledgeBankId,
  KnowledgeDocumentId,
  WORKSPACE_LAYOUT_VERSION,
  WorkspaceLayout,
  WorkspacePanelKind,
  type WorkspacePanel,
} from '@studio/contracts';
import { z } from 'zod';
import { MAX_PANELS, normalizeLayout } from './layout';

/*
 * The typed side of the panel catalogue (FAZ 5). A layout definition — a stored preference, a
 * panel list from the server, a focus suggestion — is data from outside: it may only name a
 * registered panel kind, and what the panel shows may only be a reference (an id) of a sort
 * that kind can show. Nothing here carries content, markup or code: a panel reads what its
 * reference names from the server, and a kind this build does not know is drawn as a plain
 * text card (`UnknownPanelCard`), never interpreted.
 */

export type PanelTarget = WorkspacePanel['target'];
export type TargetKey = keyof PanelTarget;

interface TargetRule<K extends TargetKey = TargetKey> {
  /** The references a panel of this kind can show; any other key is refused. */
  allowed: readonly K[];
  /**
   * What an automatically opened panel (a suggestion, a server panel list) must name: at least
   * one of these. A stored layout may leave them out (the panel then follows what is open).
   */
  anyOf: readonly K[];
}

const rule = <K extends TargetKey>(allowed: readonly K[], anyOf: readonly K[]): TargetRule<K> => ({
  allowed,
  anyOf,
});

const RUN_REFS = ['runId', 'caseId', 'stepId', 'conversationId'] as const;
const EVIDENCE_REFS = [...RUN_REFS, 'evidenceId', 'artifactId', 'requestId'] as const;

/** Closed: one rule for every `WorkspacePanelKind`, enforced by `satisfies`. */
export const PANEL_TARGETS = {
  live_browser: rule(RUN_REFS, ['runId']),
  execution_timeline: rule(RUN_REFS, ['runId']),
  test_matrix: rule(RUN_REFS, ['runId']),
  api_inspector: rule(EVIDENCE_REFS, ['runId', 'evidenceId']),
  evidence_viewer: rule(EVIDENCE_REFS, ['runId', 'evidenceId']),
  // `assertionId`: the failed assertion the panel opens on (FAZ 5).
  failure_analysis: rule([...EVIDENCE_REFS, 'assertionId'], ['runId']),
  run_summary: rule(RUN_REFS, ['runId']),
  report_viewer: rule(['runId', 'artifactId', 'conversationId'], ['runId', 'artifactId']),
  // FAZ 7: a read, an issue of a connection (its latest read), the issue a run is linked to, or
  // the conversation's focus issue.
  jira_viewer: rule(
    ['readId', 'issueKey', 'connectionId', 'runId', 'conversationId'],
    ['readId', 'issueKey', 'runId', 'conversationId'],
  ),
  skill_editor: rule(
    ['skillId', 'draftId', 'compositionId', 'conversationId'],
    ['skillId', 'draftId', 'compositionId'],
  ),
  // FAZ 8 (W1): also a task graph (optionally one task in focus), or the graph of a skill
  // composition (#363: the skill generation view names it so).
  workflow_graph: rule(
    ['skillId', 'draftId', 'conversationId', 'graphId', 'graphTaskId', 'compositionId'],
    ['skillId', 'draftId', 'graphId', 'compositionId'],
  ),
  agent_editor: rule(['agentId', 'draftId', 'conversationId'], ['agentId', 'draftId']),
  test_plan: rule(['draftId', 'conversationId'], ['draftId']),
  task_selection: rule(['draftId', 'conversationId'], ['draftId']),
  agent_activity: rule(
    ['runId', 'agentId', 'conversationId'],
    ['runId', 'agentId', 'conversationId'],
  ),
  user_input_request: rule(
    ['questionId', 'conversationId', 'runId', 'caseId', 'stepId'],
    ['questionId'],
  ),
  approval_request: rule(
    ['questionId', 'requestId', 'conversationId', 'runId', 'caseId', 'stepId'],
    ['questionId', 'requestId'],
  ),
  // FAZ 7.4: the conversation's knowledge sources, one agent run's, or one document in focus.
  knowledge_sources: rule(
    ['conversationId', 'runId', 'knowledgeDocumentId', 'knowledgeBank'],
    ['conversationId', 'runId', 'knowledgeDocumentId'],
  ),
  // FAZ 8 (C0): a task graph (optionally one task in focus), or the conversation's latest graph.
  multi_agent: rule(['graphId', 'graphTaskId', 'conversationId'], ['graphId', 'conversationId']),
  // FAZ 8 (C0): one review, or the latest review of a run (optionally one case in focus).
  review_findings: rule(['reviewId', 'runId', 'caseId', 'conversationId'], ['reviewId', 'runId']),
} as const satisfies Record<WorkspacePanelKind, TargetRule>;

/** The target a panel of kind `K` accepts: only that kind's references, each an id. */
export type TargetOf<K extends WorkspacePanelKind> = {
  [P in (typeof PANEL_TARGETS)[K]['allowed'][number]]?: string;
};

/** A panel as code may ask for it: the kind decides which references type-check. */
export type PanelSpec = {
  [K in WorkspacePanelKind]: { kind: K; target: TargetOf<K>; title?: string };
}[WorkspacePanelKind];

function schemaFor(kind: WorkspacePanelKind) {
  const shape: Partial<Record<TargetKey, z.ZodOptional<z.ZodString>>> = {};
  // Every reference is an opaque id, except a Jira issue key and a knowledge document id or bank,
  // which have their own strict forms.
  for (const key of PANEL_TARGETS[kind].allowed)
    shape[key] = (
      key === 'issueKey'
        ? JiraIssueKey
        : key === 'knowledgeDocumentId'
          ? KnowledgeDocumentId
          : key === 'knowledgeBank'
            ? KnowledgeBankId
            : Id
    ).optional();
  return z.strictObject(shape);
}

const kinds = WorkspacePanelKind.options;
const targetSchemas = Object.fromEntries(kinds.map((kind) => [kind, schemaFor(kind)])) as Record<
  WorkspacePanelKind,
  ReturnType<typeof schemaFor>
>;

export const isPanelKind = (value: unknown): value is WorkspacePanelKind =>
  typeof value === 'string' && Object.hasOwn(PANEL_TARGETS, value);

export type TargetProblem = 'unknown_kind' | 'invalid_target' | 'missing_reference';

export type TargetCheck =
  | { ok: true; kind: WorkspacePanelKind; target: PanelTarget }
  | { ok: false; problem: TargetProblem };

/**
 * Checks a kind and a target that came from outside. `strict` is for panels nobody typed (a
 * suggestion, a server panel list): the target must also name what the panel is to show.
 */
export function checkPanelTarget(
  kind: unknown,
  target: unknown,
  options: { strict?: boolean } = {},
): TargetCheck {
  if (!isPanelKind(kind)) return { ok: false, problem: 'unknown_kind' };
  const parsed = targetSchemas[kind].safeParse(target ?? {});
  if (!parsed.success) return { ok: false, problem: 'invalid_target' };
  const clean: PanelTarget = {};
  for (const [key, value] of Object.entries(parsed.data)) {
    if (typeof value === 'string') clean[key as TargetKey] = value;
  }
  if (options.strict === true) {
    const required: readonly TargetKey[] = PANEL_TARGETS[kind].anyOf;
    if (!required.some((key) => clean[key] !== undefined)) {
      return { ok: false, problem: 'missing_reference' };
    }
  }
  return { ok: true, kind, target: clean };
}

/** Why a panel of a definition was not opened. Ids and kind names only, shown as text. */
export interface LayoutIssue {
  /** Stable within one definition, usable as a key. */
  id: string;
  type: 'invalid_target' | 'invalid_panel' | 'limit';
  /** The kind as written in the definition (clipped); empty when it had none. */
  kind: string;
}

/** A panel whose kind this build does not have. Kept so that its tab can say so. */
export interface UnknownPanel {
  id: string;
  /** The raw kind name, clipped. Only ever rendered as text. */
  kind: string;
  title?: string;
}

export const UNKNOWN_KIND_MAX = 64;
export const UNKNOWN_PANELS_MAX = 6;
const TITLE_MAX = 120;

export interface LayoutDefinition {
  layout: WorkspaceLayout;
  unknownPanels: UnknownPanel[];
  issues: LayoutIssue[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const PanelId = z.string().min(1).max(64);
const clip = (value: unknown, max: number) =>
  typeof value === 'string' ? value.slice(0, max) : '';

/**
 * Reads a layout definition panel by panel. A panel of a registered kind with a valid target
 * is kept; one with a target that kind cannot show is left out and reported; one of a kind
 * this build does not know becomes an `UnknownPanel`. Undefined when the frame itself (version,
 * mode, sizes) is not a layout: the caller falls back to the default.
 */
export function parseLayoutDefinition(raw: unknown): LayoutDefinition | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.panels)) return undefined;
  if (raw.version !== WORKSPACE_LAYOUT_VERSION) return undefined;
  const panels: unknown[] = [];
  const unknownPanels: UnknownPanel[] = [];
  const issues: LayoutIssue[] = [];
  const ids = new Set<string>();
  const report = (type: LayoutIssue['type'], kind: unknown) =>
    issues.push({ id: `${type}-${issues.length}`, type, kind: clip(kind, UNKNOWN_KIND_MAX) });

  for (const entry of raw.panels as unknown[]) {
    if (!isRecord(entry)) {
      report('invalid_panel', '');
      continue;
    }
    const id = PanelId.safeParse(entry.id);
    if (!id.success || typeof entry.kind !== 'string' || entry.kind === '') {
      report('invalid_panel', entry.kind);
      continue;
    }
    if (ids.has(id.data)) continue;
    const title = clip(entry.title, TITLE_MAX);
    if (!isPanelKind(entry.kind)) {
      ids.add(id.data);
      if (unknownPanels.length < UNKNOWN_PANELS_MAX) {
        unknownPanels.push({
          id: id.data,
          kind: entry.kind.slice(0, UNKNOWN_KIND_MAX),
          ...(title === '' ? {} : { title }),
        });
      }
      continue;
    }
    const checked = checkPanelTarget(entry.kind, entry.target);
    if (!checked.ok) {
      report('invalid_target', entry.kind);
      continue;
    }
    if (panels.length >= MAX_PANELS) {
      report('limit', entry.kind);
      continue;
    }
    ids.add(id.data);
    panels.push({
      id: id.data,
      kind: checked.kind,
      pinned: entry.pinned === true,
      target: checked.target,
      ...(title === '' ? {} : { title }),
    });
  }

  const known = new Set(panels.map((panel) => (panel as WorkspacePanel).id));
  const first = (panels[0] as WorkspacePanel | undefined)?.id ?? null;
  const parsed = WorkspaceLayout.safeParse({
    ...raw,
    panels,
    activePanelId:
      typeof raw.activePanelId === 'string' && known.has(raw.activePanelId)
        ? raw.activePanelId
        : first,
    fullscreenPanelId:
      typeof raw.fullscreenPanelId === 'string' && known.has(raw.fullscreenPanelId)
        ? raw.fullscreenPanelId
        : null,
  });
  if (!parsed.success) return undefined;
  return { layout: normalizeLayout(parsed.data), unknownPanels, issues };
}
