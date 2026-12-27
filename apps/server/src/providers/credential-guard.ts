/**
 * K-331 (#513): in skill mode (`STUDIO_GUARDS=off`) the executor has Claude's own Read, Bash,
 * Grep … with no permission gate. A skill that says "read the test-data file" puts every test
 * password into the model's context (F8-S16). This is the one deliberate guard of skill mode,
 * the owner's standing rule that secrets never enter the chat or a log: a PreToolUse hook that
 * refuses a tool call touching a known credential file. Accounts come from Studio's vault
 * (`{{secret:NAME}}`, the browser fills the NAME).
 *
 * It is a textual guard against a skill's or a model's honest mistake, not a sandbox: the agent
 * runs as the same user and a deliberate detour (an obfuscated path) is not caught.
 */
import { homedir } from 'node:os';
import path from 'node:path';
import type {
  HookCallbackMatcher,
  HookEvent,
  HookJSONOutput,
} from '@anthropic-ai/claude-agent-sdk';

/** What the guard refuses for one run. Plain data; the provider turns it into SDK hooks. */
export interface CredentialGuard {
  /** The run's workspace: a `.env` inside it is the agent's own. */
  workspace: string;
  /** Files or directories never to read (absolute; `~/` already expanded). */
  paths: readonly string[];
  /** The vault pipes of the run's browser servers (K-330a). */
  pipes: readonly string[];
  /** A call was refused (tool name and the rule, never the command text). */
  onDenied?: ((info: { tool: string; rule: CredentialRule }) => void) | undefined;
}

export type CredentialRule = 'deny_path' | 'env_file' | 'secrets_pipe';

/** The reason the agent sees; it says where accounts come from instead. */
export const CREDENTIAL_DENIED_MESSAGE =
  'Hesaplar kasada; `{{secret:ad}}` kullan. Bu dosya kimlik bilgisi taşıyor ve skill kipinde okunmaz (K-331). Test hesapları (rol, kullanıcı adı, gizli girdi adı) istemde ve çalışma dizinindeki `hesaplar.md` dosyasında; tarayıcıda parola alanına değeri değil ADI yaz, Playwright doldurur.';

/**
 * `STUDIO_SKILL_DENY_PATHS` default: none (list your own credential files and directories there).
 * Any `*.env` outside the workspace and the vault pipes are always refused.
 */
export const DEFAULT_SKILL_DENY_PATHS: readonly string[] = [];

export function expandHome(file: string, home = homedir()): string {
  if (file === '~') return home;
  if (file.startsWith('~/')) return path.join(home, file.slice(2));
  if (file.startsWith('$HOME/')) return path.join(home, file.slice(6));
  if (file.startsWith('${HOME}/')) return path.join(home, file.slice(8));
  return file;
}

/** `a.env`, `.env`, `.env.local`: a dotenv file by its name. */
const ENV_FILE = /(^|\/)[^/]*\.env(\.[A-Za-z0-9_-]+)?$/;

const inside = (child: string, parent: string): boolean => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/** The ways a command can write `file`: absolute, `~/…`, `$HOME/…`, `${HOME}/…`. */
function spellings(file: string, home: string): string[] {
  const out = [file];
  if (inside(file, home) && file !== home) {
    const rel = path.relative(home, file);
    out.push(`~/${rel}`, `$HOME/${rel}`, `\${HOME}/${rel}`);
  }
  return out;
}

/** `text` names `spelling` as a path (not as the start of a longer name). */
function mentions(text: string, spelling: string): boolean {
  let from = 0;
  for (;;) {
    const at = text.indexOf(spelling, from);
    if (at < 0) return false;
    const after = text[at + spelling.length];
    if (after === undefined || after === '/' || !/[A-Za-z0-9._-]/.test(after)) return true;
    from = at + 1;
  }
}

/** Path-like tokens of a shell command that name a dotenv file. */
function envTokens(command: string): string[] {
  const out: string[] = [];
  for (const match of command.matchAll(
    /[^\s'"`<>|;&()=]*\.env(?:\.[A-Za-z0-9_-]+)?(?=$|[\s'"`<>|;&()])/g,
  ))
    out.push(match[0]);
  return out;
}

/** Fields of a tool input that hold a path or a URL (never free text such as file content). */
const PATH_FIELDS = ['file_path', 'path', 'notebook_path', 'url'] as const;

/**
 * Why `tool` with `input` must not run, or null. `cwd` resolves relative paths (the hook input's
 * current directory, the workspace when absent).
 */
export function credentialDenial(
  guard: CredentialGuard,
  tool: string,
  input: unknown,
  cwd?: string,
  home = homedir(),
): CredentialRule | null {
  if (tool === 'Glob') return null; // lists names only
  const record = (input !== null && typeof input === 'object' ? input : {}) as Record<
    string,
    unknown
  >;
  const base = cwd ?? guard.workspace;
  const denied = guard.paths.map((p) => path.resolve(expandHome(p, home)));
  const pipes = guard.pipes.map((p) => path.resolve(p));
  const resolve = (value: string): string => {
    const plain = value.startsWith('file://') ? decodeURIComponent(value.slice(7)) : value;
    return path.resolve(base, expandHome(plain, home));
  };
  // Path fields: the resolved file.
  for (const field of PATH_FIELDS) {
    const value = record[field];
    if (typeof value !== 'string' || value === '') continue;
    if (field === 'url' && !value.startsWith('file:')) continue;
    const file = resolve(value);
    if (pipes.some((pipe) => file === pipe) || /\.playwright-secrets/.test(file))
      return 'secrets_pipe';
    if (denied.some((d) => inside(file, d))) return 'deny_path';
    // A search over a directory that holds a denied file reads that file too.
    if (tool === 'Grep' && denied.some((d) => inside(d, file) && file !== path.parse(file).root))
      return 'deny_path';
    if (ENV_FILE.test(file) && !inside(file, guard.workspace)) return 'env_file';
  }
  // Shell commands (Bash, a skill's `!command`): how the path is written.
  const command = record.command;
  if (typeof command === 'string' && command !== '') {
    if (/\.playwright-secrets/.test(command)) return 'secrets_pipe';
    for (const d of denied) {
      if (spellings(d, home).some((s) => mentions(command, s))) return 'deny_path';
      const name = path.basename(d);
      // A distinctive file name alone (`cd dir && cat name`) also counts.
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (
        !name.startsWith('.') &&
        /\.[A-Za-z0-9]+$/.test(name) &&
        new RegExp(`(^|[\\s'"/=<])${escaped}($|[\\s'";|&)>])`).test(command)
      )
        return 'deny_path';
    }
    const changesDir = /(^|[\s;&|(])(cd|pushd)\s/.test(command) || /\s-C\s/.test(command);
    for (const token of envTokens(command)) {
      const relative = !token.startsWith('/') && !/^(~|\$HOME|\$\{HOME\})\//.test(token);
      if (relative && changesDir) return 'env_file';
      if (!inside(resolve(token), guard.workspace)) return 'env_file';
    }
  }
  return null;
}

/** K-331: the SDK hooks of a skill-mode run (every tool call, and a skill's shell commands). */
export function credentialHooks(
  guard: CredentialGuard,
): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  const deny = (
    event: 'PreToolUse' | 'PreSkillShellCommand',
    tool: string,
    rule: CredentialRule,
  ) => {
    guard.onDenied?.({ tool, rule });
    return {
      hookSpecificOutput: {
        hookEventName: event,
        permissionDecision: 'deny',
        permissionDecisionReason: CREDENTIAL_DENIED_MESSAGE,
      },
    } as HookJSONOutput;
  };
  return {
    PreToolUse: [
      {
        onFailure: 'block',
        hooks: [
          async (input) => {
            if (input.hook_event_name !== 'PreToolUse') return {};
            const rule = credentialDenial(guard, input.tool_name, input.tool_input, input.cwd);
            return rule === null ? {} : deny('PreToolUse', input.tool_name, rule);
          },
        ],
      },
    ],
    PreSkillShellCommand: [
      {
        onFailure: 'block',
        hooks: [
          async (input) => {
            if (input.hook_event_name !== 'PreSkillShellCommand') return {};
            const rule = credentialDenial(guard, 'Bash', input.tool_input, input.cwd);
            return rule === null ? {} : deny('PreSkillShellCommand', input.tool_name, rule);
          },
        ],
      },
    ],
  };
}
