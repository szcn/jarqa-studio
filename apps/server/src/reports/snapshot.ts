/**
 * Run snapshot (`docs/REPORTS.md`, "Anlık görüntü"): what a run started with, kept so that a
 * later edit or deletion of a skill or an agent never changes an old report.
 *
 * Capture listens on the event path instead of living inside the engine: `run.created` (the run
 * row exists, nothing was executed yet) records the task, the environment as it is at that
 * moment, the agent and skill versions WITH their content, and the conversation's plan;
 * the first step of an agent that was not recorded yet adds that agent (a delegated expert);
 * the terminal `run.state` fills what was unknown at the start and locks the row.
 */
import {
  isRunTerminal,
  SNAPSHOT_ABSENT_NOTE,
  SNAPSHOT_CAPTURE_FAILED_NOTE,
  SNAPSHOT_CURRENT_NOTE,
  TestPlan,
} from '@studio/contracts';
import type {
  AgentRun,
  ExecutionEvent,
  RunSnapshot,
  SnapshotDefinition,
  SnapshotDefinitionContent,
  TestRun,
} from '@studio/contracts';
import type { Logger } from '../logger.ts';
import { sanitizeText } from './sanitize.ts';
import { sha256Of } from './store.ts';
import type { DefinitionFileRef, DefinitionRow, ReportStore } from './store.ts';

/** Supporting files of a skill kept with the snapshot: text only, bounded. */
const FILES_MAX = 40;
const FILES_TOTAL_MAX_BYTES = 2 * 1024 * 1024;

export interface CurrentDefinition {
  revision: number;
  version: string | null;
  title: string | null;
  markdown: string;
}

/** The definition library as the snapshot needs it; adapters over the skill and agent services. */
export interface DefinitionSource {
  /** The definition as it is now; undefined when it does not exist. */
  current(kind: 'agent' | 'skill', name: string): CurrentDefinition | undefined;
  /** The content of one revision; undefined when that revision is not kept any more. */
  revision(kind: 'agent' | 'skill', name: string, revision: number): string | undefined;
  /** Supporting text files of a skill as they are now (never the main file). */
  files(name: string): { path: string; content: string }[];
  /** Skills assigned to an agent in its current definition. */
  assignedSkills(agentId: string): string[];
}

export interface SnapshotDeps {
  store: ReportStore;
  runs: { getRun(id: string): TestRun | undefined };
  definitions: DefinitionSource;
  agentRuns: {
    get(id: string): AgentRun | undefined;
    listByConversation(conversationId: string): AgentRun[];
  };
  logger: Logger;
}

export class SnapshotService {
  readonly #d: SnapshotDeps;
  /** Agents already recorded per live run, so a step event costs one lookup. */
  readonly #seen = new Map<string, Set<string>>();

  constructor(deps: SnapshotDeps) {
    this.#d = deps;
  }

  /** Bus subscriber. Never throws: a snapshot problem must not disturb the run. */
  onEvent(event: ExecutionEvent): void {
    try {
      if (event.type === 'run.created') this.#captureOrNote(event.payload.runId);
      else if (event.type === 'run.step.updated' || event.type === 'run.case.updated') {
        const agentId = event.payload.agentId;
        if (agentId !== null && agentId !== undefined && agentId !== '')
          this.#noteAgent(event.payload.runId, agentId);
      } else if (event.type === 'run.state' && isRunTerminal(event.payload.state))
        this.finalize(event.payload.runId);
    } catch (err) {
      this.#d.logger.error({ err, type: event.type }, 'run snapshot could not be updated');
    }
  }

  /* ------------------------------ capture ------------------------------ */

  /**
   * A capture that fails leaves no snapshot; the run's agents and skills are still written as
   * unrecorded definition rows (name, version, revision from the run record), so the run's
   * report says "capture failed", not "before FAZ 6", and lists what it ran with.
   */
  #captureOrNote(runId: string): void {
    try {
      this.capture(runId);
    } catch (err) {
      this.#d.logger.error({ err, runId }, 'run snapshot could not be captured');
      try {
        const run = this.#d.runs.getRun(runId);
        if (run) for (const row of this.#rowsFromRun(run)) this.#d.store.insertDefinition(row);
      } catch (inner) {
        this.#d.logger.error({ err: inner, runId }, 'run definitions could not be noted either');
      }
    }
  }

  /** Idempotent: the first capture of a run wins. */
  capture(runId: string): void {
    const { store } = this.#d;
    const run = this.#d.runs.getRun(runId);
    if (!run || store.getSnapshot(runId)) return;
    const now = new Date().toISOString();
    const source = run.rerunOf !== null ? store.getSnapshot(run.rerunOf) : undefined;
    const driver = run.agentRunId !== null ? this.#d.agentRuns.get(run.agentRunId) : undefined;
    // The run's plan is one written for it: after the conversation's previous run ended and
    // before this one was created. An older plan belonged to an earlier run.
    const draft =
      run.mode === 'agent' && run.conversationId !== null
        ? this.#plan(run.conversationId, {
            after: store.previousRunEnd(run.conversationId, run.id, run.createdAt),
            until: run.createdAt,
            activeOnly: true,
          })
        : null;
    store.transaction(() => {
      store.insertSnapshot({
        runId,
        capturedAt: now,
        // Masked once more: a credential the user wrote into the task is not kept a second time.
        task: sanitizeText(run.task),
        title: sanitizeText(run.title),
        environmentJson: JSON.stringify(run.environment),
        browserJson: JSON.stringify(run.browser),
        limitsJson: JSON.stringify(run.limits),
        providerKind: driver?.providerKind ?? null,
        model: driver?.model ?? null,
        // A replay executes what its source recorded: it carries the source's plan.
        planDraftId: draft?.draftId ?? source?.planDraftId ?? null,
        planIteration: draft?.iteration ?? source?.planIteration ?? null,
        plan: draft?.plan ?? source?.plan ?? null,
        planCapturedAt: draft ? now : (source?.planCapturedAt ?? null),
        planPhase: draft ? 'at_start' : (source?.planPhase ?? null),
        inheritedFrom: run.rerunOf,
        finalizedAt: null,
      });
      if (run.rerunOf !== null) {
        // The recorded versions of the source, not whatever the definitions are today.
        store.copyDefinitions(run.rerunOf, runId);
        return;
      }
      for (const agent of run.agents)
        this.#record(runId, {
          kind: 'agent',
          name: agent.id,
          agentId: '',
          title: agent.name,
          version: agent.version,
          revision: driver?.agentId === agent.id ? driver.agentRevision : null,
          at: now,
        });
      for (const skill of run.skills)
        this.#record(runId, {
          kind: 'skill',
          name: skill.name,
          agentId: skill.agentId ?? '',
          title: null,
          version: skill.version,
          revision: skill.revision,
          at: now,
        });
    });
    this.#seen.set(runId, new Set(run.agents.map((agent) => agent.id)));
  }

  /** An agent executed in the run that its start did not list: a delegated expert. */
  #noteAgent(runId: string, agentId: string): void {
    let seen = this.#seen.get(runId);
    if (!seen) {
      // After a restart, or for a run that began before this process: rebuild from the table.
      if (!this.#d.store.getSnapshot(runId)) return;
      seen = new Set(
        this.#d.store
          .listDefinitions(runId)
          .filter((row) => row.kind === 'agent')
          .map((row) => row.name),
      );
      this.#seen.set(runId, seen);
    }
    if (seen.has(agentId)) return;
    seen.add(agentId);
    const run = this.#d.runs.getRun(runId);
    if (!run || run.mode !== 'agent') return;
    const now = new Date().toISOString();
    // The agent run that is executing right now knows the exact revisions it was given.
    const agentRun =
      run.conversationId === null
        ? undefined
        : this.#d.agentRuns
            .listByConversation(run.conversationId)
            .filter((item) => item.agentId === agentId && item.status === 'running')
            .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
    this.#d.store.transaction(() => {
      this.#record(runId, {
        kind: 'agent',
        name: agentId,
        agentId: '',
        title: agentRun?.agentName ?? null,
        version: null,
        revision: agentRun?.agentRevision ?? null,
        at: now,
      });
      const skills =
        agentRun?.skills ??
        this.#d.definitions
          .assignedSkills(agentId)
          .map((name) => ({ name, revision: null as number | null }));
      for (const skill of skills)
        this.#record(runId, {
          kind: 'skill',
          name: skill.name,
          agentId,
          title: null,
          version: null,
          revision: skill.revision,
          at: now,
        });
    });
  }

  #record(
    runId: string,
    input: {
      kind: 'agent' | 'skill';
      name: string;
      agentId: string;
      title: string | null;
      version: string | null;
      revision: number | null;
      at: string;
    },
  ): void {
    const { store, definitions } = this.#d;
    if (store.hasDefinition(runId, input.kind, input.name, input.agentId)) return;
    let content: string | undefined;
    let revision = input.revision;
    let version = input.version;
    let title = input.title;
    let files: DefinitionFileRef[] = [];
    try {
      const current = definitions.current(input.kind, input.name);
      if (revision === null && current) revision = current.revision;
      if (current && revision === current.revision) {
        content = current.markdown;
        version ??= current.version;
        title ??= current.title;
        // Supporting files are not versioned: they are only exact for the current revision.
        if (input.kind === 'skill') files = this.#files(input.name);
      } else if (revision !== null)
        content = definitions.revision(input.kind, input.name, revision);
      title ??= current?.title ?? null;
    } catch (err) {
      this.#d.logger.warn(
        { err, runId, kind: input.kind, name: input.name },
        'definition content could not be read for the run snapshot',
      );
    }
    const blob = content === undefined ? null : store.putBlob(content);
    const row: DefinitionRow = {
      runId,
      kind: input.kind,
      name: input.name,
      agentId: input.agentId,
      title,
      version,
      revision,
      sha256: blob?.sha256 ?? null,
      sizeBytes: blob?.sizeBytes ?? null,
      files,
      recorded: blob !== null,
      capturedAt: input.at,
    };
    store.insertDefinition(row);
  }

  #files(name: string): DefinitionFileRef[] {
    const refs: DefinitionFileRef[] = [];
    let total = 0;
    for (const file of this.#d.definitions.files(name).slice(0, FILES_MAX)) {
      total += Buffer.byteLength(file.content, 'utf8');
      if (total > FILES_TOTAL_MAX_BYTES) break;
      refs.push({ path: file.path, ...this.#d.store.putBlob(file.content) });
    }
    return refs;
  }

  #plan(
    conversationId: string,
    window: { after: string | null; until: string; activeOnly: boolean },
  ): { draftId: string; iteration: number; plan: TestPlan } | null {
    const draft = this.#d.store.planRevisionBetween(conversationId, window);
    if (!draft) return null;
    try {
      const parsed = TestPlan.safeParse(JSON.parse(draft.content));
      return parsed.success
        ? { draftId: draft.draftId, iteration: draft.iteration, plan: parsed.data }
        : null;
    } catch {
      return null;
    }
  }

  /** The run ended: fill the model and a plan submitted while it was live, then lock. */
  finalize(runId: string): void {
    const { store } = this.#d;
    this.#seen.delete(runId);
    const snapshot = store.getSnapshot(runId);
    if (!snapshot || snapshot.finalizedAt !== null) return;
    const run = this.#d.runs.getRun(runId);
    if (!run) return;
    const now = new Date().toISOString();
    // The driving agent run may have been detached while the run waited for an answer; the
    // conversation's top-level run of the run's own agent is then the one that drove it.
    // Bounded by the run's own lifetime, also when this runs at a later startup.
    const end = run.finishedAt ?? now;
    let driver = run.agentRunId !== null ? this.#d.agentRuns.get(run.agentRunId) : undefined;
    if (!driver && run.mode === 'agent' && run.conversationId !== null)
      driver = this.#d.agentRuns
        .listByConversation(run.conversationId)
        .filter(
          (item) =>
            item.parentRunId === null &&
            item.startedAt <= end &&
            (item.finishedAt === null || item.finishedAt >= run.createdAt),
        )
        .filter((item) => run.agents.some((agent) => agent.id === item.agentId))
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
    const draft =
      snapshot.plan === null && run.mode === 'agent' && run.conversationId !== null
        ? // A plan submitted while the run was live.
          this.#plan(run.conversationId, { after: run.createdAt, until: end, activeOnly: false })
        : null;
    store.finalizeSnapshot(
      runId,
      {
        providerKind: driver?.providerKind ?? null,
        model: driver?.model ?? null,
        plan: draft ? { ...draft, capturedAt: now } : null,
      },
      now,
    );
  }

  /**
   * Startup: runs a dead process left without a locked snapshot. A run that ended while the
   * process was going down is locked as it is.
   */
  recover(terminalRunIds: readonly string[]): void {
    for (const runId of terminalRunIds)
      try {
        this.finalize(runId);
      } catch (err) {
        this.#d.logger.warn({ err, runId }, 'run snapshot could not be finalized at startup');
      }
  }

  /* ------------------------------ read model ------------------------------ */

  #describe(row: DefinitionRow): SnapshotDefinition {
    let current: CurrentDefinition | undefined;
    try {
      current = this.#d.definitions.current(row.kind, row.name);
    } catch {
      current = undefined;
    }
    const currentSha = current ? sha256Of(current.markdown) : null;
    const drift: SnapshotDefinition['drift'] = !current
      ? 'deleted'
      : row.sha256 !== null
        ? row.sha256 === currentSha
          ? 'same'
          : 'changed'
        : row.revision !== null && row.revision !== current.revision
          ? 'changed'
          : 'unknown';
    const source: SnapshotDefinition['source'] = row.recorded
      ? 'recorded'
      : current
        ? 'current'
        : 'unavailable';
    return {
      kind: row.kind,
      name: row.name,
      title: row.title ?? (source === 'current' ? (current?.title ?? null) : null),
      version: row.version,
      revision: row.revision,
      agentId: row.agentId === '' ? null : row.agentId,
      sha256: row.sha256,
      sizeBytes: row.sizeBytes,
      source,
      note:
        source === 'recorded'
          ? null
          : source === 'current'
            ? SNAPSHOT_CURRENT_NOTE
            : 'kayıt anında saklanmamıştı ve tanım artık yok',
      capturedAt: row.capturedAt,
      drift,
      currentRevision: current?.revision ?? null,
      currentVersion: current?.version ?? null,
    };
  }

  /** Rows of a run; for a run older than the definitions table, from the run record itself. */
  #rows(run: TestRun): DefinitionRow[] {
    const rows = this.#d.store.listDefinitions(run.id);
    return rows.length > 0 ? rows : this.#rowsFromRun(run);
  }

  #rowsFromRun(run: TestRun): DefinitionRow[] {
    const base = { runId: run.id, sha256: null, sizeBytes: null, files: [], recorded: false };
    return [
      ...run.agents.map((agent): DefinitionRow => ({
        ...base,
        kind: 'agent',
        name: agent.id,
        agentId: '',
        title: agent.name,
        version: agent.version,
        revision: null,
        capturedAt: null,
      })),
      ...run.skills.map((skill): DefinitionRow => ({
        ...base,
        kind: 'skill',
        name: skill.name,
        agentId: skill.agentId ?? '',
        title: null,
        version: skill.version,
        revision: skill.revision,
        capturedAt: null,
      })),
    ];
  }

  #since: string | null | undefined;

  /** A run recorded once snapshots existed and still has none: its capture failed. */
  #absentReason(run: TestRun): 'before_faz6' | 'capture_failed' {
    if (this.#since === undefined) this.#since = this.#d.store.snapshotsSince();
    return this.#since !== null && run.createdAt >= this.#since ? 'capture_failed' : 'before_faz6';
  }

  get(run: TestRun): RunSnapshot {
    const row = this.#d.store.getSnapshot(run.id);
    const definitions = this.#rows(run).map((item) => this.#describe(item));
    const plan =
      row && row.plan !== null && row.planDraftId !== null && row.planIteration !== null
        ? {
            draftId: row.planDraftId,
            iteration: row.planIteration,
            capturedAt: row.planCapturedAt ?? row.capturedAt,
            phase: row.planPhase ?? ('at_start' as const),
            plan: row.plan,
          }
        : null;
    const absentReason = row ? null : this.#absentReason(run);
    return {
      runId: run.id,
      status: row ? 'recorded' : 'absent',
      note:
        absentReason === null
          ? null
          : absentReason === 'capture_failed'
            ? SNAPSHOT_CAPTURE_FAILED_NOTE
            : SNAPSHOT_ABSENT_NOTE,
      absentReason,
      capturedAt: row?.capturedAt ?? null,
      task: row?.task ?? sanitizeText(run.task),
      title: row?.title ?? sanitizeText(run.title),
      environment: row
        ? (JSON.parse(row.environmentJson) as RunSnapshot['environment'])
        : run.environment,
      browser: row ? (JSON.parse(row.browserJson) as RunSnapshot['browser']) : run.browser,
      limits: row ? (JSON.parse(row.limitsJson) as RunSnapshot['limits']) : run.limits,
      provider: { kind: row?.providerKind ?? null, model: row?.model ?? null },
      agents: definitions.filter((item) => item.kind === 'agent'),
      skills: definitions.filter((item) => item.kind === 'skill'),
      plan,
      scope: plan
        ? { inScope: plan.plan.scope.inScope, outOfScope: plan.plan.scope.outOfScope }
        : null,
      inheritedFrom: row?.inheritedFrom ?? null,
    };
  }

  /** The definition text as recorded; for an unrecorded one the current text, labelled so. */
  content(
    run: TestRun,
    kind: 'agent' | 'skill',
    name: string,
  ): SnapshotDefinitionContent | undefined {
    const row = this.#rows(run).find((item) => item.kind === kind && item.name === name);
    if (!row) return undefined;
    const definition = this.#describe(row);
    let markdown: string | null = null;
    if (row.sha256 !== null) markdown = this.#d.store.getBlob(row.sha256) ?? null;
    else if (definition.source === 'current')
      try {
        markdown = this.#d.definitions.current(kind, name)?.markdown ?? null;
      } catch {
        markdown = null;
      }
    return { definition, markdown };
  }

  /** Raw rows, for the rerun plan. */
  rows(run: TestRun): DefinitionRow[] {
    return this.#rows(run);
  }
}
