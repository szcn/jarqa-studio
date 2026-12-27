/*
 * SABİT İMZALAR — sohbet hattı (C) yalnız bunları çağırır; değiştirmeden önce C'ye haber ver.
 *
 *   openDraftPanel(draft: DraftRef, options?: OpenPanelOptions): string | null
 *     draft = { id, kind, title?, conversationId? }  (bir `WorkspaceDraft` doğrudan verilebilir;
 *     `workspace.draft.updated` yükünden `{ id: payload.draftId, kind: payload.kind }` yeter)
 *     skill → skill_editor, agent → agent_editor, plan → test_plan, selection → task_selection
 *
 *   openRunPanel(runId: string, options?: OpenPanelOptions): string | null
 *     agent_activity paneli, `target.runId` ile (o çalıştırmanın araç çağrıları ve sonucu)
 *
 *   openQuestionPanel(questionId: string, options?: OpenPanelOptions): string | null
 *     user_input_request paneli, `target.questionId` ile
 *
 *   OpenPanelOptions = { title?: string; store?: WorkspaceStoreApi; reveal?: boolean }
 *     title: sekme başlığı (verilmezse taslağın başlığı ya da panel türünün adı)
 *     store: varsayılan ürün çalışma alanı (`useWorkspace`)
 *     reveal: false ise dar ekranda çalışma alanı katmanı kendiliğinden açılmaz (otomatik açılış)
 *
 * Üçü de eşgüçlüdür: aynı hedefi gösteren panel zaten açıksa yenisini açmaz, onu öne getirir
 * ve çalışma alanını açar. Dönen değer panel kimliğidir; panel sınırı (12) doluysa null döner
 * ve hiçbir şey değişmez (çağıran `t('drafts.panelLimit')` ile söyleyebilir).
 */
import type {
  AgentQuestion,
  AgentRun,
  DraftKind,
  WorkspaceDraft,
  WorkspaceLayout,
  WorkspacePanel,
  WorkspacePanelKind,
} from '@studio/contracts';
import type { QueryClient } from '@tanstack/react-query';
import {
  definitionKeys,
  useConversationWorkspace,
  useWorkspaceDraft,
} from '../api/definitionQueries';
import { queryClient } from '../api/queries';
import { useChat } from '../chat/store';
import { revealPanel, useWorkspace, type WorkspaceStoreApi } from './store';

/** What is needed to open a draft's panel; a whole `WorkspaceDraft` fits. */
export interface DraftRef {
  id: string;
  kind: DraftKind;
  title?: string;
  conversationId?: string;
}

export interface OpenPanelOptions {
  title?: string;
  store?: WorkspaceStoreApi;
  /**
   * false: the panel opens without being asked for (a draft just arrived). On a narrow screen
   * it then waits in the workspace layer instead of covering the conversation.
   */
  reveal?: boolean;
}

/** The panel kind that shows each kind of draft. */
export const DRAFT_PANEL_KIND = {
  skill: 'skill_editor',
  agent: 'agent_editor',
  plan: 'test_plan',
  selection: 'task_selection',
} as const satisfies Record<DraftKind, WorkspacePanelKind>;

type TargetKey = 'draftId' | 'runId' | 'questionId';

/* ---- Open panel ↔ what it shows ---- */

function findPanel(
  layout: WorkspaceLayout,
  kind: WorkspacePanelKind,
  key: TargetKey,
  id: string,
): WorkspacePanel | undefined {
  return layout.panels.find((panel) => panel.kind === kind && panel.target[key] === id);
}

/** The open panel that shows this draft, if any. */
export function draftPanel(layout: WorkspaceLayout, draftId: string): WorkspacePanel | undefined {
  return layout.panels.find((panel) => panel.target.draftId === draftId);
}

/** Draft ids that have an open panel, with the panel's id. */
export function openDraftPanels(layout: WorkspaceLayout): Record<string, string> {
  const open: Record<string, string> = {};
  for (const panel of layout.panels) {
    if (panel.target.draftId !== undefined) open[panel.target.draftId] ??= panel.id;
  }
  return open;
}

function openPanel(
  kind: WorkspacePanelKind,
  key: TargetKey,
  id: string,
  target: WorkspacePanel['target'],
  options: OpenPanelOptions,
): string | null {
  const store = options.store ?? useWorkspace;
  const state = store.getState();
  const existing = findPanel(state.layout, kind, key, id);
  // Not asked for by the user (`reveal: false`): the follow mode decides whether it comes forward.
  const by = options.reveal === false ? 'auto' : 'user';
  let panelId: string | null;
  if (existing) {
    if (options.title !== undefined) state.setPanelTitle(existing.id, options.title);
    state.focusPanel(existing.id, { by });
    panelId = existing.id;
  } else {
    panelId = state.addPanel(kind, target, options.title, { by });
  }
  if (panelId !== null && options.reveal !== false) revealPanel(store);
  return panelId;
}

/* ---- Actions (see the fixed signatures at the top of the file) ---- */

export function openDraftPanel(draft: DraftRef, options: OpenPanelOptions = {}): string | null {
  const target: WorkspacePanel['target'] = { draftId: draft.id };
  if (draft.conversationId !== undefined) target.conversationId = draft.conversationId;
  const title = options.title ?? draft.title;
  return openPanel(DRAFT_PANEL_KIND[draft.kind], 'draftId', draft.id, target, {
    ...options,
    ...(title === undefined ? {} : { title }),
  });
}

export function openRunPanel(runId: string, options: OpenPanelOptions = {}): string | null {
  return openPanel('agent_activity', 'runId', runId, { runId }, options);
}

export function openQuestionPanel(
  questionId: string,
  options: OpenPanelOptions = {},
): string | null {
  return openPanel('user_input_request', 'questionId', questionId, { questionId }, options);
}

/* ---- Reading ---- */

/**
 * Puts a draft a write answered with (save, discard, manual edit) into the cache at once; the
 * conversation's draft list is read again. `workspace.draft.updated` follows and agrees.
 */
export function applyDraft(draft: WorkspaceDraft, client: QueryClient = queryClient): void {
  client.setQueryData(definitionKeys.draft(draft.id), draft);
  void client.invalidateQueries({
    queryKey: definitionKeys.conversationWorkspace(draft.conversationId),
  });
}

const NO_DRAFTS: WorkspaceDraft[] = [];
const NO_QUESTIONS: AgentQuestion[] = [];
const NO_RUNS: AgentRun[] = [];

/**
 * The drafts, questions and runs of a conversation. Kept fresh by `startDefinitionSync`:
 * `workspace.draft.updated`, `question.*` and `agent.run.*` make the query read again.
 */
export function useConversationDrafts(conversationId: string | null) {
  const query = useConversationWorkspace(conversationId);
  return {
    drafts: query.data?.drafts ?? NO_DRAFTS,
    questions: query.data?.questions ?? NO_QUESTIONS,
    runs: query.data?.runs ?? NO_RUNS,
    loaded: query.data !== undefined,
    error: query.error,
  };
}

/** Newest first among the drafts of `kind` that are still drafts or were saved. */
export function latestDraft(
  drafts: readonly WorkspaceDraft[],
  kind: DraftKind,
): WorkspaceDraft | null {
  let latest: WorkspaceDraft | null = null;
  for (const draft of drafts) {
    if (draft.kind !== kind || draft.status === 'discarded') continue;
    if (latest === null || draft.updatedAt > latest.updatedAt) latest = draft;
  }
  return latest;
}

export type PanelDraftState =
  | { status: 'ready'; draft: WorkspaceDraft; refetch: () => Promise<WorkspaceDraft | null> }
  /** No draft id on the panel and the open conversation has no draft of this kind. */
  | { status: 'none' }
  | { status: 'loading' }
  | { status: 'error'; error: unknown; retry: () => void };

/**
 * The draft a panel shows: `target.draftId`, read live (every `workspace.draft.updated` of it
 * reads it again), or without one the newest draft of `kind` in the panel's conversation
 * (`target.conversationId`, else the open conversation).
 */
export function usePanelDraft(panel: WorkspacePanel, kind: DraftKind): PanelDraftState {
  const activeId = useChat((state) => state.activeId);
  const draftId = panel.target.draftId ?? null;
  const conversationId = draftId === null ? (panel.target.conversationId ?? activeId) : null;
  const one = useWorkspaceDraft(draftId);
  const all = useConversationWorkspace(conversationId);

  if (draftId !== null) {
    if (one.data) {
      return {
        status: 'ready',
        draft: one.data,
        refetch: async () => (await one.refetch()).data ?? null,
      };
    }
    if (one.isError) return { status: 'error', error: one.error, retry: () => void one.refetch() };
    return { status: 'loading' };
  }
  if (conversationId === null) return { status: 'none' };
  if (all.data) {
    const draft = latestDraft(all.data.drafts, kind);
    if (draft === null) return { status: 'none' };
    return {
      status: 'ready',
      draft,
      refetch: async () => latestDraft((await all.refetch()).data?.drafts ?? [], kind),
    };
  }
  if (all.isError) return { status: 'error', error: all.error, retry: () => void all.refetch() };
  return { status: 'loading' };
}
