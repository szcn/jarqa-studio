import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  DEFAULT_ADMIT_PERCENT,
  DEFAULT_AGENT_MEMORY_MB,
  DEFAULT_RUN_MEMORY_MB,
} from './capacity.ts';
import { parseNets } from './devices/nets.ts';
import type { BrowserSandboxSetting } from './execution/browser/sandbox.ts';
import { REPO_ROOT } from './paths.ts';

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  logLevel: LogLevel;
  webDist: string;
  /** Read-only library shipped with the product (`skills/`, `agents/`, `references/`). */
  libraryDir: string;
  allowRemote: boolean;
  /**
   * K-342 (`STUDIO_SECRET_STORE`, `keychain` | `file`; default `keychain`): where secret values
   * live. `file` = one encrypted file under the data directory, opened with `STUDIO_SECRET_KEY`
   * (a container has no keychain). The key itself is never part of the configuration.
   */
  secretStore?: 'keychain' | 'file';
  /**
   * K-342 (`STUDIO_DEPLOYMENT`, `local` | `pod`; default `local`): `pod` = a shared server behind
   * the company sign-in. Every `/api` request and event stream must then carry the identity
   * header (`identityHeader`), and model calls run with the acting person's own Claude token.
   */
  deployment?: 'pod';
  /**
   * `STUDIO_IDENTITY_HEADER` (pod; default `x-forwarded-email`): the request header in which the
   * sign-in proxy names the person. Trusted as it arrives: the pod must be reachable only
   * through that proxy.
   */
  identityHeader?: string;
  /**
   * `STUDIO_PROXY_SECRET` (pod, optional): when set, a request must also carry this value in
   * `x-studio-proxy-secret`, so that only the sign-in proxy (which adds it) is believed.
   */
  proxySecret?: string;
  /**
   * K-358 (`STUDIO_MCP_IDENTITY_SECRET`, at least 16 characters; K-371: in a pod too, there only
   * from the loopback socket, i.e. from the MCP server's container of the same pod): the shared secret
   * with which Studio's own MCP server may say WHO a request is for (`x-studio-delegate-secret`
   * + `x-studio-delegate-user`). Such a request runs on that person's behalf and its model calls
   * use that person's own Claude token. A request without the two headers is the machine's own
   * (the installed Claude Code's sign-in), as before.
   */
  delegateSecret?: string;
  /**
   * K-371 (`STUDIO_MCP_KEYS_FILE`): the personal-key file of Studio's MCP server (digests only),
   * on the disk both share. With it, a signed-in person issues their own MCP key in Settings and
   * Studio writes its digest there; the MCP server reads the file again when it changes.
   */
  mcpKeysFile?: string;
  /**
   * K-379 (`STUDIO_DEVICE_BRIDGE_MOBILE_COMMAND`): the mobile MCP server a bridged run starts,
   * as words separated by spaces. Absent = `mcp-server-mobile` (the image's, pinned).
   */
  deviceBridgeMobileCommand?: string[];
  /**
   * K-391 (`STUDIO_TEST_APPS_MAX_BYTES`, default 5 GB, at least 500 MB): all stored test apps
   * together (`<dataDir>/test-apps`). An upload that would pass it is refused. Optional so
   * hand-built configs (tests) need not name it; `loadConfig` always sets it.
   */
  testAppsMaxBytes?: number;
  /** K-371 (`STUDIO_MCP_PUBLIC_URL`): the MCP server's address as people add it to Claude. */
  mcpPublicUrl?: string;
  /**
   * K-387 (`STUDIO_PUBLIC_URL`, optional): the address
   * people open Studio at. The failure summary links to the report with it.
   */
  publicUrl?: string;
  /**
   * `STUDIO_BRAND_LOGO` (the path of a PNG or SVG file, at most 256 KB; a relative path is from
   * the repository root): the organisation's logo, on the right of the report's header (the screen
   * and the exported file). Read and checked once at startup (`brand.ts`); a file that is refused
   * is logged and left out. Unset or empty = no organisation logo.
   */
  brandLogo?: string;
  /**
   * `STUDIO_BRAND_NAME` (at most 120 characters): the organisation's name, read out by screen
   * readers in place of the logo. Unset or empty = a general text ("Kurum logosu").
   */
  brandName?: string;
  /**
   * K-372 (`STUDIO_ADB_ALLOWED_NETS`, comma-separated CIDRs): the networks an Android device may
   * be connected from over the network (Settings → Android cihaz). Unset = that operation is off.
   */
  adbAllowedNets?: string[];
  /**
   * K-374 (`STUDIO_ADMINS`, comma-separated sign-in identities, pod only): the administrators.
   * An administrator sees everybody's conversations and runs and changes only their own.
   * Lower-cased; compared with the identity a person signs in with. Unset = no administrator.
   */
  admins?: string[];
  /**
   * K-429 (`STUDIO_DEFAULT_ROLE`, pod only; the only value is `tester`): switches the roles on.
   * The people of `admins` are administrators; everybody else who signs in is a Test mühendisi
   * (runs tests in their own conversations, changes nothing the installation shares). Needs
   * `STUDIO_ADMINS`. Unset = no roles: everybody as before.
   */
  defaultRole?: 'tester';
  /**
   * K-376 (`STUDIO_KNOWLEDGE_API_KEY`, pod only): the knowledge service's key from the cluster's
   * secret; it comes before the vault entry. Taken out of the environment once read and kept as
   * a NON-ENUMERABLE property: a dump or a copy of the configuration does not carry it. Locally
   * the variable is refused (keychain only).
   */
  readonly knowledgeApiKey?: string;
  /**
   * G-05 (`STUDIO_ALLOWED_HOSTS`): with `allowRemote`, the host names (besides loopback and a
   * non-wildcard `host`) a request's `Host` header may carry. DNS-rebinding defence stays on in
   * remote mode: a foreign domain pointed at Studio's address is refused. Unused on loopback.
   */
  allowedHosts?: string[];
  /**
   * Exact browser origins, besides the server's own, that may send state-changing requests
   * and open the event stream. In development this is the Vite dev server's origin.
   */
  allowedOrigins: string[];
  /**
   * K-437 (`STUDIO_EMBED_ORIGINS`, comma-separated exact origins): the applications that may show
   * Studio's pages in a frame. Unset = nobody (as before). Who the person is still comes from the
   * sign-in proxy in front of Studio; whether its session reaches a frame is that proxy's matter.
   */
  embedOrigins?: string[];
  /** FAZ 4 execution settings. Optional so hand-built configs (tests) get the defaults. */
  execution?: ExecutionConfig;
  /**
   * Most agent runs (standalone and delegated; each is a provider process of its own) in
   * flight at once. One more is refused with a 409, not queued. Default 4.
   */
  maxAgentRuns?: number;
  /**
   * K-419: the memory gate (`STUDIO_MEMORY_ADMIT_PERCENT`, `STUDIO_RUN_MEMORY_MB`,
   * `STUDIO_AGENT_MEMORY_MB`). Absent (hand-built configs): the defaults.
   */
  capacity?: {
    admitPercent: number;
    runBytes: number;
    agentBytes: number;
    /** Where the cgroup files are read from; only tests give it. */
    cgroupRoot?: string;
  };
  /**
   * Most `run.frame` notifications per second, per run, sent to one event stream client
   * (`STUDIO_FRAME_EVENTS_PER_SECOND`, default 5). Extra ones are coalesced: newest wins.
   */
  frameEventsPerSecond?: number;
  /**
   * FAZ 7 (`STUDIO_JIRA_TEST_MODE=1`): a Jira site may be `http://127.0.0.1:<port>` (the local
   * mock server). Off by default: only `https` sites are accepted.
   */
  jiraTestMode?: boolean;
  /**
   * `STUDIO_JIRA_WRITE=1`: guarded writes (a defect as a comment or a new issue) may go to a real
   * Jira site. Off by default (K-122): only the local mock is writable. The connection's own
   * `writes` switch and the user's approval of each write still apply.
   */
  jiraWrite?: boolean;
  /**
   * FAZ 7 (`STUDIO_JIRA_GATEWAY_BASE`): the Atlassian API gateway origin scoped-token Jira
   * connections call (`https://api.atlassian.com/ex/jira/<cloudId>/…`). Exactly
   * `https://api.atlassian.com` (default) or, only with `STUDIO_JIRA_TEST_MODE=1`,
   * `http://127.0.0.1:<port>` for the local mock. Read at startup only; the UI and the API
   * cannot set it.
   */
  jiraGatewayBase?: string;
  /**
   * FAZ 7.1 §6 (K-163), used since FAZ 7.3: the company-knowledge connection (the self-hosted
   * Hindsight) and ingestion limits (`docs/KNOWLEDGE.md`). Optional so hand-built configs (tests)
   * need not name it.
   */
  knowledge?: KnowledgeConfig;
  /**
   * K-330 (`STUDIO_GUARDS`, `off` | `on`; default `off`): Studio's barriers, checks and limits.
   * `off` = skill mode: executor agents run like a skill in Claude (built-in tools, native skills,
   * Playwright MCP, no turn/time/tool budgets, the agent's own verdict). `on` = the FAZ 8 behaviour.
   * Optional so hand-built configs (tests) need not name it; OMITTED IN A HAND-BUILT CONFIG = `on`
   * (`guardsOf`), so the existing guard tests keep their behaviour. `loadConfig` always sets it.
   */
  guards?: 'off' | 'on';
  /**
   * K-330 (`STUDIO_SKILL_BLOCKED_ORIGINS`, comma separated origins): origins the skill-mode
   * Playwright browser never requests (an operator's fence, e.g. a production site). Absent = none.
   */
  skillBlockedOrigins?: string[];
  /**
   * `STUDIO_PLAYWRIGHT_HEADED=1`: the skill-mode Playwright browser opens a visible window (to
   * watch a run live on this machine). Default: headless.
   */
  skillPlaywrightHeaded?: boolean;
  /**
   * K-397 (`STUDIO_BROWSER_SANDBOX`: `auto` default, `on`, `off`): Chromium's own sandbox for the
   * skill-mode browser. `auto` finds out on Linux whether this machine allows it; in a container
   * it usually does not and the browser would not start.
   */
  browserSandbox?: BrowserSandboxSetting;
  /** K-355: `STUDIO_SKILL_FRAMES=0` turns the live view of skill-mode runs off (default on). */
  skillFrames?: boolean;
  /**
   * K-351 (`STUDIO_SKILL_STORAGE_STATE=1`, default off): the skill-mode browser keeps its session
   * (cookies, local storage) per environment in `<dataDir>/skill-sessions` and starts the next
   * run with it. Refused with `STUDIO_DEPLOYMENT=pod`: the pod's data is shared, and one person's
   * login must not become everybody's.
   */
  skillStorageState?: boolean;
  /**
   * K-352 (`STUDIO_ASK_WAIT_SECONDS`, default 600, 0 = off; skill mode only): how long a question's
   * tool call (`task.needs_input`) waits for the user's answer, so the run and its browser
   * stay. Absent (a hand-built config) = no wait. `loadConfig` always sets it.
   */
  askWaitMs?: number;
  /**
   * K-357 (`STUDIO_DEFAULT_MODEL`, default `claude-opus-5-6`; `none` = Claude Code's own default):
   * the model of a chat turn or agent run that names none and whose agent prefers none.
   */
  defaultModel?: string;
  /**
   * K-356 (`STUDIO_EXTERNAL_TOOL_TIMEOUT_SECONDS`, default 300, 0 = off): how long one call of
   * an external MCP tool (browser, device, a user's server) may stay open before the turn fails
   * with `timeout` naming the tool.
   */
  externalToolMs?: number;
  /**
   * K-352 (`STUDIO_ASK_WAIT_CHAT`, default on since K-418, 0 = off): the wait also applies to
   * `user.ask` (a question of the conversation's own run). Without it the question ends the turn
   * and closes the run's browser: a sign-in with a one-time code cannot be finished then.
   */
  askWaitChat?: boolean;
  /**
   * K-331 (`STUDIO_SKILL_DENY_PATHS`, comma separated files or directories, `~/` allowed): what a
   * skill-mode executor may never read (credential files). Absent = `DEFAULT_SKILL_DENY_PATHS`.
   * Any `*.env` outside the run's workspace and the vault pipes are refused in every case.
   */
  skillDenyPaths?: string[];
  /**
   * K-332 (`STUDIO_MCP_WITH_GUARDS=1`): external MCP connections reach agents with guards on as
   * well. With guards off they always do. Absent = false.
   */
  mcpWithGuards?: boolean;
  /**
   * K-417 (`STUDIO_MCP_PREAPPROVE=1`, default off): the setup scripts served to people also add
   * the Claude Code permission rule `mcp__jarqa-studio-mcp` to the person's own settings file, so
   * the tools of Studio's MCP server run without a question each time. Off: the scripts do not
   * touch that file.
   */
  mcpPreapprove?: boolean;
  /**
   * K-332 (`STUDIO_MCP_CONNECTIONS_FILE`): a JSON file of external MCP connections (no secret
   * values), upserted by name at startup. Absent = none.
   */
  mcpConnectionsFile?: string;
  /**
   * K-333 (`STUDIO_ACCOUNT_*`): test-site account acquisition. `file`: the definitions (absent =
   * the `account.acquire` tool is off). `querySh`: an explicit sqlreader `query.sh` (else the
   * connection's workspace). `sqlReaderEnv`: the wrapper's NONPROD env file path (else the
   * connection's `SQLREADER_ENV`; never opened by Studio). `lockDir`: the account lock files
   * (default: one directory per machine user under the temp directory).
   */
  accountAcquisition?: {
    file?: string;
    querySh?: string;
    sqlReaderEnv?: string;
    lockDir?: string;
    /** `STUDIO_ACCOUNT_RAW_READ=1`: the owner approved the read past sqlreader's MCP gate (#538). */
    rawRead?: boolean;
    /**
     * `STUDIO_ACCOUNT_REQUIRE_ENV_MATCH=1`: strict env↔host mapping (the environment's base host
     * must equal the definition's test host). Default off (relaxed): the target is derived from the
     * definition's own test host, so no matching environment need be registered (#539).
     */
    requireEnvMatch?: boolean;
  };
  /**
   * Mobile test builds from Bitrise (`app.acquire`, `docs/APP-BUILDS.md`). Optional
   * so hand-built configs (tests) need not name it; read it through `appBuildsOf`.
   */
  appBuilds?: AppBuildsConfig;
  /** K-438: where Slack is reached. Optional so hand-built configs (tests) need not name it. */
  slack?: SlackConfig;
  /**
   * K-443: where the design readers (Figma, Zeplin) send their requests. Optional so hand-built
   * configs (tests) need not name it; read it through `sourcesOf`.
   */
  sources?: SourcesConfig;
}

/** Read at startup only. The tokens are not configuration (Bağlantılar → Figma, Zeplin). */
export interface SourcesConfig {
  /**
   * `STUDIO_SOURCES_TEST_MODE=1`: the three addresses below, and the picture addresses the mocks
   * answer with, may be `http://127.0.0.1:<port>` (local mock). Off by default.
   */
  testMode: boolean;
  /** `STUDIO_FIGMA_API_BASE`: `https://api.figma.com`, or the mock in test mode. */
  figmaApiBase: string;
  /** `STUDIO_ZEPLIN_API_BASE`: `https://api.zeplin.dev`, or the mock in test mode. */
  zeplinApiBase: string;
  /** `STUDIO_ZEPLIN_SHORT_BASE`: `https://zpl.io`, or the mock in test mode. */
  zeplinShortBase: string;
}

const FIGMA_API_BASE = 'https://api.figma.com';
const ZEPLIN_API_BASE = 'https://api.zeplin.dev';
const ZEPLIN_SHORT_BASE = 'https://zpl.io';

/** The design reader settings of a config; the real services when it names none. */
export function sourcesOf(config: Pick<Config, 'sources'>): SourcesConfig {
  return (
    config.sources ?? {
      testMode: false,
      figmaApiBase: FIGMA_API_BASE,
      zeplinApiBase: ZEPLIN_API_BASE,
      zeplinShortBase: ZEPLIN_SHORT_BASE,
    }
  );
}

/** Read at startup only. The two tokens are not configuration: they live in the secret store. */
export interface SlackConfig {
  /**
   * `STUDIO_SLACK_TEST_MODE=1`: the Web API and the socket may be on `127.0.0.1` (local mock).
   * Off by default.
   */
  testMode: boolean;
  /** `STUDIO_SLACK_API_BASE`: `https://slack.com/api`, or the mock in test mode. */
  apiBase: string;
}

export const SLACK_API_BASE = 'https://slack.com/api';

/** The Slack settings of a config; the real address when none is given. */
export const slackOf = (config: Pick<Config, 'slack'>): SlackConfig =>
  config.slack ?? { testMode: false, apiBase: SLACK_API_BASE };

/** Read at startup only; the UI and the API cannot set any of it. The token is not configuration. */
export interface AppBuildsConfig {
  /** `STUDIO_MOBILE_BUILDS_FILE`: the apps and packages that may be installed; null = tool off. */
  file: string | null;
  /**
   * `STUDIO_BITRISE_TEST_MODE=1`: the Bitrise API and the download address may be
   * `http://127.0.0.1:<port>` (local mock). Off by default.
   */
  testMode: boolean;
  /** `STUDIO_BITRISE_API_BASE`: `https://api.bitrise.io`, or the mock in test mode. */
  apiBase: string;
  /** `STUDIO_APP_BUILDS_MAX_BYTES`: ceiling of the APK cache (default 5 GB). */
  cacheMaxBytes: number;
  /** `STUDIO_APP_BUILDS_MAX_AGE_DAYS`: cached files older than this are removed (default 14). */
  cacheMaxAgeMs: number;
}

/** The mobile build settings of a config, with the cache directory (`<dataDir>/app-builds`). */
export function appBuildsOf(
  config: Pick<Config, 'appBuilds' | 'dataDir'>,
): AppBuildsConfig & { cacheDir: string } {
  return {
    ...(config.appBuilds ?? {
      file: null,
      testMode: false,
      apiBase: BITRISE_API_BASE,
      cacheMaxBytes: DEFAULT_APP_BUILDS_MAX_BYTES,
      cacheMaxAgeMs: DEFAULT_APP_BUILDS_MAX_AGE_DAYS * DAY_MS,
    }),
    cacheDir: path.join(config.dataDir, 'app-builds'),
  };
}
const BITRISE_API_BASE = 'https://api.bitrise.io';
const DEFAULT_APP_BUILDS_MAX_BYTES = 5 * 1024 * 1024 * 1024;
const DEFAULT_APP_BUILDS_MAX_AGE_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

/** K-330: the guards a config means (omitted in a hand-built config = `on`). */
export function guardsOf(config: Pick<Config, 'guards'>): 'off' | 'on' {
  return config.guards ?? 'on';
}

/** K-163. Off by default; the API key is never configuration (keychain only). */
export interface KnowledgeConfig {
  /** `STUDIO_KNOWLEDGE_ENABLED` (default off): the `/api/knowledge/*` ingestion module. */
  enabled: boolean;
  /**
   * `STUDIO_KNOWLEDGE_URL`: the knowledge API's origin, loopback only
   * (`http://127.0.0.1:<port>`, `localhost`, `[::1]`); required when enabled, else null.
   */
  url: string | null;
  /**
   * `STUDIO_KNOWLEDGE_TIMEOUT_MS` (default 10 000, 100–30 000): one recall's (and the health
   * check's) time limit. Raised in FAZ 7.3: with the multilingual reranker recall p50 is ~6 s.
   */
  timeoutMs: number;
  /**
   * FAZ 7.3 (`STUDIO_KNOWLEDGE_ROOTS`, comma separated, `~` allowed): the only directories a
   * directory source (Markdown, Git) may lie under, resolved to real paths. Default:
   * `~/studio-kb`.
   */
  roots?: string[];
  /**
   * FAZ 7.3 (`STUDIO_KNOWLEDGE_DUMP_ROOTS`, comma separated, `~` allowed): the only directories a
   * dump source (Jira, Confluence JSONL dump) may lie under. Separate from `roots`: a Markdown
   * source cannot read a dump directory and a dump source cannot read the KB. Default EMPTY
   * (K-213): every dump source is refused (`403 knowledge_location_forbidden`) until the owner
   * names a root; a directory of real dumps is never authorised implicitly. Development and real runs set it explicitly.
   */
  dumpRoots?: string[];
  /** `STUDIO_KNOWLEDGE_BANK_PREFIX` (default `jqs`): physical bank = `<prefix>-<scope>[-local]`. */
  bankPrefix?: string;
  /** `STUDIO_KNOWLEDGE_CONCURRENCY` (1–2, default 1): documents sent to Hindsight at once. */
  concurrency?: number;
  /** `STUDIO_KNOWLEDGE_MAX_DOCS` (1–1000, default 50): documents retained per sync run. */
  maxDocsPerRun?: number;
  /**
   * `STUDIO_KNOWLEDGE_CHUNK_CHARS` (500–100 000, default 12 000, K-206): Hindsight's
   * `retain_chunk_size`, for the cost estimate's chunk count. Keep it equal to
   * `HINDSIGHT_API_RETAIN_CHUNK_SIZE` in the local Hindsight setup.
   */
  chunkChars?: number;
  /**
   * `STUDIO_KNOWLEDGE_RETAIN_TIMEOUT_MS` (10 s – 30 min, default 10 min): one synchronous retain.
   * The local LLM profile took up to ~3 min per document (`PERFORMANCE.md`).
   */
  retainTimeoutMs?: number;
  /**
   * `STUDIO_KNOWLEDGE_PROFILE_PROBE` (`docker` default, `off`): how Studio observes the running
   * Hindsight's LLM profile. `docker` reads ONE variable (`JARQA_LLM_PROFILE`) of the running
   * container, filtered inside `docker inspect`; `off` = never observed (local_only refused).
   */
  profileProbe?: 'docker' | 'off';
  /**
   * `STUDIO_KNOWLEDGE_WARMUP` (`1` default, `0`): K-394, one throw-away search of one bank in the
   * background after the start, so that the first person's search is not the slow one. Only the
   * shipped entry point runs it (never a test's app); absent = off.
   */
  warmUp?: boolean;
  /**
   * FAZ 7.3 Git (`STUDIO_KNOWLEDGE_GIT_ROOTS`, comma separated, `~` allowed; default EMPTY): the
   * only directories a `git` source (a local working copy) may lie under. Separate from `roots`:
   * a company code repository is authorised one by one by the owner (K-200). Empty = every git
   * source is refused (`403 knowledge_location_forbidden`).
   */
  gitRoots?: string[];
  /**
   * K-202: the local code-document model, called directly on the host Ollama (the only writer
   * with `STUDIO_KNOWLEDGE_CODE_EXTERNAL=deny`; see `codeGenerator`). `STUDIO_KNOWLEDGE_CODEGEN_URL`
   * (loopback origin, default `http://127.0.0.1:11434`), `STUDIO_KNOWLEDGE_CODEGEN_MODEL`
   * (default `gemma3:12b`, K-192), `STUDIO_KNOWLEDGE_CODEGEN_TIMEOUT_MS` (one generation, 30 s –
   * 30 min, default 10 min).
   */
  codegen?: { url: string; model: string; timeoutMs: number };
  /**
   * K-317 (owner, 2026-12-21; supersedes the local-only part of K-183 and K-202):
   * `STUDIO_KNOWLEDGE_CODE_EXTERNAL` (`allow` default, `deny`). `allow`: code and code-derived
   * (`local_only`) content may go through Claude (the company subscription): it is ingested on
   * either Hindsight profile and code documents may be written by Claude. `deny`: K-183/K-202
   * exactly as before. Masking and the K-222 code-block guard do not depend on it. Optional so
   * hand-built configs (tests) need not name it; omitted = `allow`.
   */
  codeExternal?: boolean;
  /**
   * K-317: who writes code-derived documents. `STUDIO_KNOWLEDGE_CODE_GENERATOR` (`claude` | `ollama`;
   * default `claude` when external is allowed, else `ollama`; `claude` with `deny` refuses to
   * start). `claude` = Studio's subscription Claude Code provider (`claude-local`, never an API
   * key), model `STUDIO_KNOWLEDGE_CODEGEN_CLAUDE_MODEL` (default `sonnet`).
   */
  codeGenerator?: {
    backend: 'claude' | 'ollama';
    claudeModel: string;
    /** `STUDIO_KNOWLEDGE_CODEGEN_CLAUDE_EXCERPT_CHARS`: excerpt characters per document (120 000). */
    claudeExcerptChars?: number;
    /**
     * `STUDIO_KNOWLEDGE_CODEGEN_PART_CHARS`: the detailed mode's excerpt characters per part
     * (source option `codeDetail`; 5 000 – 200 000, default 60 000).
     */
    partChars?: number;
  };
  /**
   * FAZ 7.4 bilgi geçidi (`docs/KNOWLEDGE.md` "Bilgi geçidi"). Optional so hand-built configs
   * (tests) need not name it; defaults are the gateway's own.
   */
  gateway?: KnowledgeGatewayConfig;
}

/** FAZ 7.4 (K-224, K-227, K-228). */
export interface KnowledgeGatewayConfig {
  /**
   * `STUDIO_KNOWLEDGE_RECALL_TIMEOUT_MS` (1 s – 2 min, default 2 min; K-394, it was 30 s): one
   * question, all its banks together (a bank not reached in time is skipped; the answered ones
   * are kept).
   */
  recallTimeoutMs: number;
  /**
   * `STUDIO_KNOWLEDGE_RECALL_PARALLEL` (1–8, default 1): bank recalls in flight at once. Hindsight's
   * reranker scores one recall at a time, so more only queues there; raise it only together with
   * Hindsight's `HINDSIGHT_API_RERANKER_ONNX_MAX_CONCURRENT` (measured on a local Hindsight).
   */
  recallParallel: number;
  /** `STUDIO_KNOWLEDGE_REFLECT_TIMEOUT_MS` (5 s – 10 min, default 2 min): one reflect (LLM). */
  reflectTimeoutMs: number;
  /**
   * `STUDIO_KNOWLEDGE_ATTACHED_BANKS` (comma separated; a trailing `*` matches a prefix): banks
   * another Studio instance ingested into the same Hindsight, read here READ-ONLY (K-224).
   */
  attachedBanks: string[];
  /** `STUDIO_KNOWLEDGE_QUERY_BUDGET` (1–50, default 8): recalls one task may make (cache free). */
  queryBudget: number;
  /**
   * `STUDIO_KNOWLEDGE_CACHE_TTL_MS` (0 – 1 h, default 10 min; 0 = no cache). A finished sync or a
   * source change empties the cache anyway, so a long life only saves repeated questions.
   */
  cacheTtlMs: number;
  /**
   * `STUDIO_KNOWLEDGE_STRIP_LOCAL_CODE_BLOCKS` (default on): the single guard of K-222 — fenced
   * and indented code blocks are removed from `local_only` text before it reaches Claude (#320).
   */
  stripLocalCodeBlocks: boolean;
  /**
   * K-350: which source of code knowledge is read. `STUDIO_KNOWLEDGE_CODE_SOURCE` (`studio`
   * default, `kb`, `both`); `STUDIO_KNOWLEDGE_KB_BANKS` and `STUDIO_KNOWLEDGE_CODE_BANKS` (comma
   * separated ids or `prefix*`): banks that are wholly knowledge cards / Studio's code documents
   * (needed for attached banks, whose sources this instance does not know). Optional: absent
   * means `studio` with no named banks.
   */
  codeSource?: {
    mode: 'studio' | 'kb' | 'both';
    kbBanks: string[];
    codeBanks: string[];
  };
}

/** The longest `STUDIO_KNOWLEDGE_RECALL_TIMEOUT_MS` may be; also the most one question takes. */
export const KNOWLEDGE_RECALL_TIMEOUT_MAX_MS = 120_000;
export const DEFAULT_KNOWLEDGE_GATEWAY: KnowledgeGatewayConfig = {
  recallTimeoutMs: 120_000,
  recallParallel: 1,
  reflectTimeoutMs: 120_000,
  attachedBanks: [],
  queryBudget: 8,
  cacheTtlMs: 600_000,
  stripLocalCodeBlocks: true,
  codeSource: { mode: 'studio', kbBanks: [], codeBanks: [] },
};

/** `STUDIO_KNOWLEDGE_ATTACHED_BANKS`: bank ids or `prefix*` patterns. */
export function parseAttachedBanks(
  raw: string,
  name = 'STUDIO_KNOWLEDGE_ATTACHED_BANKS',
): string[] {
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const value = part.trim();
    if (value === '') continue;
    if (!/^[a-z0-9][a-z0-9-]{1,79}\*?$/.test(value))
      throw new ConfigError(
        `Invalid ${name} entry "${value}": a bank id (lower case letters, digits, dashes) optionally ending in "*".`,
      );
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

/**
 * FAZ 8 (K-259): defaults chosen from a parallel-run measurement on a development machine: two
 * parallel browser runs give the best throughput, a third is still correct but slower per run,
 * a fourth gains nothing. Configurable per instance.
 */
export const DEFAULT_MAX_TEST_RUNS = 3;
export const DEFAULT_MAX_CONCURRENT_EXECUTORS = 2;
export const DEFAULT_MAX_LIVE_RUNS_PER_CONVERSATION = 2;

/** Keychain item (service `jarqa-studio`) the knowledge API key will be read from (K-163). */
export const KNOWLEDGE_KEYCHAIN_ACCOUNT = 'knowledge-api-key';

export interface ExecutionConfig {
  /** Development web port: one of Studio's own addresses, never a test environment. */
  webPort: number;
  /** Test runs that may be live at once (`STUDIO_MAX_TEST_RUNS`). */
  maxTestRuns: number;
  /**
   * FAZ 8 (K-259, #351): graph tasks of one graph that may hold a live run at once
   * (`STUDIO_MAX_CONCURRENT_EXECUTORS`); never more than `maxTestRuns`.
   */
  maxConcurrentExecutors?: number;
  /**
   * FAZ 8 (K-259, #351): live runs one conversation may hold at once
   * (`STUDIO_MAX_LIVE_RUNS_PER_CONVERSATION`). 1 is the FAZ 4 rule (K-058); a graph opens one
   * run per executing task. Never more than `maxTestRuns`.
   */
  maxLiveRunsPerConversation?: number;
  /** Evidence files of runs finished longer ago are removed at startup (`STUDIO_RUN_RETENTION_DAYS`). */
  runRetentionDays: number;
  /** Ceiling for all evidence on disk (`STUDIO_EVIDENCE_MAX_BYTES`). */
  evidenceMaxBytes: number;
  /**
   * F-03 (`STUDIO_RUN_HOLD_LIMIT_MINUTES`, default 120): a run that stays paused or waits for
   * input this long without a break is cancelled, which frees its slot and browser context.
   */
  runHoldLimitMs?: number;
}

export const DEFAULT_EXECUTION_CONFIG: ExecutionConfig = {
  webPort: 8900,
  maxTestRuns: DEFAULT_MAX_TEST_RUNS,
  maxConcurrentExecutors: DEFAULT_MAX_CONCURRENT_EXECUTORS,
  maxLiveRunsPerConversation: DEFAULT_MAX_LIVE_RUNS_PER_CONVERSATION,
  runRetentionDays: 30,
  evidenceMaxBytes: 5 * 1024 * 1024 * 1024,
  runHoldLimitMs: 120 * 60 * 1000,
};

/** Thrown for invalid environment; `message` is safe and meant for the terminal. */
export class ConfigError extends Error {
  override name = 'ConfigError';
}

const flag = z
  .enum(['1', 'true', 'yes', '0', 'false', 'no'])
  .default('0')
  .transform((v) => v === '1' || v === 'true' || v === 'yes');
/** The same words, on unless told otherwise. */
const flagOn = z
  .enum(['1', 'true', 'yes', '0', 'false', 'no'])
  .default('1')
  .transform((v) => v === '1' || v === 'true' || v === 'yes');

/** = `BRAND_NAME_MAX` in the contracts. */
export const BRAND_NAME_MAX_CHARS = 120;

const EnvSchema = z.object({
  STUDIO_HOST: z.string().trim().min(1).max(255).default('127.0.0.1'),
  /** 0 = ephemeral port (used by tests). */
  STUDIO_PORT: z.coerce.number().int().min(0).max(65535).default(8901),
  STUDIO_DATA_DIR: z.string().min(1).default('./storage'),
  STUDIO_LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  STUDIO_WEB_DIST: z.string().min(1).default('./apps/web/dist'),
  STUDIO_LIBRARY_DIR: z.string().min(1).default('./library'),
  STUDIO_ALLOW_REMOTE: flag,
  STUDIO_SECRET_STORE: z.enum(['keychain', 'file']).default('keychain'),
  STUDIO_DEPLOYMENT: z.enum(['local', 'pod']).default('local'),
  STUDIO_IDENTITY_HEADER: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z][a-z0-9-]{0,63}$/)
    .default('x-forwarded-email'),
  STUDIO_PROXY_SECRET: z.string().trim().min(16).max(500).optional(),
  STUDIO_MCP_IDENTITY_SECRET: z.string().trim().min(16).max(500).optional(),
  STUDIO_MCP_KEYS_FILE: z.string().trim().min(1).max(1000).optional(),
  /** Empty = not given, so an image that sets a default can be told to show none. */
  STUDIO_BRAND_LOGO: z.string().trim().max(1000).optional(),
  // The contract's `BRAND_NAME_MAX`, written out: this file is read before the preflight check
  // has had its say, so it imports nothing from a workspace package (`config.test.ts` holds
  // the two together).
  STUDIO_BRAND_NAME: z.string().trim().max(BRAND_NAME_MAX_CHARS).optional(),
  STUDIO_ADB_ALLOWED_NETS: z.string().trim().max(2000).optional(),
  STUDIO_ADMINS: z.string().trim().max(8000).optional(),
  // K-429: read as text and checked below, so a wrong value gets a message of its own.
  STUDIO_DEFAULT_ROLE: z.string().trim().max(40).optional(),
  STUDIO_PUBLIC_URL: z.string().trim().max(500).optional(),
  STUDIO_MCP_PUBLIC_URL: z
    .string()
    .trim()
    .max(500)
    .regex(/^https?:\/\/[^\s]+$/)
    .optional(),
  /** Only used to derive the default of STUDIO_ALLOWED_ORIGINS (the dev web server). */
  STUDIO_WEB_PORT: z.coerce.number().int().min(1).max(65535).default(8900),
  /** Comma-separated exact origins, e.g. `http://127.0.0.1:8900,http://localhost:8900`. */
  STUDIO_ALLOWED_ORIGINS: z.string().optional(),
  STUDIO_EMBED_ORIGINS: z.string().trim().max(4000).optional(),
  STUDIO_ALLOWED_HOSTS: z.string().optional(),
  // K-420: the upper bounds of the four counts only catch a typing mistake; what the machine
  // takes is decided by the memory gate below (K-419), not by these.
  STUDIO_MAX_TEST_RUNS: z.coerce.number().int().min(1).max(64).default(DEFAULT_MAX_TEST_RUNS),
  STUDIO_MAX_CONCURRENT_EXECUTORS: z.coerce
    .number()
    .int()
    .min(1)
    .max(16)
    .default(DEFAULT_MAX_CONCURRENT_EXECUTORS),
  STUDIO_MAX_LIVE_RUNS_PER_CONVERSATION: z.coerce
    .number()
    .int()
    .min(1)
    .max(16)
    .default(DEFAULT_MAX_LIVE_RUNS_PER_CONVERSATION),
  /**
   * K-419: new test runs and agent runs start only while the container's memory in use (the
   * working set) plus their estimate stays under this share of its limit; over it they wait.
   * 0 switches the gate off. Without a container memory limit nothing is measured.
   */
  STUDIO_MEMORY_ADMIT_PERCENT: z.coerce
    .number()
    .int()
    .min(0)
    .max(100)
    .default(DEFAULT_ADMIT_PERCENT),
  /** K-419: what one test run (browser + its tools) is expected to take, in MB. */
  STUDIO_RUN_MEMORY_MB: z.coerce.number().int().min(1).max(65536).default(DEFAULT_RUN_MEMORY_MB),
  /** K-419: what one agent run (a provider process) is expected to take, in MB. */
  STUDIO_AGENT_MEMORY_MB: z.coerce
    .number()
    .int()
    .min(1)
    .max(65536)
    .default(DEFAULT_AGENT_MEMORY_MB),
  STUDIO_RUN_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  STUDIO_EVIDENCE_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1024 * 1024)
    .default(DEFAULT_EXECUTION_CONFIG.evidenceMaxBytes),
  STUDIO_RUN_HOLD_LIMIT_MINUTES: z.coerce.number().int().min(1).max(10_080).default(120),
  STUDIO_MAX_AGENT_RUNS: z.coerce.number().int().min(1).max(128).default(4),
  STUDIO_FRAME_EVENTS_PER_SECOND: z.coerce.number().int().min(1).max(30).default(5),
  /* K-330 */
  STUDIO_GUARDS: z.enum(['off', 'on']).default('off'),
  STUDIO_SKILL_BLOCKED_ORIGINS: z.string().optional(),
  STUDIO_PLAYWRIGHT_HEADED: flag,
  STUDIO_BROWSER_SANDBOX: z.enum(['auto', 'on', 'off']).default('auto'),
  STUDIO_SKILL_FRAMES: z.enum(['0', '1']).default('1'),
  STUDIO_SKILL_STORAGE_STATE: flag,
  STUDIO_ASK_WAIT_SECONDS: z.coerce.number().int().min(0).max(3600).default(600),
  STUDIO_EXTERNAL_TOOL_TIMEOUT_SECONDS: z.coerce.number().int().min(0).max(7200).default(300),
  STUDIO_DEFAULT_MODEL: z
    .string()
    .trim()
    .max(100)
    .regex(/^[A-Za-z0-9._[\]-]+$/)
    .default('claude-opus-5-6'),
  STUDIO_ASK_WAIT_CHAT: flagOn,
  STUDIO_SKILL_DENY_PATHS: z.string().optional(),
  /* K-332 */
  STUDIO_MCP_WITH_GUARDS: flag,
  /* K-417 */
  STUDIO_MCP_PREAPPROVE: flag,
  STUDIO_MCP_CONNECTIONS_FILE: z.string().trim().min(1).max(1000).optional(),
  STUDIO_DEVICE_BRIDGE_MOBILE_COMMAND: z.string().trim().min(1).max(1000).optional(),
  /* K-391 */
  STUDIO_TEST_APPS_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(500 * 1024 * 1024)
    .default(5 * 1024 * 1024 * 1024),
  /* K-333 */
  STUDIO_ACCOUNT_ACQUISITION_FILE: z.string().trim().min(1).max(1000).optional(),
  STUDIO_ACCOUNT_QUERY_SH: z.string().trim().min(1).max(1000).optional(),
  STUDIO_ACCOUNT_SQLREADER_ENV: z.string().trim().min(1).max(1000).optional(),
  STUDIO_ACCOUNT_LOCK_DIR: z.string().trim().min(1).max(1000).optional(),
  STUDIO_ACCOUNT_RAW_READ: flag,
  STUDIO_ACCOUNT_REQUIRE_ENV_MATCH: flag,
  /* Mobile builds (Bitrise) */
  STUDIO_MOBILE_BUILDS_FILE: z.string().trim().min(1).max(1000).optional(),
  STUDIO_BITRISE_TEST_MODE: flag,
  STUDIO_BITRISE_API_BASE: z.string().trim().max(100).default(BITRISE_API_BASE),
  /* Sources of a test: design readers (Figma, Zeplin) */
  STUDIO_SOURCES_TEST_MODE: flag,
  STUDIO_FIGMA_API_BASE: z.string().trim().max(100).default(FIGMA_API_BASE),
  STUDIO_ZEPLIN_API_BASE: z.string().trim().max(100).default(ZEPLIN_API_BASE),
  STUDIO_ZEPLIN_SHORT_BASE: z.string().trim().max(100).default(ZEPLIN_SHORT_BASE),
  /* K-438: Slack */
  STUDIO_SLACK_TEST_MODE: flag,
  STUDIO_SLACK_API_BASE: z.string().trim().max(100).default(SLACK_API_BASE),
  // At least 200 MB: one test APK is about 106 MB.
  STUDIO_APP_BUILDS_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(200 * 1024 * 1024)
    .default(DEFAULT_APP_BUILDS_MAX_BYTES),
  STUDIO_APP_BUILDS_MAX_AGE_DAYS: z.coerce
    .number()
    .int()
    .min(1)
    .max(365)
    .default(DEFAULT_APP_BUILDS_MAX_AGE_DAYS),
  STUDIO_JIRA_TEST_MODE: flag,
  STUDIO_JIRA_WRITE: flag,
  STUDIO_JIRA_GATEWAY_BASE: z.string().trim().max(100).default('https://api.atlassian.com'),
  STUDIO_KNOWLEDGE_ENABLED: flag,
  STUDIO_KNOWLEDGE_URL: z.string().trim().max(200).optional(),
  STUDIO_KNOWLEDGE_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(10_000),
  STUDIO_KNOWLEDGE_ROOTS: z.string().max(4000).optional(),
  STUDIO_KNOWLEDGE_DUMP_ROOTS: z.string().max(4000).optional(),
  STUDIO_KNOWLEDGE_BANK_PREFIX: z
    .string()
    .trim()
    .regex(/^[a-z][a-z0-9]{1,7}(?:-[a-z0-9]{1,24})?$/)
    .default('jqs'),
  STUDIO_KNOWLEDGE_CONCURRENCY: z.coerce.number().int().min(1).max(2).default(1),
  STUDIO_KNOWLEDGE_MAX_DOCS: z.coerce.number().int().min(1).max(1000).default(50),
  STUDIO_KNOWLEDGE_CHUNK_CHARS: z.coerce.number().int().min(500).max(100_000).default(12_000),
  STUDIO_KNOWLEDGE_RETAIN_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(10_000)
    .max(30 * 60_000)
    .default(10 * 60_000),
  STUDIO_KNOWLEDGE_PROFILE_PROBE: z.enum(['docker', 'off']).default('docker'),
  STUDIO_KNOWLEDGE_WARMUP: z.enum(['0', '1']).default('1'),
  STUDIO_KNOWLEDGE_GIT_ROOTS: z.string().max(4000).default(''),
  STUDIO_KNOWLEDGE_CODEGEN_URL: z.string().trim().max(200).default('http://127.0.0.1:11434'),
  STUDIO_KNOWLEDGE_CODEGEN_MODEL: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9._:/-]{0,79}$/i)
    .default('gemma3:12b'),
  STUDIO_KNOWLEDGE_CODEGEN_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(30_000)
    .max(30 * 60_000)
    .default(10 * 60_000),
  /* K-317 */
  STUDIO_KNOWLEDGE_CODE_EXTERNAL: z.enum(['allow', 'deny']).default('allow'),
  STUDIO_KNOWLEDGE_CODE_GENERATOR: z.enum(['claude', 'ollama']).optional(),
  STUDIO_KNOWLEDGE_CODEGEN_CLAUDE_MODEL: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9.[\]_:-]{0,79}$/i)
    .default('sonnet'),
  STUDIO_KNOWLEDGE_CODEGEN_CLAUDE_EXCERPT_CHARS: z.coerce
    .number()
    .int()
    .min(5_000)
    .max(400_000)
    .default(120_000),
  STUDIO_KNOWLEDGE_CODEGEN_PART_CHARS: z.coerce
    .number()
    .int()
    .min(5_000)
    .max(200_000)
    .default(60_000),
  /** Read only to be refused: the key lives in the keychain (K-163). */
  STUDIO_KNOWLEDGE_API_KEY: z.string().optional(),
  /* FAZ 7.4: the knowledge gateway */
  STUDIO_KNOWLEDGE_RECALL_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1000)
    .max(KNOWLEDGE_RECALL_TIMEOUT_MAX_MS)
    .default(120_000),
  STUDIO_KNOWLEDGE_REFLECT_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(5000)
    .max(600_000)
    .default(120_000),
  STUDIO_KNOWLEDGE_ATTACHED_BANKS: z.string().max(2000).default(''),
  STUDIO_KNOWLEDGE_CODE_SOURCE: z.enum(['studio', 'kb', 'both']).default('studio'),
  STUDIO_KNOWLEDGE_KB_BANKS: z.string().max(2000).default(''),
  STUDIO_KNOWLEDGE_CODE_BANKS: z.string().max(2000).default(''),
  STUDIO_KNOWLEDGE_QUERY_BUDGET: z.coerce.number().int().min(1).max(50).default(8),
  STUDIO_KNOWLEDGE_RECALL_PARALLEL: z.coerce.number().int().min(1).max(8).default(1),
  STUDIO_KNOWLEDGE_CACHE_TTL_MS: z.coerce.number().int().min(0).max(3_600_000).default(600_000),
  STUDIO_KNOWLEDGE_STRIP_LOCAL_CODE_BLOCKS: z
    .enum(['1', 'true', 'yes', '0', 'false', 'no'])
    .default('1')
    .transform((v) => v === '1' || v === 'true' || v === 'yes'),
});

/**
 * K-376: a name that resolves only inside the cluster: a service name without a dot, or one
 * ending in `.svc` / `.svc.cluster.local`. Never an address.
 */
export function isClusterInternalHost(host: string): boolean {
  const h = host.toLowerCase();
  if (/^\d+$/.test(h)) return false;
  return (
    /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(h) ||
    /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.svc(\.cluster\.local)?$/.test(h)
  );
}

/**
 * K-163: the knowledge API's origin must be loopback (`http(s)://127.x.x.x|localhost|[::1]:port`)
 * with no credentials, path, query or fragment. Returns the normalised origin.
 */
function parseKnowledgeUrl(
  raw: string,
  name = 'STUDIO_KNOWLEDGE_URL',
  example = 8928,
  pod = false,
): string {
  let url: URL | undefined;
  try {
    url = new URL(raw);
  } catch {
    url = undefined;
  }
  const ok =
    url !== undefined &&
    (pod
      ? // K-376: plain http never leaves the pod or the cluster; anything else is https.
        url.protocol === 'https:' ||
        (url.protocol === 'http:' &&
          (isLoopbackHost(url.hostname) || isClusterInternalHost(url.hostname)))
      : (url.protocol === 'http:' || url.protocol === 'https:') && isLoopbackHost(url.hostname)) &&
    url.username === '' &&
    url.password === '' &&
    url.pathname === '/' &&
    url.search === '' &&
    url.hash === '';
  if ((!ok || url === undefined) && pod)
    throw new ConfigError(
      `Invalid ${name}: on a shared installation expected an origin (no user name, password, path ` +
        `or query): plain http only to the loopback, a service name without a dot ` +
        `(http://hindsight:8888) or a name ending in .svc / .svc.cluster.local; any other name or ` +
        `address needs https. A mistyped address must not send questions and the key out in clear.`,
    );
  if (!ok || url === undefined)
    throw new ConfigError(
      `Invalid ${name}: expected a loopback origin such as http://127.0.0.1:${example} ` +
        `(no user name, password, path or query). The knowledge service is never reached over the network.`,
    );
  return url.origin;
}

/** The default authorised Markdown root (FAZ 7.3 owner decision): the read-only company KB. */
export const DEFAULT_KNOWLEDGE_ROOTS = ['~/studio-kb'];

/**
 * `STUDIO_KNOWLEDGE_ROOTS`: absolute paths (or `~/…`), comma separated. Returned as absolute,
 * normalised paths; whether they exist is checked when a source is created (real path).
 */
export function parseKnowledgeRoots(
  raw: string | undefined,
  home = os.homedir(),
  defaults: readonly string[] = DEFAULT_KNOWLEDGE_ROOTS,
  name = 'STUDIO_KNOWLEDGE_ROOTS',
): string[] {
  const parts = (raw ?? defaults.join(','))
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  return parts.map((part) => {
    const expanded =
      part === '~' ? home : part.startsWith('~/') ? path.join(home, part.slice(2)) : part;
    if (!path.isAbsolute(expanded) || expanded.includes('\0'))
      throw new ConfigError(
        `Invalid ${name} entry "${part}": expected an absolute path or ~/path.`,
      );
    return path.resolve(expanded);
  });
}

/**
 * The default authorised dump roots (FAZ 7.3): NONE (K-213). Like `STUDIO_KNOWLEDGE_GIT_ROOTS`,
 * a dump root is named explicitly; real dumps are never read by default.
 */
export const DEFAULT_KNOWLEDGE_DUMP_ROOTS: readonly string[] = [];

/** `STUDIO_KNOWLEDGE_DUMP_ROOTS`, same rules as `STUDIO_KNOWLEDGE_ROOTS`. */
export const parseKnowledgeDumpRoots = (raw: string | undefined, home = os.homedir()): string[] =>
  parseKnowledgeRoots(raw, home, DEFAULT_KNOWLEDGE_DUMP_ROOTS, 'STUDIO_KNOWLEDGE_DUMP_ROOTS');

export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1') return true;
  return /^127(\.\d{1,3}){3}$/.test(h);
}

function parseOrigins(raw: string, variable = 'STUDIO_ALLOWED_ORIGINS'): string[] {
  const origins = raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  for (const origin of origins) {
    let serialised: string | undefined;
    try {
      const url = new URL(origin);
      if (url.protocol === 'http:' || url.protocol === 'https:') serialised = url.origin;
    } catch {
      // reported below
    }
    if (serialised !== origin) {
      throw new ConfigError(
        `Invalid ${variable} entry "${origin}": expected an exact origin such as ` +
          `http://127.0.0.1:8900 (scheme, host and port only; no path or trailing slash).`,
      );
    }
  }
  return origins;
}

/** An `https` origin without a path; plain `http` only on loopback (tests, local). */
function publicAddress(
  name: string,
  raw: string | undefined,
  pathAllowed: boolean,
  needs = 'Invalid',
): string {
  let url: URL | null;
  try {
    url = raw ? new URL(raw) : null;
  } catch {
    url = null;
  }
  const loopback = url !== null && url.protocol === 'http:' && isLoopbackHost(url.hostname);
  if (
    url === null ||
    !(url.protocol === 'https:' || loopback) ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    (!pathAllowed && url.pathname !== '/')
  )
    throw new ConfigError(
      `${needs} ${name}: an https address${pathAllowed ? '' : ' without a path'} (http only on loopback), no query, no credentials.`,
    );
  return (url.origin + (pathAllowed ? url.pathname : '')).replace(/\/+$/, '');
}

/** `0.0.0.0` / `::`: every interface; not a name a browser sends as `Host`. */
export function isWildcardHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === '0.0.0.0' || h === '::' || h === '0:0:0:0:0:0:0:0';
}

function parseHosts(raw: string): string[] {
  const hosts = raw
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part !== '');
  for (const host of hosts) {
    let hostname: string | undefined;
    try {
      const url = new URL(
        `http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}`,
      );
      if (url.port === '' && url.pathname === '/') hostname = url.hostname.replace(/^\[|\]$/g, '');
    } catch {
      // reported below
    }
    const plain = host.replace(/^\[|\]$/g, '');
    const shaped =
      plain.includes(':') ||
      /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(plain);
    if (hostname !== plain || !shaped || isWildcardHost(host)) {
      throw new ConfigError(
        `Invalid STUDIO_ALLOWED_HOSTS entry "${host}": expected a host name or address such as ` +
          `studio.example.lan or 192.168.1.5 (no scheme, port, path or wildcard).`,
      );
    }
  }
  return hosts.map((host) => host.replace(/^\[|\]$/g, ''));
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  // Empty values (`STUDIO_PORT=`) count as unset.
  const input: Record<string, string> = {};
  for (const key of Object.keys(EnvSchema.shape)) {
    const value = env[key];
    if (value !== undefined && value.trim() !== '') input[key] = value;
  }

  const parsed = EnvSchema.safeParse(input);
  if (!parsed.success) {
    const lines = parsed.error.issues.map(
      (i) => `  - ${i.path.join('.') || '(env)'}: ${i.message}`,
    );
    throw new ConfigError(`Invalid environment configuration:\n${lines.join('\n')}`);
  }
  const e = parsed.data;

  if (!isLoopbackHost(e.STUDIO_HOST) && !e.STUDIO_ALLOW_REMOTE) {
    throw new ConfigError(
      `Refusing to bind to non-loopback host "${e.STUDIO_HOST}". JARQA Studio is local-first and has no ` +
        `authentication of its own; set STUDIO_ALLOW_REMOTE=1 to expose it on the network explicitly ` +
        `(a shared server also needs STUDIO_DEPLOYMENT=pod behind the company sign-in).`,
    );
  }

  const allowedHosts =
    e.STUDIO_ALLOWED_HOSTS !== undefined ? parseHosts(e.STUDIO_ALLOWED_HOSTS) : [];
  // K-372: checked here so that a typo stops the start-up instead of allowing more or nothing.
  const adbAllowedNets =
    e.STUDIO_ADB_ALLOWED_NETS !== undefined && e.STUDIO_ADB_ALLOWED_NETS !== ''
      ? e.STUDIO_ADB_ALLOWED_NETS.split(',')
          .map((net) => net.trim())
          .filter((net) => net !== '')
      : undefined;
  if (adbAllowedNets !== undefined) {
    try {
      parseNets(adbAllowedNets);
    } catch (error) {
      throw new ConfigError(
        'STUDIO_ADB_ALLOWED_NETS: ' + (error instanceof Error ? error.message : 'geçersiz'),
      );
    }
  }
  // K-437: whoever frames the page can draw over it, so each one is named exactly; plain http
  // only on this computer (a trial).
  const embedOrigins =
    e.STUDIO_EMBED_ORIGINS !== undefined && e.STUDIO_EMBED_ORIGINS !== ''
      ? [...new Set(parseOrigins(e.STUDIO_EMBED_ORIGINS, 'STUDIO_EMBED_ORIGINS'))]
      : undefined;
  for (const origin of embedOrigins ?? []) {
    const { protocol, hostname } = new URL(origin);
    // A `*` survives URL parsing and would mean every name under it in the page's policy.
    if (hostname.includes('*') || (protocol !== 'https:' && !isLoopbackHost(hostname)))
      throw new ConfigError(
        `STUDIO_EMBED_ORIGINS: "${origin}" tek bir https adresi olmalı (http yalnız bu bilgisayar için; * yok)`,
      );
  }
  // K-374: a typo must not quietly make nobody (or somebody else) an administrator.
  const admins =
    e.STUDIO_ADMINS !== undefined && e.STUDIO_ADMINS !== ''
      ? [
          ...new Set(
            e.STUDIO_ADMINS.split(',')
              .map((who) => who.trim().toLowerCase())
              .filter((who) => who !== ''),
          ),
        ]
      : undefined;
  if (admins !== undefined) {
    if (e.STUDIO_DEPLOYMENT !== 'pod')
      throw new ConfigError(
        'STUDIO_ADMINS yalnız ortak kurulumda (STUDIO_DEPLOYMENT=pod) geçerlidir',
      );
    const bad = admins.find((who) => !/^[\x21-\x7e\u00a1-\uffff]{1,254}$/.test(who));
    if (bad !== undefined)
      throw new ConfigError('STUDIO_ADMINS: geçersiz kimlik (boşluksuz, en çok 254 karakter)');
  }
  // K-429: a typo must not quietly leave the roles off, and roles without an administrator
  // would leave nobody to change the installation. Empty = not given.
  // Capitals are read as small letters: "Tester" in a secret is no reason to stay down.
  const defaultRole =
    e.STUDIO_DEFAULT_ROLE !== undefined && e.STUDIO_DEFAULT_ROLE !== ''
      ? e.STUDIO_DEFAULT_ROLE.toLowerCase()
      : undefined;
  if (defaultRole !== undefined) {
    if (defaultRole !== 'tester')
      throw new ConfigError(
        'STUDIO_DEFAULT_ROLE: tek geçerli değer "tester" (Test mühendisi); verilmezse roller kapalıdır',
      );
    if (e.STUDIO_DEPLOYMENT !== 'pod')
      throw new ConfigError(
        'STUDIO_DEFAULT_ROLE yalnız ortak kurulumda (STUDIO_DEPLOYMENT=pod) geçerlidir',
      );
    if (admins === undefined || admins.length === 0)
      throw new ConfigError(
        'STUDIO_DEFAULT_ROLE=tester için STUDIO_ADMINS gerekir: en az bir yönetici olmadan kurulumun ortak ayarlarını kimse değiştiremez',
      );
  }
  if (e.STUDIO_ALLOW_REMOTE && isWildcardHost(e.STUDIO_HOST) && allowedHosts.length === 0) {
    throw new ConfigError(
      `STUDIO_HOST="${e.STUDIO_HOST}" listens on every interface: set STUDIO_ALLOWED_HOSTS to the ` +
        `host names or addresses browsers use to reach Studio (comma separated). Requests with any ` +
        `other Host header are refused (DNS rebinding defence).`,
    );
  }

  const gateway = e.STUDIO_JIRA_GATEWAY_BASE;
  const loopbackGateway = /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(gateway);
  if (gateway !== 'https://api.atlassian.com' && !(loopbackGateway && e.STUDIO_JIRA_TEST_MODE)) {
    throw new ConfigError(
      `Invalid STUDIO_JIRA_GATEWAY_BASE "${gateway}": expected https://api.atlassian.com, or ` +
        `http://127.0.0.1:<port> together with STUDIO_JIRA_TEST_MODE=1 (local mock only).`,
    );
  }

  const slackBase = e.STUDIO_SLACK_API_BASE;
  if (
    slackBase !== SLACK_API_BASE &&
    !(/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(slackBase) && e.STUDIO_SLACK_TEST_MODE)
  )
    throw new ConfigError(
      `Invalid STUDIO_SLACK_API_BASE "${slackBase}": expected ${SLACK_API_BASE}, or ` +
        `http://127.0.0.1:<port> together with STUDIO_SLACK_TEST_MODE=1 (local mock only).`,
    );

  // K-443: the design services' addresses are fixed; a mock is loopback only, in test mode only.
  for (const [name, real] of [
    ['STUDIO_FIGMA_API_BASE', FIGMA_API_BASE],
    ['STUDIO_ZEPLIN_API_BASE', ZEPLIN_API_BASE],
    ['STUDIO_ZEPLIN_SHORT_BASE', ZEPLIN_SHORT_BASE],
  ] as const) {
    const value = e[name];
    const loopback = /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(value);
    if (value !== real && !(loopback && e.STUDIO_SOURCES_TEST_MODE))
      throw new ConfigError(
        `Invalid ${name} "${value}": expected ${real}, or ` +
          `http://127.0.0.1:<port> together with STUDIO_SOURCES_TEST_MODE=1 (local mock only).`,
      );
  }

  const bitriseBase = e.STUDIO_BITRISE_API_BASE;
  const loopbackBitrise = /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(bitriseBase);
  if (bitriseBase !== BITRISE_API_BASE && !(loopbackBitrise && e.STUDIO_BITRISE_TEST_MODE))
    throw new ConfigError(
      `Invalid STUDIO_BITRISE_API_BASE "${bitriseBase}": expected ${BITRISE_API_BASE}, or ` +
        `http://127.0.0.1:<port> together with STUDIO_BITRISE_TEST_MODE=1 (local mock only).`,
    );

  // K-376: in a pod the key may come from the cluster's secret. It leaves the environment here,
  // so nothing this process starts (an agent, a skill script, an MCP child) inherits it.
  const pod = e.STUDIO_DEPLOYMENT === 'pod';
  const knowledgeApiKey = pod ? e.STUDIO_KNOWLEDGE_API_KEY?.trim() : undefined;
  if (pod) delete env.STUDIO_KNOWLEDGE_API_KEY;
  if (knowledgeApiKey !== undefined && knowledgeApiKey.length < 16)
    throw new ConfigError(
      'STUDIO_KNOWLEDGE_API_KEY is too short: expected the knowledge service key (at least 16 characters).',
    );
  if (!pod && e.STUDIO_KNOWLEDGE_API_KEY !== undefined)
    throw new ConfigError(
      `STUDIO_KNOWLEDGE_API_KEY is not accepted: the knowledge API key is kept in the macOS ` +
        `keychain only (service "jarqa-studio", account "${KNOWLEDGE_KEYCHAIN_ACCOUNT}"). Remove it from the environment.`,
    );
  const knowledgeUrl =
    e.STUDIO_KNOWLEDGE_URL !== undefined
      ? parseKnowledgeUrl(e.STUDIO_KNOWLEDGE_URL, 'STUDIO_KNOWLEDGE_URL', 8928, pod)
      : null;
  if (e.STUDIO_KNOWLEDGE_ENABLED && knowledgeUrl === null)
    throw new ConfigError(
      'STUDIO_KNOWLEDGE_ENABLED=1 needs STUDIO_KNOWLEDGE_URL (a loopback origin such as http://127.0.0.1:8928).',
    );
  if (e.STUDIO_SKILL_STORAGE_STATE && e.STUDIO_DEPLOYMENT === 'pod')
    throw new ConfigError(
      'STUDIO_SKILL_STORAGE_STATE=1 is not available with STUDIO_DEPLOYMENT=pod (K-351): the ' +
        "pod's data is shared, so a stored browser session would log everybody in as one person.",
    );
  // Shown as an attribute's text: control characters have no place in it.
  const brandName = e.STUDIO_BRAND_NAME?.replace(/\p{Cc}+/gu, ' ').trim();
  const codeExternal = e.STUDIO_KNOWLEDGE_CODE_EXTERNAL === 'allow';
  const codeBackend = e.STUDIO_KNOWLEDGE_CODE_GENERATOR ?? (codeExternal ? 'claude' : 'ollama');
  if (codeBackend === 'claude' && !codeExternal)
    throw new ConfigError(
      'STUDIO_KNOWLEDGE_CODE_GENERATOR=claude needs STUDIO_KNOWLEDGE_CODE_EXTERNAL=allow (K-317): ' +
        'with deny, code documents are written by the local model only.',
    );

  const publicUrl = e.STUDIO_PUBLIC_URL
    ? publicAddress('STUDIO_PUBLIC_URL', e.STUDIO_PUBLIC_URL, false)
    : undefined;
  const config: Config = {
    host: e.STUDIO_HOST,
    port: e.STUDIO_PORT,
    dataDir: path.resolve(REPO_ROOT, e.STUDIO_DATA_DIR),
    logLevel: e.STUDIO_LOG_LEVEL,
    webDist: path.resolve(REPO_ROOT, e.STUDIO_WEB_DIST),
    libraryDir: path.resolve(REPO_ROOT, e.STUDIO_LIBRARY_DIR),
    allowRemote: e.STUDIO_ALLOW_REMOTE,
    ...(e.STUDIO_SECRET_STORE === 'file' ? { secretStore: 'file' as const } : {}),
    ...(e.STUDIO_MCP_IDENTITY_SECRET !== undefined
      ? { delegateSecret: e.STUDIO_MCP_IDENTITY_SECRET }
      : {}),
    ...(e.STUDIO_MCP_KEYS_FILE !== undefined
      ? { mcpKeysFile: path.resolve(REPO_ROOT, e.STUDIO_MCP_KEYS_FILE) }
      : {}),
    ...(e.STUDIO_MCP_PUBLIC_URL !== undefined
      ? { mcpPublicUrl: e.STUDIO_MCP_PUBLIC_URL.replace(/\/+$/, '') }
      : {}),
    ...(publicUrl !== undefined ? { publicUrl } : {}),
    ...(e.STUDIO_BRAND_LOGO ? { brandLogo: path.resolve(REPO_ROOT, e.STUDIO_BRAND_LOGO) } : {}),
    ...(brandName ? { brandName } : {}),
    ...(adbAllowedNets !== undefined ? { adbAllowedNets } : {}),
    ...(admins !== undefined && admins.length > 0 ? { admins } : {}),
    ...(defaultRole !== undefined ? { defaultRole: 'tester' as const } : {}),
    ...(e.STUDIO_DEPLOYMENT === 'pod'
      ? {
          deployment: 'pod' as const,
          identityHeader: e.STUDIO_IDENTITY_HEADER,
          ...(e.STUDIO_PROXY_SECRET !== undefined ? { proxySecret: e.STUDIO_PROXY_SECRET } : {}),
        }
      : {}),
    allowedHosts,
    guards: e.STUDIO_GUARDS,
    ...(e.STUDIO_PLAYWRIGHT_HEADED ? { skillPlaywrightHeaded: true } : {}),
    browserSandbox: e.STUDIO_BROWSER_SANDBOX,
    ...(e.STUDIO_SKILL_FRAMES === '0' ? { skillFrames: false } : {}),
    ...(e.STUDIO_SKILL_STORAGE_STATE ? { skillStorageState: true } : {}),
    askWaitMs: e.STUDIO_ASK_WAIT_SECONDS * 1000,
    externalToolMs: e.STUDIO_EXTERNAL_TOOL_TIMEOUT_SECONDS * 1000,
    ...(e.STUDIO_DEFAULT_MODEL !== 'none' ? { defaultModel: e.STUDIO_DEFAULT_MODEL } : {}),
    ...(e.STUDIO_ASK_WAIT_CHAT ? { askWaitChat: true } : {}),
    ...(e.STUDIO_SKILL_BLOCKED_ORIGINS !== undefined
      ? {
          skillBlockedOrigins: parseOrigins(
            e.STUDIO_SKILL_BLOCKED_ORIGINS,
            'STUDIO_SKILL_BLOCKED_ORIGINS',
          ),
        }
      : {}),
    ...(e.STUDIO_SKILL_DENY_PATHS !== undefined
      ? {
          skillDenyPaths: e.STUDIO_SKILL_DENY_PATHS.split(',')
            .map((item) => item.trim())
            .filter((item) => item !== ''),
        }
      : {}),
    mcpWithGuards: e.STUDIO_MCP_WITH_GUARDS,
    ...(e.STUDIO_MCP_PREAPPROVE ? { mcpPreapprove: true } : {}),
    testAppsMaxBytes: e.STUDIO_TEST_APPS_MAX_BYTES,
    ...(e.STUDIO_DEVICE_BRIDGE_MOBILE_COMMAND !== undefined
      ? { deviceBridgeMobileCommand: e.STUDIO_DEVICE_BRIDGE_MOBILE_COMMAND.split(/\s+/) }
      : {}),
    ...(e.STUDIO_MCP_CONNECTIONS_FILE !== undefined
      ? { mcpConnectionsFile: path.resolve(REPO_ROOT, e.STUDIO_MCP_CONNECTIONS_FILE) }
      : {}),
    ...(e.STUDIO_ACCOUNT_ACQUISITION_FILE !== undefined ||
    e.STUDIO_ACCOUNT_QUERY_SH !== undefined ||
    e.STUDIO_ACCOUNT_SQLREADER_ENV !== undefined ||
    e.STUDIO_ACCOUNT_LOCK_DIR !== undefined ||
    e.STUDIO_ACCOUNT_RAW_READ ||
    e.STUDIO_ACCOUNT_REQUIRE_ENV_MATCH
      ? {
          accountAcquisition: {
            rawRead: e.STUDIO_ACCOUNT_RAW_READ,
            requireEnvMatch: e.STUDIO_ACCOUNT_REQUIRE_ENV_MATCH,
            ...(e.STUDIO_ACCOUNT_ACQUISITION_FILE !== undefined
              ? { file: path.resolve(REPO_ROOT, e.STUDIO_ACCOUNT_ACQUISITION_FILE) }
              : {}),
            ...(e.STUDIO_ACCOUNT_QUERY_SH !== undefined
              ? { querySh: path.resolve(e.STUDIO_ACCOUNT_QUERY_SH) }
              : {}),
            ...(e.STUDIO_ACCOUNT_SQLREADER_ENV !== undefined
              ? { sqlReaderEnv: path.resolve(e.STUDIO_ACCOUNT_SQLREADER_ENV) }
              : {}),
            ...(e.STUDIO_ACCOUNT_LOCK_DIR !== undefined
              ? { lockDir: path.resolve(e.STUDIO_ACCOUNT_LOCK_DIR) }
              : {}),
          },
        }
      : {}),
    maxAgentRuns: e.STUDIO_MAX_AGENT_RUNS,
    capacity: {
      admitPercent: e.STUDIO_MEMORY_ADMIT_PERCENT,
      runBytes: e.STUDIO_RUN_MEMORY_MB * 1024 * 1024,
      agentBytes: e.STUDIO_AGENT_MEMORY_MB * 1024 * 1024,
    },
    frameEventsPerSecond: e.STUDIO_FRAME_EVENTS_PER_SECOND,
    jiraTestMode: e.STUDIO_JIRA_TEST_MODE,
    ...(e.STUDIO_JIRA_WRITE ? { jiraWrite: true } : {}),
    jiraGatewayBase: gateway,
    appBuilds: {
      file:
        e.STUDIO_MOBILE_BUILDS_FILE === undefined
          ? null
          : path.resolve(REPO_ROOT, e.STUDIO_MOBILE_BUILDS_FILE),
      testMode: e.STUDIO_BITRISE_TEST_MODE,
      apiBase: bitriseBase,
      cacheMaxBytes: e.STUDIO_APP_BUILDS_MAX_BYTES,
      cacheMaxAgeMs: e.STUDIO_APP_BUILDS_MAX_AGE_DAYS * DAY_MS,
    },
    slack: { testMode: e.STUDIO_SLACK_TEST_MODE, apiBase: slackBase },
    sources: {
      testMode: e.STUDIO_SOURCES_TEST_MODE,
      figmaApiBase: e.STUDIO_FIGMA_API_BASE,
      zeplinApiBase: e.STUDIO_ZEPLIN_API_BASE,
      zeplinShortBase: e.STUDIO_ZEPLIN_SHORT_BASE,
    },
    knowledge: {
      enabled: e.STUDIO_KNOWLEDGE_ENABLED,
      url: knowledgeUrl,
      timeoutMs: e.STUDIO_KNOWLEDGE_TIMEOUT_MS,
      roots: parseKnowledgeRoots(e.STUDIO_KNOWLEDGE_ROOTS),
      dumpRoots: parseKnowledgeDumpRoots(e.STUDIO_KNOWLEDGE_DUMP_ROOTS),
      bankPrefix: e.STUDIO_KNOWLEDGE_BANK_PREFIX,
      concurrency: e.STUDIO_KNOWLEDGE_CONCURRENCY,
      maxDocsPerRun: e.STUDIO_KNOWLEDGE_MAX_DOCS,
      chunkChars: e.STUDIO_KNOWLEDGE_CHUNK_CHARS,
      retainTimeoutMs: e.STUDIO_KNOWLEDGE_RETAIN_TIMEOUT_MS,
      profileProbe: e.STUDIO_KNOWLEDGE_PROFILE_PROBE,
      warmUp: e.STUDIO_KNOWLEDGE_WARMUP === '1',
      gitRoots:
        e.STUDIO_KNOWLEDGE_GIT_ROOTS.trim() === ''
          ? []
          : parseKnowledgeRoots(
              e.STUDIO_KNOWLEDGE_GIT_ROOTS,
              os.homedir(),
              [],
              'STUDIO_KNOWLEDGE_GIT_ROOTS',
            ),
      codegen: {
        url: parseKnowledgeUrl(
          e.STUDIO_KNOWLEDGE_CODEGEN_URL,
          'STUDIO_KNOWLEDGE_CODEGEN_URL',
          11434,
        ),
        model: e.STUDIO_KNOWLEDGE_CODEGEN_MODEL,
        timeoutMs: e.STUDIO_KNOWLEDGE_CODEGEN_TIMEOUT_MS,
      },
      codeExternal,
      codeGenerator: {
        backend: codeBackend,
        claudeModel: e.STUDIO_KNOWLEDGE_CODEGEN_CLAUDE_MODEL,
        claudeExcerptChars: e.STUDIO_KNOWLEDGE_CODEGEN_CLAUDE_EXCERPT_CHARS,
        partChars: e.STUDIO_KNOWLEDGE_CODEGEN_PART_CHARS,
      },
      gateway: {
        recallTimeoutMs: e.STUDIO_KNOWLEDGE_RECALL_TIMEOUT_MS,
        recallParallel: e.STUDIO_KNOWLEDGE_RECALL_PARALLEL,
        reflectTimeoutMs: e.STUDIO_KNOWLEDGE_REFLECT_TIMEOUT_MS,
        attachedBanks: parseAttachedBanks(e.STUDIO_KNOWLEDGE_ATTACHED_BANKS),
        codeSource: {
          mode: e.STUDIO_KNOWLEDGE_CODE_SOURCE,
          kbBanks: parseAttachedBanks(e.STUDIO_KNOWLEDGE_KB_BANKS, 'STUDIO_KNOWLEDGE_KB_BANKS'),
          codeBanks: parseAttachedBanks(
            e.STUDIO_KNOWLEDGE_CODE_BANKS,
            'STUDIO_KNOWLEDGE_CODE_BANKS',
          ),
        },
        queryBudget: e.STUDIO_KNOWLEDGE_QUERY_BUDGET,
        cacheTtlMs: e.STUDIO_KNOWLEDGE_CACHE_TTL_MS,
        stripLocalCodeBlocks: e.STUDIO_KNOWLEDGE_STRIP_LOCAL_CODE_BLOCKS,
      },
    },
    allowedOrigins:
      e.STUDIO_ALLOWED_ORIGINS !== undefined
        ? parseOrigins(e.STUDIO_ALLOWED_ORIGINS)
        : [`http://127.0.0.1:${e.STUDIO_WEB_PORT}`, `http://localhost:${e.STUDIO_WEB_PORT}`],
    ...(embedOrigins !== undefined ? { embedOrigins } : {}),
    execution: {
      webPort: e.STUDIO_WEB_PORT,
      maxTestRuns: e.STUDIO_MAX_TEST_RUNS,
      maxConcurrentExecutors: Math.min(e.STUDIO_MAX_CONCURRENT_EXECUTORS, e.STUDIO_MAX_TEST_RUNS),
      maxLiveRunsPerConversation: Math.min(
        e.STUDIO_MAX_LIVE_RUNS_PER_CONVERSATION,
        e.STUDIO_MAX_TEST_RUNS,
      ),
      runRetentionDays: e.STUDIO_RUN_RETENTION_DAYS,
      evidenceMaxBytes: e.STUDIO_EVIDENCE_MAX_BYTES,
      runHoldLimitMs: e.STUDIO_RUN_HOLD_LIMIT_MINUTES * 60 * 1000,
    },
  };
  if (knowledgeApiKey !== undefined)
    Object.defineProperty(config, 'knowledgeApiKey', { value: knowledgeApiKey, enumerable: false });
  return config;
}
