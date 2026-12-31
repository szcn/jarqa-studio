/**
 * FAZ 7.3 company-knowledge module (`docs/KNOWLEDGE.md`). Created only when
 * `STUDIO_KNOWLEDGE_ENABLED=1`; every dependency is passed here, at construction (A-04: no late
 * setters, nothing to forget to wire).
 */
import path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import type { KnowledgeConfig } from '../config.ts';
import {
  DEFAULT_KNOWLEDGE_GATEWAY,
  DEFAULT_KNOWLEDGE_DUMP_ROOTS,
  DEFAULT_KNOWLEDGE_ROOTS,
  KNOWLEDGE_KEYCHAIN_ACCOUNT,
  parseKnowledgeDumpRoots,
  parseKnowledgeRoots,
} from '../config.ts';
import type { EventBus } from '../events/bus.ts';
import type { Logger } from '../logger.ts';
import { MacKeychainStore } from '../providers/keychain.ts';
import { AdapterRegistry } from './adapter.ts';
import { BankStates } from './bank-states.ts';
import type { SourceAdapter } from './adapter.ts';
import { cacheModelId, CodegenCache, OllamaCodeModel } from './codegen.ts';
import type { CodeModel } from './codegen.ts';
import { ClaudeCodeModel } from './codegen-claude.ts';
import type { AIProvider } from '../providers/types.ts';
import { SyncEngine } from './engine.ts';
import type { RetryPolicy } from './engine.ts';
import { DEFAULT_CHUNK_CHARS } from './estimate.ts';
import { HindsightClient } from './hindsight.ts';
import type { FetchLike } from './hindsight.ts';
import { ConfluenceDumpAdapter } from './confluence-dump.ts';
import { JiraDumpAdapter } from './jira-dump.ts';
import { GitAdapter } from './git.ts';
import { GitReader } from './gitread.ts';
import type { GitRunner } from './gitread.ts';
import { MarkdownAdapter } from './markdown.ts';
import { DockerProfileProbe, NoProfileProbe, ProfileWatch } from './profile.ts';
import type { ProfileProbe } from './profile.ts';
import { declaredProfile, KnowledgeService } from './service.ts';
import { KnowledgeStore } from './store.ts';
import type { SearchAnchor } from './anchor.ts';
import { KnowledgeFlow } from './flow.ts';
import { warmUpKnowledge } from './warm-up.ts';
import type { WarmUpResult } from './warm-up.ts';
import { KnowledgeGateway } from './gateway.ts';
import { GatewayStore } from './gateway-store.ts';

/** What tests (and only tests) override. Defaults: keychain, real network, docker probe. */
export interface KnowledgeOptions {
  apiKey?: () => Promise<string | null>;
  fetch?: FetchLike;
  /** TEST ONLY: stands in for `createKnowledge`'s `skillMode` when the app does not pass it. */
  skillMode?: () => boolean;
  profileProbe?: ProfileProbe;
  /** Replaces the built-in adapters (Markdown, Jira dump, Confluence dump, Git). */
  adapters?: (defaults: AdapterDefaults) => SourceAdapter[];
  /**
   * TEST ONLY: the model that writes code-derived documents (default: by
   * `STUDIO_KNOWLEDGE_CODE_GENERATOR`, host Ollama or the subscription Claude provider).
   */
  codeModel?: CodeModel;
  /** TEST ONLY: runs git reads (default: the system git, `gitread.ts`). */
  gitRunner?: GitRunner;
  retry?: RetryPolicy;
  sleep?: (ms: number) => Promise<void>;
}

export interface Knowledge {
  readonly service: KnowledgeService;
  readonly engine: SyncEngine;
  readonly client: HindsightClient;
  /** FAZ 7.4: the knowledge gateway (recall, reflect, documents, banks, settings). */
  readonly gateway: KnowledgeGateway;
  /** The attached banks' real document counts and the key check (the overview). */
  readonly bankStates: BankStates;
  /** FAZ 7.4: the Skill Mode knowledge step, stage events and the usage log. */
  readonly flow: KnowledgeFlow;
  /** K-394: one throw-away search in the background after the start (see `warm-up.ts`). */
  warmUp(): Promise<{ result: WarmUpResult; durationMs: number }>;
  /** Startup: runs left running by a previous process become `interrupted`. */
  recover(): number;
  shutdown(waitMs: number): Promise<void>;
}

export interface AdapterDefaults {
  /** Directory sources (Markdown). */
  roots: readonly string[];
  /** Dump sources (Jira, Confluence). */
  dumpRoots: readonly string[];
  /** `STUDIO_KNOWLEDGE_GIT_ROOTS` (default empty). */
  gitRoots: readonly string[];
  codeModel: CodeModel;
  codegenCache: CodegenCache;
  /** K-183 / K-317: may a code-derived document be written now? */
  allowGenerate: () => Promise<boolean>;
  /** K-317: cache model ids whose documents are reused (the local model's, when Claude writes). */
  codeFallbackModels?: readonly string[];
  /** Detailed mode: excerpt characters per part (`STUDIO_KNOWLEDGE_CODEGEN_PART_CHARS`). */
  detailPartChars?: number;
  /** Detailed mode: the error code of a failed code-model call (logged; never content). */
  onCodeModelError?: (code: string) => void;
  gitReader?: GitReader;
}

/** The adapters this server ships. A kind without one is shown as "henüz yok". */
export function defaultAdapters(options: AdapterDefaults): SourceAdapter[] {
  return [
    new MarkdownAdapter({ roots: options.roots }),
    new JiraDumpAdapter({ roots: options.dumpRoots }),
    new ConfluenceDumpAdapter({ roots: options.dumpRoots }),
    new GitAdapter({
      roots: options.gitRoots,
      model: options.codeModel,
      cache: options.codegenCache,
      allowGenerate: options.allowGenerate,
      ...(options.codeFallbackModels ? { fallbackModels: options.codeFallbackModels } : {}),
      ...(options.detailPartChars === undefined
        ? {}
        : { detailPartChars: options.detailPartChars }),
      ...(options.onCodeModelError ? { onModelError: options.onCodeModelError } : {}),
      ...(options.gitReader ? { reader: options.gitReader } : {}),
    }),
  ];
}

/**
 * K-376: where the knowledge service's key is read. On a shared installation the cluster's
 * secret (`STUDIO_KNOWLEDGE_API_KEY`) comes first; without it, the vault entry as before.
 */
export function knowledgeKeyEntry(
  fromEnvironment: string | undefined,
  vault: { get(): Promise<string | null> },
): { get(): Promise<string | null> } {
  return fromEnvironment === undefined ? vault : { get: async () => fromEnvironment };
}

export function createKnowledge(options: {
  sqlite: BetterSqlite3.Database;
  /** Studio's data directory: the code-derived document cache lives under it (never in a repo). */
  dataDir?: string;
  bus: EventBus;
  logger: Logger;
  config: KnowledgeConfig;
  /** K-376: a shared installation; the service may be reached by its name inside the cluster. */
  clusterInternal?: boolean | undefined;
  /** K-342: the secret backend's entry of the knowledge API key (default: the keychain's). */
  apiKeyEntry?: { get(): Promise<string | null> } | undefined;
  overrides?: KnowledgeOptions | undefined;
  /**
   * K-317: Studio's subscription Claude provider (`claude-local`), for code documents when
   * `STUDIO_KNOWLEDGE_CODE_GENERATOR=claude`. Looked up at each generation.
   */
  claudeProvider?: () => AIProvider | undefined;
  /** K-347: the conversation's work item (Jira key, module) for a specialist's own searches. */
  searchAnchor?: ((conversationId: string) => SearchAnchor | null) | undefined;
  /**
   * K-416: Studio works in skill mode (`STUDIO_GUARDS=off`). The knowledge step then leaves a
   * request to run a test to the executor (`KnowledgeFlow`). Absent: the step never does.
   */
  skillMode?: (() => boolean) | undefined;
}): Knowledge {
  const { config } = options;
  const overrides = options.overrides ?? {};
  if (config.url === null) throw new Error('knowledge enabled without a URL');
  const logger = options.logger.child({ module: 'knowledge' });
  const roots = config.roots ?? parseKnowledgeRoots(DEFAULT_KNOWLEDGE_ROOTS.join(','));
  const dumpRoots =
    config.dumpRoots ?? parseKnowledgeDumpRoots(DEFAULT_KNOWLEDGE_DUMP_ROOTS.join(','));
  const bankPrefix = config.bankPrefix ?? 'jqs';
  const keychain =
    options.apiKeyEntry ?? new MacKeychainStore('jarqa-studio', KNOWLEDGE_KEYCHAIN_ACCOUNT);
  const client = new HindsightClient({
    url: config.url,
    clusterInternal: options.clusterInternal === true,
    apiKey: overrides.apiKey ?? (() => keychain.get()),
    ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
    timeoutMs: Math.max(config.timeoutMs, 10_000),
    ...(config.retainTimeoutMs ? { retainTimeoutMs: config.retainTimeoutMs } : {}),
  });
  const store = new KnowledgeStore(options.sqlite);
  // K-317 (default allow): code and code-derived content may go through Claude.
  const codeExternal = config.codeExternal ?? true;
  const probe =
    overrides.profileProbe ??
    (config.profileProbe === 'off' ? new NoProfileProbe() : new DockerProfileProbe());
  // The profile is read from the local Hindsight container. A shared installation has none to
  // ask, and `STUDIO_KNOWLEDGE_PROFILE_PROBE=off` never asks: there "not verified" is no warning.
  const profileReadable = options.clusterInternal !== true && !(probe instanceof NoProfileProbe);
  const profile = new ProfileWatch({
    probe,
    declared: () => declaredProfile(store),
    codeExternal,
  });
  const gitRoots = config.gitRoots ?? [];
  const codegen = config.codegen ?? {
    url: 'http://127.0.0.1:11434',
    model: 'gemma3:12b',
    timeoutMs: 10 * 60_000,
  };
  const generator = config.codeGenerator ?? {
    backend: codeExternal ? ('claude' as const) : ('ollama' as const),
    claudeModel: 'sonnet',
  };
  if (generator.backend === 'claude' && !codeExternal)
    throw new Error('the Claude code generator needs STUDIO_KNOWLEDGE_CODE_EXTERNAL=allow (K-317)');
  const local = new OllamaCodeModel(codegen);
  const codeModel: CodeModel =
    overrides.codeModel ??
    (generator.backend === 'claude'
      ? new ClaudeCodeModel({
          provider: options.claudeProvider ?? (() => undefined),
          model: generator.claudeModel,
          timeoutMs: codegen.timeoutMs,
          ...(generator.claudeExcerptChars === undefined
            ? {}
            : { excerptBudget: generator.claudeExcerptChars }),
        })
      : local);
  if ((codeModel.backend ?? 'ollama') !== 'ollama' && !codeExternal)
    throw new Error('an external code model needs STUDIO_KNOWLEDGE_CODE_EXTERNAL=allow (K-317)');
  const codePolicy = {
    external: codeExternal,
    generator: codeModel.backend ?? ('ollama' as const),
    model: codeModel.model.slice(0, 80),
  };
  const adapters = new AdapterRegistry(
    (overrides.adapters ?? defaultAdapters)({
      roots,
      dumpRoots,
      gitRoots,
      codeModel,
      codegenCache: new CodegenCache(
        options.dataDir ? path.join(options.dataDir, 'knowledge', 'codegen') : null,
      ),
      allowGenerate: () => profile.allows('local_only'),
      // K-317: what the local model already wrote stays (same key, same text: `unchanged`).
      ...((codeModel.backend ?? 'ollama') !== 'ollama'
        ? { codeFallbackModels: [cacheModelId(local)] }
        : {}),
      ...(generator.partChars === undefined ? {} : { detailPartChars: generator.partChars }),
      onCodeModelError: (code) => logger.warn({ code }, 'code model call failed'),
      ...(overrides.gitRunner ? { gitReader: new GitReader(overrides.gitRunner) } : {}),
    }),
  );
  const engine = new SyncEngine({
    store,
    client,
    adapters,
    profile,
    bus: options.bus,
    logger,
    bankPrefix,
    concurrency: config.concurrency ?? 1,
    ...(overrides.retry ? { retry: overrides.retry } : {}),
    ...(overrides.sleep ? { sleep: overrides.sleep } : {}),
  });
  const service = new KnowledgeService({
    store,
    client,
    adapters,
    engine,
    profile,
    bus: options.bus,
    logger,
    bankPrefix,
    roots,
    dumpRoots,
    gitRoots,
    maxDocsPerRun: config.maxDocsPerRun ?? 50,
    chunkChars: config.chunkChars ?? DEFAULT_CHUNK_CHARS,
    healthTimeoutMs: config.timeoutMs,
    codePolicy,
    profileReadable,
  });
  const gatewayConfig = config.gateway ?? DEFAULT_KNOWLEDGE_GATEWAY;
  const gateway = new KnowledgeGateway({
    client,
    store,
    gstore: new GatewayStore(options.sqlite),
    profile,
    logger,
    bankPrefix,
    attached: gatewayConfig.attachedBanks,
    limits: {
      recallTimeoutMs: gatewayConfig.recallTimeoutMs,
      reflectTimeoutMs: gatewayConfig.reflectTimeoutMs,
      queryBudget: gatewayConfig.queryBudget,
      cacheTtlMs: gatewayConfig.cacheTtlMs,
    },
    recallParallel: gatewayConfig.recallParallel ?? 1,
    stripLocalCodeBlocks: gatewayConfig.stripLocalCodeBlocks,
    codeSource: gatewayConfig.codeSource,
    health: () => service.health(),
    // K-244: a recall saw Hindsight go away (or come back). The event the screens already read
    // the health card and the gateway status again on; no new event, no payload.
    onAvailability: (available) => {
      logger.info({ available }, 'knowledge availability changed');
      options.bus.publish({ type: 'knowledge.profile.changed', payload: {} });
    },
  });
  // A finished sync or a source change may change what the banks answer: no stale cache.
  options.bus.subscribe((event) => {
    if (
      event.type === 'knowledge.source.changed' ||
      (event.type === 'knowledge.sync.changed' && event.payload.status !== 'running')
    )
      gateway.clearCache();
  });
  const bankStates = new BankStates({
    attached: async () =>
      (await gateway.permittedBanks(gateway.effective(null).privacy.mode))
        .filter((entry) => entry.origin === 'attached')
        .map((entry) => entry.bank),
    listBanks: (signal) => client.listBanks(signal),
    documentCount: (bank, signal) => client.documentCount(bank, signal),
  });
  const flow = new KnowledgeFlow({
    gateway,
    bus: options.bus,
    logger,
    searchAnchor: options.searchAnchor,
    skillMode: overrides.skillMode ?? options.skillMode,
  });
  return {
    service,
    engine,
    client,
    gateway,
    bankStates,
    flow,
    warmUp: () =>
      warmUpKnowledge({
        // An attached bank first (the shared installation's knowledge), else any active one.
        banks: async () =>
          (await gateway.permittedBanks(gateway.effective(null).privacy.mode))
            .filter((entry) => entry.active)
            .sort((a, b) => Number(b.origin === 'attached') - Number(a.origin === 'attached'))
            .map((entry) => entry.bank),
        recall: async (bank, query, timeoutMs, signal) =>
          (
            await client.recallDetailed(
              bank,
              query,
              { budget: 'low', maxTokens: 256, timeoutMs },
              signal,
            )
          ).hits.length,
        logger,
      }),
    recover: () => engine.recover(),
    shutdown: (waitMs) => engine.shutdown(waitMs),
  };
}
