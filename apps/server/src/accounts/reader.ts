/**
 * K-333: the server's own READ of the application's nonprod test database, for an acquisition
 * only (never an agent tool, never the agent's path).
 *
 * The reader is a read-only SQL wrapper script `query.sh` in the workspace of a registered MCP
 * connection (the examples call it `sqlreader`). It is used instead of that connection's MCP
 * query tool because such a tool typically refuses personal columns, and the e-mail login and the
 * reset token are exactly that. The agent's own calls to the connection keep its checks.
 *
 * So this road goes around the connection's own query checks by design; a server turns it on
 * explicitly with `STUDIO_ACCOUNT_RAW_READ=1`. It is platform code only: never an agent tool,
 * never an MCP server or a prompt line of an agent (the prompt-injection boundary).
 *
 * Read only: `query.sh` is sqlreader's read-only wrapper, and every statement is checked here
 * first (`readOnlyProblem`). The nonprod database is chosen EXPLICITLY: the wrapper's env file
 * (`SQLREADER_ENV`) must be given (the connection's env or `STUDIO_ACCOUNT_SQLREADER_ENV`) and
 * exist; Studio never opens it (only the path is passed on). Values (e-mail, token) stay in
 * memory; a failure logs neither the SQL nor stderr (the SQL can carry an address).
 */
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import type { ExternalMcpServer } from '../providers/types.ts';
import { readOnlyProblem } from './sql.ts';

/** A raw read: rows keyed by the SELECT's aliases, or null when it did not run or was unusable. */
export interface TestDbReader {
  read(
    sql: string,
    database: string,
    signal?: AbortSignal,
  ): Promise<Array<Record<string, unknown>> | null>;
}

/** The wrapper prints FOR JSON as one value; this keeps a null column. */
export const JSON_SUFFIX = ' FOR JSON PATH, INCLUDE_NULL_VALUES';
export const READ_TIMEOUT_MS = 30_000;
const OUTPUT_MAX = 4 * 1024 * 1024;

/**
 * `query.sh`'s FOR JSON output: the JSON is the first non-empty line(s) (sqlcmd may split a long
 * value), ending at the first blank line; an empty result prints `NULL` or nothing → [].
 */
export function rowsFromJson(stdout: string): Array<Record<string, unknown>> {
  const block: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim() === '') {
      if (block.length > 0) break;
      continue;
    }
    block.push(line.trim());
    const joined = block.join('');
    if (joined.startsWith('[') || joined.startsWith('{')) {
      try {
        return asRows(JSON.parse(joined));
      } catch {
        // a long value split across lines: keep appending
      }
    }
  }
  const joined = block.join('').trim();
  if (joined.startsWith('[') || joined.startsWith('{')) return asRows(JSON.parse(joined));
  return [];
}

function asRows(value: unknown): Array<Record<string, unknown>> {
  const list = Array.isArray(value) ? value : [value];
  return list.filter(
    (row): row is Record<string, unknown> =>
      typeof row === 'object' && row !== null && !Array.isArray(row),
  );
}

export interface QueryShOptions {
  querySh: string;
  /** The wrapper's nonprod env file (a path; never opened here). */
  envFile: string;
  /** Environment of the child (the connection's resolved env on top of the server's). */
  env: Record<string, string>;
  cwd: string;
  timeoutMs?: number;
  maxRows?: number;
}

export class QueryShReader implements TestDbReader {
  readonly #o: QueryShOptions;

  constructor(options: QueryShOptions) {
    this.#o = options;
  }

  async read(
    sql: string,
    database: string,
    signal?: AbortSignal,
  ): Promise<Array<Record<string, unknown>> | null> {
    let statement = sql.trim();
    if (readOnlyProblem(statement) !== '' || !/^[A-Za-z0-9_]{1,64}$/.test(database)) return null;
    if (!/for\s+json/i.test(statement)) statement += JSON_SUFFIX;
    const args = [
      this.#o.querySh,
      '--max-text',
      '0',
      '--max-rows',
      String(this.#o.maxRows ?? 1000),
      '-d',
      database,
      statement,
    ];
    const stdout = await new Promise<string | null>((resolve) => {
      let out = '';
      let size = 0;
      let done = false;
      const finish = (value: string | null): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const child = spawn('bash', args, {
        cwd: this.#o.cwd,
        env: { ...this.#o.env, SQLREADER_ENV: this.#o.envFile },
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const onAbort = (): void => {
        child.kill('SIGKILL');
        finish(null);
      };
      const timer = setTimeout(onAbort, this.#o.timeoutMs ?? READ_TIMEOUT_MS);
      timer.unref();
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        size += chunk.length;
        if (size > OUTPUT_MAX) return onAbort();
        out += chunk;
      });
      child.once('error', () => finish(null));
      child.once('close', (code) => finish(code === 0 ? out : null));
    });
    if (stdout === null) return null;
    try {
      return rowsFromJson(stdout);
    } catch {
      return null;
    }
  }
}

/** Why the reader could not be built (a short code for the log; never a path or a value). */
export type ReaderProblem =
  | 'raw_read_not_approved'
  | 'connection_missing'
  | 'connection_disabled'
  | 'connection_not_stdio'
  | 'workspace_unknown'
  | 'query_sh_missing'
  | 'nonprod_env_missing';

/**
 * The sqlreader workspace of a stdio connection: its `cwd`, or the directory after a
 * `--directory` argument (`uv run --directory <dir> …`).
 */
export function workspaceOf(connection: {
  cwd: string | null;
  args: readonly string[];
}): string | null {
  const at = connection.args.indexOf('--directory');
  if (at >= 0 && at + 1 < connection.args.length) return connection.args[at + 1]!;
  return connection.cwd;
}

export interface ReaderSource {
  /** The registered connection by name (null: none), with its secrets already in place. */
  connection(name: string): Promise<{
    enabled: boolean;
    transport: string;
    cwd: string | null;
    args: string[];
    env: Record<string, string>;
    server: ExternalMcpServer | null;
  } | null>;
  /** Server process environment (PATH …). */
  processEnv(): Record<string, string>;
  /** `STUDIO_ACCOUNT_QUERY_SH`: an explicit wrapper path (else `<workspace>/query.sh`). */
  querySh?: string | undefined;
  /** `STUDIO_ACCOUNT_SQLREADER_ENV`: the wrapper's nonprod env file (else the connection's). */
  sqlReaderEnv?: string | undefined;
  /**
   * `STUDIO_ACCOUNT_RAW_READ=1`: the owner approved this read past sqlreader's MCP ticket gate
   * (`check_sql`). Off by default: without it no reader is built (`mcp_yok`), so Studio never
   * goes around sqlreader's gate on its own.
   */
  rawReadApproved?: boolean | undefined;
}

/** Builds the reader of a definition's connection, or says why not. */
export async function resolveReader(
  source: ReaderSource,
  connectionName: string,
): Promise<{ reader: QueryShReader } | { problem: ReaderProblem }> {
  if (source.rawReadApproved !== true) return { problem: 'raw_read_not_approved' };
  // An explicit wrapper (`STUDIO_ACCOUNT_QUERY_SH`) needs no registered connection; without it the
  // wrapper is found in the registered sqlreader connection's workspace.
  const connection = await source.connection(connectionName);
  let env: Record<string, string> = {};
  let workspace: string | null = null;
  if (connection && connection.enabled && connection.transport === 'stdio') {
    workspace = workspaceOf(connection);
    env =
      connection.server && connection.server.type === 'stdio'
        ? connection.server.env
        : connection.env;
  } else if (source.querySh === undefined) {
    if (!connection) return { problem: 'connection_missing' };
    if (!connection.enabled) return { problem: 'connection_disabled' };
    return { problem: 'connection_not_stdio' };
  }
  const querySh = source.querySh ?? (workspace ? path.join(workspace, 'query.sh') : null);
  if (querySh === null) return { problem: 'workspace_unknown' };
  if (!isFile(querySh)) return { problem: 'query_sh_missing' };
  const envFile = source.sqlReaderEnv ?? env.SQLREADER_ENV ?? '';
  if (envFile === '' || !isFile(envFile)) return { problem: 'nonprod_env_missing' };
  return {
    reader: new QueryShReader({
      querySh,
      envFile,
      env: { ...source.processEnv(), ...env },
      cwd:
        source.querySh !== undefined ? path.dirname(querySh) : (workspace ?? path.dirname(querySh)),
    }),
  };
}

function isFile(file: string): boolean {
  try {
    return existsSync(file) && statSync(file).isFile();
  } catch {
    return false;
  }
}
