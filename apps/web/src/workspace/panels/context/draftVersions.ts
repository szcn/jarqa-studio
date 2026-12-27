import type { WorkspaceDraft, WorkspaceDraftRevision } from '@studio/contracts';
import { textDiff } from '../../../skills/lineDiff';

/**
 * The iterations of a draft this browser session has seen, as numbers only (no text): the
 * "taslak sürümleri" steps of the skill panel. The server keeps one previous text per draft,
 * so an iteration that passed while no panel showed the draft is listed as not seen; nothing
 * is made up for it. In memory, bounded, gone with the page: this is a view of the events, not
 * a second store.
 */
export interface DraftVersion {
  iteration: number;
  /** False: the iteration is known to exist (a later one names it) but was never on screen. */
  seen: boolean;
  at: string | null;
  valid: boolean | null;
  errors: number | null;
  /** Lines added and removed against the iteration before; null when that text is unknown. */
  added: number | null;
  removed: number | null;
}

export const MAX_VERSIONS = 30;
export const MAX_DRAFTS = 20;

type Seen = Pick<
  WorkspaceDraft,
  'id' | 'iteration' | 'content' | 'previousContent' | 'valid' | 'issues' | 'updatedAt'
>;

/** `list` with the draft's current iteration recorded; pure, and the same input gives the same list. */
export function recordVersion(list: readonly DraftVersion[], draft: Seen): DraftVersion[] {
  const known = list.find((version) => version.iteration === draft.iteration);
  // Saving, discarding or validating does not change the text of an iteration already recorded.
  if (known?.seen) return list as DraftVersion[];
  const diff =
    draft.previousContent === null ? null : textDiff(draft.previousContent, draft.content);
  const current: DraftVersion = {
    iteration: draft.iteration,
    seen: true,
    at: draft.updatedAt,
    valid: draft.valid,
    errors: draft.issues.filter((issue) => issue.severity === 'error').length,
    added: diff?.added ?? null,
    removed: diff?.removed ?? null,
  };
  const next = list.filter((version) => version.iteration !== draft.iteration);
  next.push(current);
  const before = draft.iteration - 1;
  if (before >= 1 && !next.some((version) => version.iteration === before)) {
    next.push({
      iteration: before,
      seen: false,
      at: null,
      valid: null,
      errors: null,
      added: null,
      removed: null,
    });
  }
  next.sort((a, b) => a.iteration - b.iteration);
  return next.slice(-MAX_VERSIONS);
}

/**
 * The versions of a draft from the server's own history (`GET …/revisions`, FAZ 5): every
 * kept version is listed with its time, validity and its line changes against the version
 * before it, so the list is the same after a reload and in another browser. A version older
 * than the kept history is not listed; the draft's current iteration always is.
 */
export function versionsFromRevisions(
  revisions: readonly WorkspaceDraftRevision[],
  draft: Seen,
): DraftVersion[] {
  const kept = [...revisions].sort((a, b) => a.iteration - b.iteration);
  const out: DraftVersion[] = kept.map((revision, index) => {
    const before = kept[index - 1];
    // Only against the version right before it; a gap in the history is not bridged.
    const diff =
      before !== undefined && before.iteration === revision.iteration - 1
        ? textDiff(before.content, revision.content)
        : null;
    return {
      iteration: revision.iteration,
      seen: true,
      at: revision.updatedAt,
      valid: revision.valid,
      errors: revision.issueCount,
      added: diff?.added ?? null,
      removed: diff?.removed ?? null,
    };
  });
  // The draft on screen may be newer than the list just read.
  const current = recordVersion([], draft).find((version) => version.iteration === draft.iteration);
  const index = out.findIndex((version) => version.iteration === draft.iteration);
  if (current !== undefined) {
    if (index === -1) out.push(current);
    else out[index] = { ...out[index]!, errors: current.errors, valid: current.valid };
  }
  out.sort((a, b) => a.iteration - b.iteration);
  return out.slice(-MAX_VERSIONS);
}

const sessions = new Map<string, DraftVersion[]>();

/** Records the draft as it is now and answers every iteration of it seen so far, oldest first. */
export function rememberVersion(draft: Seen): DraftVersion[] {
  const next = recordVersion(sessions.get(draft.id) ?? [], draft);
  sessions.delete(draft.id);
  sessions.set(draft.id, next);
  while (sessions.size > MAX_DRAFTS) sessions.delete(sessions.keys().next().value!);
  return next;
}

/** For tests. */
export function forgetVersions(): void {
  sessions.clear();
}
