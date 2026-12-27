import {
  ConversationWorkspace,
  DraftMergeResult,
  DraftProposalListResponse,
  WorkspaceDraft,
  WorkspaceDraftRevisionsResponse,
  type DecideProposalRequest,
  type SaveWorkspaceDraftRequest,
  type UpdateWorkspaceDraftRequest,
} from '@studio/contracts';
import { createApiClient, type ApiClientOptions } from './client';
import { seg, write } from './request';

export type WorkspaceDraftsApi = ReturnType<typeof createWorkspaceDraftsApi>;

/**
 * Work an agent produced during a conversation and that is not permanent yet (skill, agent,
 * plan, selection). A draft never touches the saved definition; `save` is the separate, atomic
 * step that does, and it can lose with a 409 `conflict` like any other definition write.
 */
export function createWorkspaceDraftsApi(options: ApiClientOptions = {}) {
  const { request } = createApiClient(options);
  const path = (id: string) => `/api/workspace-drafts/${seg(id)}`;

  return {
    /** A conversation's drafts, ALL its questions (open, answered, dismissed) and agent runs. */
    forConversation: (conversationId: string) =>
      request(ConversationWorkspace, `/api/conversations/${seg(conversationId)}/workspace`),

    get: (id: string) => request(WorkspaceDraft, path(id)),

    /** The kept versions of the draft, newest first (at most 20): one per change of its text. */
    revisions: (id: string) => request(WorkspaceDraftRevisionsResponse, `${path(id)}/revisions`),

    /**
     * The user edited the draft by hand. `baseIteration` is the iteration the edit was made on
     * (K-248): when the draft has moved on since, the server answers 409 `stale_iteration` and
     * writes nothing, so a concurrent write is never overwritten unseen. Without it the last
     * writer wins, as before FAZ 8.
     */
    update: (id: string, content: string, baseIteration?: number) =>
      request(
        WorkspaceDraft,
        path(id),
        write('PUT', {
          content,
          ...(baseIteration === undefined ? {} : { baseIteration }),
        } satisfies UpdateWorkspaceDraftRequest),
      ),

    /**
     * What an agent proposed for the draft instead of overwriting the user's edit (FAZ 8 §8),
     * newest first.
     */
    proposals: (id: string) => request(DraftProposalListResponse, `${path(id)}/proposals`),

    /**
     * Accepts or rejects parts (hunks) of a proposal. Hunks left out stay pending. A
     * `baseIteration` the draft has moved past answers 409 `stale_iteration`.
     */
    decideProposal: (id: string, proposalId: string, body: DecideProposalRequest) =>
      request(
        DraftMergeResult,
        `${path(id)}/proposals/${seg(proposalId)}/decide`,
        write('POST', body),
      ),

    /**
     * Writes a skill or agent draft to the permanent definition. An invalid draft answers 400
     * and the saved file stays as it was. With `name` it is saved under that name.
     */
    save: (id: string, body: SaveWorkspaceDraftRequest = {}) =>
      request(WorkspaceDraft, `${path(id)}/save`, write('POST', body)),

    discard: (id: string) => request(WorkspaceDraft, `${path(id)}/discard`, write('POST')),
  };
}

export const workspaceDraftsApi = createWorkspaceDraftsApi();
