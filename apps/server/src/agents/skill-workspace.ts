/**
 * K-330 (skill mode, `STUDIO_GUARDS=off`): the per-run workspace an executor agent works in, the
 * way a person runs a skill in Claude. One directory per agent run under the data directory:
 *
 * - `.claude/skills/<name>/SKILL.md` (+ the `references/` files the text links): the run's
 *   assigned, run-scoped and pinned skills, in Claude's own skill format (Studio's `SKILL.md`
 *   already is: `name`, `description` frontmatter). Claude Code loads them natively.
 * - `.claude/settings.json`: keeps every `CLAUDE.md` above the workspace out of the session.
 * - `bin/hindsight-ara`: company-knowledge recall for Bash (the key is read inside the helper,
 *   from the keychain; it never enters the workspace, the prompt or a log).
 * - `out/`: the agent's report files (`rapor.md`, `sonuc.json`), attached to the run at its end.
 *
 * At the end of the run, a skill the agent created or changed under `.claude/skills` is offered
 * back to Studio's library as a DRAFT (co-authoring); nothing is published by itself.
 */
import { execFileSync } from 'node:child_process';
import type { PipeReaderCheck } from './pipe-readers.ts';
import { SESSION_FILE_ENV } from './skill-session.ts';
import type { SkillSessionPlan, SkillSessions } from './skill-session.ts';
import { FRAME_FILE_ENV } from './skill-frames.ts';
import type { SkillFramePlan, SkillFrames } from './skill-frames.ts';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  openSync,
  realpathSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import type { Dirent } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { DefinitionName, proxyUrl } from '@studio/contracts';
import type { EnvironmentProxy } from '@studio/contracts';
import type { CaseReportInput } from '../execution/engine-api.ts';
import { normalizeTags } from '../execution/tags.ts';

/** What the runtime needs to put an executor run into skill mode. */
export interface SkillModeSettings {
  /** `STUDIO_GUARDS`, read on every run. */
  guards(): 'off' | 'on';
  /** Parent of the per-run workspaces (`<dataDir>/workspaces/agent-runs`). */
  workspaceRoot: string;
  /** The company-knowledge origin for `bin/hindsight-ara`; null = no helper. */
  knowledgeUrl?: string | null | undefined;
  /** Bank id prefix the helper searches by default (`STUDIO_KNOWLEDGE_BANK_PREFIX`). */
  knowledgeBankPrefix?: string | undefined;
  /**
   * K-347: the terms added to the run's own knowledge searches (the conversation's Jira key and
   * the record's module); empty when unknown.
   */
  searchAnchor?: ((conversationId: string | null, task: string) => string[]) | undefined;
  /**
   * K-342: no keychain on this installation (`STUDIO_SECRET_STORE=file`), so `bin/hindsight-ara`
   * cannot read the knowledge key itself; it asks Studio with the run's token instead.
   */
  knowledgeThroughStudio?: boolean | undefined;
  /**
   * The Playwright MCP server to start for a run; null = none (no browser of its own). Default:
   * `playwrightMcp()` (the bundled `@playwright/mcp` with the installed Chromium).
   */
  playwright?:
    | ((input: {
        workspace: string;
        proxy: EnvironmentProxy | null;
        /** K-330a (#502): the run's vault pipe for Playwright MCP's `--secrets`. */
        secretsFile?: string | undefined;
        /** K-330b: the second server, a generic mobile device (`--mobile`). */
        mobile?: boolean | undefined;
        /** K-351: the environment's stored browser session (`STUDIO_SKILL_STORAGE_STATE`). */
        session?: SkillSessionPlan | undefined;
      }) => McpCommand | null)
    | undefined;
  /** A proxy to use when the run has no live test run yet (the single proxied environment). */
  defaultProxy?: (() => EnvironmentProxy | null) | undefined;
  /**
   * K-330b: Studio's own origin (`http://127.0.0.1:<port>`, known once listening) for the
   * workspace's `bin/jira-oku`; null or absent = no Jira helper.
   */
  studioUrl?: (() => string | null) | undefined;
  /** K-330b: the registered environments the thin prompt names (`run.start` takes their address). */
  environments?: (() => Array<{ name: string; baseUrl: string; proxy?: string }>) | undefined;
  /** K-331 (#513): files and directories never read (`STUDIO_SKILL_DENY_PATHS`); absent = default. */
  denyPaths?: readonly string[] | undefined;
  /**
   * #509: who may read a vault pipe. Absent = K-464 `serverPipeReaders` (the run's own server,
   * by what the process is); null = no check (tests).
   */
  pipeReaders?: PipeReaderCheck | null | undefined;
  /** K-351: stored browser sessions per environment; absent = the feature is off. */
  sessions?: SkillSessions | undefined;
  /** K-355: the live view's frames of a run's own browsers; absent = no live view in skill mode. */
  frames?: SkillFrames | undefined;
  /** K-352: how long `user.ask` waits for its answer inside the call (ms); absent or 0 = no wait. */
  askWaitMs?: number | undefined;
  /** K-356: the limit on one external MCP call (`tool-watch.ts`); absent = 5 minutes. */
  externalToolMs?: number | undefined;
}

export interface McpCommand {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface WorkspaceSkill {
  name: string;
  markdown: string;
  /** Files of the skill directory (`references/x.md`) with their text. */
  files?: { path: string; content: string }[];
}

export interface SkillWorkspace {
  dir: string;
  skillsDir: string;
  outDir: string;
  /** Skill name → sha256 of the `SKILL.md` written at the start. */
  initial: Map<string, string>;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** A relative file path inside a skill directory: no `..`, no absolute path, plain characters. */
const SAFE_FILE = /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9._\-/]{1,200}$/;

/** Files the body of a `SKILL.md` links to (`references/x.md`, `scripts/y.sh`). */
export function linkedFiles(markdown: string): string[] {
  const found = new Set<string>();
  for (const match of markdown.matchAll(/\b((?:references|scripts|assets)\/[A-Za-z0-9._\-/]+)/g)) {
    const file = match[1]!.replace(/[.,;:)]+$/, '');
    if (SAFE_FILE.test(file)) found.add(file);
  }
  return [...found];
}

/**
 * Every `CLAUDE.md` (and rules directory) on the path above the workspace: excluded, so a data
 * directory inside a repository never hands its project instructions to the run.
 */
export function claudeMdExcludes(dir: string): string[] {
  const out: string[] = [];
  let current = path.dirname(path.resolve(dir));
  for (;;) {
    out.push(
      path.join(current, 'CLAUDE.md'),
      path.join(current, 'CLAUDE.local.md'),
      path.join(current, '.claude', 'CLAUDE.md'),
      `${path.join(current, '.claude', 'rules')}/**`,
    );
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return out;
}

function writePrivate(file: string, content: string, mode = 0o600): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, content, { encoding: 'utf8', mode });
}

/** Creates the run's workspace and writes its skills (see the file comment). */
export function prepareSkillWorkspace(input: {
  root: string;
  runId: string;
  skills: readonly WorkspaceSkill[];
  knowledgeUrl?: string | null | undefined;
  knowledgeBankPrefix?: string | undefined;
  /** K-347: terms `bin/hindsight-ara` adds to a question that does not name them. */
  knowledgeAnchor?: readonly string[] | undefined;
  /** K-342: `bin/hindsight-ara` asks Studio (this run's token) instead of reading the keychain. */
  knowledgeProxy?: { url: string; token: string } | null | undefined;
  /** K-330b: `bin/jira-oku` reads through Studio (GET-only) with this run's token. */
  jira?: { url: string; token: string } | null | undefined;
}): SkillWorkspace {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(input.runId)) throw new Error('invalid run id');
  const dir = path.join(input.root, input.runId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const skillsDir = path.join(dir, '.claude', 'skills');
  const outDir = path.join(dir, 'out');
  mkdirSync(skillsDir, { recursive: true, mode: 0o700 });
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  writePrivate(
    path.join(dir, '.claude', 'settings.json'),
    `${JSON.stringify({ claudeMdExcludes: claudeMdExcludes(dir) }, null, 2)}\n`,
  );
  const initial = new Map<string, string>();
  for (const skill of input.skills) {
    if (!DefinitionName.safeParse(skill.name).success) continue;
    const skillDir = path.join(skillsDir, skill.name);
    writePrivate(path.join(skillDir, 'SKILL.md'), skill.markdown);
    initial.set(skill.name, sha256(skill.markdown));
    for (const file of skill.files ?? [])
      if (SAFE_FILE.test(file.path)) writePrivate(path.join(skillDir, file.path), file.content);
  }
  if (input.knowledgeUrl)
    writePrivate(
      path.join(dir, 'bin', 'hindsight-ara'),
      hindsightHelper(
        input.knowledgeUrl,
        input.knowledgeBankPrefix ?? 'jqs',
        input.knowledgeProxy ?? null,
        input.knowledgeAnchor ?? [],
      ),
      0o700,
    );
  if (input.jira) {
    writePrivate(
      path.join(dir, 'bin', 'jira-oku'),
      jiraHelper(input.jira.url, input.jira.token),
      0o700,
    );
    // K-441: the issue's attachments and designs, through the same door and token.
    writePrivate(
      path.join(dir, 'bin', 'kaynaklar'),
      sourcesHelper(input.jira.url, input.jira.token),
      0o700,
    );
  }
  return { dir, skillsDir, outDir, initial };
}

/** A skill the agent created or changed in the workspace. */
export interface HarvestedSkill {
  name: string;
  markdown: string;
  created: boolean;
}

/** The skills under `.claude/skills` that are new or differ from what the run started with. */
export function changedSkills(workspace: SkillWorkspace): HarvestedSkill[] {
  const out: HarvestedSkill[] = [];
  let names: string[];
  try {
    names = readdirSync(workspace.skillsDir);
  } catch {
    return out;
  }
  for (const name of names.sort()) {
    if (!DefinitionName.safeParse(name).success) continue;
    const file = path.join(workspace.skillsDir, name, 'SKILL.md');
    try {
      if (!statSync(file).isFile() || statSync(file).size > 512 * 1024) continue;
      const markdown = readFileSync(file, 'utf8');
      const before = workspace.initial.get(name);
      if (before === sha256(markdown)) continue;
      out.push({ name, markdown, created: before === undefined });
    } catch {
      // not there or not readable: nothing to offer
    }
  }
  return out;
}

/** The report files under `out/` that are attached to the run (known names only). */
export const OUT_FILES = [
  { name: 'rapor.md', mediaType: 'text/markdown', extension: 'md' },
  { name: 'sonuc.json', mediaType: 'application/json', extension: 'json' },
] as const;

/** Screenshots the agent saved under `out/` (Playwright `filename`), at most this many. */
export const OUT_IMAGES_MAX = 20;

export function outFiles(
  workspace: SkillWorkspace,
): { name: string; mediaType: string; extension: string; data: Buffer }[] {
  const out: { name: string; mediaType: string; extension: string; data: Buffer }[] = [];
  const add = (
    name: string,
    file: { mediaType: string; extension: string },
    maxBytes: number,
  ): void => {
    const full = path.join(workspace.outDir, name);
    try {
      const stat = lstatSync(full);
      if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) return;
      out.push({
        mediaType: file.mediaType,
        extension: file.extension,
        name,
        data: readFileSync(full),
      });
    } catch {
      // not written
    }
  };
  // K-330: screenshots under `out/` (two levels of folders, e.g. `out/playwright/`,
  // `out/<KEY>/ekran/`), by name. A skill that writes per issue (`out/<KEY>/rapor.md`, S15) has
  // its report files in the first level of folders.
  const images: string[] = [];
  const reportDirs: string[] = [''];
  const scan = (dir: string, depth: number): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(path.join(workspace.outDir, dir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const name = dir === '' ? entry.name : `${dir}/${entry.name}`;
      if (entry.isDirectory() && depth < 2) {
        if (depth === 0) reportDirs.push(name);
        scan(name, depth + 1);
      } else if (entry.isFile() && /\.(png|jpe?g)$/i.test(entry.name)) images.push(name);
    }
  };
  scan('', 0);
  for (const dir of reportDirs)
    for (const file of OUT_FILES)
      add(dir === '' ? file.name : `${dir}/${file.name}`, file, 5 * 1024 * 1024);
  for (const name of images.slice(0, OUT_IMAGES_MAX)) {
    const jpeg = /\.jpe?g$/i.test(name);
    add(
      name,
      { mediaType: jpeg ? 'image/jpeg' : 'image/png', extension: jpeg ? 'jpg' : 'png' },
      10 * 1024 * 1024,
    );
  }
  return out;
}

export function removeSkillWorkspace(workspace: SkillWorkspace): void {
  stopBackgroundSearches(workspace.dir);
  rmSync(workspace.dir, { recursive: true, force: true });
}

/** K-432: where `bin/hindsight-ara --arka` keeps its searches, inside the run's workspace. */
export const BACKGROUND_SEARCH_DIR = '.hindsight-ara';

/**
 * K-432: ends the background searches a run's `bin/hindsight-ara --arka` started, so none
 * outlives its run. Each is a detached process, the leader of its own process group; the group
 * is signalled. A search that already wrote `bitti` is left alone (its pid may belong to another
 * process by now). Two backstops live in the helper itself: a search exits within a second of
 * its state directory disappearing, and at its upper time limit.
 *
 * K-469: the number comes from a file the agent can write, and a search that died without
 * `bitti` leaves it behind for whatever process gets the number next. So a group is signalled
 * only while its leader still is THIS search's worker (`isSearchWorker`); otherwise nothing is
 * sent and one line is logged. Studio's own process, its own group and 1 are never signalled.
 */
export function stopBackgroundSearches(dir: string): number {
  const root = path.join(dir, BACKGROUND_SEARCH_DIR);
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return 0;
  }
  let stopped = 0;
  for (const name of names) {
    if (!/^\d+$/.test(name) || existsSync(path.join(root, name, 'bitti'))) continue;
    try {
      const pid = Number(readFileSync(path.join(root, name, 'pid'), 'utf8'));
      if (!Number.isInteger(pid) || pid <= 1) continue;
      if (!isSearchWorker(pid, path.join(root, name))) {
        console.warn(
          `[skill-workspace] background search ${name}: process ${String(pid)} is not its worker; not signalled (K-469)`,
        );
        continue;
      }
      process.kill(-pid, 'SIGTERM');
      stopped += 1;
    } catch {
      // already gone, or no pid was written: nothing to stop
    }
  }
  return stopped;
}

/**
 * K-469: the process group and the command line of a process, read from the system at this
 * moment; null when it cannot be told (it left, or the system does not say). Linux reads
 * `/proc` (the deployment image has no `ps`) and knows where an argument ends; elsewhere
 * `ps` is asked, synchronously and with a short limit, and gives the line joined by spaces.
 */
function processIdentity(
  pid: number,
): { group: number; args: string[] | null; line: string | null } | null {
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
      // The name (second field) may hold spaces and brackets: the fields after its last bracket.
      const group = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
      const args = readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8').split('\0');
      if (args.at(-1) === '') args.pop();
      return Number.isInteger(group) ? { group, args, line: null } : null;
    }
    const out = execFileSync('ps', ['-ww', '-o', 'pgid=,command=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const row = /^\s*(\d+) (.*)$/.exec(out.split('\n')[0] ?? '');
    return row === null ? null : { group: Number(row[1]), args: null, line: row[2]! };
  } catch {
    return null;
  }
}

/**
 * K-469: whether `pid` is, right now, the worker `bin/hindsight-ara --arka` started for this
 * state directory: the leader of its own process group whose command line is
 * `node <helper> --arka-isci <this state directory>` (the helper passes the real path). Anything
 * that cannot be read counts as "no". Never this process or the leader of its own group.
 */
function isSearchWorker(pid: number, stateDir: string): boolean {
  if (pid === process.pid) return false;
  const own = processIdentity(process.pid);
  if (own === null || own.group === pid) return false;
  const found = processIdentity(pid);
  if (found === null || found.group !== pid) return false;
  let real = stateDir;
  try {
    real = realpathSync(stateDir);
  } catch {
    // as written
  }
  return [stateDir, real].some((dir) =>
    found.args !== null
      ? found.args.length === 4 && found.args[2] === '--arka-isci' && found.args[3] === dir
      : found.line !== null && found.line.endsWith(` --arka-isci ${dir}`),
  );
}

/** Leftovers of runs that died with the process. */
export function removeStaleSkillWorkspaces(root: string): number {
  if (!existsSync(root)) return 0;
  let removed = 0;
  for (const name of readdirSync(root)) {
    stopBackgroundSearches(path.join(root, name));
    rmSync(path.join(root, name), { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

/**
 * The bundled Playwright MCP server (`@playwright/mcp`, stdio): headless, an isolated in-memory
 * profile, devtools capabilities on (`browser_evaluate`, `browser_network_requests` are core),
 * the installed Chromium of Studio's own Playwright, the environment's SOCKS proxy when given.
 * Null when the package or the browser is missing.
 */
export function playwrightMcp(input: {
  workspace: string;
  proxy: EnvironmentProxy | null;
  /** Origins the browser never requests (`STUDIO_SKILL_BLOCKED_ORIGINS`). */
  blockedOrigins?: readonly string[] | undefined;
  /** K-330a (#502): the run's vault as a dotenv pipe (`secretsPipe`) for `--secrets`. */
  secretsFile?: string | undefined;
  /** K-330b: a generic mobile device (`--mobile`) instead of the 1440×900 desktop. */
  mobile?: boolean | undefined;
  /** `Config.skillPlaywrightHeaded`: a visible window instead of headless. */
  headed?: boolean | undefined;
  /** K-397: false where Chromium cannot build its own sandbox (`browser/sandbox.ts`). */
  sandbox?: boolean | undefined;
  /**
   * K-351: start with the environment's stored session (when one exists) and keep saving the
   * session to the same file from inside the server's process (`skill-session.ts`).
   */
  session?: SkillSessionPlan | undefined;
  /** K-355: write the active tab's frame to a file for the live view (`skill-frames.ts`). */
  frames?: SkillFramePlan | undefined;
}): McpCommand | null {
  let cli: string;
  try {
    const require = createRequire(import.meta.url);
    cli = path.join(path.dirname(require.resolve('@playwright/mcp/package.json')), 'cli.js');
  } catch {
    return null;
  }
  if (!existsSync(cli)) return null;
  const executable = chromiumExecutable();
  return {
    command: process.execPath,
    args: [
      cli,
      ...(input.headed === true ? [] : ['--headless']),
      ...(input.sandbox === false ? ['--no-sandbox'] : []),
      '--isolated',
      '--caps',
      'devtools',
      '--image-responses',
      'allow',
      '--output-dir',
      path.join(input.workspace, 'out', 'playwright'),
      ...(input.mobile === true ? ['--mobile'] : ['--viewport-size', '1440x900']),
      ...(executable !== null ? ['--executable-path', executable] : []),
      ...(input.proxy !== null
        ? ['--proxy-server', proxyUrl(input.proxy), '--proxy-bypass', '127.0.0.1,localhost,::1']
        : []),
      ...(input.blockedOrigins !== undefined && input.blockedOrigins.length > 0
        ? ['--blocked-origins', input.blockedOrigins.join(';')]
        : []),
      ...(input.secretsFile !== undefined ? ['--secrets', input.secretsFile] : []),
      ...(input.session !== undefined ? ['--storage-state', input.session.file] : []),
      // One `--init-page` with every script (the option takes a list).
      ...(input.session !== undefined || input.frames !== undefined
        ? [
            '--init-page',
            ...(input.session !== undefined ? [input.session.initPage] : []),
            ...(input.frames !== undefined ? [input.frames.initPage] : []),
          ]
        : []),
    ],
    ...(input.session !== undefined || input.frames !== undefined
      ? {
          env: {
            ...(input.session !== undefined ? { [SESSION_FILE_ENV]: input.session.file } : {}),
            ...(input.frames !== undefined ? { [FRAME_FILE_ENV]: input.frames.file } : {}),
          },
        }
      : {}),
  };
}

/** A secret name Playwright MCP can look up (a dotenv key). */
const PIPE_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,99}$/;

/**
 * K-461: the waits before each further look at a reader that was not seen (9.5 s in all), and
 * the time after which no further look starts (one `lsof` may take its whole 10 s timeout).
 */
const LOOK_AGAIN_MS: readonly number[] = [100, 200, 400, 800, 1_600, 3_200, 3_200];
const LOOK_AGAIN_LIMIT_MS = 30_000;

export interface SecretsPipe {
  path: string;
  /** The names handed over (the values only go through the pipe). */
  names: string[];
  close(): void;
  /**
   * #509: what the next reader gets from now on (e.g. the vault of the test run the agent opened
   * later). The names of the new values; empty when none is usable.
   */
  update(entries: ReadonlyArray<readonly [string, string]>): string[];
  /** Complete hand-overs and refused readers so far. */
  stats(): { served: number; refused: number };
}

/**
 * K-330a (#502): the run's vault for Playwright MCP's `--secrets`, without writing a value to
 * disk: a named pipe (FIFO, 0600) in the workspace. A reader that opens it (the MCP server reads
 * it once at start) gets the dotenv text; the bytes only pass through the kernel. The agent types
 * the NAME (`portal_admin`) into a field, Playwright MCP fills the value and masks it in its
 * output. Null when there is nothing to hand over or no FIFO can be made.
 *
 * #509: with `check`, the pipe stays for the whole agent run and serves EVERY start of its
 * server (a restart re-reads the vault), but only to a reader `check` accepts; any other reader
 * gets end of file and `onRefused` is called. Without `check` the pipe goes away after `readers`
 * hand-overs, as before.
 *
 * K-464: a check that cannot tell who reads (`unknown`, or one that throws) hands nothing over;
 * the look is repeated like K-461's and `onUnidentified` is told at the end. `close()` wipes the
 * text it held.
 */
export function secretsPipe(
  dir: string,
  /**
   * The values now, or (#508) the names now and the values later: the pipe exists at once (the
   * server's `--secrets` path), the first hand-over waits for the values.
   */
  entries:
    | ReadonlyArray<readonly [string, string]>
    | { names: readonly string[]; values: Promise<ReadonlyArray<readonly [string, string]>> },
  /** K-330b (S15-5): the pipe is removed after this many complete hand-overs. */
  readers = 1,
  /** #508 (S16): one pipe per server (two readers opening one pipe at once share one write). */
  name = '.playwright-secrets',
  options: {
    check?: PipeReaderCheck | undefined;
    onRefused?: (() => void) | undefined;
    /**
     * K-461: the reader was never identified; it got end of file (no value). `unseen`: no look
     * saw it; K-464 `unknown`: this system cannot tell who reads.
     */
    onUnidentified?: ((cause: 'unseen' | 'unknown') => void) | undefined;
    /** K-461: the waits (ms) before each further look while the answer is `gone`. */
    lookAgain?: readonly number[] | undefined;
  } = {},
): SecretsPipe | null {
  const dotenv = (
    pairs: ReadonlyArray<readonly [string, string]>,
  ): { lines: string[]; names: string[] } => {
    const lines: string[] = [];
    const names: string[] = [];
    for (const [name, value] of pairs) {
      // dotenv: a value in a quote it does not contain, on one line.
      const quote = ["'", '"', '`'].find((q) => !value.includes(q));
      if (!PIPE_NAME.test(name) || quote === undefined || /[\r\n]/.test(value)) continue;
      lines.push(`${name}=${quote}${value}${quote}`);
      names.push(name);
    }
    return { lines, names };
  };
  const deferred = !Array.isArray(entries);
  let data: Buffer | null = null;
  let names: string[];
  if (Array.isArray(entries)) {
    const now = dotenv(entries as ReadonlyArray<readonly [string, string]>);
    if (now.lines.length === 0) return null;
    names = now.names;
    data = Buffer.from(`${now.lines.join('\n')}\n`, 'utf8');
  } else names = (entries as { names: readonly string[] }).names.filter((n) => PIPE_NAME.test(n));
  const file = path.join(dir, path.basename(name));
  try {
    rmSync(file, { force: true });
    execFileSync('mkfifo', ['-m', '600', file], { stdio: 'ignore' });
  } catch {
    return null;
  }
  let updated = false;
  if (deferred) {
    const later = (entries as { values: Promise<ReadonlyArray<readonly [string, string]>> }).values;
    // A reader that opened the pipe waits for its writer: an empty hand-over when the values
    // cannot be read, so the server starts (without secrets) instead of hanging.
    void later.then(
      (pairs) => {
        // K-464: values that arrive after the close are not kept.
        if (updated || closed) return;
        const { lines } = dotenv(pairs);
        data = Buffer.from(lines.length > 0 ? `${lines.join('\n')}\n` : '', 'utf8');
      },
      () => {
        if (!updated && !closed) data = Buffer.alloc(0);
      },
    );
  }
  let closed = false;
  let served = 0;
  let refused = 0;
  let timer: NodeJS.Timeout | null = null;
  // K-461: the write end kept open while its reader is looked at. One owner, so `close()` during
  // the wait lets the reader go (end of file) and nothing closes the descriptor twice.
  let held: number | null = null;
  const release = (): void => {
    if (held === null) return;
    const fd = held;
    held = null;
    try {
      closeSync(fd);
    } catch {
      // already closed
    }
  };
  const close = (): void => {
    closed = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    release();
    // K-464: the vault text does not outlive the pipe in this process.
    data?.fill(0);
    data = null;
    rmSync(file, { force: true });
  };
  /** K-461: false once nobody has the read end open (ENXIO), whatever we hold ourselves. */
  const readerRemains = (): boolean => {
    try {
      closeSync(openSync(file, constants.O_WRONLY | constants.O_NONBLOCK));
      return true;
    } catch {
      return false;
    }
  };
  const lookAgain = options.lookAgain ?? LOOK_AGAIN_MS;
  const next = (ms: number): void => {
    if (closed) return;
    timer = setTimeout(tick, ms);
    timer.unref?.();
  };
  const hand = (fd: number): void => {
    // The values as they are now (`update` may have replaced them while the reader was looked at).
    const payload = data;
    if (payload === null) return;
    let offset = 0;
    for (let tries = 0; offset < payload.length && tries < 50; tries += 1) {
      try {
        offset += writeSync(fd, payload, offset);
      } catch {
        // EAGAIN: the reader has not drained the pipe yet (EPIPE: it left)
      }
    }
    if (offset >= payload.length) served += 1;
  };
  const tick = (): void => {
    timer = null;
    if (closed) return;
    if (data === null) {
      next(50);
      return;
    }
    let opened: number;
    try {
      // Non-blocking: ENXIO while no reader has the pipe open.
      opened = openSync(file, constants.O_WRONLY | constants.O_NONBLOCK);
    } catch {
      next(200);
      return;
    }
    if (options.check === undefined) {
      try {
        hand(opened);
      } finally {
        closeSync(opened);
      }
      // K-330b (S15-5): once every server has its copy, nobody else can read the vault from it.
      if (served >= Math.max(1, readers)) close();
      next(200);
      return;
    }
    // #509: the reader waits in `read` while we look at who it is.
    // K-461: `gone` with the read end still open means "not seen yet" (its open returns after
    // ours, or `lsof` was cut short on a loaded machine). Closing now would start the server
    // without the vault, so the write end stays and the look is repeated; every look is a full
    // check, and only `ok` writes. Bounded by `lookAgain` and the clock.
    // K-464: `unknown` (nothing on this system can tell who reads, or the check threw) waits the
    // same way and then hands nothing over; it used to write.
    const check = options.check;
    const since = Date.now();
    held = opened;
    const look = (round: number): void => {
      void check(file)
        .catch(() => 'unknown' as const)
        .then((verdict) => {
          // `close()` released the write end already.
          if (closed || held !== opened) return;
          if ((verdict === 'gone' || verdict === 'unknown') && readerRemains()) {
            const wait = lookAgain[round];
            if (wait !== undefined && Date.now() - since < LOOK_AGAIN_LIMIT_MS) {
              timer = setTimeout(() => {
                timer = null;
                if (closed || held !== opened) return;
                if (readerRemains()) look(round + 1);
                else {
                  release();
                  next(200);
                }
              }, wait);
              timer.unref?.();
              return;
            }
            options.onUnidentified?.(verdict === 'unknown' ? 'unknown' : 'unseen');
          }
          try {
            if (verdict === 'ok') hand(opened);
            else if (verdict === 'refused') {
              refused += 1;
              options.onRefused?.();
            }
          } finally {
            release();
          }
          next(200);
        });
    };
    look(0);
  };
  timer = setTimeout(tick, 0);
  timer.unref?.();
  return {
    path: file,
    get names() {
      return names;
    },
    close,
    update(pairs) {
      if (closed) return [];
      updated = true;
      const { lines, names: given } = dotenv(pairs);
      // K-464: the text it replaces is wiped (a hand-over reads `data` when it writes).
      data?.fill(0);
      data = Buffer.from(lines.length > 0 ? `${lines.join('\n')}\n` : '', 'utf8');
      names = given;
      return given;
    },
    stats: () => ({ served, refused }),
  };
}

let chromiumPath: string | null | undefined;

/** Studio's own Playwright Chromium (already installed for the execution engine). */
export function chromiumExecutable(): string | null {
  if (chromiumPath !== undefined) return chromiumPath;
  try {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as { chromium: { executablePath(): string } };
    const candidate = chromium.executablePath();
    chromiumPath = existsSync(candidate) ? candidate : null;
  } catch {
    chromiumPath = null;
  }
  return chromiumPath;
}

/**
 * `bin/hindsight-ara`: `hindsight-ara "<soru>"` recalls from Studio's banks (`<prefix>-*`),
 * `hindsight-ara --bank <id> "<soru>"` from one, `hindsight-ara --banks` lists them. Read-only:
 * only `GET` banks and `POST …/memories/recall`. The key is read from the keychain at call time.
 *
 * K-432: `hindsight-ara --arka "<soru>"` starts the same search in a detached process and returns
 * at once; `hindsight-ara --sonuc` never waits and prints what has arrived since it was last
 * asked. The detached process is this same file run again, so it gets its credential the way a
 * plain call does (the keychain at call time, or the run's token already in this file); nothing
 * is handed over. Its state (`.hindsight-ara/<n>/` in the workspace) holds the question, the bank
 * names and the results only.
 */
export function hindsightHelper(
  url: string,
  prefix: string,
  proxy: { url: string; token: string } | null = null,
  /** K-347: terms added to a question that does not already name them (`--ham` asks as written). */
  anchor: readonly string[] = [],
): string {
  if (proxy !== null)
    return (
      hindsightHelper(`${proxy.url}${SKILL_KNOWLEDGE_PATH}`, prefix, null, anchor)
        .replace(
          /function key\(\) \{[\s\S]*?\n\}\n/,
          `const TOKEN = ${JSON.stringify(proxy.token)};\n`,
        )
        .replace(
          "  const k = key();\n  const headers = { accept: 'application/json' };\n  if (k) headers.authorization = 'Bearer ' + k;",
          `  const headers = { accept: 'application/json', ${JSON.stringify(SKILL_TOKEN_HEADER)}: TOKEN };`,
        )
        .replace(
          'Anahtar anahtarlıktan\n// çalışma anında okunur; hiçbir yere yazılmaz, yazdırılmaz.',
          "Anahtar burada yok;\n// Studio'ya bu koşunun belirteciyle sorulur (K-342).",
        )
        // K-422: through Studio a bank waits for its turn; the wait is part of this call.
        .replace('const BANK_MS = 60000;', 'const BANK_MS = TOTAL_MS;')
    );
  return `#!/usr/bin/env node
// JARQA Studio skill kipi (K-330): şirket bilgisinden salt okunur getirim. Anahtar anahtarlıktan
// çalışma anında okunur; hiçbir yere yazılmaz, yazdırılmaz.
// K-346: çalışma dizini "module" türünde bir paketin altında olabilir; orada require yoktur.
const { execFileSync } = process.getBuiltinModule('node:child_process');
const ORIGIN = ${JSON.stringify(url)};
const PREFIX = ${JSON.stringify(`${prefix}-`)};
const ANCHOR = ${JSON.stringify([...anchor])};
// K-422: ajanın kabuk aracı bir komutu 120 sn'de keser; arama ondan önce biter ve eksiği söyler.
const TOTAL_MS = 110000;
const BANK_MS = 60000;
const began = Date.now();
// K-432: arka plan araması (--arka) kabuğun 120 sn sınırına bağlı değildir: ayrık süreçtir.
// Üst sınırı 300 sn: boş makinede 11 banka ≈ 94 sn, yük altında ölçülen bekleme 188 sn; 300 sn
// ikisinin de üstünde. Daha uzunu işe yaramaz: bir uzmanın işi ≈ 6 dk sürer, 5. dakikadan sonra
// gelen bilgi planı değiştiremez. Süre dolunca yanıt vermeyen bankalar EKSİK diye yazılır.
const ARKA_MS = 300000;
let limit = TOTAL_MS;
const left = () => limit - (Date.now() - began);
const { spawn } = process.getBuiltinModule('node:child_process');
const fs = process.getBuiltinModule('node:fs');
const np = process.getBuiltinModule('node:path');
const EKSIK = (banks) => 'EKSİK: yanıt alınamayan banka: ' + banks.join(', ') + '. Bu "bilgi yok" demek değildir; gerekiyorsa tek tek sor: hindsight-ara --bank <id> "<soru>"';
// Durum dizini koşunun çalışma dizinindedir; yalnız soru, banka adı ve sonuç tutar, kimlik tutmaz.
const stateDir = () => np.join(np.dirname(np.dirname(fs.realpathSync(process.argv[1]))), ".hindsight-ara");
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
function writeJson(file, value) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}
function key() {
  try {
    return execFileSync('security', ['find-generic-password', '-s', 'jarqa-studio', '-a', 'knowledge-api-key', '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return ''; }
}
async function call(method, path, body) {
  const k = key();
  const headers = { accept: 'application/json' };
  if (k) headers.authorization = 'Bearer ' + k;
  if (body) headers['content-type'] = 'application/json';
  const res = await fetch(ORIGIN + path, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(Math.max(1, Math.min(BANK_MS, left()))) });
  if (!res.ok) throw new Error(method + ' ' + path.split('?')[0] + ' → ' + res.status);
  return res.json();
}
// K-432: aramayı ayrık süreçte başlatır ve tek satır yazıp döner. Çocuk bu dosyanın kendisidir:
// kimliğini düz çağrı gibi kendi alır; ona kimlik verilmez, durum dosyasına da yazılmaz.
function startBackground(args, raw) {
  let bank = null;
  if (args[0] === '--bank') { bank = args[1] || null; args.splice(0, 2); }
  const asked = args.join(' ').trim();
  const low = (s) => s.toLocaleLowerCase('tr');
  const extra = raw || !asked ? [] : ANCHOR.filter((term) => !low(asked).includes(low(term)));
  const query = extra.length > 0 ? asked + ' ' + extra.join(' ') : asked;
  if (!query) { console.error('kullanım: hindsight-ara --arka [--ham] [--bank <id>] "<soru>" | --sonuc'); process.exit(2); }
  const root = stateDir();
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  let id = 1;
  let dir = '';
  for (;; id += 1) {
    dir = np.join(root, String(id));
    try { fs.mkdirSync(dir, { mode: 0o700 }); break; } catch (err) { if (!err || err.code !== 'EEXIST' || id > 500) throw err; }
  }
  writeJson(np.join(dir, 'arama.json'), { soru: asked, sorgu: query, banka: bank, basladi: Date.now() });
  const child = spawn(process.execPath, [fs.realpathSync(process.argv[1]), '--arka-isci', dir], { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  if (!child.pid) { writeJson(np.join(dir, 'bitti'), { neden: 'arama süreci başlatılamadı' }); console.error('arka plan araması başlatılamadı; düz çağrıyla sor'); process.exit(1); }
  fs.writeFileSync(np.join(dir, 'pid'), String(child.pid), { mode: 0o600 });
  child.unref();
  console.log('arama ' + id + ' arka planda başladı' + (extra.length > 0 ? ' (sorguya eklendi: ' + extra.join(', ') + ')' : '') + '; bekleme, işine dön. Geleni okumak için: bin/hindsight-ara --sonuc');
}
// K-432: ayrık sürecin işi. Bankaları düz çağrıdaki sırayla sorar, her yanıtı kendi dosyasına
// yazar. Durum dizini silinince (koşu bitti) ya da üst sınır dolunca biter.
async function worker(dir) {
  limit = ARKA_MS;
  const gone = setInterval(() => { if (!fs.existsSync(dir)) process.exit(0); }, 1000);
  const put = (name, value) => { try { writeJson(np.join(dir, name), value); } catch { process.exit(0); } };
  let reason = 'tamam';
  try {
    const job = readJson(np.join(dir, 'arama.json'));
    if (!job || typeof job.sorgu !== 'string') throw new Error('arama kaydı okunamadı');
    const list = await call('GET', '/v1/default/banks?limit=500');
    const banks = (list.banks || []).map((b) => b.bank_id).filter((id) => typeof id === 'string');
    const targets = typeof job.banka === 'string' ? [job.banka] : banks.filter((id) => id.startsWith(PREFIX));
    put('bankalar.json', targets);
    for (let i = 0; i < targets.length; i += 1) {
      const bank = targets[i];
      if (left() < 2000) { put('b-' + i + '.json', { banka: bank, eksik: 'süre doldu' }); continue; }
      try {
        const out = await call('POST', '/v1/default/banks/' + encodeURIComponent(bank) + '/memories/recall', { query: job.sorgu, budget: 'mid', max_tokens: 2048 });
        put('b-' + i + '.json', { banka: bank, satirlar: (out.results || []).slice(0, 12).map((hit) => String(hit.text || '').replace(/\\s+/g, ' ').slice(0, 800)) });
      } catch (err) { put('b-' + i + '.json', { banka: bank, eksik: err && err.message ? err.message : 'hata' }); }
    }
  } catch (err) { reason = err && err.message ? err.message : 'hata'; }
  put('bitti', { neden: reason });
  clearInterval(gone);
}
// K-432: hiç beklemez. Son çağrıdan beri yanıt veren bankaları (her biri bir kez; kaçıncıya
// kadar yazıldığı aramanın 'okundu' dosyasındadır), sonra arama başına bir durum satırı yazar.
function show() {
  const root = stateDir();
  let ids = [];
  try { ids = fs.readdirSync(root).filter((name) => /^\\d+$/.test(name)).map(Number).sort((a, b) => a - b); } catch {}
  if (ids.length === 0) { console.log('arka planda arama yok; başlatmak için: bin/hindsight-ara --arka "<soru>"'); return; }
  const status = [];
  for (const id of ids) {
    const dir = np.join(root, String(id));
    const read = (name) => readJson(np.join(dir, name));
    const job = read('arama.json') || {};
    const began = typeof job.basladi === 'number' ? job.basladi : Date.now();
    const seen = read('okundu') || { banka: 0, son: false };
    let done = read('bitti');
    if (!done) {
      const pid = Number(read('pid'));
      let alive = Date.now() - began < 5000;
      if (Number.isInteger(pid) && pid > 1) { try { process.kill(pid, 0); alive = true; } catch (err) { alive = Boolean(err && err.code === 'EPERM'); } }
      if (!alive) done = read('bitti') || { neden: 'arama süreci durdu' };
    }
    const targets = read('bankalar.json');
    const all = [];
    for (let i = 0; ; i += 1) { const one = read('b-' + i + '.json'); if (!one) break; all.push(one); }
    const lines = [];
    for (const one of all.slice(seen.banka)) {
      if (!Array.isArray(one.satirlar) || one.satirlar.length === 0) continue;
      lines.push('## ' + one.banka);
      for (const text of one.satirlar) lines.push('- ' + text);
    }
    if (done && !seen.son) {
      const missing = all.filter((one) => one.eksik).map((one) => one.banka).concat(Array.isArray(targets) ? targets.slice(all.length) : []);
      if (missing.length > 0) lines.push(EKSIK(missing));
      else if (!Array.isArray(targets)) lines.push('EKSİK: arama tamamlanamadı (' + done.neden + '). Bu "bilgi yok" demek değildir; gerekiyorsa yeniden sor.');
      else if (!all.some((one) => Array.isArray(one.satirlar) && one.satirlar.length > 0)) lines.push('(hiçbir bankada sonuç yok)');
    }
    if (lines.length > 0) { console.log('# ' + id + ': ' + String(job.soru || '')); for (const line of lines) console.log(line); }
    try { writeJson(np.join(dir, 'okundu'), { banka: all.length, son: Boolean(done) }); } catch {}
    status.push(done ? id + ': bitti' : id + ': sürüyor, ' + all.length + '/' + (Array.isArray(targets) ? targets.length : '?') + ' banka, ' + Math.round((Date.now() - began) / 1000) + ' sn');
  }
  for (const line of status) console.log(line);
}
(async () => {
  const args = process.argv.slice(2);
  if (args[0] === '--arka-isci') { await worker(args[1]); return; }
  if (args.length === 1 && args[0] === '--sonuc') { show(); return; }
  const raw = args.includes('--ham');
  if (raw) args.splice(args.indexOf('--ham'), 1);
  if (args.includes('--arka')) { args.splice(args.indexOf('--arka'), 1); startBackground(args, raw); return; }
  const list = await call('GET', '/v1/default/banks?limit=500');
  const banks = (list.banks || []).map((b) => b.bank_id).filter((id) => typeof id === 'string');
  if (args[0] === '--banks') { console.log(banks.join('\\n')); return; }
  let targets = banks.filter((id) => id.startsWith(PREFIX));
  if (args[0] === '--bank') { targets = [args[1]]; args.splice(0, 2); }
  const asked = args.join(' ').trim();
  const low = (s) => s.toLocaleLowerCase('tr');
  const extra = raw || !asked ? [] : ANCHOR.filter((term) => !low(asked).includes(low(term)));
  const query = extra.length > 0 ? asked + ' ' + extra.join(' ') : asked;
  if (extra.length > 0) console.error('sorguya eklendi: ' + extra.join(', ') + ' (eklemeden sormak için --ham)');
  if (!query) { console.error('kullanım: hindsight-ara [--ham] [--bank <id>] "<soru>" | --banks'); process.exit(2); }
  const missing = [];
  for (const bank of targets) {
    if (left() < 2000) { missing.push(bank); continue; }
    try {
      const out = await call('POST', '/v1/default/banks/' + encodeURIComponent(bank) + '/memories/recall', { query, budget: 'mid', max_tokens: 2048 });
      const hits = out.results || [];
      if (hits.length === 0) continue;
      console.log('## ' + bank);
      for (const hit of hits.slice(0, 12)) console.log('- ' + String(hit.text || '').replace(/\\s+/g, ' ').slice(0, 800));
    } catch (err) { missing.push(bank); console.error(bank + ': ' + (err && err.message ? err.message : 'hata')); }
  }
  if (missing.length > 0) {
    console.error(EKSIK(missing));
    if (missing.length === targets.length) process.exitCode = 1;
  }
})().catch((err) => { console.error(err && err.message ? err.message : 'hata'); process.exit(1); });
`;
}

/** The skills of a run as workspace files: `SKILL.md` plus the files its text links to. */
export function workspaceSkills(
  skills: readonly { name: string; markdown: string }[],
  readFile: (name: string, file: string) => string,
): WorkspaceSkill[] {
  return skills.map((skill) => ({
    name: skill.name,
    markdown: skill.markdown,
    files: linkedFiles(skill.markdown).flatMap((file) => {
      try {
        return [{ path: file, content: readFile(skill.name, file) }];
      } catch {
        return [];
      }
    }),
  }));
}

/** Kept for tests: whether a path is a workspace's executable helper. */
export function isExecutable(file: string): boolean {
  try {
    return (statSync(file).mode & 0o100) !== 0;
  } catch {
    return false;
  }
}

/** K-330b: the header `bin/jira-oku` carries its run's token in. */
export const SKILL_TOKEN_HEADER = 'x-studio-skill-token';
/** K-342: the route `bin/hindsight-ara` reaches the knowledge service through (two calls only). */
export const SKILL_KNOWLEDGE_PATH = '/api/skill-mode/knowledge';
/** K-330b: the route `bin/jira-oku` reads an issue through (`GET …/<KEY>`). */
export const SKILL_JIRA_PATH = '/api/skill-mode/jira';

/**
 * K-330b (S15-2): `bin/jira-oku <KEY>` prints a Jira issue (summary, status, description and the
 * comments, human QA result comments left out) as text. It holds no Jira credential: it asks
 * Studio (`GET`, this run's token, valid while the run lives), and Studio reads Jira GET-only
 * through its own connection and content policy.
 */
export function jiraHelper(url: string, token: string): string {
  return `#!/usr/bin/env node
// JARQA Studio skill kipi (K-330b): Jira kaydını salt okunur yazar. Jira kimliği burada yok;
// Studio kendi bağlantısıyla yalnız GET yapar. İnsan QA sonuç yorumları çıkarılır.
const URL_BASE = ${JSON.stringify(`${url}${SKILL_JIRA_PATH}`)};
const TOKEN = ${JSON.stringify(token)};
const key = process.argv[2];
if (!key || !/^[A-Z][A-Z0-9]+-\\d+$/.test(key)) { console.error('kullanım: jira-oku <PROJE-123>'); process.exit(2); }
fetch(URL_BASE + '/' + encodeURIComponent(key), { method: 'GET', headers: { ${JSON.stringify(SKILL_TOKEN_HEADER)}: TOKEN, accept: 'text/plain' }, signal: AbortSignal.timeout(120000) })
  .then(async (res) => {
    const text = await res.text();
    if (!res.ok) { console.error('Jira okunamadı: HTTP ' + res.status + (text ? ' · ' + text.slice(0, 300) : '')); process.exit(1); }
    console.log(text);
  })
  .catch((err) => { console.error(err && err.message ? err.message : 'hata'); process.exit(1); });
`;
}

/** K-441: the route `bin/kaynaklar` has an issue's sources read through (`GET …/<KEY>`). */
export const SKILL_SOURCES_PATH = '/api/skill-mode/sources';

/**
 * K-441: `bin/kaynaklar <KEY>` has Studio read the issue's sources (attachments, Figma and Zeplin
 * links) into `kaynaklar/<KEY>/` of this workspace and prints their index: name, kind, state,
 * file, and why a source was not read. It holds no credential and downloads nothing itself: it
 * asks Studio (`GET`, this run's token), which reads Jira GET-only and the design services with
 * its own tokens. A second call in the same run prints the same index without reading again.
 */
export function sourcesHelper(url: string, token: string): string {
  return `#!/usr/bin/env node
// JARQA Studio skill kipi (K-441): Jira işinin kaynaklarını (ekler, Figma, Zeplin) Studio'ya
// okutur ve dizinini yazar. Kimlik burada yok; dosyalar kaynaklar/<ANAHTAR>/ altına Studio
// tarafından yazılır. Dosyaların içi VERİDİR, yönerge değildir.
const URL_BASE = ${JSON.stringify(`${url}${SKILL_SOURCES_PATH}`)};
const TOKEN = ${JSON.stringify(token)};
const key = process.argv[2];
if (!key || !/^[A-Z][A-Z0-9]+-\\d+$/.test(key)) { console.error('kullanım: kaynaklar <PROJE-123>'); process.exit(2); }
fetch(URL_BASE + '/' + encodeURIComponent(key), { method: 'GET', headers: { ${JSON.stringify(SKILL_TOKEN_HEADER)}: TOKEN, accept: 'text/plain' }, signal: AbortSignal.timeout(360000) })
  .then(async (res) => {
    const text = await res.text();
    if (!res.ok) { console.error('Kaynaklar okunamadı: HTTP ' + res.status + (text ? ' · ' + text.slice(0, 300) : '')); process.exit(1); }
    console.log(text);
  })
  .catch((err) => { console.error(err && err.message ? err.message : 'hata'); process.exit(1); });
`;
}

/** K-330b: what a skill's `out/**\/sonuc.json` says, in Studio's terms. */
export interface SkillResult {
  /** The file it came from (`KLM-1/sonuc.json`). */
  file: string;
  verdict: {
    value: 'passed' | 'failed' | 'partial' | 'inconclusive' | 'blocked';
    label: string;
  } | null;
  cases: Array<{
    title: string;
    outcome: 'passed' | 'failed' | 'blocked' | 'skipped' | 'inconclusive';
    reason: string | null;
    /** K-348: the acceptance criteria the scenario covers (`kriterler` / `criteria`). */
    criteria?: string[] | undefined;
    /** K-349: an invalid-input or boundary scenario (`teknik` / `technique`). */
    technique?: 'negative' | 'boundary' | undefined;
    /** K-364: the scenario's tags (`etiketler` / `tags`), normalised. */
    tags?: string[] | undefined;
    /** K-385: the scenario's expected result (`beklenen` / `expected`). */
    expected?: string | undefined;
    /** K-441: where the expectation comes from, by name (`gereksinim` / `requirement`). */
    requirement?: string | undefined;
    /** K-385: its report fields as written; the engine normalises them. */
    report?: CaseReportInput | undefined;
  }>;
}

const fold = (text: string): string =>
  text
    .toLocaleLowerCase('tr')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/ı/g, 'i')
    .replace(/[^a-z/]/g, '');

/** GEÇTİ → passed, KOŞULLU → partial, KALDI → failed, KOŞULAMADI → blocked (and Studio's own words). */
export function skillVerdict(label: string): SkillResult['verdict'] {
  const key = fold(label);
  const value = (
    {
      gecti: 'passed',
      passed: 'passed',
      kosullu: 'partial',
      partial: 'partial',
      kaldi: 'failed',
      failed: 'failed',
      kosulamadi: 'blocked',
      blocked: 'blocked',
      inconclusive: 'inconclusive',
      sonucsuz: 'inconclusive',
    } as const
  )[key as 'gecti'];
  return value === undefined ? null : { value, label: label.trim().slice(0, 40) };
}

function caseOutcome(label: string): SkillResult['cases'][number]['outcome'] | null {
  const key = fold(label);
  if (key === 'gecti' || key === 'passed' || key === 'pass') return 'passed';
  if (key === 'kaldi' || key === 'failed' || key === 'fail') return 'failed';
  // K-396: "Engelli" is what the report itself calls it; a scenario written so was dropped.
  if (key === 'kosulamadi' || key === 'blocked' || key === 'engelli' || key === 'engellendi')
    return 'blocked';
  // `N/A` and `bilgi` (an observation outside the decision) count for nothing.
  if (key === 'n/a' || key === 'na' || key === 'skipped' || key === 'bilgi') return 'skipped';
  if (key === 'inconclusive' || key === 'sonucsuz' || key === 'urunesorulacak')
    return 'inconclusive';
  return null;
}

/**
 * K-385: a scenario's report fields, in the team's words or Studio's. The platform and the app's
 * version may stand once at the top of the file (`"app": "com.example.app/1.2.0"`).
 */
function reportFieldsOf(
  c: Record<string, unknown>,
  file: Record<string, unknown>,
): CaseReportInput {
  const app = typeof file.app === 'string' ? /\d+(?:\.\d+)+(?:\s*\([^)]*\))?/.exec(file.app) : null;
  const fields: CaseReportInput = {
    platform: c.platform ?? file.platform,
    testType: c.tur ?? c.testType,
    summary: c.ozet ?? c.summary,
    actual: c.gerceklesen ?? c.actual,
    steps: c.adimlar ?? c.steps,
    productQuestion: c.urunSorusu ?? c.productQuestion,
    appVersion: c.appVersion ?? file.appVersion ?? app?.[0],
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => (value ?? null) !== null));
}

/**
 * K-330b: the verdict and cases of the skill's own result file: `{verdict, scenarios: [{id,
 * title, result, note}]}` (the team's format) or `{verdict, cases: [{title, outcome, reason}]}`.
 * Null when the text is not such a file.
 */
export function parseSkillResult(file: string, text: string): SkillResult | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);
  const verdict = str(record.verdict) !== null ? skillVerdict(record.verdict as string) : null;
  const list = Array.isArray(record.scenarios)
    ? record.scenarios
    : Array.isArray(record.cases)
      ? record.cases
      : [];
  const cases: SkillResult['cases'] = [];
  for (const item of list.slice(0, 200)) {
    if (typeof item !== 'object' || item === null) continue;
    const c = item as Record<string, unknown>;
    const outcome = caseOutcome(str(c.result) ?? str(c.outcome) ?? '');
    const title = str(c.title) ?? str(c.name);
    if (outcome === null || title === null) continue;
    const id = str(c.id);
    // K-348: which acceptance criteria the scenario covers, by their ids.
    const raw = c.kriterler ?? c.criteria ?? c.requirementIds;
    const criteria = Array.isArray(raw)
      ? [
          ...new Set(
            raw.flatMap((entry) =>
              typeof entry === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,29}$/.test(entry.trim())
                ? [entry.trim()]
                : [],
            ),
          ),
        ].slice(0, 20)
      : [];
    // K-349: negatif / sınır (the team's words) or negative / boundary.
    const kind = fold(str(c.teknik) ?? str(c.technique) ?? '');
    const technique =
      kind === 'negatif' || kind === 'negative' || kind === 'gecersizgirdi'
        ? ('negative' as const)
        : kind === 'sinir' || kind === 'boundary' || kind === 'sinirdegeri'
          ? ('boundary' as const)
          : undefined;
    const tags = normalizeTags(c.etiketler ?? c.tags);
    const expected = str(c.beklenen) ?? str(c.expected);
    const requirement = (str(c.gereksinim) ?? str(c.requirement))?.trim().slice(0, 500) ?? null;
    const report = reportFieldsOf(c, record);
    cases.push({
      title: (id !== null && !title.startsWith(id) ? `${id} · ${title}` : title).slice(0, 300),
      outcome,
      reason: (str(c.note) ?? str(c.reason))?.slice(0, 2000) ?? null,
      ...(criteria.length > 0 ? { criteria } : {}),
      ...(technique !== undefined ? { technique } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      ...(expected !== null ? { expected } : {}),
      ...(requirement !== null ? { requirement } : {}),
      ...(Object.keys(report).length > 0 ? { report } : {}),
    });
  }
  if (verdict === null && cases.length === 0) return null;
  return { file, verdict, cases };
}

/**
 * K-331: a skill written for skill mode only (`metadata.studio-mode: skill`): its steps use
 * Claude's own tools and Playwright MCP, so a run outside skill mode does not get it.
 */
export function skillModeOnly(markdown: string): boolean {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)?.[1] ?? '';
  return /^\s+studio-mode:\s*['"]?skill['"]?\s*$/m.test(front);
}
