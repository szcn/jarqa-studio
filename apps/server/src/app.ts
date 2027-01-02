import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { LogController } from 'fastify';
import { API_PREFIX, HEARTBEAT_INTERVAL_MS, proxyUrl } from '@studio/contracts';
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Environment, EnvironmentProxy, ServerMessage } from '@studio/contracts';
import { ClockHolds } from './agents/clock-holds.ts';
import { createAgentSystem } from './agents/index.ts';
import {
  chromiumExecutable,
  playwrightMcp,
  removeStaleSkillWorkspaces,
} from './agents/skill-workspace.ts';
import type { SkillModeSettings } from './agents/skill-workspace.ts';
import { appBuildsOf, guardsOf, KNOWLEDGE_KEYCHAIN_ACCOUNT, sourcesOf } from './config.ts';
import type { Config } from './config.ts';
import type { StudioContext } from './context.ts';
import { ConversationEngine } from './conversations/engine.ts';
import type { EngineTimeouts } from './conversations/engine.ts';
import { openDatabase } from './db/connection.ts';
import type { DatabaseHandle } from './db/connection.ts';
import { acquireInstanceLock } from './db/instance-lock.ts';
import { ConversationStore } from './db/conversations-store.ts';
import { EventStore } from './db/events-store.ts';
import { DraftsRepository } from './db/drafts-repo.ts';
import { MetadataRepository } from './db/metadata-repo.ts';
import { PreferencesRepository } from './db/preferences-repo.ts';
import { clientErrorHandler, errorHandler } from './errors.ts';
import { EventBus } from './events/bus.ts';
import { BrowserSandbox } from './execution/browser/sandbox.ts';
import { createBrowserEngine } from './execution/browser/index.ts';
import { createHttpEngine } from './execution/http/index.ts';
import { browserArtifactsRoot, createExecution } from './execution/index.ts';
import { RunLine } from './execution/run-line.ts';
import type { SecretStore } from './execution/index.ts';
import { environmentVaultContributor } from './execution/environment-vault-context.ts';
import { KeychainJiraSecrets } from './jira/credentials.ts';
import { loadBrand } from './brand.ts';
import {
  Capacity,
  DEFAULT_ADMIT_PERCENT,
  DEFAULT_AGENT_MEMORY_MB,
  DEFAULT_RUN_MEMORY_MB,
} from './capacity.ts';
import { createReports, listVerdicts } from './reports/index.ts';
import { createJira } from './jira/index.ts';
import type { JiraOptions } from './jira/index.ts';
import { createComposition, jiraFocusPort } from './composition/index.ts';
import { registerCompositionRoutes } from './routes/compositions.ts';
import { jiraSearchAnchor } from './knowledge/anchor.ts';
import { createKnowledge, knowledgeKeyEntry } from './knowledge/index.ts';
import type { KnowledgeOptions } from './knowledge/index.ts';
import { knowledgeToolModule } from './knowledge/agent-tools.ts';
import { knowledgePlanPort } from './knowledge/plan-port.ts';
import { createGraphSystem, resolveParallelPolicy } from './orchestrator/index.ts';
import { registerGraphRoutes } from './routes/graphs.ts';
import { registerJiraRoutes } from './routes/jira.ts';
import { registerKnowledgeRoutes } from './routes/knowledge.ts';
import { registerKnowledgeGatewayRoutes } from './routes/knowledge-gateway.ts';
import { registerReportRoutes } from './routes/reports.ts';
import { registerReviewRoutes } from './routes/reviews.ts';
import {
  createReview,
  reviewAgents,
  reviewReverifyEngine,
  reviewRunSource,
} from './review/index.ts';
import { reviewReverifyToolModule, reviewToolModule } from './review/tools.ts';
import type { ExecutionOptions } from './execution/index.ts';
import { closeEventClients, registerEventsSocket, WS_MAX_CLIENT_PAYLOAD } from './events/ws.ts';
import { registerCompression } from './http/compress.ts';
import { settledWithin, SHUTDOWN_GRACE_MS } from './shutdown.ts';
import { adminKeysFile, registerSecurity, requestIdFor } from './http/security.ts';
import { registerStatic } from './http/static.ts';
import { createLogger } from './logger.ts';
import type { Logger } from './logger.ts';
import { ensurePrivateDir, SERVER_VERSION } from './paths.ts';
import { AnthropicApiProvider } from './providers/anthropic-api.ts';
import { claudeEnvironment, ClaudeCodeProvider } from './providers/claude-code.ts';
import {
  EncryptedFileBackend,
  keychainBackend,
  secretStoreFile,
  takeSecretKey,
} from './secrets/backend.ts';
import type { SecretBackend } from './secrets/backend.ts';
import { currentActor } from './identity/actor.ts';
import { ClaudeAccounts } from './identity/claude-accounts.ts';
import { IdentityStore } from './identity/store.ts';
import { Ownership } from './identity/ownership.ts';
import { Roles } from './identity/roles.ts';
import { registerDeviceRoutes } from './routes/devices.ts';
import { registerDeviceBridgeRoutes } from './routes/device-bridge.ts';
import { registerTestAppRoutes } from './routes/test-apps.ts';
import { TestAppService } from './test-apps/service.ts';
import type { TestAppServiceOptions } from './test-apps/service.ts';
import { DeviceBridge } from './device-bridge/index.ts';
import { deviceBridgeToolModule } from './device-bridge/tools.ts';
import type { HubOptions } from './device-bridge/hub.ts';
import { McpKeys } from './identity/mcp-keys.ts';
import { AdminKeys } from './identity/admin-keys.ts';
import { registerExternalRoutes } from './routes/external.ts';
import { registerFixRoutes } from './routes/fixes.ts';
import { FixService } from './fixes/service.ts';
import { FixStore } from './fixes/store.ts';
import { registerMeRoutes } from './routes/me.ts';
import { registerSkillKnowledgeRoutes } from './routes/skill-knowledge.ts';
import { ProviderRegistry } from './providers/registry.ts';
import type { AIProvider, CredentialStore } from './providers/types.ts';
import { registerAgentRunRoutes } from './routes/agent-runs.ts';
import { registerMcpConnectionRoutes } from './routes/mcp-connections.ts';
import { registerAccountAcquisitionRoutes } from './routes/account-acquisitions.ts';
import { registerAppBuildRoutes } from './routes/app-builds.ts';
import { registerSourceRoutes } from './routes/sources.ts';
import { FigmaClient } from './sources/figma.ts';
import { DesignTokens, SourcesService } from './sources/service.ts';
import { ZeplinClient } from './sources/zeplin.ts';
import type { IssueSourcesPort } from './sources/types.ts';
import { registerSlackRoutes } from './routes/slack.ts';
import { createSlack } from './slack/index.ts';
import type { SlackOverrides } from './slack/index.ts';
import { registerSkillSessionRoutes } from './routes/skill-sessions.ts';
import { SkillFrames, type SkillFramesOptions } from './agents/skill-frames.ts';
import { findAdb } from './app-builds/adb.ts';
import { appBuildToolModule, createAppBuilds } from './app-builds/index.ts';
import { AndroidDevices, parseNets } from './devices/android.ts';
import { createAppVersionReader } from './devices/app-version.ts';
import { SkillSessions } from './agents/skill-session.ts';
import { accountToolModule, createAccountAcquisition } from './accounts/index.ts';
import type { AccountAcquisitionOverrides } from './accounts/index.ts';
import { BitriseClient, BitriseToken } from './app-builds/bitrise.ts';
import { loadBuildDefinitions } from './app-builds/definitions.ts';
import type { BitriseRefsSource } from './app-builds/types.ts';
import { McpService } from './mcp/service.ts';
import { registerAgentRoutes } from './routes/agents.ts';
import { registerConversationRoutes } from './routes/conversations.ts';
import { registerDraftRoutes } from './routes/drafts.ts';
import { registerEnvironmentRoutes } from './routes/environments.ts';
import { registerAdminVaultRoutes } from './routes/admin-vault.ts';
import { registerEventLogRoutes } from './routes/events.ts';
import { registerPreferenceRoutes } from './routes/preferences.ts';
import { registerProviderRoutes } from './routes/providers.ts';
import { registerSkillRoutes } from './routes/skills.ts';
import { registerSystemRoutes } from './routes/system.ts';
import { registerTestRunRoutes } from './routes/test-runs.ts';
import { registerWorkspaceRoutes } from './routes/workspace.ts';
import { registerWorkspaceViewRoutes } from './routes/workspace-view.ts';
import { createWorkspaceView } from './workspace-view/index.ts';
import { createSkillService } from './skills/index.ts';

export const BODY_LIMIT_BYTES = 256 * 1024;

export interface BuildAppOptions {
  config: Config;
  /** Defaults to a logger writing to stdout and `<dataDir>/logs/server.log`. */
  logger?: Logger;
  heartbeatIntervalMs?: number;
  eventBufferSize?: number;
  /** Most events one reconnecting client gets from the persistent log before a resync. */
  maxEventLogReplay?: number;
  /** Concurrent event stream connections; further upgrades get a 503. */
  maxEventClients?: number;
  /** Override for tests. */
  migrationsDir?: string;
  /**
   * Model runtimes. Defaults to the real ones (installed Claude Code, Anthropic API key).
   * Tests inject their own; there is no fake provider in the shipped code.
   */
  providers?: AIProvider[];
  /** Where the optional API key lives. Defaults to the secret backend's entry. */
  credentials?: CredentialStore;
  /**
   * K-342: where secret values live. Defaults to `config.secretStore`: the macOS keychain, or
   * the encrypted file opened with `STUDIO_SECRET_KEY` (taken from, and removed from, the
   * process environment).
   */
  secretBackend?: SecretBackend;
  engineTimeouts?: Partial<EngineTimeouts>;
  /** K-330: the Playwright MCP launcher of skill mode (tests: none or a stub). */
  skillModePlaywright?: SkillModeSettings['playwright'];
  /** Tests: the device bridge hub's waits. */
  deviceBridgeHub?: Partial<HubOptions>;
  /** Tests: how often the retests of fix requests are looked at (`FixServiceOptions.tickMs`). */
  fixTickMs?: number;
  /** K-391, tests: the test apps' file reader, clock, free disk space and chunk length. */
  testApps?: Pick<TestAppServiceOptions, 'inspect' | 'now' | 'freeBytes' | 'chunkBytes'>;
  /** K-372: the Android devices beside the server (tests: one with a stand-in adb). */
  androidDevices?: AndroidDevices;
  /** A-02: shutdown budget (default `SHUTDOWN_GRACE_MS`); tests make it short. */
  shutdownGraceMs?: number;
  /**
   * Execution engine parts. Defaults to the real browser (Playwright) and HTTP engines, a real
   * reachability probe and the standard ceilings; tests inject their own.
   */
  execution?: Partial<
    Pick<ExecutionOptions, 'browser' | 'http' | 'probe' | 'limits' | 'lookup' | 'appVersion'>
  >;
  /**
   * Jira (FAZ 7). Defaults to the OS keychain and the real network; tests inject an in-memory
   * secret store (never the real keychain) and may switch test mode on.
   */
  jira?: JiraOptions;
  /**
   * K-320: where environment vault values live. Defaults to the OS keychain (same mechanism as
   * the Jira token); tests inject an in-memory store (never the real keychain).
   */
  environmentSecrets?: SecretStore;
  /** K-333: test seams of the account acquisition (fake test DB reader, poster, definitions). */
  accountAcquisition?: AccountAcquisitionOverrides;
  /** Where an issue's Bitrise links come from. Defaults to the Jira service; tests: a stand-in. */
  bitriseRefs?: BitriseRefsSource;
  /** K-441: where an issue's sources come from. Defaults to the Jira service; tests: a stand-in. */
  issueSources?: IssueSourcesPort;
  /** The `adb` that installs mobile builds; null: none. Defaults to this machine's; tests: a mock. */
  appBuildAdb?: string | null;
  /** K-438, tests: the pace of Slack's status message and the waits of its socket. */
  slack?: SlackOverrides;
  /**
   * Company knowledge (FAZ 7.3), only when `config.knowledge.enabled`. Defaults: keychain key,
   * real network, docker profile probe; tests inject an in-process fake Hindsight and probe.
   */
  knowledge?: KnowledgeOptions;
}

const HEALTH_PATH = `${API_PREFIX}/health`;

/** Request logs as usual, except that liveness polling is logged at debug, not info. */
class StudioLogController extends LogController {
  override incomingRequest(request: FastifyRequest, reply: FastifyReply): void {
    if (request.url !== HEALTH_PATH) return super.incomingRequest(request, reply);
    request.log.debug({ req: request }, 'incoming request');
  }

  override requestCompleted(
    error: Error | null | undefined,
    request: FastifyRequest,
    reply: FastifyReply,
  ): void {
    if (error || request.url !== HEALTH_PATH) return super.requestCompleted(error, request, reply);
    reply.log.debug({ res: reply, responseTime: reply.elapsedTime }, 'request completed');
  }
}

/**
 * Builds the fully wired server WITHOUT listening. Opens (and migrates) the database in
 * `config.dataDir`; throws if the schema cannot be brought to a known state.
 * `app.close()` releases everything: heartbeat, WebSocket clients and the database.
 */
/**
 * K-379: Studio's address as people reach it, for the device bridge's install script: the
 * origin of the MCP server's public address (it is served from the same host).
 */
function publicOrigin(config: Config): string | null {
  const address = config.mcpPublicUrl;
  if (address === undefined) return null;
  try {
    return new URL(address).origin;
  } catch {
    return null;
  }
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const { config } = options;
  const logger =
    options.logger ?? (await createLogger({ level: config.logLevel, dataDir: config.dataDir }));

  // K-129: one process per data directory, decided before anything touches the database.
  ensurePrivateDir(config.dataDir);
  const lock = acquireInstanceLock(config.dataDir);
  let database: DatabaseHandle;
  try {
    database = openDatabase(config.dataDir, options.migrationsDir);
  } catch (err) {
    lock.release();
    throw err;
  }
  try {
    if (database.migration.applied.length > 0) {
      logger.info(
        {
          applied: database.migration.applied.map((m) => `${m.version}_${m.name}`),
          backupFile: database.migration.backupFile,
        },
        'database migrations applied',
      );
    }

    const eventStore = new EventStore(database.sqlite);
    const pruned = eventStore.prune();
    if (pruned > 0) logger.info({ pruned }, 'old events removed from the log');
    const bus = new EventBus({
      store: eventStore,
      bufferSize: options.eventBufferSize,
      maxLogReplay: options.maxEventLogReplay,
      onListenerError: (err) => logger.error({ err }, 'event subscriber failed'),
      onSequenceConflict: (had, found) =>
        logger.error({ had, found }, 'event log was written by someone else; sequence moved'),
      // A-01: the change behind the event is already committed; the request does not fail.
      onAppendError: (err, event) =>
        logger.error({ err, type: event.type }, 'event could not be recorded; clients resync'),
    });
    const metadata = new MetadataRepository(database.db);
    await metadata.ensureInstall();

    const conversations = new ConversationStore(database.sqlite);
    const secretBackend =
      options.secretBackend ??
      (config.secretStore === 'file'
        ? new EncryptedFileBackend({
            file: secretStoreFile(config.dataDir),
            key: takeSecretKey(process.env),
          })
        : keychainBackend());
    /** Every keyed secret store of this server (chunked values, K-028 / #496). */
    const keyedSecrets = new KeychainJiraSecrets((account) => secretBackend.entry(account));
    const credentials = options.credentials ?? secretBackend.entry('anthropic-api-key');
    // K-342 (pod): people behind the company sign-in and each one's own Claude account.
    const identity = new IdentityStore(database.sqlite, undefined, {
      // K-373: on a shared installation nobody adopts a conversation that has no owner.
      claimUnowned: config.deployment !== 'pod',
    });
    const ownership = new Ownership(database.sqlite, { enforced: config.deployment === 'pod' });
    // K-429: who may change what the installation shares (off without `STUDIO_DEFAULT_ROLE`).
    const roles = new Roles({ config, identity, ownership, logger });
    // K-358: personal accounts exist in a pod and, locally, when Studio's MCP server may name
    // the person (`STUDIO_MCP_IDENTITY_SECRET`).
    const personalAccounts = config.deployment === 'pod' || config.delegateSecret !== undefined;
    let claudeCode: ClaudeCodeProvider | null = null;
    const claudeAccounts = new ClaudeAccounts({
      store: identity,
      secrets: options.environmentSecrets ?? keyedSecrets,
      // A token Claude refuses is not stored. Only with the real provider (tests inject theirs).
      verify: async (token) => (claudeCode === null ? 'unknown' : claudeCode.probeToken(token)),
    });
    if (!options.providers)
      claudeCode = new ClaudeCodeProvider({
        workDir: path.join(config.dataDir, 'workspaces', 'chat'),
        appVersion: SERVER_VERSION,
        ...(process.env.STUDIO_CLAUDE_PATH
          ? { executablePath: process.env.STUDIO_CLAUDE_PATH }
          : {}),
        onDiagnostic: (message) => logger.debug({ provider: 'claude-local' }, message),
        ...(config.defaultModel !== undefined ? { defaultModel: config.defaultModel } : {}),
        ...(personalAccounts
          ? {
              accounts: {
                ...(config.deployment === 'pod' ? {} : { machineDiscovery: true }),
                forTurn: async (conversationId) => {
                  // The conversation's acting person; work outside a conversation (a
                  // connection test) belongs to whoever is asking now.
                  const userId = identity.actorOfTurn(conversationId) ?? currentActor()?.id;
                  if (userId === undefined) {
                    // K-358 (local): nobody in particular: the machine's own sign-in.
                    if (config.deployment !== 'pod') return { machine: true as const };
                    return {
                      missing:
                        'Bu işi kimin başlattığı belirlenemedi; Claude hesabı seçilemiyor. İşi arayüzden yeniden başlatın.',
                    };
                  }
                  const found = await claudeAccounts.tokenOf(userId);
                  return 'token' in found ? { token: found.token, userId } : found;
                },
                forDiscovery: () => claudeAccounts.anyToken(),
                used: (userId) => claudeAccounts.used(userId),
                rejected: (userId) => claudeAccounts.rejected(userId),
              },
            }
          : {}),
      });
    const providers = new ProviderRegistry({
      providers: options.providers ?? [
        claudeCode as ClaudeCodeProvider,
        new AnthropicApiProvider({ credentials }),
      ],
      defaultKind: 'claude-local',
      store: conversations,
      bus,
      logger,
    });
    // K-342: a saved, removed or rejected personal token changes what discovery finds.
    if (config.deployment === 'pod')
      claudeAccounts.onChanged(() => {
        if (providers.get('claude-local'))
          void providers.check('claude-local').catch(() => undefined);
      });
    // C-03 (K-131): the execution engine holds, the agent timers follow.
    const clocks = new ClockHolds();
    // Assigned once the event socket exists; deltas published before that have no listener.
    let broadcast: (message: ServerMessage) => void = () => {};
    // K-330 (`STUDIO_GUARDS`, default off): with guards off a turn has no total time limit of
    // its own (the user stops it); the silence watchdog stays.
    const guards = guardsOf(config);
    const engine = new ConversationEngine({
      store: conversations,
      bus,
      registry: providers,
      logger,
      broadcast: (message) => broadcast(message),
      clocks,
      timeouts: {
        ...(config.externalToolMs !== undefined ? { externalToolMs: config.externalToolMs } : {}),
        ...options.engineTimeouts,
        ...(guards === 'off' ? { totalMs: Number.POSITIVE_INFINITY } : {}),
      },
    });

    const skills = createSkillService({
      libraryDir: config.libraryDir,
      dataDir: config.dataDir,
    });

    const browserSandbox = new BrowserSandbox({
      setting: config.browserSandbox ?? 'auto',
      executable: chromiumExecutable,
      logger,
    });
    let proxiedEnvironments: () => Environment[] = () => [];
    // K-330b: Studio's own origin for the workspace's `bin/jira-oku`, known once listening.
    let listeningOrigin: string | null = null;
    const skillWorkspaces = path.join(config.dataDir, 'workspaces', 'agent-runs');
    // K-351: stored browser sessions (the store always exists, so files left by an earlier start
    // can be listed and deleted; runs use it only while the switch is on).
    const skillSessions = new SkillSessions(path.join(config.dataDir, 'skill-sessions'));
    // K-355: the live view of skill-mode runs (`STUDIO_SKILL_FRAMES=0` turns it off).
    let bridgeFrame: SkillFramesOptions['remote'];
    const skillFrames =
      config.skillFrames === false
        ? undefined
        : new SkillFrames({
            dir: path.join(config.dataDir, 'skill-frames'),
            // K-379: a bridged run's screen comes from its owner's computer.
            remote: (agentRunId) => bridgeFrame?.(agentRunId),
          });
    removeStaleSkillWorkspaces(skillWorkspaces);
    // K-419: one reading of the container's memory for test runs and agent runs alike.
    const capacity = new Capacity({
      admitPercent: config.capacity?.admitPercent ?? DEFAULT_ADMIT_PERCENT,
      runBytes: config.capacity?.runBytes ?? DEFAULT_RUN_MEMORY_MB * 1024 * 1024,
      agentBytes: config.capacity?.agentBytes ?? DEFAULT_AGENT_MEMORY_MB * 1024 * 1024,
      ...(config.capacity?.cgroupRoot !== undefined
        ? { cgroupRoot: config.capacity.cgroupRoot }
        : {}),
    });
    const agents = createAgentSystem({
      libraryDir: config.libraryDir,
      dataDir: config.dataDir,
      sqlite: database.sqlite,
      skills,
      conversations,
      registry: providers,
      bus,
      logger,
      maxAgentRuns: config.maxAgentRuns,
      capacity,
      clocks,
      roles,
      // K-330: skill mode (guards off); the environments are read once execution exists.
      skillMode: {
        guards: () => guards,
        workspaceRoot: skillWorkspaces,
        knowledgeUrl: config.knowledge?.enabled ? config.knowledge.url : null,
        // K-347: the work item's key and module, for the run's own knowledge searches.
        searchAnchor: (conversationId, task) =>
          knowledge?.flow.searchTerms(conversationId, task) ?? [],
        knowledgeThroughStudio: secretBackend.kind === 'file',
        ...(config.knowledge?.bankPrefix !== undefined
          ? { knowledgeBankPrefix: config.knowledge.bankPrefix }
          : {}),
        playwright:
          options.skillModePlaywright ??
          ((input) =>
            playwrightMcp({
              ...input,
              blockedOrigins: config.skillBlockedOrigins,
              headed: config.skillPlaywrightHeaded === true,
              sandbox: browserSandbox.usable !== false,
            })),
        studioUrl: () => listeningOrigin ?? `http://127.0.0.1:${config.port}`,
        ...(config.skillStorageState === true ? { sessions: skillSessions } : {}),
        ...(skillFrames !== undefined ? { frames: skillFrames } : {}),
        // K-352: `user.ask` waits only where the cards can answer a waiting question.
        ...(config.askWaitMs !== undefined && config.askWaitChat === true
          ? { askWaitMs: config.askWaitMs }
          : {}),
        ...(config.externalToolMs !== undefined ? { externalToolMs: config.externalToolMs } : {}),
        // K-331 (#513): credential files a skill-mode executor may never read.
        ...(config.skillDenyPaths !== undefined ? { denyPaths: config.skillDenyPaths } : {}),
        environments: () =>
          proxiedEnvironments()
            .filter((environment) => environment.kind !== 'production')
            .map((environment) => ({
              name: environment.name,
              baseUrl: environment.baseUrl,
              ...(environment.proxy ? { proxy: proxyUrl(environment.proxy) } : {}),
            })),
        // The single SOCKS proxy among the environments, for a run with no live test run yet.
        defaultProxy: () => {
          const proxies = new Map<string, EnvironmentProxy>();
          for (const environment of proxiedEnvironments())
            if (environment.proxy) proxies.set(proxyUrl(environment.proxy), environment.proxy);
          return proxies.size === 1 ? [...proxies.values()][0]! : null;
        },
      },
    });
    engine.useAgents(agents.runtime);

    const execution = createExecution({
      capacity,
      roles,
      sqlite: database.sqlite,
      // K-359: the run record says which knowledge settings the run started with.
      knowledgeOf: (conversationId) => {
        if (!knowledge) return null;
        const effective = knowledge.gateway.effective(conversationId);
        return { settings: effective.settings, inherited: effective.inherited };
      },
      appBuildsOf: (agentRunId) => appBuilds?.installedBy(agentRunId) ?? [],
      // K-441: what waits in the conversation goes only to a run for the same issue (its focus).
      sourcesOf: (caller) =>
        sources.takeFor({
          ...caller,
          issueKey:
            caller.conversationId === null
              ? null
              : jira.service.focusedIssueKey(caller.conversationId),
        }),
      bus,
      logger,
      config,
      dataDir: config.dataDir,
      // Both engines are lazy: no browser process and no connection until a run needs one.
      browser:
        options.execution?.browser ??
        createBrowserEngine({ artifactsRoot: browserArtifactsRoot(config.dataDir) }),
      http: options.execution?.http ?? createHttpEngine(),
      ...(options.execution?.probe ? { probe: options.execution.probe } : {}),
      ...(options.execution?.limits ? { limits: options.execution.limits } : {}),
      ...(options.execution?.lookup ? { lookup: options.execution.lookup } : {}),
      // K-385: read from the device the mobile tools named, with the live view's device lookup.
      ...(options.execution?.appVersion
        ? { appVersion: options.execution.appVersion }
        : skillFrames !== undefined
          ? {
              appVersion: createAppVersionReader({
                adb: findAdb(),
                serialOf: (device) => skillFrames.serialOf(device),
              }),
            }
          : {}),
      secretStore: options.environmentSecrets ?? keyedSecrets,
      // A stopped test run stops the agent driving it: the chat answer it belongs to, or the
      // standalone agent run.
      cancelAgentRun: async (agentRunId) => {
        const run = agents.runs.get(agentRunId);
        if (!run || run.status !== 'running') return;
        // FAZ 8 (K-265): a graph task's test run stops that task's run only, not the
        // orchestrator's turn (the scheduler sees the task end).
        if (typeof run.graphId === 'string') await agents.runtime.cancel(agentRunId);
        else if (run.conversationId !== null && run.messageId !== null)
          await engine.cancel(run.conversationId);
        else await agents.runtime.cancel(agentRunId);
      },
      // Nobody can answer for a run that is over: its open questions are dismissed.
      onRunEnded: (runId) => {
        agents.runtime.dismissRunQuestions(runId);
      },
      holdAgentClock: (agentRunId) => clocks.hold(agentRunId),
    });
    agents.useExecution(execution.tools);
    proxiedEnvironments = () => execution.environments.list();
    // Subscribes to the event path here, before any run can start.
    // Read and checked once; a refused file is a warning, never a failed start.
    const brand = loadBrand(config, logger);
    // K-387: a shared installation has no address of its own to guess: without
    // `STUDIO_PUBLIC_URL` what is written for somebody elsewhere carries no link.
    const reportUrl = (runId: string): string | null => {
      const origin =
        config.publicUrl ??
        (config.deployment === 'pod'
          ? null
          : (listeningOrigin ?? `http://127.0.0.1:${config.port}`));
      return origin === null ? null : `${origin}/runs/${encodeURIComponent(runId)}/report`;
    };
    const reports = createReports({
      sqlite: database.sqlite,
      bus,
      logger,
      brand: brand.organisation,
      execution,
      skills,
      agents,
      registry: providers,
      reportUrl,
    });
    agents.runtime.useConversations(engine);
    // Mobile test builds (Bitrise): off without a definition file; an invalid one stops the start.
    // Before Jira, which needs to know whose comments are Bitrise's own.
    const buildSettings = appBuildsOf(config);
    const buildDefinitions =
      buildSettings.file === null ? null : loadBuildDefinitions(buildSettings.file);
    // After the reports: the run link reads the report's traceability.
    const jira = createJira({
      sqlite: database.sqlite,
      bus,
      logger,
      execution,
      testMode: config.jiraTestMode ?? false,
      siteWrites: config.jiraWrite === true,
      gatewayBase: config.jiraGatewayBase,
      secretStore: keyedSecrets,
      automaticCommentAuthors: buildDefinitions?.automaticCommentAuthors,
      overrides: options.jira,
    });
    jira.service.useReports((runId) => reports.report(runId));
    // Regression candidates carry the run list's own verdict (`decideVerdict`).
    jira.service.useVerdicts(
      (runs) =>
        new Map(
          listVerdicts(reports.store, runs).map(({ run, verdict }) => [run.id, verdict.overall]),
        ),
    );
    // Without a plan, a linked run's criteria are its report's requirement list.
    reports.useRequirementSource((runId) => jira.service.requirementSet(runId));
    // K-120: a run linked to a `local_only` connection keeps its requirement text out of the
    // narrative's model request.
    reports.narrative.useContentPolicy((runId) => jira.service.runContentPolicy(runId));
    agents.useJira(jira.service);
    // K-180 (#190): an edited message no longer answers the Jira question it carried.
    engine.onSuperseded((conversationId) => jira.service.answersSuperseded(conversationId));
    // FAZ 7.3 (docs/KNOWLEDGE.md): company-knowledge ingestion, wired here in full (no late
    // setters). Off unless STUDIO_KNOWLEDGE_ENABLED.
    const knowledge = config.knowledge?.enabled
      ? createKnowledge({
          sqlite: database.sqlite,
          dataDir: config.dataDir,
          bus,
          logger,
          config: config.knowledge,
          clusterInternal: config.deployment === 'pod',
          // K-376: the cluster's secret first (pod), else the vault entry.
          apiKeyEntry: knowledgeKeyEntry(
            config.knowledgeApiKey,
            secretBackend.entry(KNOWLEDGE_KEYCHAIN_ACCOUNT),
          ),
          overrides: options.knowledge,
          // K-416: in skill mode the manager's context search is left to the executor (it never
          // reaches the agent that tests), so a test request does not wait for it.
          skillMode: () => guards === 'off',
          // K-317: code documents through the subscription Claude provider (never the API key).
          claudeProvider: () => providers.get('claude-local'),
          // K-347: a specialist's own search is anchored to the conversation's Jira record.
          searchAnchor: (conversationId) => jiraSearchAnchor(jira.service, conversationId),
        })
      : null;
    // FAZ 7.4 (K-223): the knowledge tools are always registered (listed as unavailable while
    // knowledge is off); the Skill Mode knowledge step (K-161) and the plan refs (K-226) only
    // with knowledge on.
    agents.registerToolModule(knowledgeToolModule(() => knowledge?.flow ?? null));
    // K-320: the environment vault's names reach agents once some environment has a vault entry.
    const secrets = execution.secrets;
    if (secrets) {
      let vaultContext = false;
      const useVaultContext = (): void => {
        if (vaultContext) return;
        vaultContext = true;
        agents.context.register(environmentVaultContributor(execution.environments, secrets));
      };
      secrets.onStored(useVaultContext);
      void (async () => {
        for (const environment of execution.environments.list())
          if ((await secrets.names(environment.id)).length > 0) return useVaultContext();
      })().catch((err: unknown) => {
        logger.warn(
          { err: err instanceof Error ? err.name : 'unknown' },
          'environment vault names could not be read',
        );
      });
    }
    if (knowledge) {
      agents.context.register(knowledge.flow.contributor());
      agents.runtime.useKnowledge(knowledgePlanPort(knowledge.gateway.store, bus));
    }
    // FAZ 9 B (K-332): external MCP connections (sqlreader …). With guards off every enabled
    // connection in a run's scope reaches the agent; secrets from the keychain at launch.
    const mcp = new McpService({
      sqlite: database.sqlite,
      bus,
      logger,
      secretStore: options.environmentSecrets ?? keyedSecrets,
      guards: () => guards,
      withGuards: config.mcpWithGuards ?? false,
      processEnv: () =>
        Object.fromEntries(
          Object.entries(claudeEnvironment(process.env, SERVER_VERSION)).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ),
      testDir: path.join(config.dataDir, 'workspaces', 'mcp-test'),
      version: SERVER_VERSION,
    });
    if (config.mcpConnectionsFile !== undefined) {
      const loaded = await mcp.loadFile(config.mcpConnectionsFile);
      logger.info(loaded, 'external MCP connections loaded from STUDIO_MCP_CONNECTIONS_FILE');
    }
    agents.runtime.useExternalMcp(mcp);

    // K-379: the device bridge: a mobile run drives a device on its owner's own computer. Only
    // where people have personal MCP keys (shared installation): the bridge signs in with one.
    // K-391: the uploaded test apps, read when a bridged run starts (the service is built below).
    let bridgeTestApps: TestAppService | null = null;
    const deviceBridge =
      config.deployment === 'pod' && config.mcpKeysFile !== undefined
        ? new DeviceBridge({
            testApps: () => bridgeTestApps,
            // Without a token `app.acquire` finds nothing: then the uploaded app comes first.
            issueBuilds: async () =>
              buildDefinitions !== null && (await bitriseToken.stored().catch(() => false)),
            keys: new McpKeys({ file: config.mcpKeysFile }),
            logger,
            guards: () => guards,
            origin: () => listeningOrigin ?? `http://127.0.0.1:${config.port}`,
            ...(config.deviceBridgeMobileCommand !== undefined
              ? { mobileCommand: config.deviceBridgeMobileCommand }
              : {}),
            ...(options.deviceBridgeHub !== undefined ? { hub: options.deviceBridgeHub } : {}),
            titleOf: (conversationId) =>
              conversations.getConversation(conversationId)?.conversation.title ?? null,
          })
        : null;
    // K-466: whoever looks at a conversation whose test waits is told where it stands.
    const line = new RunLine((conversationId, queue) =>
      bus.publish({ type: 'run.queue', payload: { conversationId, queue } }),
    );
    line.add(execution.runs);
    if (deviceBridge !== null) line.add(deviceBridge);
    if (deviceBridge !== null) {
      bridgeFrame = (agentRunId) =>
        deviceBridge.hub.bound(agentRunId) ? deviceBridge.hub.frame(agentRunId) : undefined;
      agents.runtime.useDeviceBridge({
        // K-391: the same answer as `forRun` below, before the conversation is stored.
        precheck: ({ userId, text, ownMobile, device }) =>
          ownMobile && !deviceBridge.hub.known(userId)
            ? null
            : deviceBridge.precheck({
                userId,
                text,
                computerId: device?.computerId,
                deviceId: device?.deviceId,
              }),
        dispatchNote: ({ conversationId }) => {
          const found = ownership.ownerOf('conversation', conversationId);
          const owner = typeof found === 'object' ? found.owner : null;
          return owner === null || deviceBridge.guarded() !== null
            ? ''
            : deviceBridge.dispatchNote({ userId: owner, conversationId });
        },
        forRun: ({ runId, conversationId, mobile, text, ownMobile, allowedOrigins, mask }) => {
          if (!mobile) return null;
          const found = ownership.ownerOf('conversation', conversationId);
          const owner = typeof found === 'object' ? found.owner : null;
          if (owner === null) return null;
          // K-372's shared phone stays as it is for somebody who never connected a computer.
          if (ownMobile && !deviceBridge.hub.known(owner)) return null;
          // The bridge works in skill mode; with guards on a mobile run does not start.
          const guarded = deviceBridge.guarded();
          if (guarded !== null) throw guarded;
          // K-391: the computer, device and app the person chose for this conversation, if any.
          const choice = deviceBridge.choiceOf(conversationId);
          return deviceBridge.attach({
            runId,
            userId: owner,
            conversationId,
            text,
            allowedOrigins,
            mask,
            ...(choice !== null
              ? {
                  computerId: choice.computerId,
                  deviceId: choice.deviceId,
                  appIds: choice.appIds,
                }
              : {}),
          });
        },
      });
    }

    // K-391: test builds of the mobile app, uploaded once; the device bridge installs them.
    const testApps = new TestAppService({
      sqlite: database.sqlite,
      dataDir: config.dataDir,
      logger,
      ...(config.testAppsMaxBytes !== undefined ? { maxTotalBytes: config.testAppsMaxBytes } : {}),
      ...options.testApps,
    });
    bridgeTestApps = testApps;

    // K-333: test-site account acquisition (`account.acquire`); off without a definition file.
    const accounts = createAccountAcquisition({
      sqlite: database.sqlite,
      bus,
      logger,
      config,
      environments: execution.environments,
      secrets: execution.secrets,
      mcp,
      processEnv: () =>
        Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ),
      onSealed: (environmentId, values) => {
        execution.runs.adoptEnvironmentSecrets(environmentId, values);
      },
      // K-429: a Test mühendisi's acquired account goes to their own run, not to the vault.
      roles,
      workVault: {
        holds: (work, environmentId) => execution.runs.holdsWorkSecrets(work, environmentId),
        adopt: (work, environmentId, values) =>
          execution.runs.adoptWorkSecrets(work, environmentId, values),
      },
      overrides: options.accountAcquisition,
    });
    agents.registerToolModule(accountToolModule(() => accounts));
    // K-390: a bridged mobile run moves to the other platform's device with `device.use`.
    agents.registerToolModule(deviceBridgeToolModule(() => deviceBridge));

    const bitriseToken = new BitriseToken(options.environmentSecrets ?? keyedSecrets);
    const bitriseRefs = options.bitriseRefs ?? jira.service;
    /** A new client for each resolution: its request ceiling covers one. */
    const bitriseReader = (): BitriseClient =>
      new BitriseClient({
        apiBase: buildSettings.apiBase,
        testMode: buildSettings.testMode,
        token: () => bitriseToken.read(),
      });
    const appBuilds =
      buildDefinitions === null
        ? null
        : createAppBuilds({
            sqlite: database.sqlite,
            file: buildDefinitions,
            settings: buildSettings,
            refs: bitriseRefs,
            reader: bitriseReader,
            adb: options.appBuildAdb === undefined ? findAdb() : options.appBuildAdb,
            // K-413: a run on somebody's own computer gets the build there, through the bridge.
            bridge: deviceBridge === null ? undefined : (runId) => deviceBridge.buildDevice(runId),
            runs: execution.runs,
            publish: (event) => bus.publish(event),
            logger,
          });
    agents.registerToolModule(appBuildToolModule(() => appBuilds));

    // K-441 – K-445: the sources of a Jira issue's test (attachments, Figma, Zeplin), read by the
    // skill-mode workspace's `bin/kaynaklar`. The design tokens live where the Bitrise one does.
    const sourceSettings = sourcesOf(config);
    const designTokens = new DesignTokens(options.environmentSecrets ?? keyedSecrets);
    const figmaReader = (): FigmaClient =>
      new FigmaClient({
        apiBase: sourceSettings.figmaApiBase,
        testMode: sourceSettings.testMode,
        token: () => designTokens.read('figma'),
      });
    const zeplinReader = (): ZeplinClient =>
      new ZeplinClient({
        apiBase: sourceSettings.zeplinApiBase,
        shortBase: sourceSettings.zeplinShortBase,
        testMode: sourceSettings.testMode,
        token: () => designTokens.read('zeplin'),
      });
    const sources: SourcesService = new SourcesService({
      jira: () => options.issueSources ?? jira.service,
      figma: figmaReader,
      zeplin: zeplinReader,
      tokens: designTokens,
      runs: execution.runs,
      publish: (event) => bus.publish(event),
      logger,
    });

    // FAZ 8 package C (K-247, K-248): skill composition (`skill.compose`) and co-authoring.
    const composition = createComposition({
      sqlite: database.sqlite,
      bus,
      logger,
      skills,
      agents,
      knowledge: () => knowledge?.flow ?? null,
      jira: () => jiraFocusPort(jira.service),
      conversation: (id) => {
        const found = conversations.getConversation(id)?.conversation;
        return found ? { providerKind: found.providerKind, model: found.model ?? null } : undefined;
      },
    });

    // FAZ 8 package A (K-250): task graphs, their scheduler and tools (`graph.submit`,
    // `task.needs_input`). The policy is read on every decision from the server's own limits:
    // the agent runtime's run slots and the execution engine's measured ceilings (K-259).
    // Integration (K-265): each task opens its own test run (package G), its writers take the
    // data-scope lock first, cancelling cascades to the engine, compositions are checked and
    // pinned through package C.
    const graphs = createGraphSystem({
      sqlite: database.sqlite,
      agents,
      askWaitMs: () => config.askWaitMs ?? 0,
      bus,
      logger,
      execution,
      policy: () => {
        const limits = execution.runs.parallelLimits();
        return resolveParallelPolicy({
          maxAgentRuns: config.maxAgentRuns,
          maxTestRuns: limits.maxTestRuns,
          maxConcurrentExecutors: limits.maxConcurrentExecutors,
          maxLiveRunsPerConversation: limits.maxLiveRunsPerConversation,
        });
      },
      composition: (id) => composition.service.exists(id),
      pinComposition: (id) => composition.service.pin(id),
      knowledge: () => knowledge?.flow ?? null,
    });

    // FAZ 8 §12 (K-257, package F): independent review. `review.reverify` stays unavailable
    // ("henüz yok") until the engine's re-verification (package G) is wired: `review.useReverify`.
    const review = createReview({
      sqlite: database.sqlite,
      bus,
      logger,
      source: reviewRunSource(
        execution.store,
        (runId) => reports.store.getSnapshot(runId)?.plan ?? null,
      ),
      agents: reviewAgents(agents),
    });
    agents.registerToolModule(reviewToolModule(() => review));
    agents.registerToolModule(reviewReverifyToolModule(() => review));
    // F ↔ G (K-265, #364): the review's re-verification is the engine's model-free replay.
    review.useReverify(reviewReverifyEngine(execution.runs));

    // K-446: findings for a development agent, and the retest of its fixes.
    const agentKeys = new AdminKeys({ file: adminKeysFile(config.dataDir) });
    const keyAdmins = new Set(config.admins ?? []);
    const fixes = new FixService({
      store: new FixStore(database.sqlite),
      reports,
      execution,
      engine,
      conversations,
      identity,
      ownership,
      roles,
      namesAdmins: (config.admins ?? []).length > 0,
      accounts: claudeAccounts,
      keyWorks: (keyId) => agentKeys.works(keyId, keyAdmins),
      reportUrl,
      logger,
      ...(options.fixTickMs !== undefined ? { tickMs: options.fixTickMs } : {}),
    });

    const ctx: StudioContext = {
      identity,
      ownership,
      roles,
      browserSandbox,
      skillFrames,
      line,
      deviceBridge,
      testApps,
      config,
      bootId: randomUUID(),
      startedAtMs: Date.now(),
      version: SERVER_VERSION,
      database,
      bus,
      repos: {
        metadata,
        preferences: new PreferencesRepository(database.db),
        drafts: new DraftsRepository(database.db),
      },
      stores: { events: eventStore, conversations },
      providers,
      credentials,
      engine,
      skills,
      agents,
      execution,
      reports,
      fixes,
      brand,
      capacity,
      jira,
      sources: { service: sources, tokens: designTokens },
      knowledge,
      review,
      closing: false,
    };

    const loggerInstance: FastifyBaseLogger = logger;
    const app: FastifyInstance = Fastify({
      loggerInstance,
      bodyLimit: BODY_LIMIT_BYTES,
      genReqId: requestIdFor,
      // The inbound header is vetted by genReqId instead of being trusted verbatim.
      requestIdHeader: false,
      logController: new StudioLogController({ requestIdLogLabel: 'requestId' }),
      // Errors raised before routing (bad URL, HTTP parser) use the ApiError shape too.
      frameworkErrors: errorHandler,
      clientErrorHandler,
    });

    app.decorate('studio', ctx);
    app.addHook('onListen', async () => {
      const address = app.server.address();
      if (typeof address === 'object' && address !== null)
        listeningOrigin = `http://127.0.0.1:${address.port}`;
    });
    app.setErrorHandler(errorHandler);
    registerSecurity(app, ctx, identity);
    registerCompression(app);

    await app.register(fastifyWebsocket, {
      options: { maxPayload: WS_MAX_CLIENT_PAYLOAD },
      preClose(done) {
        closeEventClients(this.websocketServer);
        this.websocketServer.close(() => done());
      },
    });

    registerSystemRoutes(app, ctx);
    registerMeRoutes(app, {
      config,
      accounts: claudeAccounts,
      identity,
      ...(deviceBridge !== null
        ? { onMcpKeyChange: (userId: string) => deviceBridge.hub.keyChanged(userId) }
        : {}),
    });
    // K-436: only where the MCP server can prove itself and administrators issue keys.
    if (config.deployment === 'pod' && config.delegateSecret !== undefined)
      registerExternalRoutes(app, {
        keysFile: adminKeysFile(config.dataDir),
        admins: config.admins ?? [],
        identity,
      });
    registerFixRoutes(app, ctx);
    registerDeviceBridgeRoutes(app, {
      bridge: deviceBridge,
      identity,
      publicUrl: publicOrigin(config),
      preapprove: config.mcpPreapprove === true,
    });
    await registerTestAppRoutes(app, { service: testApps, bridge: deviceBridge, roles });
    registerDeviceRoutes(
      app,
      options.androidDevices ??
        new AndroidDevices({
          adb: config.adbAllowedNets === undefined ? null : findAdb(),
          allowedNets: parseNets(config.adbAllowedNets ?? []),
          ...(config.deployment === 'pod'
            ? {
                keyHome: { dataDir: config.dataDir, home: os.homedir() },
                rememberFile: path.join(config.dataDir, 'android', 'devices.json'),
              }
            : {}),
        }),
    );
    registerSkillKnowledgeRoutes(app, {
      origin: config.knowledge?.enabled ? config.knowledge.url : null,
      apiKey: () =>
        knowledgeKeyEntry(
          config.knowledgeApiKey,
          secretBackend.entry(KNOWLEDGE_KEYCHAIN_ACCOUNT),
        ).get(),
      tokenLive: (token) => agents.runtime.skillTokenLive(token),
      gateway: () => ctx.knowledge?.gateway ?? null,
    });
    registerPreferenceRoutes(app, ctx);
    registerDraftRoutes(app, ctx);
    registerProviderRoutes(app, ctx);
    registerConversationRoutes(app, ctx);
    registerSkillRoutes(app, ctx);
    registerAgentRoutes(app, ctx);
    registerAgentRunRoutes(app, ctx);
    registerWorkspaceRoutes(app, ctx);
    registerEnvironmentRoutes(app, ctx);
    registerAdminVaultRoutes(app, ctx);
    registerReportRoutes(app, ctx);
    registerJiraRoutes(app, ctx);
    registerKnowledgeRoutes(app, ctx);
    registerKnowledgeGatewayRoutes(app, ctx);
    registerTestRunRoutes(app, ctx);
    registerGraphRoutes(app, graphs);
    registerCompositionRoutes(app, ctx, composition);
    registerReviewRoutes(app, review);
    registerEventLogRoutes(app, ctx);
    registerMcpConnectionRoutes(app, mcp);
    registerAccountAcquisitionRoutes(app, accounts, execution.environments, ctx.bootId);
    registerAppBuildRoutes(app, {
      definitions: buildDefinitions?.apps ?? null,
      token: bitriseToken,
      refs: bitriseRefs,
      reader: bitriseReader,
      records: (limit) => appBuilds?.recent(limit) ?? [],
    });
    registerSourceRoutes(app, {
      service: sources,
      tokens: designTokens,
      skillRun: (token) => agents.runtime.skillRun(token),
      probe: (provider, signal) =>
        provider === 'figma' ? figmaReader().me(signal) : zeplinReader().me(signal),
    });
    // K-438: Slack. Dials out (Socket Mode) once the server is ready and both tokens are stored.
    const slack = createSlack({
      ctx,
      secrets: options.environmentSecrets ?? keyedSecrets,
      claudeAccounts: config.deployment === 'pod' ? claudeAccounts : null,
      // Locally the links open on this machine; a pod without a public address gives none.
      studioOrigin: () =>
        config.publicUrl ??
        publicOrigin(config) ??
        (config.deployment === 'pod' ? null : listeningOrigin),
      logger,
      overrides: options.slack,
    });
    registerSlackRoutes(app, slack, { pod: config.deployment === 'pod' });
    registerSkillSessionRoutes(app, {
      sessions: skillSessions,
      enabled: config.skillStorageState === true,
      environments: () => execution.environments.list(),
    });
    // FAZ 8 E (K-256): Workspace Agent (view suggestions) and the live graph view, reading
    // package A's graph store (K-265): a task's own test run (`testRunId`) and its attempts'
    // agent runs (`agentRunIds`) come from the scheduler.
    const workspaceView = createWorkspaceView({
      sqlite: database.sqlite,
      bus,
      eventStore,
      agentRuns: agents.runs,
      execution,
      logger,
    });
    workspaceView.useGraphs({
      get: (graphId) => graphs.store.get(graphId),
      latestForConversation: (conversationId) =>
        graphs.store.listByConversation(conversationId, 1)[0],
    });
    registerWorkspaceViewRoutes(
      app,
      workspaceView,
      (id) => conversations.getConversation(id) !== undefined,
    );
    const events = registerEventsSocket(app, ctx, options.maxEventClients);
    broadcast = events.broadcast;
    const webApp = await registerStatic(app, config.webDist);
    if (!webApp) logger.info({ webDist: config.webDist }, 'web build not found; serving API only');

    let heartbeat: NodeJS.Timeout | undefined;
    app.addHook('onListen', async () => {
      // The real port (STUDIO_PORT=0 picks one) is one of Studio's own addresses.
      const address = app.server.address();
      if (typeof address === 'object' && address !== null) execution.addStudioPort(address.port);
    });
    app.addHook('onReady', async () => {
      bus.publish({ type: 'system.server.started', payload: { version: ctx.version } });
      const recovered = engine.recover();
      if (recovered > 0) logger.warn({ recovered }, 'answers interrupted by the previous shutdown');
      const staleRuns = agents.runtime.recover();
      composition.recover();
      if (staleRuns > 0)
        logger.warn({ staleRuns }, 'agent runs interrupted by the previous shutdown');
      const execRecovered = execution.recover();
      reports.recover();
      // After the agent and test runs: what they had in use is free again.
      appBuilds?.recover();
      const knowledgeRuns = knowledge?.recover() ?? 0;
      if (knowledgeRuns > 0)
        logger.warn({ knowledgeRuns }, 'knowledge sync runs interrupted by the previous shutdown');
      // Questions an earlier process left open although their run had ended.
      const staleQuestions = agents.runtime.dismissEndedRunQuestions();
      if (staleQuestions > 0)
        logger.warn({ staleQuestions }, 'open questions of ended test runs dismissed');
      if (
        execRecovered.runs > 0 ||
        execRecovered.retention.runs > 0 ||
        execRecovered.workspaces.runDirs > 0 ||
        execRecovered.workspaces.browserDirs > 0
      )
        logger.warn(
          {
            interruptedRuns: execRecovered.runs,
            staleWorkspaces: execRecovered.workspaces,
            retention: execRecovered.retention,
          },
          'test runs interrupted by the previous shutdown / old evidence removed',
        );
      // First look at the providers, in the background: startup never waits for Claude Code.
      for (const kind of providers.kinds())
        providers
          .check(kind)
          .catch((err) => logger.warn({ err, provider: kind }, 'provider check failed'));
      // Only where a key can let an agent in; after what the last shutdown left was closed.
      if (config.deployment === 'pod') fixes.start();
      // Slack being away never holds the start up: the connection is made in the background.
      slack.service.start();
      heartbeat = setInterval(
        () => events.heartbeat(),
        options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS,
      );
      heartbeat.unref();
    });
    app.addHook('preClose', async () => {
      ctx.closing = true;
      clearInterval(heartbeat);
      // A-02 (K-143): one budget for every wait; run.ts force-exits only after it.
      const grace = options.shutdownGraceMs ?? SHUTDOWN_GRACE_MS;
      const deadline = Date.now() + grace;
      const left = (reserve: number): number => Math.max(0, deadline - Date.now() - reserve);
      // Before the runs are stopped: the one would start a retest while everything else is being
      // stopped, the other announce what the shutdown does to the runs as their result. Both take
      // up nothing new from here on; what they wait for may be the network, so not for long.
      await settledWithin(grace * 0.15, [fixes.stop(), slack.service.stop()]);
      // Before the sockets and the database go away: stop and record every running answer.
      // The runtime hears first, so runs delegated by a stopped answer end as `interrupted`.
      agents.runtime.beginShutdown();
      composition.shutdown();
      // Answers and agent runs are stopped together (each is told at once; only the wait is shared).
      const turnsWait = Math.floor(grace * 0.3);
      await Promise.all([engine.shutdown(turnsWait), agents.runtime.shutdown(turnsWait)]);
      // Their downloads and `adb` processes stop with them; the records are still to be closed.
      await appBuilds?.idle(left(Math.floor(grace * 0.5)));
      // Runs get what is left but a reserve for the reports and the providers.
      await execution.shutdown(left(Math.floor(grace * 0.25)));
      // A knowledge run in flight is aborted and left `interrupted` (resumable).
      await knowledge?.shutdown(Math.min(2000, left(Math.floor(grace * 0.2))));
      // After the runs ended: their closing events still reach the snapshot recorder.
      await reports.shutdown(left(Math.floor(grace * 0.1)));
      await providers.dispose(Math.max(250, left(0)));
    });
    app.addHook('onClose', async () => {
      clearInterval(heartbeat);
      deviceBridge?.close();
      testApps.close();
      jira.dispose();
      composition.dispose();
      graphs.dispose();
      review.dispose();
      await database.close();
      lock.release();
    });

    return app;
  } catch (err) {
    await database.close();
    lock.release();
    throw err;
  }
}
