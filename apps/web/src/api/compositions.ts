import {
  ComposedSkill,
  CompositionListResponse,
  StandardProposalResponse,
  type ComposeSkillRequest,
  type CustomizeCompositionRequest,
  type ResolveConflictRequest,
  type StandardProposalRequest,
} from '@studio/contracts';
import { createApiClient, type ApiClientOptions } from './client';
import { seg, write } from './request';

export type CompositionsApi = ReturnType<typeof createCompositionsApi>;

/**
 * Skill composition (FAZ 8 §7, package C). A composition is its own record (`ComposedSkill`):
 * where every rule came from, what was merged, what conflicts and what cannot be applied. The
 * `SKILL.md` it produces is an ordinary skill draft, so saving it to the library is the draft's
 * own save (K-146); nothing here writes the library.
 */
export function createCompositionsApi(options: ApiClientOptions = {}) {
  const { request } = createApiClient(options);
  const path = (id: string) => `/api/compositions/${seg(id)}`;

  return {
    /**
     * Starts a composition for a task of a conversation: 202 with the `running` record; the
     * stages follow as `composition.updated`. 404 unknown conversation, 409
     * `conversation_busy` while another composition of the conversation runs, 400 invalid.
     * A finished composition is never composed again: a new task starts a new composition.
     */
    start: (body: ComposeSkillRequest) =>
      request(ComposedSkill, '/api/compositions', write('POST', body)),

    /**
     * "Make these checks the standard of these skills" (§8): one separate skill draft per skill
     * (202); nothing in the library changes until each draft is saved with approval (K-146).
     */
    standardProposals: (body: StandardProposalRequest) =>
      request(StandardProposalResponse, '/api/skills/standard-proposals', write('POST', body)),

    get: (id: string) => request(ComposedSkill, path(id)),

    /** A conversation's compositions, newest first. */
    forConversation: (conversationId: string) =>
      request(CompositionListResponse, `/api/conversations/${seg(conversationId)}/compositions`),

    /**
     * The user's decision on a conflict. `baseRevision` is the composition revision the user
     * decided on; an older one answers 409 `stale_revision`. Dropping a mandatory rule answers
     * 409 `mandatory_rule_protected`.
     */
    /**
     * The user's own changes (§7 customization): a rule marked not applicable here (a mandatory
     * one only with a `reason`, else 409 `mandatory_rule_protected`), applicable again, …
     * `baseRevision` older than the record's answers 409 `stale_revision`.
     */
    customize: (id: string, body: CustomizeCompositionRequest) =>
      request(ComposedSkill, `${path(id)}/customize`, write('POST', body)),

    resolveConflict: (id: string, conflictId: string, body: ResolveConflictRequest) =>
      request(
        ComposedSkill,
        `${path(id)}/conflicts/${seg(conflictId)}/resolve`,
        write('POST', body),
      ),
  };
}

export const compositionsApi = createCompositionsApi();
