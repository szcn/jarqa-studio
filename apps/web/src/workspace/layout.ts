import {
  DEFAULT_WORKSPACE_LAYOUT,
  WorkspaceLayout,
  type WorkspacePanel,
  type WorkspacePanelKind,
} from '@studio/contracts';

/** Bounds of the contract (`chatSize` is a percentage of the split area). */
export const CHAT_SIZE_MIN = 20;
export const CHAT_SIZE_MAX = 80;
/** Pixel floors enforced on top of the percentage bounds while resizing. */
export const CHAT_MIN_PX = 360;
export const WORKSPACE_MIN_PX = 360;
export const MAX_PANELS = 12;

/**
 * Clamps a chat width percentage to the contract bounds and, when the available width is
 * known, to the pixel floors of both columns. If both floors cannot fit, the split is even.
 */
export function clampChatSize(size: number, containerPx?: number): number {
  if (!Number.isFinite(size)) return DEFAULT_WORKSPACE_LAYOUT.chatSize;
  let min = CHAT_SIZE_MIN;
  let max = CHAT_SIZE_MAX;
  if (containerPx !== undefined && containerPx > 0) {
    min = Math.max(min, (CHAT_MIN_PX / containerPx) * 100);
    max = Math.min(max, 100 - (WORKSPACE_MIN_PX / containerPx) * 100);
    if (min > max) return 50;
  }
  return Math.round(Math.min(max, Math.max(min, size)) * 100) / 100;
}

/** Repairs references that can go stale: active and fullscreen ids must point at a panel. */
export function normalizeLayout(layout: WorkspaceLayout): WorkspaceLayout {
  const ids = new Set<string>();
  let panels = layout.panels.filter((panel) => {
    if (ids.has(panel.id)) return false;
    ids.add(panel.id);
    return true;
  });
  const activePanelId =
    layout.activePanelId !== null && ids.has(layout.activePanelId)
      ? layout.activePanelId
      : (panels[0]?.id ?? null);
  const fullscreenPanelId =
    layout.fullscreenPanelId !== null && ids.has(layout.fullscreenPanelId)
      ? layout.fullscreenPanelId
      : null;
  // A pin holds the panel on screen: only the active panel can carry one.
  if (panels.some((panel) => panel.pinned && panel.id !== activePanelId)) {
    panels = panels.map((panel) =>
      panel.pinned && panel.id !== activePanelId ? { ...panel, pinned: false } : panel,
    );
  }
  return {
    ...layout,
    panels,
    activePanelId,
    fullscreenPanelId,
    chatSize: clampChatSize(layout.chatSize),
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Brings a stored layout of an older shape up to the current contract before validation:
 * panels used to carry a free-form `props` bag (now a strict `target` of ids), and the contract
 * now rejects duplicate panel ids and dangling active / fullscreen references instead of
 * tolerating them. Anything else that does not fit is left for the schema to reject.
 */
function migrateLayout(raw: unknown): unknown {
  if (!isRecord(raw) || !Array.isArray(raw.panels)) return raw;
  const ids = new Set<unknown>();
  const panels: unknown[] = [];
  for (const panel of raw.panels as unknown[]) {
    if (!isRecord(panel)) {
      panels.push(panel);
      continue;
    }
    if (ids.has(panel.id)) continue;
    ids.add(panel.id);
    const { props: _legacyProps, ...rest } = panel;
    panels.push(rest);
  }
  const first = isRecord(panels[0]) ? (panels[0].id ?? null) : null;
  return {
    ...raw,
    panels,
    activePanelId: ids.has(raw.activePanelId) ? raw.activePanelId : first,
    fullscreenPanelId: ids.has(raw.fullscreenPanelId) ? raw.fullscreenPanelId : null,
  };
}

/** Undefined when the value cannot be made to satisfy the contract schema. */
export function parseLayout(raw: unknown): WorkspaceLayout | undefined {
  const parsed = WorkspaceLayout.safeParse(migrateLayout(raw));
  return parsed.success ? normalizeLayout(parsed.data) : undefined;
}

/** Lenient: anything invalid becomes the default layout. */
export function layoutOrDefault(raw: unknown): WorkspaceLayout {
  return parseLayout(raw) ?? DEFAULT_WORKSPACE_LAYOUT;
}

export function nextPanelId(kind: WorkspacePanelKind, panels: readonly WorkspacePanel[]): string {
  const base = kind.replaceAll('_', '-');
  const taken = new Set(panels.map((panel) => panel.id));
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}
