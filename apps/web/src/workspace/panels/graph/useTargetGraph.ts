import { useComposition } from '../../../api/definitionQueries';
import { useConversationGraphs } from '../../../api/graphs';
import type { PanelTarget } from '../../panelSpec';

export type TargetGraph =
  | { state: 'ready'; graphId: string }
  | { state: 'loading' }
  | { state: 'none' }
  | { state: 'error'; error: unknown; retry: () => void }
  /** A skill (or a composition not tied to a graph): no task graph to draw. */
  | { state: 'skill' }
  | { state: 'no_target' };

/**
 * The graph a panel shows: `target.graphId`; else the graph of `target.compositionId` (the
 * composition's `graphId`; one without a graph is a skill, `skill`); else the newest graph of
 * `target.conversationId` (`GET /api/conversations/:id/graphs`, newest first). Each read is made
 * only when needed.
 */
export function useTargetGraph(target: PanelTarget): TargetGraph {
  const graphId = target.graphId ?? null;
  const compositionId = graphId === null ? (target.compositionId ?? null) : null;
  const composition = useComposition(compositionId);
  const conversationId =
    graphId === null && compositionId === null ? (target.conversationId ?? null) : null;
  const list = useConversationGraphs(conversationId);
  if (graphId !== null) return { state: 'ready', graphId };
  if (compositionId !== null) {
    if (composition.data !== undefined) {
      const fromComposition = composition.data.graphId;
      return fromComposition === null
        ? { state: 'skill' }
        : { state: 'ready', graphId: fromComposition };
    }
    if (composition.isError)
      return {
        state: 'error',
        error: composition.error,
        retry: () => void composition.refetch(),
      };
    return { state: 'loading' };
  }
  if (conversationId === null)
    return target.skillId !== undefined || target.draftId !== undefined
      ? { state: 'skill' }
      : { state: 'no_target' };
  if (list.data !== undefined) {
    const newest = list.data.items[0];
    return newest === undefined ? { state: 'none' } : { state: 'ready', graphId: newest.id };
  }
  if (list.isError) return { state: 'error', error: list.error, retry: () => void list.refetch() };
  return { state: 'loading' };
}
