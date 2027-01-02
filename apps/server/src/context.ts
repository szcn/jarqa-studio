import type { AgentSystem } from './agents/index.ts';
import type { Brand } from './brand.ts';
import type { Capacity } from './capacity.ts';
import type { Config } from './config.ts';
import type { DatabaseHandle } from './db/connection.ts';
import type { DraftsRepository } from './db/drafts-repo.ts';
import type { MetadataRepository } from './db/metadata-repo.ts';
import type { PreferencesRepository } from './db/preferences-repo.ts';
import type { ConversationEngine } from './conversations/engine.ts';
import type { ConversationStore } from './db/conversations-store.ts';
import type { EventStore } from './db/events-store.ts';
import type { EventBus } from './events/bus.ts';
import type { Execution } from './execution/index.ts';
import type { RunLine } from './execution/run-line.ts';
import type { FixService } from './fixes/service.ts';
import type { IdentityStore } from './identity/store.ts';
import type { Ownership } from './identity/ownership.ts';
import type { Roles } from './identity/roles.ts';
import type { Jira } from './jira/index.ts';
import type { Knowledge } from './knowledge/index.ts';
import type { Reports } from './reports/index.ts';
import type { ReviewService } from './review/index.ts';
import type { ProviderRegistry } from './providers/registry.ts';
import type { CredentialStore } from './providers/types.ts';
import type { SkillFrames } from './agents/skill-frames.ts';
import type { DeviceBridge } from './device-bridge/index.ts';
import type { BrowserSandbox } from './execution/browser/sandbox.ts';
import type { TestAppService } from './test-apps/service.ts';
import type { SkillService } from './skills/service.ts';
import type { DesignTokens, SourcesService } from './sources/service.ts';

/** Everything a route needs; created once per app instance, never global. */
export interface StudioContext {
  readonly config: Config;
  /** Changes on every process start; clients use it to detect a restart. */
  readonly bootId: string;
  readonly startedAtMs: number;
  readonly version: string;
  readonly database: DatabaseHandle;
  readonly bus: EventBus;
  readonly repos: {
    readonly metadata: MetadataRepository;
    readonly preferences: PreferencesRepository;
    readonly drafts: DraftsRepository;
  };
  /** Synchronous stores (atomic multi-row writes). */
  readonly stores: {
    readonly events: EventStore;
    readonly conversations: ConversationStore;
  };
  readonly providers: ProviderRegistry;
  readonly credentials: CredentialStore;
  /** K-342: users and who acts in a conversation (pod). */
  readonly identity: IdentityStore;
  /** K-373: whose a conversation (and what comes of it) is; enforced on a shared installation. */
  readonly ownership: Ownership;
  /** K-429: the installation's roles (off unless `STUDIO_DEFAULT_ROLE` is set). */
  readonly roles: Roles;
  readonly engine: ConversationEngine;
  /** Skill library: `<libraryDir>/skills` (builtin, read-only) + `<dataDir>/skills` (user). */
  readonly skills: SkillService;
  /** Agent catalogue, runtime, workspace drafts, questions, selection (FAZ 3). */
  readonly agents: AgentSystem;
  /** Test runs, environments, evidence (FAZ 4). */
  readonly execution: Execution;
  /** K-466: what a conversation's test waits for (a run slot, memory, a device). */
  readonly line: RunLine;
  /** K-379: the device bridge; null where the installation has none. */
  readonly deviceBridge: DeviceBridge | null;
  /** K-391: test builds of the mobile app (the shared list, uploads, the stored files). */
  readonly testApps: TestAppService;
  /** K-397: whether the skill-mode browser can have its own sandbox here. */
  readonly browserSandbox: BrowserSandbox;
  /** K-355: frames of skill-mode runs (their own browser, a device) for the live view. */
  readonly skillFrames?: SkillFrames | undefined;
  /** Run history, reports, exports, narrative, comparison (FAZ 6). */
  readonly reports: Reports;
  /** K-446: findings sent to a development agent, and the retest of what it fixed. */
  readonly fixes: FixService;
  /** The organisation's logo for the report header (`STUDIO_BRAND_LOGO`), checked at startup. */
  readonly brand: Brand;
  /** K-419: the container's memory and what runs in it (numbers only). */
  readonly capacity: Capacity;
  /** Jira connections, issue reading, run links, defect drafts, guarded writes (FAZ 7). */
  readonly jira: Jira;
  /** K-441: the sources of a Jira issue's test (attachments, Figma, Zeplin) and the design tokens. */
  readonly sources: { readonly service: SourcesService; readonly tokens: DesignTokens };
  /** Company-knowledge ingestion (FAZ 7.3); null unless `STUDIO_KNOWLEDGE_ENABLED`. */
  readonly knowledge: Knowledge | null;
  /** FAZ 8 §12: independent QA review (reports, `run.read`, `review.*`). */
  readonly review: ReviewService;
  /** Set as soon as shutdown begins; readiness reports not_ready from then on. */
  closing: boolean;
}

declare module 'fastify' {
  interface FastifyInstance {
    studio: StudioContext;
  }
}
