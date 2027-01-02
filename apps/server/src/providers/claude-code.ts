import { execFile } from 'node:child_process';
import { accessSync, constants, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { createSdkMcpServer, deleteSession, query, tool } from '@anthropic-ai/claude-agent-sdk';
import type {
  Options,
  SDKAssistantMessageError,
  SDKMessage,
  SDKResultSuccess,
} from '@anthropic-ai/claude-agent-sdk';
import type {
  MessageError,
  ProviderCapabilities,
  ProviderModel,
  ToolCallOutcome,
} from '@studio/contracts';
import { credentialHooks } from './credential-guard.ts';
import { vaultInputHooks, vaultInputRewrites } from './vault-input.ts';
import { credentialOutputHooks } from './output-mask.ts';
import { secretRefs } from '../execution/secrets.ts';
import { promptWithHistory } from './history.ts';
import { redact, redactKeepLines } from './redact.ts';
import type {
  AIProvider,
  ExternalMcpProfile,
  ExternalMcpServer,
  ProviderDiscovery,
  RuntimeEvent,
  ToolSpec,
  TurnInput,
  TurnProfile,
} from './types.ts';

/** The Agent SDK version this server is built against; it drives the installed Claude Code. */
export const AGENT_SDK_VERSION = '0.3.353';

const SYSTEM_PROMPT = [
  'JARQA Studio içinde çalışan bir yapay zekâ asistanısın. JARQA Studio, yazılım kalite güvencesi ve test otomasyonu için yerel çalışan bir üründür.',
  'Kullanıcının dilinde, açık ve doğrudan yanıt ver. Yanıtlarını Markdown ile biçimlendir; kod için dil etiketli kod blokları kullan.',
  'Bu sohbette araç kullanamazsın: dosya okuyamaz, komut çalıştıramaz, web sitesine ya da başka bir sisteme erişemezsin. Yapmadığın bir şeyi yapmış gibi anlatma; test çalıştırdığını, bir sayfayı açtığını ya da bir sonucu doğruladığını söyleme. Bunlar istenirse bu sohbetten yapılamadığını açıkça belirt ve elindeki bilgiyle yardımcı ol.',
].join('\n');

const CAPABILITIES: ProviderCapabilities = {
  streaming: true,
  nativeResume: true,
  cancel: true,
  modelSelection: true,
  toolUse: true,
};

const MCP_SERVER = 'studio';
const MCP_PREFIX = `mcp__${MCP_SERVER}__`;
/** The SDK's own tool for returning a structured result. */
const STRUCTURED_OUTPUT_TOOL = 'StructuredOutput';
/**
 * Opens the refusal text the MODEL reads. It is wording only: whether a call counts as
 * `denied` is decided by the permission gate (see `deniedToolUses`), never by looking for
 * this text in a result, which a tool's own output could contain.
 */
export const TOOL_DENIED_MARK = 'İZİN YOK';

const CODE_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;
const FAILURE_CODES_MAX = 100;

/**
 * The SDK hands a tool handler no tool-use id, and the stream's `tool_result` block carries only
 * the text. A failing Studio tool's code is therefore remembered by the exact text it returned
 * and found again from the result block. Texts that are equal carry the same code (a Jira
 * failure's text names its code), so a collision cannot attach a wrong one. Bounded.
 */
export class FailureCodes {
  readonly #byText = new Map<string, string>();

  remember(text: string, code: string): void {
    if (!CODE_PATTERN.test(code) || text === '') return;
    this.#byText.delete(text);
    this.#byText.set(text, code);
    while (this.#byText.size > FAILURE_CODES_MAX)
      this.#byText.delete(this.#byText.keys().next().value!);
  }

  readonly #outcomes = new Map<string, ToolCallOutcome>();

  /** K-333: a tool's structured outcome, by its result text (the SDK carries only the text). */
  rememberOutcome(text: string, outcome: ToolCallOutcome): void {
    if (text === '') return;
    this.#outcomes.delete(text);
    this.#outcomes.set(text, outcome);
    while (this.#outcomes.size > FAILURE_CODES_MAX)
      this.#outcomes.delete(this.#outcomes.keys().next().value!);
  }

  /** The outcome of a result text (exact match only), taken once. */
  takeOutcome(text: string): ToolCallOutcome | null {
    const found = this.#outcomes.get(text);
    if (found === undefined) return null;
    this.#outcomes.delete(text);
    return found;
  }

  /** The code of a result text: exact match first, then a remembered text the result contains. */
  find(text: string): string | null {
    if (text === '') return null;
    const exact = this.#byText.get(text);
    if (exact !== undefined) return exact;
    for (const [known, code] of this.#byText) if (text.includes(known)) return code;
    return null;
  }
}

/** The text of a `tool_result` block's content (a string or text blocks). */
export function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) =>
      part && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
        ? String((part as { text?: unknown }).text ?? '')
        : '',
    )
    .join('');
}

/** MCP tool names may not contain dots: `skill.read` is offered as `skill_read`. */
export function mcpToolName(id: string): string {
  return id.replaceAll('.', '_');
}

/**
 * The SDK options that turn a chat session into an agent run: the agent's own system prompt,
 * an in-process tool server with exactly its tools, and a permission gate that refuses
 * everything else. Claude's built-in tools stay off (`tools: []` in the base options).
 */
/**
 * Claude Code `--json-schema` doğrulayıcısı `$schema` başvurusunu çözemez ve süreci
 * hatayla kapatır (2.1.353). Zod'un ürettiği şemalar bu alanı taşır; gönderilmeden çıkarılır.
 */
export function cliSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _dialect, ...rest } = schema;
  return rest;
}

/** K-330: the label a recorded external tool carries (`mcp__playwright__x` → `playwright:x`). */
export function externalToolName(name: string): string {
  const mcp = /^mcp__([^_].*?)__(.+)$/.exec(name);
  return (mcp ? `${mcp[1]}:${mcp[2]}` : name).slice(0, 120);
}

/** K-355, K-385: what a mobile or browser tool call works on; nothing else of its input is read. */
export function targetOf(input: Record<string, unknown>): {
  device?: string;
  app?: string;
  width?: number;
} {
  const app = input.packageName ?? input.bundleId ?? input.bundle_id ?? input.appId;
  return {
    ...(typeof input.device === 'string' && input.device.length <= 100
      ? { device: input.device }
      : {}),
    ...(typeof app === 'string' && app.length <= 200 ? { app } : {}),
    ...(typeof input.width === 'number' ? { width: input.width } : {}),
  };
}

const str = (value: unknown, max = 200): string =>
  typeof value === 'string' ? value.slice(0, max) : '';

/**
 * K-330: a short summary of an external tool call's input, for the activity log and the run
 * step. Masked by the caller.
 */
export function summarizeExternal(name: string, input: Record<string, unknown>): string {
  const label = externalToolName(name);
  const tool = label.includes(':') ? label.slice(label.indexOf(':') + 1) : label;
  const pick =
    str(input.command) ||
    str(input.file_path) ||
    str(input.url) ||
    str(input.skill) ||
    str(input.pattern) ||
    str(input.query) ||
    str(input.function, 300) ||
    str(input.code, 300) ||
    str(input.element) ||
    str(input.text) ||
    str(input.description) ||
    str(input.prompt);
  if (pick !== '') return `${tool}: ${pick}`;
  try {
    const json = JSON.stringify(input);
    return json === '{}' ? tool : `${tool}: ${json.slice(0, 200)}`;
  } catch {
    return tool;
  }
}

/** K-330: the images (base64 blocks) of a `tool_result`, decoded; at most four. */
export function resultImages(content: unknown): { mediaType: string; data: Buffer }[] {
  if (!Array.isArray(content)) return [];
  const out: { mediaType: string; data: Buffer }[] = [];
  for (const part of content) {
    if (out.length >= 4) break;
    if (!part || typeof part !== 'object') continue;
    const block = part as { type?: unknown; source?: unknown };
    if (block.type !== 'image' || !block.source || typeof block.source !== 'object') continue;
    const source = block.source as { type?: unknown; media_type?: unknown; data?: unknown };
    if (source.type !== 'base64' || typeof source.data !== 'string') continue;
    const mediaType = source.media_type === 'image/jpeg' ? 'image/jpeg' : 'image/png';
    out.push({ mediaType, data: Buffer.from(source.data, 'base64') });
  }
  return out;
}

/**
 * K-332: how long Claude Code waits for an external MCP server to connect (`MCP_TIMEOUT`, ms),
 * when the environment does not say. sqlreader starts through `uv run` (slow on a cold start).
 */
export const EXTERNAL_MCP_STARTUP_MS = 120_000;

/** K-330: Claude's built-in tools, as in a Claude Code session. */
const CLAUDE_CODE_TOOLS = { type: 'preset', preset: 'claude_code' } as const;

/** K-332: the external server a tool name (`mcp__<server>__<tool>`) belongs to, if it is one. */
export function externalMcpTool(
  external: ExternalMcpProfile | undefined,
  name: string,
): { server: string; tool: string } | null {
  if (external === undefined) return null;
  const match = /^mcp__([a-z][a-z0-9-]{0,39})__(.+)$/.exec(name);
  if (!match || !external.names.includes(match[1]!)) return null;
  return { server: match[1]!, tool: match[2]! };
}

/** K-332: the refusal of a tool its connection's `toolsAllow` leaves out. */
const externalFilteredMessage = (name: string): string =>
  `${TOOL_DENIED_MARK}: "${name}" bu MCP bağlantısının araç süzgecinde yok. Aracı yeniden isteme.`;

/**
 * K-332: the external servers next to Studio's own, as the Agent SDK takes them (launched by
 * `ExternalMcpProfile.launch`, secrets in place). Skill mode has no permission gate, so the
 * `toolsAllow` filter is a PreToolUse hook there; like the gate, it notes the calls it refuses
 * in `deniedToolUses`, so they are recorded as denied and not as the tool's own failure.
 */
function externalOptions(
  profile: TurnProfile,
  launched: Record<string, ExternalMcpServer>,
  deniedToolUses: Set<string>,
): Pick<Options, 'hooks'> & { servers: Record<string, ExternalMcpServer> } {
  const external = profile.externalMcp;
  if (external === undefined || Object.keys(launched).length === 0) return { servers: {} };
  const servers = Object.fromEntries(
    Object.entries(launched).filter(([name]) => external.names.includes(name)),
  );
  if (profile.skillMode === undefined) return { servers };
  return {
    servers,
    hooks: {
      PreToolUse: [
        {
          matcher: `^mcp__(${external.names.join('|')})__`,
          hooks: [
            async (input) => {
              const name = 'tool_name' in input ? input.tool_name : '';
              const tool = externalMcpTool(external, name);
              if (tool === null || external.allows(tool.server, tool.tool)) return {};
              if ('tool_use_id' in input) deniedToolUses.add(input.tool_use_id);
              return {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse' as const,
                  permissionDecision: 'deny' as const,
                  permissionDecisionReason: externalFilteredMessage(name),
                },
              };
            },
          ],
        },
      ],
    },
  };
}

/**
 * Several hook maps as one `hooks` option: the matchers of an event are concatenated in the order
 * given, so every map's hooks run. Nothing to merge: no `hooks` key at all.
 */
/** K-354: the Playwright MCP tools that type a text; only these may be handed a vault value. */
export const BROWSER_VAULT_TOOLS: ReadonlySet<string> = new Set([
  'browser_type',
  'browser_fill_form',
]);

/** K-354: the run's own browser servers (K-330b names) among its skill-mode MCP servers. */
/** Düzeltme 8: external tools the model is not shown at all (`ExternalMcpProfile.hidden`). */
function hiddenTools(profile: TurnProfile): { disallowedTools?: string[] } {
  const hidden = profile.externalMcp?.hidden ?? [];
  return hidden.length > 0 ? { disallowedTools: [...hidden] } : {};
}

function browserServers(skill: { mcpServers: Record<string, unknown> }): string[] {
  return Object.keys(skill.mcpServers).filter(
    (name) => name === 'playwright' || name === 'playwright-mobil',
  );
}

export function mergedHooks(...maps: (Options['hooks'] | undefined)[]): Pick<Options, 'hooks'> {
  const merged: NonNullable<Options['hooks']> = {};
  for (const map of maps) {
    if (map === undefined) continue;
    for (const [event, matchers] of Object.entries(map) as [
      keyof NonNullable<Options['hooks']>,
      NonNullable<NonNullable<Options['hooks']>[keyof NonNullable<Options['hooks']>]>,
    ][]) {
      if (matchers === undefined || matchers.length === 0) continue;
      merged[event] = [...(merged[event] ?? []), ...matchers];
    }
  }
  return Object.keys(merged).length > 0 ? { hooks: merged } : {};
}

export function profileOptions(
  profile: TurnProfile,
  /** K-332: the external MCP servers launched for this turn (`ExternalMcpProfile.launch`). */
  launched: Record<string, ExternalMcpServer> = {},
): Pick<
  Options,
  | 'systemPrompt'
  | 'mcpServers'
  | 'permissionMode'
  | 'canUseTool'
  | 'maxTurns'
  | 'outputFormat'
  | 'tools'
  | 'cwd'
  | 'settingSources'
  | 'skills'
  | 'allowDangerouslySkipPermissions'
  | 'verbatimPrompts'
  | 'hooks'
> & {
  studioTools: Map<string, ToolSpec>;
  /** Ids of the tool calls the gate refused. Filled while the run goes on. */
  deniedToolUses: Set<string>;
  /** Failure codes of the tool results returned in this turn (see `FailureCodes`). */
  failureCodes: FailureCodes;
} {
  const studioTools = new Map<string, ToolSpec>();
  const deniedToolUses = new Set<string>();
  const failureCodes = new FailureCodes();
  for (const spec of profile.tools) studioTools.set(MCP_PREFIX + mcpToolName(spec.id), spec);
  const server = createSdkMcpServer({
    name: MCP_SERVER,
    version: '1.0.0',
    tools: profile.tools.map((spec) =>
      tool(mcpToolName(spec.id), spec.description, spec.input, async (args) => {
        try {
          const result = await spec.run(args as Record<string, unknown>);
          if (result.isError && result.code !== undefined)
            failureCodes.remember(result.text, result.code);
          if (result.outcome !== undefined)
            failureCodes.rememberOutcome(result.text, result.outcome);
          return {
            content: [{ type: 'text' as const, text: result.text }],
            ...(result.isError ? { isError: true } : {}),
          };
        } catch (err) {
          // A tool that throws must not take the run down; the model is told it failed.
          return {
            content: [
              {
                type: 'text' as const,
                text: `Araç hata verdi: ${redact(err instanceof Error ? err.message : String(err), 300)}`,
              },
            ],
            isError: true,
          };
        }
      }),
    ),
  });
  const external = externalOptions(profile, launched, deniedToolUses);
  const skill = profile.skillMode;
  if (skill !== undefined)
    // K-330 (skill mode): like a skill run in Claude. Claude's built-in tools and its own system
    // prompt (Studio's prompt appended), native skills from the workspace's `.claude/skills`, the
    // extra MCP servers next to Studio's, no permission gate and no turn limit. The prompt is not
    // verbatim: the turn-start pass that lists the skills must run.
    return {
      studioTools,
      deniedToolUses,
      failureCodes,
      systemPrompt: { type: 'preset', preset: 'claude_code', append: profile.systemPrompt },
      tools: CLAUDE_CODE_TOOLS,
      cwd: skill.cwd,
      settingSources: ['project'],
      skills: 'all',
      verbatimPrompts: false,
      mcpServers: {
        ...(profile.tools.length > 0 ? { [MCP_SERVER]: server } : {}),
        ...Object.fromEntries(
          Object.entries(skill.mcpServers).map(([name, config]) => [
            name,
            { type: 'stdio' as const, ...config },
          ]),
        ),
        // K-332: the user's external MCP servers (their keys never shadow Studio's own).
        ...external.servers,
      },
      ...hiddenTools(profile),
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      // K-331 (#513): the one guard of skill mode: credential files stay out of the context.
      // K-332: the `toolsAllow` filter of the external connections. Both are PreToolUse hooks, so
      // the two maps are merged; one must never replace the other (#560).
      // K-341: vault values for the external tools their connection lists; every other external
      // tool that is handed a `{{secret:…}}` reference is refused.
      ...mergedHooks(
        skill.guard !== undefined ? credentialHooks(skill.guard) : undefined,
        external.hooks,
        profile.externalMcp !== undefined && Object.keys(external.servers).length > 0
          ? vaultInputHooks({
              names: Object.keys(external.servers),
              allows: (server, tool) => profile.externalMcp!.allows(server, tool),
              vaultInput: (server, tool) =>
                profile.externalMcp!.vaultInput?.(server, tool) === true,
              resolve: (text) =>
                skill.resolveSecrets?.(text) ?? { unknown: secretRefs(text)[0] ?? '' },
              mask: (text) => profile.externalMcp!.mask(skill.mask?.(text) ?? text),
              ...(skill.onVaultInput !== undefined ? { onDecision: skill.onVaultInput } : {}),
            })
          : undefined,
        // K-354: the same for the run's own browsers: the agent types `{{secret:NAME}}` and the
        // value is put in place as the call leaves, read from the vault at that moment (a one-time
        // code answered while the browser is open is not in its `--secrets` file).
        skill.resolveSecrets !== undefined && browserServers(skill).length > 0
          ? vaultInputHooks({
              names: browserServers(skill),
              allows: () => true,
              vaultInput: (_server, tool) => BROWSER_VAULT_TOOLS.has(tool),
              resolve: (text) => skill.resolveSecrets!(text),
              mask: (text) => skill.mask?.(text) ?? text,
              ...(skill.onVaultInput !== undefined ? { onDecision: skill.onVaultInput } : {}),
            })
          : undefined,
        // K-345: session credentials in any tool's output are masked before the model sees them.
        credentialOutputHooks({
          // K-354: every output of the run's own browsers (a later snapshot shows what was typed).
          vaultMask: (name) =>
            skill.mask !== undefined &&
            browserServers(skill).some((server) => name.startsWith(`mcp__${server}__`))
              ? (text) => skill.mask!(text)
              : null,
          rewrittenElsewhere: (name) =>
            (skill.resolveSecrets !== undefined &&
              vaultInputRewrites(
                {
                  names: browserServers(skill),
                  vaultInput: (_server, tool) => BROWSER_VAULT_TOOLS.has(tool),
                },
                name,
              )) ||
            (profile.externalMcp !== undefined &&
              vaultInputRewrites(
                {
                  names: Object.keys(external.servers),
                  vaultInput: (server, tool) =>
                    profile.externalMcp!.vaultInput?.(server, tool) === true,
                },
                name,
              )),
        }),
      ),
      ...(profile.maxTurns !== undefined ? { maxTurns: profile.maxTurns } : {}),
      ...(profile.outputSchema !== undefined
        ? {
            outputFormat: { type: 'json_schema' as const, schema: cliSchema(profile.outputSchema) },
          }
        : {}),
    };
  return {
    studioTools,
    deniedToolUses,
    failureCodes,
    systemPrompt: profile.systemPrompt,
    mcpServers: {
      ...external.servers,
      ...(profile.tools.length > 0 ? { [MCP_SERVER]: server } : {}),
    },
    ...hiddenTools(profile),
    // Every tool request goes through the gate below; nothing is pre-approved.
    permissionMode: 'default',
    canUseTool: async (name, _input, request) => {
      if (studioTools.has(name)) return { behavior: 'allow' };
      // K-332: an external MCP connection in this run's scope: allowed without asking, unless
      // its `toolsAllow` leaves the tool out.
      const ext = externalMcpTool(profile.externalMcp, name);
      if (ext !== null && Object.hasOwn(external.servers, ext.server)) {
        if (profile.externalMcp!.allows(ext.server, ext.tool)) return { behavior: 'allow' };
        deniedToolUses.add(request.toolUseID);
        return { behavior: 'deny', message: externalFilteredMessage(name) };
      }
      if (name === STRUCTURED_OUTPUT_TOOL && profile.outputSchema !== undefined)
        return { behavior: 'allow' };
      deniedToolUses.add(request.toolUseID);
      return {
        behavior: 'deny',
        message: `${TOOL_DENIED_MARK}: bu ajan "${name}" aracını kullanamaz. Aracı yeniden isteme; elindeki araçlarla devam et ya da yapılamadığını söyle.`,
      };
    },
    ...(profile.maxTurns !== undefined ? { maxTurns: profile.maxTurns } : {}),
    ...(profile.outputSchema !== undefined
      ? { outputFormat: { type: 'json_schema' as const, schema: cliSchema(profile.outputSchema) } }
      : {}),
  };
}

/** `verbatimPrompts` (prompt text is never run as a command or expanded) needs this CLI. */
export const MIN_CLAUDE_CODE_VERSION = [2, 1, 248] as const;

export function isSupportedVersion(version: string): boolean {
  const parts = version.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const have = parts[i] ?? 0;
    const need = MIN_CLAUDE_CODE_VERSION[i]!;
    if (have !== need) return have > need;
  }
  return true;
}

const MODEL_CACHE_MS = 10 * 60_000;
const INTERRUPT_GRACE_MS = 2000;

export interface ClaudeCodeProviderOptions {
  /** Controlled working directory for the provider's sessions (no project files in it). */
  workDir: string;
  /** Explicit path to the `claude` executable; otherwise it is searched on PATH. */
  executablePath?: string;
  env?: NodeJS.ProcessEnv;
  appVersion: string;
  onDiagnostic?: (message: string) => void;
  /**
   * K-357 (`STUDIO_DEFAULT_MODEL`): the model of a turn that names none. Used only when Claude
   * Code itself lists it (`resolveDefaultModel`); otherwise Claude Code's own default decides.
   */
  defaultModel?: string;
  /**
   * K-342 (pod): whose Claude subscription a turn uses. Absent = the machine's own sign-in
   * (local). The token reaches only that turn's Claude Code process (`CLAUDE_CODE_OAUTH_TOKEN`)
   * and is masked out of everything the turn emits.
   */
  accounts?: ClaudeAccountSource;
}

export interface ClaudeAccountSource {
  /**
   * The token for a turn (`TurnInput.conversationId`), or why there is none (user-facing).
   * `machine` (K-358, local with personal MCP keys): the turn is nobody's in particular and uses
   * the machine's own sign-in, as a local turn always did.
   */
  forTurn(
    conversationId: string,
  ): Promise<{ token: string; userId: string } | { missing: string } | { machine: true }>;
  /** K-358: discovery (version, models) asks with the machine's own sign-in, not a saved token. */
  machineDiscovery?: boolean;
  /** Any usable token, to ask the CLI which models exist; null when nobody has saved one. */
  forDiscovery(): Promise<string | null>;
  /** A turn with this person's token ended normally / was refused by Claude. */
  used(userId: string): void;
  rejected(userId: string): void;
}

export const ACCOUNT_TOKEN_MASK = '[claude-jetonu]';

/**
 * K-357: the configured default model as Claude Code knows it, or null when it does not (an
 * unknown id is never sent: the installed Claude Code's own default decides then). A model is
 * known by its own id (`opus`) or by what an id resolves to (`claude-opus-5-6`). Before the
 * first discovery (`models` null) the configured id is trusted.
 */
export function resolveDefaultModel(
  configured: string | undefined,
  models: readonly ProviderModel[] | null,
): string | null {
  if (configured === undefined || configured === '') return null;
  if (models === null) return configured;
  return models.some((m) => m.id === configured || m.resolvedModel === configured)
    ? configured
    : null;
}

/** Replaces the token in every string of an event (tool output, text, error). */
function withoutToken(event: RuntimeEvent, token: string): RuntimeEvent {
  const clean = (value: unknown): unknown => {
    if (typeof value === 'string')
      return value.includes(token) ? value.split(token).join(ACCOUNT_TOKEN_MASK) : value;
    if (Array.isArray(value)) return value.map(clean);
    if (value !== null && typeof value === 'object' && !Buffer.isBuffer(value))
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v)]));
    return value;
  };
  return clean(event) as RuntimeEvent;
}

/**
 * Variables that would make Claude Code use something other than its own stored sign-in
 * (another credential, endpoint or cloud provider), or that belong to a Claude Code session
 * this server happens to have been started from.
 */
const ENV_DENY = [
  /^ANTHROPIC_/,
  /^CLAUDE_CODE_USE_/,
  /^CLAUDE_CODE_OAUTH_TOKEN$/,
  /^CLAUDE_CODE_ENTRYPOINT$/,
  /^CLAUDE_CODE_SSE_PORT$/,
  /^CLAUDECODE$/,
  /^CLAUDE_AGENT_SDK_/,
  /^AWS_BEARER_TOKEN_BEDROCK$/,
  /^STUDIO_/,
];

/**
 * Environment for the Claude Code process: ours, minus anything that would switch which
 * account or endpoint it uses. `CLAUDE_CONFIG_DIR` is kept on purpose: it selects WHICH Claude
 * Code installation's sign-in is used, and that is the user's choice.
 */
export function claudeEnvironment(env: NodeJS.ProcessEnv, appVersion: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !ENV_DENY.some((pattern) => pattern.test(key))) out[key] = value;
  }
  out.CLAUDE_AGENT_SDK_CLIENT_APP = `jarqa-studio/${appVersion}`;
  return out;
}

export function findExecutable(name: string, env: NodeJS.ProcessEnv): string | null {
  const home = homedir();
  const dirs = [
    ...(env.PATH ?? '').split(path.delimiter),
    path.join(home, '.local', 'bin'),
    path.join(home, '.claude', 'local'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  for (const dir of dirs) {
    if (dir === '') continue;
    const candidate = path.join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return null;
}

function run(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { env, timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : null) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

const ERROR_MAP: Record<
  SDKAssistantMessageError,
  { code: MessageError['code']; retryable: boolean }
> = {
  authentication_failed: { code: 'authentication_required', retryable: false },
  oauth_org_not_allowed: { code: 'authentication_required', retryable: false },
  account_on_hold: { code: 'authentication_required', retryable: false },
  verification_required: { code: 'authentication_required', retryable: false },
  billing_error: { code: 'authentication_required', retryable: false },
  cloud_credential_error: { code: 'authentication_required', retryable: false },
  rate_limit: { code: 'rate_limited', retryable: true },
  overloaded: { code: 'provider_unavailable', retryable: true },
  server_error: { code: 'provider_unavailable', retryable: true },
  invalid_request: { code: 'unsupported', retryable: false },
  model_not_found: { code: 'unsupported', retryable: false },
  max_output_tokens: { code: 'internal', retryable: true },
  unknown: { code: 'internal', retryable: true },
};

/** Free-text failures (process and transport errors). Typed API errors use ERROR_MAP instead. */
export function classifyFailure(text: string): { code: MessageError['code']; retryable: boolean } {
  const t = text.toLowerCase();
  if (/\benoent\b|\beacces\b|executable not found/.test(t))
    return { code: 'provider_not_installed', retryable: false };
  if (
    /not logged in|please run \/login|authentication[_ ]failed|invalid api key|oauth token (has )?expired|\b401\b/.test(
      t,
    )
  )
    return { code: 'authentication_required', retryable: false };
  if (/rate limit|usage limit|\b429\b/.test(t)) return { code: 'rate_limited', retryable: true };
  if (/\beconn\w*|\benotfound\b|\betimedout\b|network error|fetch failed|socket hang up/.test(t))
    return { code: 'network', retryable: true };
  return { code: 'provider_unavailable', retryable: true };
}

function toIso(epoch: number | undefined): string | null {
  if (epoch === undefined || !Number.isFinite(epoch)) return null;
  return new Date(epoch > 1e12 ? epoch : epoch * 1000).toISOString();
}

type RunOutcome = 'finished' | 'session_lost';

interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

/** `sum` with what one result reports (the SDK counts each of them on its own). */
function addUsage(sum: TurnUsage, usage: SDKResultSuccess['usage']): TurnUsage {
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  return {
    inputTokens:
      sum.inputTokens +
      (usage.input_tokens ?? 0) +
      cacheRead +
      (usage.cache_creation_input_tokens ?? 0),
    outputTokens: sum.outputTokens + (usage.output_tokens ?? 0),
    cacheReadTokens: sum.cacheReadTokens + cacheRead,
  };
}

/**
 * Primary provider: the Claude Code installed on this machine, driven through the official
 * Agent SDK with whatever sign-in Claude Code already has. Studio never reads, copies or
 * stores Claude Code's credentials; it only starts the `claude` process.
 */
export class ClaudeCodeProvider implements AIProvider {
  readonly kind = 'claude-local' as const;
  readonly #options: ClaudeCodeProviderOptions;
  readonly #env: NodeJS.ProcessEnv;
  #executable: string | null = null;
  #models: { at: number; version: string | null; items: ProviderModel[] } | undefined;
  readonly #running = new Set<AbortController>();
  /** K-342: the environment of a turn that runs with a personal token. */
  readonly #turnEnv = new WeakMap<TurnInput, NodeJS.ProcessEnv>();

  constructor(options: ClaudeCodeProviderOptions) {
    this.#options = options;
    this.#env = claudeEnvironment(options.env ?? process.env, options.appVersion);
  }

  capabilities(): ProviderCapabilities {
    return CAPABILITIES;
  }

  /** The `claude` executable: the configured path if it is runnable, else the one on PATH. */
  #locate(): string | null {
    const explicit = this.#options.executablePath;
    if (explicit === undefined) return findExecutable('claude', this.#env);
    try {
      accessSync(explicit, constants.X_OK);
      return explicit;
    } catch {
      return null;
    }
  }

  #baseOptions(env: NodeJS.ProcessEnv = this.#env): Options {
    mkdirSync(this.#options.workDir, { recursive: true, mode: 0o700 });
    return {
      pathToClaudeCodeExecutable: this.#executable ?? undefined,
      cwd: this.#options.workDir,
      env,
      // Chat only: no built-in tools, no MCP servers, no user/project settings, hooks or
      // CLAUDE.md, and the prompt is delivered as written (a leading `/` is not a command, an
      // `@path` is not expanded into a file). Nothing typed or generated here can touch files,
      // run commands or reach other sessions.
      verbatimPrompts: true,
      tools: [],
      mcpServers: {},
      strictMcpConfig: true,
      settingSources: [],
      permissionMode: 'dontAsk',
      systemPrompt: SYSTEM_PROMPT,
      includePartialMessages: true,
      stderr: (data) => this.#options.onDiagnostic?.(redact(data, 500)),
    };
  }

  async discover(): Promise<ProviderDiscovery> {
    const base: ProviderDiscovery = {
      state: 'not_installed',
      installed: false,
      authenticated: null,
      runtimeReachable: null,
      remedy: 'install',
      version: null,
      authMethod: 'unknown',
      subscriptionType: null,
      credentialStored: false,
      models: [],
      defaultModel: null,
      detail: null,
    };
    const exe = this.#locate();
    this.#executable = exe;
    if (exe === null)
      return {
        ...base,
        detail: 'Claude Code bu makinede bulunamadı (`claude` komutu PATH üzerinde yok).',
      };

    const version = await run(exe, ['--version'], this.#env, 15_000);
    const versionMatch = /(\d+\.\d+\.\d+)/.exec(version.stdout);
    if (version.code !== 0 || !versionMatch)
      return {
        ...base,
        state: 'error',
        installed: true,
        remedy: 'update',
        detail: `Claude Code sürümü okunamadı: ${redact(version.stderr || version.stdout || 'yanıt yok', 300)}`,
      };
    const found = { ...base, installed: true, remedy: null, version: versionMatch[1]! };
    if (!isSupportedVersion(found.version))
      return {
        ...found,
        state: 'unsupported',
        remedy: 'update',
        detail: `Claude Code ${found.version} çok eski; en az ${MIN_CLAUDE_CODE_VERSION.join('.')} gerekli.`,
      };

    // `claude auth status` prints JSON. Only the sign-in facts are read; the account's
    // e-mail and organisation are deliberately not.
    // K-342 (pod): there is no machine sign-in; discovery borrows any saved personal token.
    const accounts = this.#options.accounts;
    let env = this.#env;
    if (accounts && accounts.machineDiscovery !== true) {
      const token = await accounts.forDiscovery();
      if (token === null)
        return {
          ...found,
          state: 'authentication_required',
          authenticated: false,
          remedy: 'login',
          authMethod: 'none',
          detail:
            'Henüz kimse Claude hesabını tanımlamadı. Ayarlar → Claude hesabım bölümünden `claude setup-token` jetonunu ekleyin.',
        };
      env = { ...this.#env, CLAUDE_CODE_OAUTH_TOKEN: token };
    }
    const auth = await run(exe, ['auth', 'status'], env, 20_000);
    let loggedIn: boolean;
    let authMethod: ProviderDiscovery['authMethod'];
    let subscriptionType: string | null = null;
    try {
      const parsed = JSON.parse(auth.stdout) as Record<string, unknown>;
      loggedIn = parsed.loggedIn === true;
      const method = typeof parsed.authMethod === 'string' ? parsed.authMethod : '';
      authMethod = !loggedIn
        ? 'none'
        : method === 'claude.ai' || method === 'oauth_token'
          ? 'subscription'
          : /key|console/i.test(method)
            ? 'api_key'
            : 'unknown';
      if (typeof parsed.subscriptionType === 'string')
        subscriptionType = parsed.subscriptionType.slice(0, 100);
    } catch {
      return {
        ...found,
        state: 'unsupported',
        remedy: 'update',
        detail: `Bu Claude Code sürümü (${found.version}) giriş durumunu beklenen biçimde bildirmedi.`,
      };
    }
    if (!loggedIn)
      return {
        ...found,
        state: 'authentication_required',
        authenticated: false,
        remedy: 'login',
        authMethod: 'none',
        detail:
          'Claude Code kurulu ama giriş yapılmamış. Terminalde `claude` çalıştırıp `/login` ile giriş yapın.',
      };

    try {
      const models = await this.#listModels(found.version, env);
      return {
        ...found,
        state: 'connected',
        authenticated: true,
        runtimeReachable: true,
        authMethod,
        subscriptionType,
        models,
        defaultModel:
          resolveDefaultModel(this.#options.defaultModel, models) ?? models[0]?.id ?? null,
        detail:
          authMethod === 'api_key'
            ? 'Claude Code bir API anahtarıyla giriş yapmış; kullanım API hesabına faturalanır.'
            : null,
      };
    } catch (err) {
      return {
        ...found,
        state: 'disconnected',
        authenticated: true,
        runtimeReachable: false,
        remedy: 'retry',
        authMethod,
        subscriptionType,
        detail: `Claude Code çalışma zamanına ulaşılamadı: ${redact(err instanceof Error ? err.message : String(err), 300)}`,
      };
    }
  }

  /** Asks Claude Code itself which models this account can use. No model is called. */
  async #listModels(version: string, env: NodeJS.ProcessEnv = this.#env): Promise<ProviderModel[]> {
    const cached = this.#models;
    if (cached && cached.version === version && Date.now() - cached.at < MODEL_CACHE_MS)
      return cached.items;
    const abort = new AbortController();
    // A prompt stream that never yields: the process starts and answers control requests,
    // but no turn (and so no model call) ever begins.
    const never: AsyncIterable<never> = {
      [Symbol.asyncIterator]: () => ({
        next: () =>
          new Promise<IteratorResult<never>>((resolve) =>
            abort.signal.addEventListener('abort', () => resolve({ done: true, value: undefined })),
          ),
      }),
    };
    const q = query({
      prompt: never,
      options: { ...this.#baseOptions(env), abortController: abort, persistSession: false },
    });
    const timer = setTimeout(() => abort.abort(), 30_000);
    try {
      const models = await q.supportedModels();
      const items = models.map((m) => ({
        id: m.value.slice(0, 200),
        displayName: m.displayName.slice(0, 200),
        ...(m.resolvedModel ? { resolvedModel: m.resolvedModel.slice(0, 200) } : {}),
        ...(m.description ? { description: m.description.slice(0, 500) } : {}),
      }));
      if (items.length === 0) throw new Error('model listesi boş döndü');
      this.#models = { at: Date.now(), version, items };
      return items;
    } finally {
      clearTimeout(timer);
      abort.abort();
      q.close();
    }
  }

  /**
   * K-358: is this subscription token accepted? One short call with the smallest model, in a
   * process that gets the token and nothing else of the turn machinery (no tools, no session).
   * `rejected` only when Claude itself refuses the token; anything else that goes wrong (no
   * network, a rate limit, a timeout) is `unknown`, and the caller decides.
   */
  async probeToken(token: string, timeoutMs = 45_000): Promise<'ok' | 'rejected' | 'unknown'> {
    const exe = this.#executable ?? this.#locate();
    if (exe === null) return 'unknown';
    this.#executable = exe;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    const q = query({
      prompt: 'ok',
      options: {
        ...this.#baseOptions({ ...this.#env, CLAUDE_CODE_OAUTH_TOKEN: token }),
        abortController: abort,
        persistSession: false,
        model: 'haiku',
        maxTurns: 1,
        allowedTools: [],
        systemPrompt: 'Yalnız ok yaz.',
      },
    });
    try {
      for await (const message of q) {
        if (message.type === 'assistant' && message.error !== undefined)
          return ERROR_MAP[message.error]?.code === 'authentication_required'
            ? 'rejected'
            : 'unknown';
        if (message.type === 'result') {
          if (message.subtype === 'success' && !message.is_error) return 'ok';
          const text =
            'result' in message && typeof message.result === 'string' ? message.result : '';
          return classifyFailure(text).code === 'authentication_required' ? 'rejected' : 'unknown';
        }
      }
      return 'unknown';
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      return classifyFailure(text).code === 'authentication_required' ? 'rejected' : 'unknown';
    } finally {
      clearTimeout(timer);
      abort.abort();
      q.close();
    }
  }

  async *stream(input: TurnInput): AsyncGenerator<RuntimeEvent> {
    const accounts = this.#options.accounts;
    if (!accounts) {
      yield* this.#turn(input);
      return;
    }
    // K-342 (pod): the turn runs with the acting person's own token, or not at all.
    const account = await accounts.forTurn(input.conversationId);
    if ('machine' in account) {
      yield* this.#turn(input);
      return;
    }
    if ('missing' in account) {
      yield {
        type: 'error',
        error: { code: 'authentication_required', message: account.missing, retryable: false },
      };
      return;
    }
    this.#turnEnv.set(input, { ...this.#env, CLAUDE_CODE_OAUTH_TOKEN: account.token });
    for await (const event of this.#turn(input)) {
      if (event.type === 'done') accounts.used(account.userId);
      if (event.type === 'error' && event.error.code === 'authentication_required')
        accounts.rejected(account.userId);
      yield withoutToken(event, account.token);
    }
  }

  async *#turn(input: TurnInput): AsyncGenerator<RuntimeEvent> {
    if (this.#executable === null) {
      this.#executable = this.#locate();
      if (this.#executable === null) {
        yield {
          type: 'error',
          error: {
            code: 'provider_not_installed',
            message: 'Claude Code bu makinede bulunamadı.',
            retryable: false,
          },
        };
        return;
      }
    }
    const resume = input.session.id;
    if (resume !== null) {
      const outcome: RunOutcome = yield* this.#run(input, {
        prompt: input.prompt,
        resume,
        resumeAt: input.session.resumeAt,
        mode: 'native',
      });
      if (outcome === 'finished' || input.signal.aborted) return;
      this.#options.onDiagnostic?.('provider session not found; rebuilding context from history');
    }
    const rebuilt = input.history.length > 0;
    yield* this.#run(input, {
      prompt: rebuilt ? promptWithHistory(input.history, input.prompt) : input.prompt,
      resume: null,
      resumeAt: null,
      mode: rebuilt ? 'reconstructed' : 'new',
    });
  }

  async *#run(
    input: TurnInput,
    attempt: {
      prompt: string;
      resume: string | null;
      resumeAt: string | null;
      mode: 'new' | 'native' | 'reconstructed';
    },
  ): AsyncGenerator<RuntimeEvent, RunOutcome> {
    const abort = new AbortController();
    this.#running.add(abort);
    // K-332: the external MCP servers, their secrets read from the keychain now. A launch that
    // fails leaves them out (the run goes on with Studio's tools); the reason is a name only.
    let launched: Record<string, ExternalMcpServer> = {};
    const external = input.profile?.externalMcp;
    if (external !== undefined)
      try {
        launched = await external.launch();
      } catch (err) {
        this.#options.onDiagnostic?.(
          `external MCP servers not launched: ${err instanceof Error ? err.name : 'unknown'}`,
        );
      }
    // K-391: what is known only now (the device bridge: which test app is on the device).
    let after: string;
    try {
      after = external?.promptAfterLaunch?.() ?? '';
    } catch {
      after = '';
    }
    const turnProfile =
      input.profile !== undefined && after !== ''
        ? { ...input.profile, systemPrompt: input.profile.systemPrompt + '\n' + after }
        : input.profile;
    const { studioTools, deniedToolUses, failureCodes, ...profileSdkOptions } = turnProfile
      ? profileOptions(turnProfile, launched)
      : {
          studioTools: new Map<string, ToolSpec>(),
          deniedToolUses: new Set<string>(),
          failureCodes: new FailureCodes(),
        };
    /** Tool calls seen in the stream that have not reported a result yet. */
    const openTools = new Map<string, { tool: string; summary: string; external?: boolean }>();
    // K-330: skill mode records tools outside Studio's own instead of refusing them.
    const skillMode = input.profile?.skillMode;
    const mask = (text: string): string => {
      const masked = skillMode?.mask ? skillMode.mask(text) : text;
      // K-332: the external connections' secret values too.
      return external !== undefined ? external.mask(masked) : masked;
    };
    /** K-332: an external MCP tool that runs in this turn (gated mode too). */
    const isExternal = (name: string): boolean => {
      const ext = externalMcpTool(external, name);
      return ext !== null && Object.hasOwn(launched, ext.server);
    };
    // K-464: the run's own variables (its mark) reach the Claude Code process and what it starts.
    const env = { ...(this.#turnEnv.get(input) ?? this.#env), ...skillMode?.processEnv };
    // K-357: a turn that names no model gets Studio's default, when Claude Code knows it.
    const model =
      input.model ?? resolveDefaultModel(this.#options.defaultModel, this.#models?.items ?? null);
    const options: Options = {
      ...this.#baseOptions(env),
      ...profileSdkOptions,
      // K-332: a slow-starting external server (`uv run …`, `npx -y …`) gets time to connect.
      ...(Object.keys(launched).length > 0
        ? {
            env: {
              ...env,
              MCP_TIMEOUT: env.MCP_TIMEOUT ?? String(EXTERNAL_MCP_STARTUP_MS),
            },
          }
        : {}),
      abortController: abort,
      persistSession: !input.ephemeral,
      ...(model !== null ? { model } : {}),
      ...(attempt.resume !== null ? { resume: attempt.resume } : {}),
      ...(attempt.resume !== null && attempt.resumeAt !== null
        ? { resumeSessionAt: attempt.resumeAt }
        : {}),
    };

    let finished = false;
    let emittedText = false;
    let fallbackText = '';
    /** What the turn used so far. */
    let usage: TurnUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
    /** The result of a background command's report (see below), until the real one comes. */
    let notice: SDKResultSuccess | null = null;
    /** The events that end a turn that succeeded. */
    const ending = function* (result: SDKResultSuccess): Generator<RuntimeEvent> {
      if (!emittedText && fallbackText !== '') yield { type: 'text', text: fallbackText };
      if (input.profile?.outputSchema !== undefined && result.structured_output !== undefined)
        yield { type: 'structured', value: result.structured_output };
      // A structured-output turn does not end on a plain answer; it is not a rewind point.
      if (checkpoint !== null && !input.ephemeral && input.profile?.outputSchema === undefined)
        yield { type: 'checkpoint', providerMessageId: checkpoint };
      yield { type: 'done', stopReason: result.stop_reason, usage };
    };
    let checkpoint: string | null = null;
    let assistantError: SDKAssistantMessageError | undefined;
    let sessionAnnounced = false;

    const q = query({ prompt: attempt.prompt, options });
    // #509: Studio may restart a skill-mode MCP server (it reads its vault pipe again).
    skillMode?.onSession?.({ restartMcpServer: (name) => q.reconnectMcpServer(name) });
    const onAbort = (): void => {
      // Ask Claude Code to stop the turn cleanly (the session stays consistent), then make
      // sure the process is gone even if it does not answer.
      const hardStop = setTimeout(() => abort.abort(), INTERRUPT_GRACE_MS);
      hardStop.unref();
      q.interrupt().then(
        () => {
          clearTimeout(hardStop);
          abort.abort();
        },
        () => abort.abort(),
      );
    };
    if (input.signal.aborted) onAbort();
    else input.signal.addEventListener('abort', onAbort, { once: true });

    try {
      for await (const m of q as AsyncIterable<SDKMessage>) {
        if (input.signal.aborted) break;
        if (!sessionAnnounced && typeof m.session_id === 'string' && m.session_id !== '') {
          sessionAnnounced = true;
          if (m.type === 'system' && m.subtype === 'init') {
            yield {
              type: 'session',
              sessionId: input.ephemeral ? null : m.session_id,
              mode: attempt.mode,
            };
            yield { type: 'model', model: m.model };
          } else {
            sessionAnnounced = false;
          }
        }
        if (m.type === 'stream_event') {
          // Only the main answer's visible text. Thinking and subagent output are not shown.
          if (
            m.parent_tool_use_id === null &&
            m.event.type === 'content_block_delta' &&
            m.event.delta.type === 'text_delta' &&
            m.event.delta.text !== ''
          ) {
            emittedText = true;
            yield { type: 'text', text: m.event.delta.text };
          }
        } else if (m.type === 'assistant') {
          if (m.parent_tool_use_id !== null) continue;
          if (m.error !== undefined) {
            // A synthetic message that carries an API error; its text is not an answer.
            assistantError = m.error;
            continue;
          }
          checkpoint = m.uuid;
          for (const block of m.message.content) {
            if (block.type === 'text') fallbackText += block.text;
            else if (block.type === 'tool_use' && block.name !== STRUCTURED_OUTPUT_TOOL) {
              const spec = studioTools.get(block.name);
              const args = (block.input ?? {}) as Record<string, unknown>;
              if (!spec && (skillMode !== undefined || isExternal(block.name))) {
                // K-330: Claude's own tool or an extra MCP server's; it runs and is recorded.
                // K-332: an external MCP connection's tool, in any mode.
                const call = {
                  tool: externalToolName(block.name),
                  summary: redact(mask(summarizeExternal(block.name, args)), 300),
                  external: true,
                };
                openTools.set(block.id, call);
                yield {
                  type: 'tool',
                  phase: 'started',
                  toolUseId: block.id,
                  ...call,
                  ...targetOf(args),
                };
                continue;
              }
              // A name that is not one of this run's Studio tools never runs, whether or not
              // Claude Code asks the gate about it (a tool it does not know is refused there).
              if (!spec) deniedToolUses.add(block.id);
              const call = {
                tool: spec?.id ?? block.name,
                summary: redact(spec ? spec.summarize(args) : 'izin verilmeyen araç', 300),
              };
              openTools.set(block.id, call);
              yield { type: 'tool', phase: 'started', toolUseId: block.id, ...call };
            }
          }
        } else if (m.type === 'user') {
          // Tool results come back as a user message; they close the calls opened above.
          if (m.parent_tool_use_id !== null || !Array.isArray(m.message.content)) continue;
          for (const block of m.message.content) {
            if (block.type !== 'tool_result') continue;
            const call = openTools.get(block.tool_use_id);
            if (!call) continue;
            openTools.delete(block.tool_use_id);
            if (call.external === true) {
              const text = resultText(block.content);
              // K-332: outside the connection's `toolsAllow` (the gate, or skill mode's hook).
              const refused = deniedToolUses.delete(block.tool_use_id);
              yield {
                type: 'tool',
                phase: refused ? 'denied' : block.is_error ? 'failed' : 'completed',
                toolUseId: block.tool_use_id,
                ...call,
                ...(text !== '' ? { output: redactKeepLines(mask(text), 20_000) } : {}),
                images: resultImages(block.content),
              };
              continue;
            }
            const denied = deniedToolUses.delete(block.tool_use_id);
            const code =
              !denied && block.is_error ? failureCodes.find(resultText(block.content)) : null;
            const outcome = denied ? null : failureCodes.takeOutcome(resultText(block.content));
            yield {
              type: 'tool',
              phase: denied ? 'denied' : block.is_error ? 'failed' : 'completed',
              toolUseId: block.tool_use_id,
              ...call,
              ...(code !== null ? { code } : {}),
              ...(outcome !== null ? { outcome } : {}),
            };
          }
        } else if (m.type === 'system' && m.subtype === 'api_retry') {
          // #653: Claude Code retries a transient API error itself and says so before each wait.
          yield {
            type: 'retrying',
            attempt: m.attempt,
            maxAttempts: m.max_retries,
            delayMs: m.retry_delay_ms,
            status: m.error_status,
          };
        } else if (m.type === 'rate_limit_event') {
          const info = m.rate_limit_info;
          yield {
            type: 'rate_limit',
            status:
              info.status === 'allowed'
                ? 'allowed'
                : info.status === 'rejected'
                  ? 'rejected'
                  : 'warning',
            limitType: info.rateLimitType ?? null,
            resetsAt: toIso(info.resetsAt),
          };
        } else if (m.type === 'result') {
          finished = true;
          const failed = m.subtype !== 'success' || m.is_error || assistantError !== undefined;
          if (!failed) {
            if (m.stop_reason === 'refusal') {
              yield {
                type: 'error',
                error: {
                  code: 'refusal',
                  message: 'Model bu isteği yanıtlamayı reddetti.',
                  retryable: false,
                },
              };
              return 'finished';
            }
            usage = addUsage(usage, m.usage);
            if (m.origin?.kind === 'task-notification') {
              // A resumed session first reports the background command the previous turn left
              // behind; that report has a result of its own. The user's message comes after it.
              finished = false;
              notice = m;
              continue;
            }
            yield* ending(m);
            return 'finished';
          }
          if (
            m.subtype === 'error_max_turns' ||
            m.subtype === 'error_max_structured_output_retries'
          ) {
            yield {
              type: 'error',
              error: {
                code: 'timeout',
                message:
                  m.subtype === 'error_max_turns'
                    ? 'Ajan izin verilen tur sayısında işi bitiremedi.'
                    : 'Model istenen yapıda geçerli bir çıktı üretemedi.',
                retryable: true,
              },
            };
            return 'finished';
          }
          const text = m.subtype === 'success' ? m.result : (m.errors ?? []).join(' ');
          if (attempt.resume !== null && !emittedText && /no conversation found/i.test(text))
            return 'session_lost';
          const mapped =
            assistantError !== undefined ? ERROR_MAP[assistantError] : classifyFailure(text);
          yield {
            type: 'error',
            error: {
              code: mapped.code,
              message: redact(text) || 'Claude Code yanıt üretemedi.',
              retryable: mapped.retryable,
            },
          };
          return 'finished';
        }
      }
    } catch (err) {
      // After an error result the SDK also rejects the iterator; that is not a second error.
      if (!finished && !input.signal.aborted) {
        const text = err instanceof Error ? err.message : String(err);
        if (attempt.resume !== null && !emittedText && /no conversation found/i.test(text))
          return 'session_lost';
        const mapped = classifyFailure(text);
        yield {
          type: 'error',
          error: { code: mapped.code, message: redact(text), retryable: mapped.retryable },
        };
      }
      return 'finished';
    } finally {
      input.signal.removeEventListener('abort', onAbort);
      abort.abort();
      q.close();
      this.#running.delete(abort);
    }
    if (!finished && !input.signal.aborted) {
      // No other result came. When the model answered in the report's turn, that was the answer;
      // when it said nothing, the message is unanswered: an error to retry, not an empty reply.
      if (notice !== null && (emittedText || fallbackText !== '' || notice.num_turns > 0)) {
        yield* ending(notice);
        return 'finished';
      }
      yield {
        type: 'error',
        error: {
          code: 'provider_unavailable',
          message: 'Claude Code yanıtı tamamlamadan kapandı.',
          retryable: true,
        },
      };
    }
    return 'finished';
  }

  /** Removes the provider-side transcript of a deleted conversation. Best effort. */
  async forget(sessionId: string): Promise<void> {
    await deleteSession(sessionId, { dir: this.#options.workDir });
  }

  async dispose(): Promise<void> {
    for (const abort of this.#running) abort.abort();
    this.#running.clear();
  }
}
