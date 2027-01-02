import type {
  MessageError,
  MessageUsage,
  ProviderAuthMethod,
  ProviderCapabilities,
  ProviderKind,
  ProviderModel,
  ProviderRemedy,
  ProviderState,
  ToolCallOutcome,
} from '@studio/contracts';
import type { ZodType } from 'zod';
import type { CredentialGuard } from './credential-guard.ts';

/** What a provider learns about itself WITHOUT calling a model. */
export interface ProviderDiscovery {
  state: ProviderState;
  installed: boolean | null;
  authenticated: boolean | null;
  runtimeReachable: boolean | null;
  remedy: ProviderRemedy | null;
  version: string | null;
  authMethod: ProviderAuthMethod;
  subscriptionType: string | null;
  credentialStored: boolean;
  models: ProviderModel[];
  defaultModel: string | null;
  /** Human-readable reason; must already be free of secrets. */
  detail: string | null;
}

export interface TurnHistoryItem {
  role: 'user' | 'assistant';
  text: string;
}

/** Result of a tool call, as the model sees it. Never contains secrets. */
export interface ToolResult {
  text: string;
  isError?: boolean;
  /**
   * Machine-readable cause of a failure (`jira_forbidden`, …): lower case, digits and `_` only.
   * Recorded with the tool call and its `tool.failed` event; never shown as model text.
   */
  code?: string;
  /**
   * K-333: the call record's structured outcome (`ToolCallRecord.outcome`), written by the tool
   * itself; never outside text, never a secret value.
   */
  outcome?: ToolCallOutcome;
}

/**
 * A Studio tool offered to the model for one turn. The provider only transports it: what the
 * tool may do is decided by whoever builds the profile (the agent runtime).
 */
export interface ToolSpec {
  /** Studio tool id from the closed catalogue, e.g. `skill.read`. */
  id: string;
  description: string;
  /** Zod raw shape of the input object. */
  input: Record<string, ZodType>;
  /** Short, secret-free description of one call, for the activity log. */
  summarize(args: Record<string, unknown>): string;
  run(args: Record<string, unknown>): Promise<ToolResult>;
}

/** How an agent runs a turn: its own instructions, only its own tools, its own limits. */
export interface TurnProfile {
  systemPrompt: string;
  /** Exactly the tools the model may call. Anything else is refused and reported. */
  tools: ToolSpec[];
  /** K-330: absent = no turn limit (skill mode, `STUDIO_GUARDS=off`). */
  maxTurns?: number | undefined;
  /** JSON Schema of a required structured result; the provider validates and retries itself. */
  outputSchema?: Record<string, unknown>;
  /**
   * K-330 (skill mode, `STUDIO_GUARDS=off`): the run works like a skill run in Claude: Claude's
   * built-in tools, native skills from `<cwd>/.claude/skills`, extra stdio MCP servers (Playwright
   * MCP) next to Studio's own tools, no permission gate, no turn limit. A provider without such a
   * runtime ignores it (the run then has Studio's tools only).
   */
  skillMode?: SkillModeProfile | undefined;
  /**
   * K-332 (FAZ 9 B): external MCP servers the user registered (`sqlreader` …), for this run's
   * scope. Their tools (`mcp__<name>__*`) run without a permission prompt, in skill mode and in
   * the gated mode alike, and are recorded like Claude's own tools. A provider without MCP
   * support ignores it.
   */
  externalMcp?: ExternalMcpProfile | undefined;
}

/** K-332: one external MCP server as the Agent SDK takes it (secrets already in place). */
export type ExternalMcpServer =
  | { type: 'stdio'; command: string; args: string[]; env: Record<string, string> }
  | { type: 'http' | 'sse'; url: string; headers: Record<string, string> };

/** K-332: see `TurnProfile.externalMcp`. */
export interface ExternalMcpProfile {
  /** The server keys (`sqlreader`); their tools are `mcp__<key>__<tool>`. */
  names: readonly string[];
  /** The servers with their secret values, read from the keychain now (at the turn's launch). */
  launch(): Promise<Record<string, ExternalMcpServer>>;
  /** Whether a tool of one of these servers passes its connection's `toolsAllow`. */
  allows(server: string, tool: string): boolean;
  /** Masks the connections' secret values in a recorded text. */
  mask(text: string): string;
  /** K-341: whether this tool may receive vault values (`vaultInputTools`). Absent = none. */
  vaultInput?(server: string, tool: string): boolean;
  /**
   * K-391: lines for the system prompt that are known only once the servers are launched (the
   * device bridge: which test app is on the device). Read after `launch`; empty = nothing.
   */
  promptAfterLaunch?(): string;
  /**
   * Düzeltme 8: tools of these servers the model is not shown at all, by their full names
   * (`mcp__<key>__<tool>`). They would be refused by `allows` anyway.
   */
  hidden?: readonly string[];
}

/** K-330: see `TurnProfile.skillMode`. */
export interface SkillModeProfile {
  /** The run's own workspace (cwd): `.claude/skills/<name>/SKILL.md`, `bin/`, `out/`. */
  cwd: string;
  /** Extra stdio MCP servers by name (e.g. `playwright`). */
  mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }>;
  /**
   * K-464: variables the agent process of this run is started with, on top of the provider's
   * own (the run's mark, by which a vault pipe knows the processes below it). No secret.
   */
  processEnv?: Record<string, string> | undefined;
  /**
   * Masks a recorded text on top of the provider's own `redact` (the live test run's vault).
   * Read when a call is recorded: the run the agent works in may open later.
   */
  mask?: ((text: string) => string) | undefined;
  /**
   * K-341: puts vault values in place of `{{secret:NAME}}` references, for a tool call that is
   * about to leave for an external MCP server (the live test run's vault, then the run's vault
   * plan). `unknown`: the first name no vault holds. Absent = no value is ever handed over.
   */
  resolveSecrets?: ((text: string) => { text: string } | { unknown: string }) | undefined;
  /** K-341: told about every vault-input decision (tool and secret NAMES only). */
  onVaultInput?:
    | ((info: {
        tool: string;
        decision: 'resolved' | 'refused_tool' | 'refused_unknown';
        names: string[];
      }) => void)
    | undefined;
  /**
   * K-331 (#513): tool calls that touch a known credential file are refused (PreToolUse hook);
   * the agent is told the accounts are in the vault. Absent = no such guard.
   */
  guard?: CredentialGuard | undefined;
  /**
   * #509: called once the session runs, with a way to restart one of `mcpServers` (it then reads
   * its vault pipe again). Absent = nobody restarts them.
   */
  onSession?: ((control: SkillSessionControl) => void) | undefined;
}

/** #509: what Studio may do to a running skill-mode session. */
export interface SkillSessionControl {
  /** Stops and starts the named extra MCP server. */
  restartMcpServer(name: string): Promise<void>;
}

/** One user prompt to answer. */
export interface TurnInput {
  conversationId: string;
  prompt: string;
  /** Provider model value; null = the provider's default. */
  model: string | null;
  session: {
    /** The provider's own session to continue; null starts a new one. */
    id: string | null;
    /**
     * Rewind the provider session to just after this provider message before answering
     * (retry / edit). Ignored without `id`.
     */
    resumeAt: string | null;
  };
  /**
   * The conversation so far (current messages before this prompt). Used when the provider has
   * no native session to continue: it then rebuilds the context from this.
   */
  history: TurnHistoryItem[];
  /** Agent run: replaces the default chat behaviour (system prompt, tools, limits). */
  profile?: TurnProfile;
  /** Do not keep a provider-side session (connection tests). */
  ephemeral: boolean;
  /** Cancellation: when aborted the stream must end promptly and release its resources. */
  signal: AbortSignal;
}

export type RuntimeEvent =
  /** `native`: continued the provider's session. `reconstructed`: rebuilt from history. */
  | { type: 'session'; sessionId: string | null; mode: 'new' | 'native' | 'reconstructed' }
  | { type: 'model'; model: string }
  | { type: 'text'; text: string }
  /** Provider-side id of the answer; a later retry/edit can rewind the session to it. */
  | { type: 'checkpoint'; providerMessageId: string }
  | {
      type: 'rate_limit';
      status: 'allowed' | 'warning' | 'rejected';
      limitType: string | null;
      resetsAt: string | null;
    }
  /**
   * #653: the provider retries a transient API error (429/529, a dropped connection) by itself;
   * the turn is alive and waiting. `status`: the HTTP status, null for a connection error.
   */
  | {
      type: 'retrying';
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      status: number | null;
    }
  /**
   * A tool call's lifecycle. `denied`: the model asked for a tool it may not use; it did NOT
   * run. Events for one call share `toolUseId`; `started` may be missing before a `denied`.
   */
  | {
      type: 'tool';
      phase: 'started' | 'completed' | 'failed' | 'denied';
      toolUseId: string;
      /** Studio tool id when known, else the provider's own name for it. */
      tool: string;
      summary: string;
      /** `failed` only: the tool's `ToolResult.code`, when it gave one. */
      code?: string;
      /** `completed` / `failed`: the tool's `ToolResult.outcome`, when it gave one (K-333). */
      outcome?: ToolCallOutcome;
      /**
       * K-330 (skill mode): a tool outside Studio's own (Claude's built-in tools, Playwright MCP).
       * Its end carries the masked output and the images it returned (screenshots), recorded as
       * the live test run's step and evidence.
       */
      external?: boolean;
      /** K-355: the `device` input of an external tool's start (a mobile tool's target). */
      device?: string;
      /** K-385: its app (package / bundle id) and, for a browser resize, the new width. */
      app?: string;
      width?: number;
      output?: string;
      images?: { mediaType: string; data: Buffer }[];
    }
  /** The validated structured result of a turn that required one. */
  | { type: 'structured'; value: unknown }
  | { type: 'done'; stopReason: string | null; usage: MessageUsage | null }
  | { type: 'error'; error: MessageError };

/**
 * A model runtime. The stream ends after `done` or `error`; when the signal is aborted it
 * simply ends. Implementations never throw out of the iterator for provider failures: they
 * yield `error`.
 */
export interface AIProvider {
  readonly kind: ProviderKind;
  capabilities(): ProviderCapabilities;
  /** Installed? signed in? which models? No model call, no usage. */
  discover(): Promise<ProviderDiscovery>;
  stream(input: TurnInput): AsyncIterable<RuntimeEvent>;
  /** Deletes what the provider itself keeps for a session (when it keeps anything). */
  forget?(sessionId: string): Promise<void>;
  dispose(): Promise<void>;
}

/** Stores the optional API key. The key never touches SQLite, logs or responses. */
export interface CredentialStore {
  /** False when this machine has no secure store; the API-key provider is then unsupported. */
  readonly available: boolean;
  get(): Promise<string | null>;
  set(secret: string): Promise<void>;
  delete(): Promise<void>;
}
