import {
  DEFAULT_WORKSPACE_LAYOUT,
  WORKSPACE_LAYOUT_PREFERENCE_MAX_BYTES,
  WORKSPACE_PREFERENCE_VALUES,
  workspacePreferenceScope,
  type WorkspaceLayout,
  type WorkspacePreferenceScope,
} from '@studio/contracts';
import type { ApiClient } from '../api/client';
import type { ConnectionMonitor } from '../connection/monitor';
import { SyncedValue, type KeyValueStorage } from '../sync/syncedValue';
import {
  parseLayoutDefinition,
  UNKNOWN_KIND_MAX,
  UNKNOWN_PANELS_MAX,
  type UnknownPanel,
} from './panelSpec';
import {
  clampTimelineSize,
  DEFAULT_TIMELINE,
  type ScopeDefinition,
  type WorkspaceStore,
  type WorkspaceStoreApi,
} from './store';

/*
 * The workspace of a conversation (FAZ 5; KNOWN_ISSUES #47). Panels, sizes, the follow mode
 * and the timeline belong to the conversation they were opened in: opening another
 * conversation puts that conversation's workspace on screen, and a conversation seen for the
 * first time starts without panels.
 *
 * Each conversation has one record, kept with the same local-first mechanism as every other
 * preference (`SyncedValue`: local storage at once, then the server), in the conversation's
 * own preference scope `workspace:<conversation id>` (the server deletes it with the
 * conversation): the record under `layout`, and the follow mode and the pinned panel also
 * under their own keys `followMode` and `pinnedPanel`. The user-wide `workspace/layout`
 * preference stays what it was for the screen that has no conversation yet (`/`). There is no
 * per-run scope: a run is watched in the workspace of its conversation.
 */

export const CONVERSATION_WORKSPACE_VERSION = 1;
/** The scope the first FAZ 5 builds wrote to (`conv.c<id>` keys); read once, to move a record over. */
export const LEGACY_PREFERENCE_SCOPE = 'workspace';
/** The key of the record in the conversation's scope. */
export const CONVERSATION_LAYOUT_KEY = 'layout';
const KEY_PREFIX = 'conv.c';
const KEY_MAX = 100;
const STORAGE_PREFIX = 'jarqa-studio:pref:workspace.conv:';
const STORAGE_INDEX = 'jarqa-studio:pref:workspace.conv-index';
/** Conversations whose workspace is remembered in this browser; the server keeps them all. */
export const LOCAL_RECORDS_MAX = 40;
const DEBOUNCE_MS = 300;

/** The preference scope of a conversation's workspace: `workspace:<conversation id>`. */
export const conversationPreferenceScope = (conversationId: string): WorkspacePreferenceScope =>
  workspacePreferenceScope(conversationId);

/**
 * The OLD preference key of a conversation's workspace (scope `workspace`), kept only to move
 * such a record into the conversation's own scope. A preference key is dotted camel-case
 * words, so every character outside `[a-zA-Y0-9]` is written as `Z` + its code in hex.
 * Null when the result would not fit: that conversation is then remembered in this browser only.
 */
export function conversationPreferenceKey(conversationId: string): string | null {
  let key = KEY_PREFIX;
  for (const char of conversationId) {
    key += /^[a-zA-Y0-9]$/.test(char) ? char : `Z${char.codePointAt(0)!.toString(16)}Z`;
  }
  return key.length <= KEY_MAX ? key : null;
}

/** What is stored for a conversation. `layout` is read panel by panel when it comes back. */
export interface ConversationWorkspaceRecord {
  v: typeof CONVERSATION_WORKSPACE_VERSION;
  layout: WorkspaceLayout;
  mode: 'auto' | 'manual';
  timeline: { open: boolean; size: number };
  unknownPanels: UnknownPanel[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A stored value is accepted as a record when its frame fits; panels are judged on reading. */
export function parseRecord(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw) || raw.v !== CONVERSATION_WORKSPACE_VERSION) return undefined;
  return parseLayoutDefinition(raw.layout) === undefined ? undefined : raw;
}

/** Reads a record into what the store shows. Undefined when it is not a record. */
export function readRecord(raw: unknown): ScopeDefinition | undefined {
  if (!isRecord(raw) || raw.v !== CONVERSATION_WORKSPACE_VERSION) return undefined;
  const definition = parseLayoutDefinition(raw.layout);
  if (definition === undefined) return undefined;
  const unknownPanels = [...definition.unknownPanels];
  if (Array.isArray(raw.unknownPanels)) {
    const taken = new Set([
      ...definition.layout.panels.map((panel) => panel.id),
      ...unknownPanels.map((panel) => panel.id),
    ]);
    for (const entry of raw.unknownPanels as unknown[]) {
      if (unknownPanels.length >= UNKNOWN_PANELS_MAX) break;
      if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.kind !== 'string') {
        continue;
      }
      if (entry.id === '' || entry.id.length > 64 || entry.kind === '' || taken.has(entry.id)) {
        continue;
      }
      taken.add(entry.id);
      unknownPanels.push({ id: entry.id, kind: entry.kind.slice(0, UNKNOWN_KIND_MAX) });
    }
  }
  const timeline = isRecord(raw.timeline) ? raw.timeline : {};
  return {
    layout: definition.layout,
    unknownPanels,
    issues: definition.issues,
    mode: raw.mode === 'manual' ? 'manual' : 'auto',
    timeline: {
      open: timeline.open === true,
      size:
        typeof timeline.size === 'number'
          ? clampTimelineSize(timeline.size)
          : DEFAULT_TIMELINE.size,
    },
  };
}

type Stored = Pick<WorkspaceStore, 'layout' | 'follow' | 'timeline' | 'unknownPanels'>;

export function toRecord(state: Stored): ConversationWorkspaceRecord {
  return fitRecord({
    v: CONVERSATION_WORKSPACE_VERSION,
    layout: state.layout,
    // A pin is stored on its panel (`pinned`); without it the mode is the user's last choice.
    mode: state.follow.mode === 'auto' ? 'auto' : 'manual',
    timeline: state.timeline,
    unknownPanels: state.unknownPanels,
  });
}

/** The record's size as the server counts it: UTF-8 bytes of its JSON. */
export const recordBytes = (record: unknown): number =>
  new TextEncoder().encode(JSON.stringify(record)).length;

/**
 * The server keeps at most `WORKSPACE_LAYOUT_PREFERENCE_MAX_BYTES` of a conversation's
 * workspace and refuses more for good (413), which would leave the workspace in this browser
 * only, silently. A record over the limit is made smaller before it is stored, least needed
 * first: tab titles (a panel has its kind's own), unknown panels' cards, then the tabs that
 * are neither on screen nor pinned, newest kept.
 */
export function fitRecord(
  record: ConversationWorkspaceRecord,
  max = WORKSPACE_LAYOUT_PREFERENCE_MAX_BYTES,
): ConversationWorkspaceRecord {
  if (recordBytes(record) <= max) return record;
  let next: ConversationWorkspaceRecord = {
    ...record,
    layout: {
      ...record.layout,
      panels: record.layout.panels.map(({ title: _title, ...panel }) => panel),
    },
  };
  if (recordBytes(next) <= max) return next;
  next = { ...next, unknownPanels: [] };
  const { layout } = next;
  const keep = (id: string) =>
    id === layout.activePanelId ||
    id === layout.fullscreenPanelId ||
    layout.panels.some((panel) => panel.id === id && panel.pinned);
  let panels = layout.panels;
  while (recordBytes({ ...next, layout: { ...layout, panels } }) > max) {
    const index = panels.findIndex((panel) => !keep(panel.id));
    if (index === -1) break;
    panels = panels.filter((_, at) => at !== index);
  }
  return { ...next, layout: { ...layout, panels } };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Panels that name another conversation never follow the user into this one. */
function carried(layout: WorkspaceLayout, conversationId: string): WorkspaceLayout {
  return {
    ...layout,
    fullscreenPanelId: null,
    panels: layout.panels.filter(
      (panel) =>
        panel.target.conversationId === undefined || panel.target.conversationId === conversationId,
    ),
  };
}

/** The frame of a layout without its panels: sizes and open state carry over. */
function emptied(layout: WorkspaceLayout): WorkspaceLayout {
  return {
    ...DEFAULT_WORKSPACE_LAYOUT,
    mode: layout.mode,
    chatSize: layout.chatSize,
    workspaceCollapsed: layout.workspaceCollapsed,
  };
}

function safeStorage(): KeyValueStorage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** Keeps the newest `LOCAL_RECORDS_MAX` conversation records in local storage. */
function touchLocal(storage: KeyValueStorage | undefined, conversationId: string): void {
  if (storage === undefined) return;
  try {
    const raw: unknown = JSON.parse(storage.getItem(STORAGE_INDEX) ?? '[]');
    const index = Array.isArray(raw) ? raw.filter((id) => typeof id === 'string') : [];
    const next = [conversationId, ...index.filter((id) => id !== conversationId)];
    for (const old of next.slice(LOCAL_RECORDS_MAX)) storage.removeItem(STORAGE_PREFIX + old);
    storage.setItem(STORAGE_INDEX, JSON.stringify(next.slice(0, LOCAL_RECORDS_MAX)));
  } catch {
    // Storage blocked or full: the workspace still works for this visit.
  }
}

/**
 * B71-02: forgets the conversation records this browser keeps, except `keep` (the conversation
 * on screen, whose record is rewritten by the reset itself). Without this a record the server
 * no longer has would come back from local storage and be pushed again ("a missing server
 * value never erases", `SyncedValue`).
 */
export function forgetLocalConversationRecords(
  keep: string | null,
  storage: KeyValueStorage | undefined = safeStorage(),
): void {
  if (storage === undefined) return;
  try {
    const raw: unknown = JSON.parse(storage.getItem(STORAGE_INDEX) ?? '[]');
    const index = Array.isArray(raw)
      ? raw.filter((id): id is string => typeof id === 'string')
      : [];
    for (const id of index) if (id !== keep) storage.removeItem(STORAGE_PREFIX + id);
    if (keep !== null && index.includes(keep))
      storage.setItem(STORAGE_INDEX, JSON.stringify([keep]));
    else storage.removeItem(STORAGE_INDEX);
  } catch {
    // Storage blocked: nothing is kept in it either.
  }
}

export interface ConversationWorkspaceOptions {
  /** The product workspace. */
  store: WorkspaceStoreApi;
  /** The conversation on screen (null: the new-conversation screen). */
  conversation: {
    get(): string | null;
    subscribe(listener: (id: string | null) => void): () => void;
  };
  /** The user-wide layout: what the screen without a conversation shows. */
  global: { get(): WorkspaceLayout; set(layout: WorkspaceLayout): void };
  monitor: Pick<ConnectionMonitor, 'onEvent' | 'onSyncNeeded'>;
  api: Pick<ApiClient, 'getPreferences' | 'putPreference'>;
  isOnline?: () => boolean;
  isRetryable?: (error: unknown) => boolean;
  /**
   * True while the new-conversation screen is up. Its panels move into the conversation its
   * first message opens; they never move into a conversation that is merely opened.
   */
  isLanding?: () => boolean;
  storage?: KeyValueStorage;
}

/**
 * Binds the product workspace to the conversation on screen. Returns the stop function.
 * Nothing is read from or written to another conversation's record while one is on screen.
 */
export function startConversationWorkspace(options: ConversationWorkspaceOptions): () => void {
  const { store, conversation, global, monitor, api } = options;
  const storage = options.storage ?? safeStorage();
  const isLanding = options.isLanding ?? (() => window.location.pathname === '/');
  let bound: {
    id: string;
    scope: WorkspacePreferenceScope;
    synced: SyncedValue<Record<string, unknown> | null>;
    stops: Array<() => void>;
  } | null = null;

  function release(): void {
    if (bound === null) return;
    const { synced, stops } = bound;
    bound = null;
    for (const stop of stops) stop();
    // The last change still reaches the server; only then is the value let go.
    void synced.flush().finally(() => synced.dispose());
  }

  function bind(id: string, previous: string | null): void {
    const scope = conversationPreferenceScope(id);
    /** What the server holds under the small keys, as far as this page knows. */
    const sent: { followMode?: unknown; pinnedPanel?: unknown } = {};
    /** Best effort: the record under `layout` is what is read back; these mirror two of its facts. */
    const mirror = (key: 'followMode' | 'pinnedPanel', value: string | null) => {
      if (sent[key] === value || !WORKSPACE_PREFERENCE_VALUES[key].safeParse(value).success) return;
      sent[key] = value;
      void api.putPreference(scope, key, value).catch(() => {
        delete sent[key];
      });
    };
    const synced = new SyncedValue<Record<string, unknown> | null>({
      storageKey: STORAGE_PREFIX + id,
      storage,
      remote: {
        async load() {
          const { values } = await api.getPreferences(scope);
          sent.followMode = values.followMode;
          sent.pinnedPanel = values.pinnedPanel;
          if (Object.hasOwn(values, CONVERSATION_LAYOUT_KEY)) {
            const record = values[CONVERSATION_LAYOUT_KEY] as Record<string, unknown>;
            // The follow mode has its own key; when both are there, that one is the word.
            const mode = WORKSPACE_PREFERENCE_VALUES.followMode.safeParse(values.followMode);
            return mode.success && isRecord(record) ? { ...record, mode: mode.data } : record;
          }
          // Once: a record written under the old key moves into the conversation's scope.
          const legacyKey = conversationPreferenceKey(id);
          if (legacyKey === null) return undefined;
          let legacy: unknown;
          try {
            legacy = (await api.getPreferences(LEGACY_PREFERENCE_SCOPE)).values[legacyKey];
          } catch {
            return undefined;
          }
          if (parseRecord(legacy) === undefined) return undefined;
          void api.putPreference(scope, CONVERSATION_LAYOUT_KEY, legacy as never).catch(() => {
            // Nothing is lost: the next change of the workspace writes the record anyway.
          });
          return legacy as Record<string, unknown>;
        },
        async save(value, saveOptions) {
          if (value === null) return;
          await api.putPreference(scope, CONVERSATION_LAYOUT_KEY, value as never, saveOptions);
          const record = readRecord(value);
          if (record === undefined) return;
          // The contract knows two modes; "pinned" is `manual` with the panel under `pinnedPanel`.
          mirror('followMode', record.mode ?? 'auto');
          mirror('pinnedPanel', record.layout.panels.find((panel) => panel.pinned)?.id ?? null);
        },
      },
      parse: parseRecord,
      fallback: null,
      debounceMs: DEBOUNCE_MS,
      isOnline: options.isOnline,
      isRetryable: options.isRetryable,
    });
    touchLocal(storage, id);

    const known = readRecord(synced.value);
    const current = store.getState().layout;
    if (known !== undefined) {
      store.getState().enterScope(id, known);
    } else if (previous === null && isLanding()) {
      // The first message of a new conversation: what was open on the landing screen moves in.
      const layout = carried(current, id);
      store.getState().enterScope(id, { layout });
      global.set(emptied(current));
    } else {
      store.getState().enterScope(id, { layout: emptied(current) });
    }

    const stops = [
      store.subscribe((state) => {
        if (state.scope === id) synced.set(toRecord(state) as unknown as Record<string, unknown>);
      }),
      synced.subscribe(() => {
        // The server (another tab, another device) holds a different workspace for it.
        const next = readRecord(synced.value);
        if (next === undefined || store.getState().scope !== id) return;
        if (!same(synced.value, toRecord(store.getState()))) store.getState().enterScope(id, next);
      }),
      monitor.onSyncNeeded(() => void synced.reconcile()),
      monitor.onEvent((event) => {
        if (event.type !== 'preferences.updated') return;
        if (event.payload.scope === scope && event.payload.key === CONVERSATION_LAYOUT_KEY) {
          void synced.remoteChanged();
        }
      }),
    ];
    bound = { id, scope, synced, stops };
    if (options.isOnline?.() !== false) void synced.pull();
  }

  function enter(id: string | null): void {
    const previous = store.getState().scope;
    if (id === previous && (id === null || bound?.id === id)) return;
    release();
    if (id === null) store.getState().enterScope(null, { layout: global.get() });
    else bind(id, previous);
  }

  const flush = () => void bound?.synced.flush({ keepalive: true });
  const onHide = () => {
    if (document.visibilityState === 'hidden') flush();
  };
  document.addEventListener('visibilitychange', onHide);
  window.addEventListener('pagehide', flush);
  const stopConversation = conversation.subscribe(enter);
  enter(conversation.get());

  return () => {
    stopConversation();
    document.removeEventListener('visibilitychange', onHide);
    window.removeEventListener('pagehide', flush);
    release();
  };
}
