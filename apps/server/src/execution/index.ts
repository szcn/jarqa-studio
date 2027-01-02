import { readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import type {
  Evidence,
  RunAppBuild,
  RunKnowledge,
  RunLimits,
  RunSource,
  RunSourceNote,
} from '@studio/contracts';
import { DEFAULT_EXECUTION_CONFIG, guardsOf } from '../config.ts';
import type { Config } from '../config.ts';
import type { Roles } from '../identity/roles.ts';
import { NotFoundError } from '../errors.ts';
import type { EventBus } from '../events/bus.ts';
import type { Logger } from '../logger.ts';
import type { CapacityGate } from '../capacity.ts';
import { DEFAULT_RUN_LIMITS, ExecutionEngine } from './engine.ts';
import type { RunTools } from './engine-api.ts';
import { EnvironmentService, httpProbe } from './environments.ts';
import { EnvironmentSecrets } from './environment-secrets.ts';
import type { SecretStore } from './environment-secrets.ts';
import type { ReachabilityProbe } from './environments.ts';
import { EvidenceStore } from './evidence-store.ts';
import type { EvidenceContent, RetentionResult } from './evidence-store.ts';
import { StudioOrigins } from './policy.ts';
import type { HostLookup } from './policy.ts';
import type { BrowserEngine, HttpEngine } from './ports.ts';
import { RunStore } from './store.ts';

export { ExecutionEngine, DEFAULT_RUN_LIMITS } from './engine.ts';
export { ExecutionRefusal } from './engine-api.ts';
export type {
  ParallelLimits,
  ReverifyOutcome,
  ReverifyRequest,
  RunCaller,
  RunGraphBinding,
  RunTools,
} from './engine-api.ts';
export { DataScopeLocks, graphTaskHolder } from './data-scope.ts';
export { EnvironmentService } from './environments.ts';
export { EnvironmentSecrets } from './environment-secrets.ts';
export type { SecretStore } from './environment-secrets.ts';
export { EvidenceStore } from './evidence-store.ts';
export { RunStore } from './store.ts';

export interface ExecutionOptions {
  sqlite: BetterSqlite3.Database;
  bus: EventBus;
  logger: Logger;
  /** `port`, `allowedOrigins` (Studio's own addresses) and `execution` (ceilings, retention). */
  config: Config;
  dataDir: string;
  browser: BrowserEngine;
  http: HttpEngine;
  /** Stops the agent run driving a run the user stopped. */
  cancelAgentRun(agentRunId: string): Promise<void> | void;
  /** K-419: the container's memory; absent: only the count settings apply. */
  capacity?: CapacityGate | undefined;
  /** A run reached a terminal state by any path: its open questions are closed by the caller. */
  onRunEnded?(runId: string): void;
  /** C-03: stops the agent chain's time limits while a run is paused or waiting (K-131). */
  holdAgentClock?(agentRunId: string): () => void;
  /** Reachability check of `preparing`; defaults to a real GET with a short timeout. */
  probe?: ReachabilityProbe;
  /** Name resolution for the "is this Studio itself?" check (default: the system resolver). */
  lookup?: HostLookup;
  /** Per-run ceilings; defaults to 30 min, 400 steps, 200 MB. */
  limits?: Partial<RunLimits>;
  /**
   * K-320: where environment vault values live (the OS keychain in the shipped server; tests
   * inject an in-memory store). Without it environments have no vault.
   */
  secretStore?: SecretStore;
  /** K-359: the knowledge settings in force for a conversation; written on its runs' records. */
  knowledgeOf?(conversationId: string): RunKnowledge | null;
  /** The mobile builds an agent run has installed so far; written on the test run it starts. */
  appBuildsOf?(agentRunId: string): RunAppBuild[];
  /** K-441: the sources read for the caller before its test run existed. */
  sourcesOf?(caller: { agentRunId: string | null; conversationId: string | null }): {
    sources: RunSource[];
    notes: RunSourceNote[];
  };
  /** K-385: the version of an app installed on a device; null when it cannot be read. */
  appVersion?(target: { device: string; app: string }): Promise<string | null>;
  /** K-429: the installation's roles; absent = none. */
  roles?: Roles | undefined;
}

/**
 * K-330 (`STUDIO_GUARDS=off`): a run's own ceilings in skill mode: none in practice. A week and a
 * million steps only keep the numbers finite (timers, the run record's schema).
 */
export const SKILL_MODE_RUN_LIMITS = {
  maxDurationMs: 7 * 24 * 60 * 60 * 1000,
  maxSteps: 1_000_000,
};

/** C-04 (K-132): where the browser engine keeps Playwright's live trace parts and downloads. */
export function browserArtifactsRoot(dataDir: string): string {
  return path.join(dataDir, 'workspaces', 'browser');
}

export interface WorkspaceCleanup {
  /** Run work directories (`workspaces/runs/<id>`) of runs that are not live. */
  runDirs: number;
  /** Browser artifact directories (`workspaces/browser/*`) of earlier processes. */
  browserDirs: number;
}

/**
 * Startup (after the dead runs were closed): what a process that died left on disk goes. A run
 * work directory can hold an unmasked trace zip or an upload; a browser artifact directory the
 * live trace parts with every typed value. Only runs that are live in THIS process keep theirs
 * (none at startup; the data directory lock rules out another process).
 */
export function removeStaleWorkspaces(
  dataDir: string,
  liveRunIds: ReadonlySet<string>,
): WorkspaceCleanup {
  const result: WorkspaceCleanup = { runDirs: 0, browserDirs: 0 };
  const runsDir = path.join(dataDir, 'workspaces', 'runs');
  for (const name of listDir(runsDir)) {
    if (liveRunIds.has(name)) continue;
    rmSync(path.join(runsDir, name), { recursive: true, force: true });
    result.runDirs += 1;
  }
  const browserDir = browserArtifactsRoot(dataDir);
  for (const name of listDir(browserDir)) {
    rmSync(path.join(browserDir, name), { recursive: true, force: true });
    result.browserDirs += 1;
  }
  return result;
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

/** Evidence records one report build checks for a vanished file (a `lstat` each). */
export const EVIDENCE_PROBE_MAX = 10_000;

/** FAZ 4's execution side, wired. One per app instance. */
export interface Execution {
  /** What the agent tools call. */
  readonly tools: RunTools;
  /** Control (pause, resume, stop, rerun, instructions) and queries for the routes. */
  readonly runs: ExecutionEngine;
  readonly environments: EnvironmentService;
  /** K-320: the environments' own vaults; null without a secret store. */
  readonly secrets: EnvironmentSecrets | null;
  readonly evidence: {
    /** Metadata; 404 when unknown. */
    get(id: string): Evidence;
    /** `range`: inclusive byte window; `sizeBytes` in the answer is still the whole file. */
    open(evidence: Evidence, range?: { start: number; end: number }): EvidenceContent;
    /**
     * FAZ 6: marks the run's evidence records whose file is gone (`lstat`, at most
     * `EVIDENCE_PROBE_MAX` records, oldest first). Returns how many were marked.
     */
    probeRun(runId: string): number;
    /** FAZ 6: cheap stamp of the run's evidence directories (`EvidenceStore.directoryStamp`). */
    directoryStamp(runId: string): string;
  };
  readonly store: RunStore;
  /** The port the server really listens on is one of Studio's own addresses. */
  addStudioPort(port: number): void;
  /**
   * Startup: dead runs become `error`, their work directories and earlier browser artifacts
   * are removed (C-04), then old evidence files.
   */
  recover(): { runs: number; workspaces: WorkspaceCleanup; retention: RetentionResult };
  /** Ends every live run and closes every session and the browser. */
  /** A-02: closes the live runs; after `timeoutMs` the browser is killed so they settle. */
  shutdown(timeoutMs?: number): Promise<void>;
}

export function createExecution(options: ExecutionOptions): Execution {
  const settings = { ...DEFAULT_EXECUTION_CONFIG, ...options.config.execution };
  const store = new RunStore(options.sqlite);
  const evidence = new EvidenceStore({ dataDir: options.dataDir, store });
  const studio = new StudioOrigins({
    ports: [options.config.port, settings.webPort],
    origins: options.config.allowedOrigins,
    lookup: options.lookup,
  });
  const environments = new EnvironmentService({
    store,
    bus: options.bus,
    studio,
    proxies: options.config.deployment !== 'pod',
  });
  const secrets = options.secretStore ? new EnvironmentSecrets(options.secretStore) : null;
  if (secrets)
    // A removed environment takes its vault with it.
    environments.onChange((environmentId, environment) => {
      if (environment === null)
        void secrets.removeAll(environmentId).catch((err: unknown) => {
          options.logger.warn(
            { err: err instanceof Error ? err.name : 'unknown', environmentId },
            'environment vault cleanup failed',
          );
        });
    });
  const guardsOff = guardsOf(options.config) === 'off';
  const engine = new ExecutionEngine({
    store,
    evidence,
    environments,
    bus: options.bus,
    logger: options.logger,
    browser: options.browser,
    http: options.http,
    dataDir: options.dataDir,
    ...(options.knowledgeOf ? { knowledgeOf: options.knowledgeOf } : {}),
    ...(options.appBuildsOf ? { appBuildsOf: options.appBuildsOf } : {}),
    ...(options.sourcesOf ? { sourcesOf: options.sourcesOf } : {}),
    ...(options.appVersion ? { appVersion: options.appVersion } : {}),
    probe: options.probe ?? httpProbe,
    cancelAgentRun: options.cancelAgentRun,
    ...(options.onRunEnded ? { onRunEnded: options.onRunEnded } : {}),
    ...(options.holdAgentClock ? { holdAgentClock: options.holdAgentClock } : {}),
    maxConcurrentRuns: settings.maxTestRuns,
    capacity: options.capacity,
    // FAZ 8 (K-259): measured defaults, `STUDIO_MAX_*` overrides; both clamped to the above.
    ...(settings.maxLiveRunsPerConversation !== undefined
      ? { maxLiveRunsPerConversation: settings.maxLiveRunsPerConversation }
      : {}),
    ...(settings.maxConcurrentExecutors !== undefined
      ? { maxConcurrentExecutors: settings.maxConcurrentExecutors }
      : {}),
    // K-330: with guards off a run has no time, step or hold ceiling of its own (the user stops
    // it); the evidence ceiling stays (disk protection). Explicit `limits` (tests) still win.
    holdLimitMs: guardsOff ? SKILL_MODE_RUN_LIMITS.maxDurationMs : settings.runHoldLimitMs,
    limits: {
      ...DEFAULT_RUN_LIMITS,
      ...(guardsOff ? SKILL_MODE_RUN_LIMITS : {}),
      ...options.limits,
    },
    guards: () => guardsOf(options.config),
    roles: options.roles,
    ...(secrets ? { environmentSecrets: secrets } : {}),
  });
  // #508: the names of the environments' vaults, read once, so a skill-mode executor that starts
  // before any run (K-330b fast path) can be told them synchronously.
  if (secrets)
    for (const environment of environments.list())
      void secrets.names(environment.id).catch(() => undefined);
  return {
    tools: engine,
    runs: engine,
    environments,
    secrets,
    evidence: {
      get: (id) => {
        const found = store.getEvidence(id);
        if (!found) throw new NotFoundError('Kanıt bulunamadı');
        return found;
      },
      open: (item, range) => evidence.open(item, range),
      probeRun: (runId) =>
        evidence.probe(
          store.listEvidence(runId, { limit: EVIDENCE_PROBE_MAX }).filter((item) => !item.missing),
        ),
      directoryStamp: (runId) => evidence.directoryStamp(runId),
    },
    store,
    addStudioPort: (port) => studio.addPort(port),
    recover: () => ({
      runs: engine.recover(),
      workspaces: removeStaleWorkspaces(options.dataDir, new Set(store.listLiveRunIds())),
      retention: evidence.applyRetention({
        retentionDays: settings.runRetentionDays,
        maxTotalBytes: settings.evidenceMaxBytes,
      }),
    }),
    shutdown: (timeoutMs) => engine.shutdown(timeoutMs),
  };
}
