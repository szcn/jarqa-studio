import { randomUUID } from 'node:crypto';
import { TaskSelection, TestPlan } from '@studio/contracts';
import type {
  DecideProposalRequest,
  DefinitionIssue,
  DraftKind,
  DraftMergeResult,
  DraftProposal,
  PinnedSkill,
  ProposalHunk,
  RevisionOrigin,
  WorkspaceDraft,
  WorkspaceDraftRevision,
} from '@studio/contracts';
import type { z } from 'zod';
import { DefinitionConflictError, DefinitionInvalidError } from '../definitions/errors.ts';
import {
  AppError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  RoleForbiddenError,
} from '../errors.ts';
import { currentActor } from '../identity/actor.ts';
import type { Roles } from '../identity/roles.ts';
import type { EventBus } from '../events/bus.ts';
import { patchAgentFile } from './agent-file.ts';
import type { AgentService } from './catalog.ts';
import type { DraftPin, DraftsStore } from './drafts-store.ts';
import type { SkillPort } from './ports.ts';
import { applyHunks, proposalHunks } from './proposals.ts';

export type DraftAuthor = 'agent' | 'user';

/** K-248: 409 `stale_iteration`: the draft moved on from the iteration the writer started from. */
export function staleIterationError(current: number): AppError {
  return new AppError(
    'conflict',
    409,
    `Taslak siz düzenlerken değişti (güncel sürüm ${current}); içerik değiştirilmedi. Güncel sürümü alıp değişikliğinizi onunla birleştirin.`,
    [
      { path: 'kind', message: 'stale_iteration' },
      { path: 'currentIteration', message: String(current) },
    ],
  );
}

/** What an agent's draft write did (K-248): wrote the draft, or left it and proposed. */
export interface AgentWriteResult {
  draft: WorkspaceDraft;
  /** Set when the user's edit would have been overwritten: the change waits as a proposal. */
  proposal: DraftProposal | null;
}

export interface DraftServiceOptions {
  store: DraftsStore;
  skills: SkillPort;
  agents: AgentService;
  bus: EventBus;
  /** K-429: who may save a draft to the library; absent = no roles. */
  roles?: Roles | undefined;
}

interface Checked {
  issues: DefinitionIssue[];
  valid: boolean;
  title: string | null;
}

function zodIssues(code: string, error: z.ZodError): DefinitionIssue[] {
  return error.issues.slice(0, 30).map((issue) => ({
    severity: 'error' as const,
    code,
    message: `${issue.path.join('.') || '(kök)'}: ${issue.message}`.slice(0, 500),
  }));
}

/** Validation issues of a test plan; empty when it matches the contract. */
export function planIssues(value: unknown): DefinitionIssue[] {
  const parsed = TestPlan.safeParse(value);
  return parsed.success ? [] : zodIssues('plan.invalid', parsed.error);
}

/**
 * #437 (K-311): asked before a skill or agent draft is saved, once it is valid and before the
 * agent's approval and anything is written. Throws an AppError to refuse. May return a note for
 * the saved revision and a step to run after the save succeeded (e.g. recording an override).
 */
export type DraftSaveGuard = (
  draft: WorkspaceDraft,
  options: { origin: RevisionOrigin; acceptUnresolvedConflictIds: readonly string[] },
) => { note: string | null; afterSave: (() => void) | null } | null;

/**
 * Workspace drafts: the unsaved work of a conversation. Writing a draft NEVER touches a saved
 * definition; `save` is the separate, atomic step that does, and it refuses invalid content.
 * Used by the agent tools and by the REST routes alike, so both follow the same rules.
 */
export class DraftService {
  readonly #store: DraftsStore;
  readonly #skills: SkillPort;
  readonly #agents: AgentService;
  readonly #bus: EventBus;
  readonly #roles: Roles | undefined;
  readonly #saved = new Set<(draft: WorkspaceDraft) => void>();
  readonly #changed = new Set<(draft: WorkspaceDraft) => void>();
  readonly #decided = new Set<(draft: WorkspaceDraft, proposal: DraftProposal) => void>();
  readonly #saveGuards = new Set<DraftSaveGuard>();
  /** > 0 while a proposal decision writes its merged text (it notifies `#decided` instead). */
  #quiet = 0;

  constructor(options: DraftServiceOptions) {
    this.#store = options.store;
    this.#skills = options.skills;
    this.#agents = options.agents;
    this.#bus = options.bus;
    this.#roles = options.roles;
  }

  get(id: string): WorkspaceDraft {
    const draft = this.#store.get(id);
    if (!draft) throw new NotFoundError('Taslak bulunamadı');
    return draft;
  }

  find(conversationId: string, kind: DraftKind, name: string | null): WorkspaceDraft | undefined {
    return this.#store.find(conversationId, kind, name);
  }

  list(conversationId: string): WorkspaceDraft[] {
    return this.#store.listByConversation(conversationId);
  }

  #check(kind: DraftKind, name: string | null, content: string): Checked {
    if (kind === 'skill') return this.#skills.validate(content, name ?? '');
    if (kind === 'agent') {
      const checked = this.#agents.validate(content, name ?? undefined);
      return {
        issues: checked.issues,
        valid: checked.valid,
        title: checked.definition?.name ?? null,
      };
    }
    let value: unknown;
    try {
      value = JSON.parse(content);
    } catch {
      return {
        issues: [
          { severity: 'error', code: `${kind}.invalid_json`, message: 'İçerik geçerli JSON değil' },
        ],
        valid: false,
        title: null,
      };
    }
    const issues =
      kind === 'plan'
        ? planIssues(value)
        : ((): DefinitionIssue[] => {
            const parsed = TaskSelection.safeParse(value);
            return parsed.success ? [] : zodIssues('selection.invalid', parsed.error);
          })();
    return { issues, valid: issues.length === 0, title: null };
  }

  /**
   * K-179: what saving this skill or agent draft under its own name would do right now: the
   * saved revision it replaces (null: a new definition), the revision it would create, and the
   * tool and skill NAMES it lists (no content). Shown on the save approval question.
   */
  savePreview(draft: WorkspaceDraft): {
    currentRevision: number | null;
    targetRevision: number;
    tools: string[];
    skills: string[];
  } {
    const currentRevision = this.#currentRevision(draft.kind, draft.name);
    let tools: string[] = [];
    let skills: string[] = [];
    if (draft.kind === 'skill')
      tools = this.#skills.validate(draft.content, draft.name ?? '').allowedTools ?? [];
    else if (draft.kind === 'agent') {
      const definition = this.#agents.validate(draft.content, draft.name ?? undefined).definition;
      tools = [...(definition?.allowedTools ?? [])];
      skills = [...(definition?.skills ?? [])];
    }
    return {
      currentRevision,
      targetRevision: (currentRevision ?? 0) + 1,
      tools: [...new Set(tools)].slice(0, 40),
      skills: [...new Set(skills)].slice(0, 20),
    };
  }

  #currentRevision(kind: DraftKind, name: string | null): number | null {
    if (name === null) return null;
    if (kind === 'skill') return this.#skills.get(name)?.revision ?? null;
    if (kind === 'agent') return this.#agents.load(name)?.record.revision ?? null;
    return null;
  }

  #announceProposal(proposal: DraftProposal): void {
    const count = (status: ProposalHunk['status']): number =>
      proposal.hunks.filter((hunk) => hunk.status === status).length;
    this.#bus.publish({
      type: 'workspace.draft.proposal.updated',
      sessionId: proposal.conversationId,
      payload: {
        draftId: proposal.draftId,
        conversationId: proposal.conversationId,
        proposalId: proposal.id,
        status: proposal.status,
        hunks: proposal.hunks.length,
        accepted: count('accepted'),
        rejected: count('rejected'),
        conflicts: count('conflict'),
      },
    });
  }

  #announce(draft: WorkspaceDraft): void {
    this.#bus.publish({
      type: 'workspace.draft.updated',
      sessionId: draft.conversationId,
      payload: {
        draftId: draft.id,
        conversationId: draft.conversationId,
        kind: draft.kind,
        iteration: draft.iteration,
        status: draft.status,
        messageId: draft.messageId,
      },
    });
  }

  /**
   * Creates or updates THE draft of this conversation + kind + name. The previous content is
   * kept for the "what changed" view; a draft that was saved or discarded starts over as a draft.
   */
  write(input: {
    conversationId: string;
    kind: DraftKind;
    name: string | null;
    content: string;
    /** Used when the content itself carries no title (plans, selections, unparsable files). */
    title: string;
    /** Fixed id for a new draft (a selection's id is its draft id). */
    id?: string;
    /**
     * The writer states which saved revision this content was written against (it re-read
     * the definition). Without it an open draft keeps the revision it started from.
     */
    baseRevision?: number | undefined;
    /**
     * The assistant message whose tool call writes this version. Left out (REST, the user's
     * own edit, a selection): the draft keeps the message it was last written from, if any.
     */
    messageId?: string | null | undefined;
    /** K-248: who writes this content; an agent's tool unless said otherwise. */
    author?: DraftAuthor | undefined;
    /** FAZ 8 §7: the composition this skill draft carries; left out: kept as it was. */
    compositionId?: string | null | undefined;
  }): WorkspaceDraft {
    const existing = this.#store.find(input.conversationId, input.kind, input.name);
    const checked = this.#check(input.kind, input.name, input.content);
    // The base is where the draft STARTED: it is what `save` compares with the definition's
    // current revision. Recomputing it on every write would make a draft that was written
    // against an old revision look current, and the save would silently overwrite the change.
    // A stated base for a definition that does not exist is not a base: the draft is a NEW
    // definition (a model may say `baseRevision: 1` about its own unsaved draft). Keeping the
    // number would show "on top of revision 1" for nothing, and would let the save pass as an
    // update of whatever is created under that name in the meantime.
    const current = this.#currentRevision(input.kind, input.name);
    const baseRevision =
      current === null
        ? null
        : input.baseRevision !== undefined
          ? input.baseRevision
          : existing?.status === 'draft'
            ? existing.baseRevision
            : current;
    // Aynı içeriğin yeniden yazılması (ör. "Doğrula") yeni sürüm değildir: sayaç ve önceki içerik korunur.
    const unchanged =
      existing !== undefined &&
      existing !== null &&
      existing.status === 'draft' &&
      existing.content === input.content;
    const compositionId =
      input.compositionId !== undefined ? input.compositionId : (existing?.compositionId ?? null);
    const lastEditor = unchanged ? existing.lastEditor : (input.author ?? 'agent');
    const draft: WorkspaceDraft = {
      id: existing?.id ?? input.id ?? randomUUID(),
      conversationId: input.conversationId,
      kind: input.kind,
      name: input.name,
      title: (checked.title ?? input.title).slice(0, 200),
      content: input.content,
      previousContent: unchanged ? existing.previousContent : (existing?.content ?? null),
      baseRevision,
      issues: checked.issues,
      valid: checked.valid,
      status: 'draft',
      iteration: unchanged ? existing.iteration : (existing?.iteration ?? 0) + 1,
      savedRevision: null,
      messageId: input.messageId !== undefined ? input.messageId : (existing?.messageId ?? null),
      updatedAt: new Date().toISOString(),
      ...(lastEditor !== undefined ? { lastEditor } : {}),
      ...(compositionId !== null ? { compositionId } : {}),
    };
    // A write that changes the content is a revision; validating the same text again is not.
    if (unchanged) this.#store.put(draft);
    else this.#store.putWithRevision(draft);
    const stored = this.#store.get(draft.id) ?? draft;
    this.#announce(stored);
    if (!unchanged && this.#quiet === 0) this.#notify(this.#changed, stored);
    return stored;
  }

  #notify(listeners: ReadonlySet<(draft: WorkspaceDraft) => void>, draft: WorkspaceDraft): void {
    for (const listener of listeners)
      try {
        listener(draft);
      } catch {
        // A listener's failure never undoes the write.
      }
  }

  /**
   * K-248: an agent's draft write. When the user wrote the draft last and the agent's text was not
   * written on top of that edit (`seenIteration` older than the draft, or not stated), the draft
   * is NOT changed: the agent's text becomes a proposal (hunks against the iteration the agent
   * saw) that the user accepts or rejects hunk by hunk. Otherwise it is an ordinary write.
   * `seenIteration` left out: the agent's view is the newest iteration an agent wrote.
   */
  writeAsAgent(
    input: Parameters<DraftService['write']>[0] & {
      seenIteration?: number | undefined;
      agentId: string | null;
      summary?: string | undefined;
    },
  ): AgentWriteResult {
    const existing = this.#store.find(input.conversationId, input.kind, input.name);
    const guarded =
      existing !== undefined &&
      existing.status === 'draft' &&
      existing.lastEditor === 'user' &&
      existing.content !== input.content &&
      (input.seenIteration === undefined || input.seenIteration < existing.iteration);
    if (!guarded) {
      const { seenIteration: _seen, agentId: _agent, summary: _summary, ...write } = input;
      const draft = this.write({ ...write, author: 'agent' });
      // #380 (K-301): an agent that wrote an ordinary version on top of the current text has
      // moved past its open proposals: their base is stale and a decision would only conflict.
      if (existing?.id === draft.id && draft.iteration !== existing.iteration)
        this.#supersedeAgentProposals(draft);
      return { draft, proposal: null };
    }
    const seen =
      input.seenIteration ?? this.#store.lastAgentIteration(existing.id) ?? existing.iteration;
    const baseContent =
      seen === existing.iteration
        ? existing.content
        : (this.#store.revisionContent(existing.id, seen) ?? existing.content);
    const baseIteration =
      this.#store.revisionContent(existing.id, seen) !== undefined ? seen : existing.iteration;
    const hunks = proposalHunks(
      baseContent,
      input.content,
      this.#sectionLookup(existing.kind, baseContent),
    );
    if (hunks === null)
      throw new BadRequestError(
        'Önerilen değişiklik çok fazla parçadan oluşuyor (en çok 200); değişikliği daha küçük adımlarla yaz.',
      );
    if (hunks.length === 0) return { draft: existing, proposal: null };
    const at = new Date().toISOString();
    // A newer proposal of the agent replaces its open ones (`superseded`).
    this.#supersedeAgentProposals(existing, at);
    const proposal: DraftProposal = {
      id: randomUUID(),
      draftId: existing.id,
      conversationId: existing.conversationId,
      author: 'agent',
      agentId: input.agentId,
      messageId: input.messageId ?? null,
      baseIteration,
      status: 'open',
      summary: (input.summary ?? `${hunks.length} değişiklik önerisi`).slice(0, 400),
      hunks: hunks.map((hunk) => ({ ...hunk, status: 'pending' as const })),
      content: input.content,
      createdAt: at,
      decidedAt: null,
    };
    this.#store.putProposal(proposal, baseContent);
    this.#announceProposal(proposal);
    const draft = this.get(existing.id);
    this.#announce(draft);
    return { draft, proposal };
  }

  /** Open agent proposals of the draft become `superseded` (announced, listeners told). */
  #supersedeAgentProposals(draft: WorkspaceDraft, at = new Date().toISOString()): void {
    for (const open of this.#store.listProposals(draft.id)) {
      if (open.status !== 'open' || open.author !== 'agent') continue;
      const superseded: DraftProposal = { ...open, status: 'superseded', decidedAt: at };
      this.#store.putProposal(superseded);
      this.#announceProposal(superseded);
      this.#notifyDecided(draft, superseded);
    }
  }

  /** Section id of a 1-based line of a skill text (hunk placement); null for other kinds. */
  #sectionLookup(kind: DraftKind, content: string): (line: number) => string | null {
    if (kind !== 'skill') return () => null;
    let sections: Array<{ id: string; startLine: number; endLine: number }> = [];
    try {
      sections = this.#skills.outline(content);
    } catch {
      sections = [];
    }
    return (line) =>
      sections.find((section) => line >= section.startLine && line <= section.endLine)?.id ?? null;
  }

  /** Proposals of a draft, newest first. */
  proposals(draftId: string): DraftProposal[] {
    return this.#store.listProposals(this.get(draftId).id);
  }

  /**
   * K-248: the user's decision on some hunks of an open proposal. Accepted hunks are applied to
   * the draft's current text where the user did not change the same lines (three-way); the rest
   * are `conflict`. 409 `stale_iteration` when the user decided on an older iteration than the
   * draft's; 409 when the proposal is not open.
   */
  decideProposal(
    draftId: string,
    proposalId: string,
    request: DecideProposalRequest,
  ): DraftMergeResult {
    const draft = this.get(draftId);
    const proposal = this.#store.getProposal(proposalId);
    if (!proposal || proposal.draftId !== draft.id) throw new NotFoundError('Öneri bulunamadı');
    if (proposal.status !== 'open')
      throw new ConflictError(`Bu öneri artık açık değil (${proposal.status})`);
    if (draft.status === 'discarded') throw new ConflictError('Taslak atılmış; öneri uygulanamaz');
    if (request.baseIteration !== draft.iteration) throw staleIterationError(draft.iteration);
    const byId = new Map(proposal.hunks.map((hunk) => [hunk.id, hunk]));
    const decisions = new Map<string, 'accept' | 'reject'>();
    for (const item of request.decisions) {
      const hunk = byId.get(item.hunkId);
      if (!hunk) throw new BadRequestError(`Öneride ${item.hunkId} parçası yok`);
      if (hunk.status !== 'pending')
        throw new ConflictError(`${item.hunkId} parçası için zaten karar verildi (${hunk.status})`);
      decisions.set(item.hunkId, item.decision);
    }
    const base = this.#store.proposalBase(proposal.id) ?? '';
    const accepted = proposal.hunks.filter((hunk) => decisions.get(hunk.id) === 'accept');
    const merge = applyHunks(base, draft.content, accepted);
    const applied = new Set(merge.applied);
    const conflicted = new Map(merge.conflicts.map((c) => [c.hunkId, c.reason]));
    const hunks = proposal.hunks.map((hunk): ProposalHunk => {
      const decision = decisions.get(hunk.id);
      if (decision === 'reject') return { ...hunk, status: 'rejected' };
      if (applied.has(hunk.id)) return { ...hunk, status: 'accepted' };
      if (conflicted.has(hunk.id)) return { ...hunk, status: 'conflict' };
      return hunk;
    });
    const at = new Date().toISOString();
    const nextStatus = ((): DraftProposal['status'] => {
      if (hunks.some((hunk) => hunk.status === 'pending')) return 'open';
      const acceptedCount = hunks.filter((hunk) => hunk.status === 'accepted').length;
      if (acceptedCount === hunks.length) return 'accepted';
      if (acceptedCount > 0) return 'partially_accepted';
      if (hunks.some((hunk) => hunk.status === 'conflict')) return 'conflicted';
      return 'rejected';
    })();
    const updated: DraftProposal = {
      ...proposal,
      hunks,
      status: nextStatus,
      decidedAt: nextStatus === 'open' ? null : at,
    };
    this.#store.putProposal(updated);
    // The user decided: the merged text is the user's edit (a later agent write proposes again).
    let written: WorkspaceDraft;
    this.#quiet += 1;
    try {
      written =
        applied.size > 0
          ? this.write({
              conversationId: draft.conversationId,
              kind: draft.kind,
              name: draft.name,
              content: merge.content,
              title: draft.title,
              author: 'user',
            })
          : this.get(draft.id);
    } finally {
      this.#quiet -= 1;
    }
    this.#announceProposal(updated);
    if (applied.size === 0) this.#announce(written);
    this.#notifyDecided(written, updated);
    return {
      outcome: applied.size > 0 ? 'merged' : merge.conflicts.length > 0 ? 'conflict' : 'no_change',
      draft: written,
      proposal: updated,
      conflicts: merge.conflicts,
    };
  }

  /**
   * §7 "çalışan koşumun skill sürümünü sabitle": pins one iteration of a skill draft (default:
   * the current one). Its text is copied once and never changes; a run resolves
   * `draft:<id>@<iteration>` to exactly this text. An invalid text is not pinned.
   */
  pin(draftId: string, iteration?: number): PinnedSkill {
    const draft = this.get(draftId);
    if (draft.kind !== 'skill' || draft.name === null)
      throw new BadRequestError('Yalnız skill taslağı sabitlenebilir');
    const at = iteration ?? draft.iteration;
    const pin = this.#store.pin(draft.id, at, draft.name);
    if (!pin) throw new NotFoundError(`Taslağın ${at}. sürümü artık tutulmuyor`);
    if (!this.#skills.validate(pin.content, pin.name).valid)
      throw new ConflictError('Taslağın bu sürümü geçersiz; sabitlenemez');
    return {
      source: 'draft',
      name: pin.name,
      draftId: pin.draftId,
      iteration: pin.iteration,
      sha256: pin.sha256,
    };
  }

  /** The pinned text of `draft:<id>@<iteration>`; pins it at first use. Undefined: not kept. */
  pinned(draftId: string, iteration: number): DraftPin | undefined {
    const draft = this.#store.get(draftId);
    if (!draft || draft.kind !== 'skill' || draft.name === null) return undefined;
    return this.#store.pin(draftId, iteration, draft.name);
  }

  /** The kept revisions of a draft, newest first (at most `WORKSPACE_DRAFT_REVISIONS_MAX`). */
  revisions(id: string): WorkspaceDraftRevision[] {
    return this.#store.revisions(this.get(id).id);
  }

  /**
   * The user edited the draft by hand: same rules as an agent's update. K-248: with
   * `baseIteration` (the iteration the user started editing) a draft that moved on meanwhile is a
   * 409 `stale_iteration` and nothing changes; without it the last writer wins as before.
   */
  updateContent(id: string, content: string, baseIteration?: number): WorkspaceDraft {
    const draft = this.get(id);
    if (draft.status === 'discarded') throw new ConflictError('Taslak atılmış; düzenlenemez');
    if (baseIteration !== undefined && baseIteration !== draft.iteration)
      throw staleIterationError(draft.iteration);
    return this.write({
      conversationId: draft.conversationId,
      kind: draft.kind,
      name: draft.name,
      content,
      title: draft.title,
      author: 'user',
    });
  }

  discard(id: string): WorkspaceDraft {
    const draft = this.get(id);
    if (draft.status !== 'draft') return draft;
    const next: WorkspaceDraft = {
      ...draft,
      status: 'discarded',
      updatedAt: new Date().toISOString(),
    };
    this.#store.put(next);
    this.#announce(next);
    return next;
  }

  /**
   * What an agent may not persist on its own, whatever its definition allows: its own
   * definition (an agent rewriting the instructions it runs under), and anything the library
   * ships (the user copy would shadow the builtin for every later run). The draft stays; the
   * user can save it from the editor, which does not come through here.
   */
  #assertAgentMaySave(
    kind: 'skill' | 'agent',
    target: string,
    options: { actingAgentId?: string | undefined },
  ): void {
    const hint =
      'Taslak duruyor; kullanıcı onu sağ paneldeki düzenleyiciden inceleyip kendisi kaydedebilir.';
    if (kind === 'agent' && options.actingAgentId !== undefined && target === options.actingAgentId)
      throw new ForbiddenError(
        `Bir ajan kendi tanımını ("${target}") kaydedemez. ${hint} Aracı yeniden çağırma.`,
      );
    const builtin =
      kind === 'skill' ? this.#skills.hasBuiltin(target) : this.#agents.hasBuiltin(target);
    if (builtin)
      throw new ForbiddenError(
        `"${target}" yerleşik bir ${kind === 'skill' ? 'skill' : 'ajan'}; ajanlar yerleşik tanımları (ve onların kullanıcı kopyalarını) kaydedemez. ${hint} İstenirse taslak \`newName\` ile yeni bir adla kaydedilebilir.`,
      );
  }

  /**
   * Writes a skill or agent draft to its definition as a new revision (or a new definition).
   * Throws an AppError and leaves the saved file untouched when the draft is not valid, was
   * already saved, or the definition changed underneath it.
   */
  save(
    id: string,
    options: {
      name?: string | undefined;
      origin: RevisionOrigin;
      /** `origin: 'agent'`: the agent whose run asked for the save. */
      actingAgentId?: string | undefined;
      /**
       * `origin: 'agent'` (E-04): checks the user's approval once everything else allowed the
       * save and before anything is written; throws to refuse.
       */
      authorize?: ((target: string) => void) | undefined;
      /**
       * #437 (K-311): non-mandatory conflicts of the draft's composition the USER accepted
       * unresolved, one by one (never set on an agent's save).
       */
      acceptUnresolvedConflictIds?: readonly string[] | undefined;
    },
  ): WorkspaceDraft {
    const draft = this.get(id);
    if (draft.kind !== 'skill' && draft.kind !== 'agent')
      throw new BadRequestError('Yalnız skill ve ajan taslakları kaydedilebilir');
    // K-429: a Test mühendisi does not save to the library, by any path (the agent tools
    // `skill.save` / `agent.save` and the editor's "save" both end here). Said first: nobody is
    // asked to approve a save that cannot happen. The draft stays as it is. The editor's save is
    // whoever asks; an agent's is the conversation's person (the turn may outlive the request).
    const roles = this.#roles;
    const who = currentActor()?.id ?? null;
    const route = `${options.origin === 'agent' ? 'tool' : 'service'} ${draft.kind}.save`;
    if (
      roles !== undefined &&
      (options.origin === 'agent'
        ? roles.limitsWork({ conversationId: draft.conversationId })
        : roles.limits(currentActor()))
    ) {
      roles.record('refused', { userId: who, route, targetId: draft.id });
      throw new RoleForbiddenError(
        'Taslak sohbette duruyor; kaydı bir yönetici yapar. Kaydetmeyi yeniden deneme.',
      );
    }
    if (draft.status === 'saved') throw new ConflictError('Bu taslak zaten kaydedildi');
    if (draft.status === 'discarded') throw new ConflictError('Bu taslak atılmış');
    const target = options.name ?? draft.name;
    if (target === null) throw new BadRequestError('Taslağın adı yok');
    const renamed = options.name !== undefined && options.name !== draft.name;
    let content = draft.content;
    if (renamed) {
      const rewritten =
        draft.kind === 'skill'
          ? this.#skills.rename(content, target)
          : patchAgentFile(content, { id: target });
      if (rewritten === null) throw new DefinitionInvalidError(draft.issues);
      content = rewritten;
    }
    const checked = this.#check(draft.kind, target, content);
    if (!checked.valid)
      throw new DefinitionInvalidError(checked.issues, 'Taslak geçersiz; kaydedilmedi');

    // #437: refused before an agent asks the user to approve a save that cannot happen.
    const guarded = [...this.#saveGuards].flatMap((guard) => {
      const result = guard(draft, {
        origin: options.origin,
        acceptUnresolvedConflictIds:
          options.origin === 'user' ? (options.acceptUnresolvedConflictIds ?? []) : [],
      });
      return result === null ? [] : [result];
    });

    if (options.origin === 'agent') {
      this.#assertAgentMaySave(draft.kind, target, options);
      options.authorize?.(target);
    }

    const current = this.#currentRevision(draft.kind, target);
    if (current !== null && (renamed || draft.baseRevision === null))
      throw new DefinitionConflictError(
        'name_conflict',
        `"${target}" adı kullanılıyor; başka bir adla kaydedin`,
      );
    const baseRevision = current === null ? null : draft.baseRevision;
    const note = [
      `Sohbet taslağından kaydedildi (sürüm ${draft.iteration})`,
      ...guarded.flatMap((g) => (g.note === null ? [] : [g.note])),
    ]
      .join('; ')
      .slice(0, 300);
    let revision: number;
    if (draft.kind === 'skill')
      revision = this.#skills.save({
        name: target,
        markdown: content,
        baseRevision,
        origin: options.origin,
        note,
      }).revision;
    else
      revision = (
        baseRevision === null
          ? this.#agents.create({ markdown: content, note, origin: options.origin })
          : this.#agents.update(target, {
              markdown: content,
              baseRevision,
              note,
              origin: options.origin,
            })
      ).agent.revision;

    const saved: WorkspaceDraft = {
      ...draft,
      name: target,
      content,
      issues: checked.issues,
      valid: true,
      status: 'saved',
      savedRevision: revision,
      updatedAt: new Date().toISOString(),
    };
    this.#store.put(saved);
    this.#announce(saved);
    // K-429: the editor's save is logged at the gate; an agent's has no route.
    if (options.origin === 'agent')
      roles?.record('shared_write', { userId: who, route, targetId: draft.id });
    for (const g of guarded)
      try {
        g.afterSave?.();
      } catch {
        // The library write stands; a failed record never undoes it.
      }
    this.#notify(this.#saved, saved);
    return saved;
  }

  /**
   * K-429: is saving to the library closed for this conversation's person (a Test mühendisi)?
   * Asked before an agent puts the save's approval question: nobody approves what cannot happen.
   */
  agentSaveClosed(conversationId: string): boolean {
    return this.#roles?.limitsWork({ conversationId }) === true;
  }

  /** #437 (K-311): adds a check run before every skill or agent save; returns the remover. */
  addSaveGuard(guard: DraftSaveGuard): () => void {
    this.#saveGuards.add(guard);
    return () => this.#saveGuards.delete(guard);
  }

  /** FAZ 8: called after a skill or agent draft was saved to the library; returns the remover. */
  onSaved(listener: (draft: WorkspaceDraft) => void): () => void {
    this.#saved.add(listener);
    return () => this.#saved.delete(listener);
  }

  /**
   * FAZ 8 #422: called after a draft's content changed (any writer: the user's `PUT`, a merged
   * proposal, an agent's write); returns the remover.
   */
  onChanged(listener: (draft: WorkspaceDraft) => void): () => void {
    this.#changed.add(listener);
    return () => this.#changed.delete(listener);
  }

  /**
   * FAZ 8 #421: called after the user decided on a proposal (its merged text, if any, is already
   * written) or a newer agent proposal superseded it; returns the remover.
   */
  onProposalDecided(
    listener: (draft: WorkspaceDraft, proposal: DraftProposal) => void,
  ): () => void {
    this.#decided.add(listener);
    return () => this.#decided.delete(listener);
  }

  #notifyDecided(draft: WorkspaceDraft, proposal: DraftProposal): void {
    for (const listener of this.#decided)
      try {
        listener(draft, proposal);
      } catch {
        // A listener's failure never undoes the decision.
      }
  }
}
