/**
 * Read-only access to a local git working copy (7.3 §5, K-201). Studio never writes to a source
 * repository: no checkout, no index refresh, no fetch, no hook.
 *
 * - Only four plumbing/read subcommands run: `rev-parse`, `ls-tree`, `cat-file`, `log`
 *   (`GIT_READ_SUBCOMMANDS`; anything else throws before a process starts). Content is read from
 *   the COMMIT (`ls-tree HEAD` + `cat-file blob`), not from the working tree: uncommitted edits
 *   and untracked files (a local `.env`) are never seen.
 * - Hardening against a repository's own configuration (K-201): `core.fsmonitor=false` (a
 *   configured fsmonitor is a program git would start), `core.hooksPath=/dev/null`,
 *   `core.pager=cat` + `--no-pager`, `log.showSignature=false` (a signature check starts gpg),
 *   `--no-replace-objects`, `--literal-pathspecs`; system and global config are not read
 *   (`GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL=/dev/null`), so `safe.directory` is git's default:
 *   a repository owned by another user is refused ("dubious ownership" → `source_forbidden`).
 *   `GIT_OPTIONAL_LOCKS=0` (no opportunistic index write), `GIT_TERMINAL_PROMPT=0`,
 *   `GIT_CEILING_DIRECTORIES` = the parent of the source (a plain sub-directory of another
 *   repository is not taken for a repository). The process gets a minimal environment.
 * - Even so, a repository's config is code-adjacent input: only repositories the owner has
 *   reviewed and placed under `STUDIO_KNOWLEDGE_GIT_ROOTS` are read (K-200).
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SourceError } from './adapter.ts';

export const GIT_READ_SUBCOMMANDS = ['rev-parse', 'ls-tree', 'cat-file', 'log'] as const;
export type GitReadSubcommand = (typeof GIT_READ_SUBCOMMANDS)[number];

/** Options placed before every subcommand (K-201). */
export const GIT_SAFE_OPTIONS = [
  '--no-pager',
  '--no-replace-objects',
  '--literal-pathspecs',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.pager=cat',
  '-c',
  'log.showSignature=false',
  '-c',
  'core.untrackedCache=false',
  '-c',
  'gc.auto=0',
  '-c',
  'maintenance.auto=false',
  '-c',
  'protocol.allow=never',
] as const;

const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

const GIT_CANDIDATES = ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git'];
const GIT_TIMEOUT_MS = 30_000;
/** `ls-tree -r` of a big repository; past it the listing is refused (never half-read). */
export const GIT_OUTPUT_MAX = 64 * 1024 * 1024;

export class GitCommandError extends Error {
  override name = 'GitCommandError';
  /** Git refused the repository's ownership (`safe.directory`). */
  readonly dubiousOwnership: boolean;
  constructor(message: string, dubiousOwnership: boolean) {
    super(message);
    this.dubiousOwnership = dubiousOwnership;
  }
}

/** Runs ONE allowed git read in `cwd`; resolves stdout bytes. Tests inject their own. */
export type GitRunner = (
  cwd: string,
  args: readonly string[],
  options?: { signal?: AbortSignal | undefined; maxBytes?: number },
) => Promise<Buffer>;

/**
 * `log` options allowed (K-215): only reads with an explicit `--format`; nothing that writes a
 * file (`--output`), runs a program (`--ext-diff`, `--textconv`) or prints a diff body (`-p`).
 * Before `--` every other argument must be an object id.
 */
const LOG_FLAGS = new Set([
  '-1',
  '-z',
  '-E',
  '--numstat',
  '--no-renames',
  '--no-show-signature',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--no-relative',
  '--no-mailmap',
  '--diff-merges=first-parent',
  '--encoding=UTF-8',
]);
const LOG_VALUED = /^(?:--max-count=\d{1,6}|--format=[^\n]{1,200}|--grep=[^\n]{1,2000})$/;

export function assertLogArgs(args: readonly string[]): void {
  const end = args.indexOf('--');
  const before = end < 0 ? args.slice(1) : args.slice(1, end);
  let format = false;
  for (const arg of before) {
    if (arg.startsWith('--format=')) format = true;
    if (LOG_FLAGS.has(arg) || LOG_VALUED.test(arg)) continue;
    if (OBJECT_ID.test(arg)) continue;
    throw new Error('git log option not allowed');
  }
  if (!format) throw new Error('git log needs an explicit --format');
  if (
    before.includes('--numstat') &&
    !(before.includes('--no-ext-diff') && before.includes('--no-textconv'))
  )
    throw new Error('git log --numstat needs --no-ext-diff --no-textconv');
}

export function assertReadOnly(args: readonly string[]): GitReadSubcommand {
  const sub = args[0];
  if (!GIT_READ_SUBCOMMANDS.includes(sub as GitReadSubcommand))
    throw new Error(`git subcommand not allowed: ${String(sub)}`);
  if (sub === 'log') assertLogArgs(args);
  return sub as GitReadSubcommand;
}

/** The environment a git read runs with (nothing of Studio's own environment). */
export function gitEnv(cwd: string): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
    HOME: os.tmpdir(),
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_CEILING_DIRECTORIES: path.dirname(cwd),
  };
}

export function systemGitRunner(gitPath?: string): GitRunner {
  const git = gitPath ?? GIT_CANDIDATES.find((file) => existsSync(file)) ?? null;
  return (cwd, args, options = {}) => {
    try {
      assertReadOnly(args);
    } catch (err) {
      return Promise.reject(err as Error);
    }
    if (git === null) return Promise.reject(new SourceError('source_unreachable', 'git missing'));
    return new Promise((resolve, reject) => {
      execFile(
        git,
        [...GIT_SAFE_OPTIONS, ...args],
        {
          cwd,
          env: gitEnv(cwd),
          encoding: 'buffer',
          timeout: GIT_TIMEOUT_MS,
          maxBuffer: options.maxBytes ?? GIT_OUTPUT_MAX,
          windowsHide: true,
          ...(options.signal ? { signal: options.signal } : {}),
        },
        (err, stdout, stderr) => {
          if (err) {
            const text = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? '');
            // Only the first line, and never file content: stderr of these reads names paths.
            reject(
              new GitCommandError(
                text.split('\n')[0]!.slice(0, 200),
                /dubious ownership/i.test(text),
              ),
            );
            return;
          }
          resolve(stdout);
        },
      );
    });
  };
}

/* --------------------------------------------------------------- readers */

export interface TreeEntry {
  mode: string;
  type: 'blob' | 'commit' | 'tree';
  /** Object id (sha1 or sha256 hex). */
  object: string;
  /** Bytes; null for a submodule. */
  size: number | null;
  /** Repository-relative, `/` separated, as git stores it. */
  path: string;
}

/** Parses `git ls-tree -r -l -z` output. */
export function parseLsTree(output: Buffer | string): TreeEntry[] {
  const text = typeof output === 'string' ? output : output.toString('utf8');
  const out: TreeEntry[] = [];
  for (const record of text.split('\0')) {
    if (record === '') continue;
    const match = /^(\d{6}) (blob|commit|tree) ([0-9a-f]+) +(-|\d+)\t([\s\S]+)$/.exec(record);
    if (!match || !OBJECT_ID.test(match[3]!)) continue;
    out.push({
      mode: match[1]!,
      type: match[2] as TreeEntry['type'],
      object: match[3]!,
      size: match[4] === '-' ? null : Number(match[4]),
      path: match[5]!,
    });
  }
  return out;
}

export interface RepoHead {
  /** Real path of the working copy's top level (= the source directory). */
  dir: string;
  commit: string;
}

/** Read-only view of one authorised repository. */
export class GitReader {
  readonly #run: GitRunner;

  constructor(run: GitRunner) {
    this.#run = run;
  }

  async #git(
    dir: string,
    args: readonly string[],
    signal?: AbortSignal,
    maxBytes?: number,
  ): Promise<Buffer> {
    try {
      return await this.#run(dir, args, { signal, ...(maxBytes ? { maxBytes } : {}) });
    } catch (err) {
      if (err instanceof SourceError) throw err;
      if (err instanceof GitCommandError && err.dubiousOwnership)
        throw new SourceError('source_forbidden', 'repository owned by another user');
      if (signal?.aborted) throw new SourceError('source_unreachable', 'aborted');
      throw new SourceError('source_invalid', 'git read failed');
    }
  }

  /**
   * The source directory must BE a working copy's top level, and its git directories must lie
   * in an authorised root (a `.git` file may point elsewhere). Returns the HEAD commit.
   */
  async head(
    dir: string,
    inRoots: (real: string) => Promise<boolean>,
    signal?: AbortSignal,
  ): Promise<RepoHead> {
    const lines = (
      await this.#git(
        dir,
        ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'],
        signal,
      )
    )
      .toString('utf8')
      .split('\n')
      .map((line) => line.trim());
    const [top, gitDir, common] = lines;
    if (!top || !gitDir || !common) throw new SourceError('source_invalid');
    const real = async (p: string): Promise<string> =>
      realpath(path.isAbsolute(p) ? p : path.resolve(dir, p)).catch(() => {
        throw new SourceError('source_invalid');
      });
    if ((await real(top)) !== dir) throw new SourceError('source_invalid', 'not the top level');
    for (const p of [gitDir, common])
      if (!(await inRoots(await real(p))))
        throw new SourceError('source_forbidden', 'git directory outside the authorised roots');
    const commit = (
      await this.#git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], signal)
    )
      .toString('utf8')
      .trim();
    if (!OBJECT_ID.test(commit)) throw new SourceError('source_invalid', 'no commit');
    return { dir, commit };
  }

  async tree(repo: RepoHead, signal?: AbortSignal): Promise<TreeEntry[]> {
    return parseLsTree(
      await this.#git(repo.dir, ['ls-tree', '-r', '-l', '-z', '--full-tree', repo.commit], signal),
    );
  }

  /** One path's tree entry at the commit, or null. */
  async entry(repo: RepoHead, file: string, signal?: AbortSignal): Promise<TreeEntry | null> {
    const found = parseLsTree(
      await this.#git(
        repo.dir,
        ['ls-tree', '-l', '-z', '--full-tree', repo.commit, '--', file],
        signal,
      ),
    );
    return found.find((e) => e.path === file) ?? null;
  }

  /** One blob's bytes (`maxBytes` bounds the read). */
  async blob(
    repo: RepoHead,
    object: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    if (!OBJECT_ID.test(object)) throw new SourceError('item_unreadable');
    try {
      return await this.#git(repo.dir, ['cat-file', 'blob', object], signal, maxBytes + 1);
    } catch (err) {
      if (err instanceof SourceError && err.code === 'source_invalid')
        throw new SourceError('item_unreadable');
      throw err;
    }
  }

  /**
   * Commits reachable from the read commit whose message matches `grep` (POSIX ERE), newest
   * first, with the files each touched and its line counts (`--numstat`; a merge against its
   * first parent). No diff body is ever read. At most `max` commits: `complete` is false when the
   * history has more.
   */
  async changeLog(
    repo: RepoHead,
    grep: string,
    max: number,
    signal?: AbortSignal,
  ): Promise<{ commits: LogCommit[]; complete: boolean }> {
    const out = (
      await this.#git(
        repo.dir,
        [
          'log',
          '-z',
          '--no-show-signature',
          '--no-ext-diff',
          '--no-textconv',
          '--no-color',
          '--no-relative',
          '--no-renames',
          '--no-mailmap',
          '--encoding=UTF-8',
          '--numstat',
          '--diff-merges=first-parent',
          `--max-count=${max + 1}`,
          '-E',
          `--grep=${grep}`,
          '--format=%x1e%H%x1f%P%x1f%cI%x1f%B%x1f',
          repo.commit,
          '--',
        ],
        signal,
      )
    ).toString('utf8');
    const commits = parseChangeLog(out);
    return { commits: commits.slice(0, max), complete: commits.length <= max };
  }

  /** The last commit that touched `file` (id + ISO committer time), or null. */
  async lastCommit(
    repo: RepoHead,
    file: string,
    signal?: AbortSignal,
  ): Promise<{ commit: string; at: string } | null> {
    const out = (
      await this.#git(
        repo.dir,
        ['log', '-1', '--no-show-signature', '--format=%H%x1f%cI', repo.commit, '--', file],
        signal,
      )
    )
      .toString('utf8')
      .trim();
    const [commit, at] = out.split('\x1f');
    if (!commit || !OBJECT_ID.test(commit) || !at) return null;
    const parsed = new Date(at);
    return { commit, at: Number.isNaN(parsed.getTime()) ? at : parsed.toISOString() };
  }
}

export interface LogFile {
  path: string;
  /** Lines added / deleted; null for a binary file. */
  added: number | null;
  deleted: number | null;
}

export interface LogCommit {
  commit: string;
  merge: boolean;
  /** ISO committer time. */
  at: string;
  /** Full message (subject + body). Company content: never logged. */
  message: string;
  files: LogFile[];
}

/**
 * Parses `git log -z --numstat --format=%x1e%H%x1f%P%x1f%cI%x1f%B%x1f` output: records start with
 * 0x1e; after the message's closing 0x1f come NUL-terminated `added<TAB>deleted<TAB>path` entries.
 */
export function parseChangeLog(output: string): LogCommit[] {
  const out: LogCommit[] = [];
  for (const record of output.split('\x1e')) {
    if (record.trim() === '' || record === '\0') continue;
    const parts = record.split('\x1f');
    if (parts.length < 5) continue;
    const [commit, parents, at] = parts as [string, string, string];
    if (!OBJECT_ID.test(commit)) continue;
    const message = parts.slice(3, -1).join('\x1f').trim();
    const tail = parts[parts.length - 1]!;
    const files: LogFile[] = [];
    for (const entry of tail.split('\0')) {
      const match = /^\n?(-|\d+)\t(-|\d+)\t([\s\S]+)$/.exec(entry);
      if (!match) continue;
      files.push({
        path: match[3]!,
        added: match[1] === '-' ? null : Number(match[1]),
        deleted: match[2] === '-' ? null : Number(match[2]),
      });
    }
    const parsed = new Date(at);
    out.push({
      commit,
      merge: parents.trim().split(/\s+/).length > 1,
      at: Number.isNaN(parsed.getTime()) ? at : parsed.toISOString(),
      message,
      files,
    });
  }
  return out;
}
