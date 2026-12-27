import type { DraftKind, ExecutionEvent } from '@studio/contracts';
import type { ConnectionMonitor } from '../connection/monitor';
import { definitionKeys } from '../api/definitionQueries';
import { queryClient } from '../api/queries';
import { workspaceDraftsApi } from '../api/workspaceDrafts';
import { useChat, type ChatStoreApi } from '../chat/store';
import { draftPanel, openDraftPanel } from './draftsStore';
import { useWorkspace, workspaceForPath, type WorkspaceStoreApi } from './store';

/** Drafts of definitions: their tab carries the definition's title. */
export const NAMED_KINDS: ReadonlySet<DraftKind> = new Set(['skill', 'agent']);

type DraftMonitor = Pick<ConnectionMonitor, 'onEvent'>;

export interface DraftAutoOpenOptions {
  chat?: ChatStoreApi;
  /** The workspace the panel opens in; null on a page that has none (nothing is opened). */
  workspace?: () => WorkspaceStoreApi | null;
  /** Reads the draft's title for the tab; a failure leaves the panel kind's own title. */
  readTitle?: (draftId: string) => Promise<string>;
}

/** The product workspace, and only while Skill Mode (the page that owns it) is on screen. */
const productWorkspace = (): WorkspaceStoreApi | null =>
  workspaceForPath(window.location.pathname) === useWorkspace ? useWorkspace : null;

async function draftTitle(draftId: string): Promise<string> {
  const draft = await queryClient.fetchQuery({
    queryKey: definitionKeys.draft(draftId),
    queryFn: () => workspaceDraftsApi.get(draftId),
  });
  return draft.title || draft.name || '';
}

/**
 * Shows a draft the moment an agent writes it: when `workspace.draft.updated` announces a draft
 * (skill, agent, plan or selection) of the conversation on screen, its panel opens by itself.
 *
 * Once per draft: a later update of the same draft never opens or raises anything, so a panel
 * the user closed (or put behind another tab) stays as they left it; the draft's card in the
 * conversation ("open in workspace") is the way back. A draft whose panel is already open, a
 * draft of another conversation and a discarded draft are left alone. Only a live event opens
 * a panel: reading a conversation again (a reload, a restart) never does, the stored layout
 * decides there. Below 1024px the panel is added but the workspace layer stays closed.
 *
 * The first message of a new conversation is sent from the new-conversation screen, and its
 * reply can write a draft before the app has moved to the conversation. Such a draft waits,
 * and opens if that conversation is the next one to come on screen; opening any other
 * conversation first drops it.
 */
export function startDraftAutoOpen(
  monitor: DraftMonitor,
  options: DraftAutoOpenOptions = {},
): () => void {
  const chat = options.chat ?? useChat;
  const workspace = options.workspace ?? productWorkspace;
  const readTitle = options.readTitle ?? draftTitle;
  /** Drafts this session already opened a panel for (or found one open for). */
  const shown = new Set<string>();
  /** Drafts announced while the new-conversation screen was up, by draft id. */
  const waiting = new Map<string, { kind: DraftKind; conversationId: string }>();

  function show(draftId: string, kind: DraftKind, conversationId: string) {
    const store = workspace();
    if (store === null || shown.has(draftId)) return;
    shown.add(draftId);
    // Open from an earlier session (the layout is stored): leave it where the user has it.
    if (draftPanel(store.getState().layout, draftId) !== undefined) return;
    // FAZ 8 §7 (#374): the SKILL.md of a composition the user opened already shows in that
    // composition's panel (`skill_editor` on `compositionId`); a second tab is not opened. The
    // draft says which composition it belongs to, so it is read first, only in that case.
    const compositions = store
      .getState()
      .layout.panels.flatMap((panel) =>
        panel.kind === 'skill_editor' && panel.target.compositionId !== undefined
          ? [panel.target.compositionId]
          : [],
      );
    if (kind === 'skill' && compositions.length > 0) {
      void queryClient
        .fetchQuery({
          queryKey: definitionKeys.draft(draftId),
          queryFn: () => workspaceDraftsApi.get(draftId),
        })
        .then(
          (draft) => {
            const own = draft.compositionId ?? null;
            if (own !== null && compositions.includes(own)) return;
            open(store, draftId, kind, conversationId);
          },
          () => open(store, draftId, kind, conversationId),
        );
      return;
    }
    open(store, draftId, kind, conversationId);
  }

  function open(
    store: WorkspaceStoreApi,
    draftId: string,
    kind: DraftKind,
    conversationId: string,
  ) {
    // Not asked for by the user: on a narrow screen it waits in the layer (`reveal: false`).
    const panelId = openDraftPanel({ id: draftId, kind, conversationId }, { store, reveal: false });
    // A definition is known by its name; a plan or a selection keeps the panel kind's title
    // (their own title is a sentence, too long for a tab).
    if (panelId === null || !NAMED_KINDS.has(kind)) return;
    void readTitle(draftId).then(
      (title) => {
        if (title !== '') store.getState().setPanelTitle(panelId, title);
      },
      () => undefined,
    );
  }

  const stops = [
    monitor.onEvent((event: ExecutionEvent) => {
      if (event.type !== 'workspace.draft.updated') return;
      const { draftId, kind, conversationId, status } = event.payload;
      if (shown.has(draftId)) return;
      if (status === 'discarded') {
        waiting.delete(draftId);
        return;
      }
      const { activeId } = chat.getState();
      if (activeId === conversationId) show(draftId, kind, conversationId);
      else if (activeId === null) waiting.set(draftId, { kind, conversationId });
    }),
    chat.subscribe((state, previous) => {
      if (state.activeId === previous.activeId || state.activeId === null) return;
      const arrived = [...waiting].filter(([, draft]) => draft.conversationId === state.activeId);
      waiting.clear();
      for (const [draftId, draft] of arrived) show(draftId, draft.kind, draft.conversationId);
    }),
  ];
  return () => {
    for (const stop of stops) stop();
    waiting.clear();
  };
}
