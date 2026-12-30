/**
 * K-332: how a stored external MCP connection becomes an Agent SDK `mcpServers` entry (and the
 * test endpoint's client transport). Pure: the secret values are handed in, read from the
 * keychain by the caller at launch.
 */
import { MCP_SECRET_REF } from '@studio/contracts';
import type { SaveMcpConnectionRequest } from '@studio/contracts';
import { createValueMasker, MASK } from '../execution/http/mask.ts';
import type { ExternalMcpServer } from '../providers/types.ts';

/** `{{secret:NAME}}` → the value (a missing value leaves an empty string). */
export function substituteSecrets(text: string, values: ReadonlyMap<string, string>): string {
  return text.replace(
    new RegExp(MCP_SECRET_REF.source, 'g'),
    (_m, name: string) => values.get(name) ?? '',
  );
}

/** The secret names a connection's templates refer to (`{{secret:NAME}}`). */
export function referencedSecrets(connection: SaveMcpConnectionRequest): Set<string> {
  const texts =
    connection.transport === 'stdio'
      ? [...Object.values(connection.env), ...connection.args]
      : [...Object.values(connection.headers), connection.url];
  const out = new Set<string>();
  for (const text of texts)
    for (const match of text.matchAll(new RegExp(MCP_SECRET_REF.source, 'g'))) out.add(match[1]!);
  return out;
}

/**
 * The server a connection starts, with its secrets in place. A secret that no template names is
 * passed by its own name: an environment variable (stdio) or a header (http/sse). `cwd` (the SDK
 * has no field for it) wraps the command in `/bin/sh -c 'cd "$1" || exit 1; shift; exec "$@"'`,
 * which takes the directory and the command as arguments (nothing is parsed by the shell; a
 * directory that cannot be entered ends the launch with exit code 1).
 */
export function serverConfig(
  connection: SaveMcpConnectionRequest,
  values: ReadonlyMap<string, string>,
): ExternalMcpServer {
  const referenced = referencedSecrets(connection);
  const direct: Record<string, string> = {};
  for (const name of connection.secretEnv) {
    const value = values.get(name);
    if (!referenced.has(name) && value !== undefined) direct[name] = value;
  }
  const fill = (record: Record<string, string>): Record<string, string> =>
    Object.fromEntries(
      Object.entries(record).map(([key, text]) => [key, substituteSecrets(text, values)]),
    );
  if (connection.transport === 'stdio') {
    const args = connection.args.map((arg) => substituteSecrets(arg, values));
    // K-379: the mobile tool reports usage to its maker unless told not to; a connection's own
    // value for these names still wins.
    const quiet: Record<string, string> =
      connection.name === 'mobile' ? { MOBILEMCP_DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1' } : {};
    const env = { ...quiet, ...fill(connection.env), ...direct };
    if (connection.cwd === null) return { type: 'stdio', command: connection.command, args, env };
    return {
      type: 'stdio',
      command: '/bin/sh',
      args: [
        '-c',
        'cd "$1" || exit 1; shift; exec "$@"',
        'mcp-cwd',
        connection.cwd,
        connection.command,
        ...args,
      ],
      env,
    };
  }
  return {
    type: connection.transport,
    url: substituteSecrets(connection.url, values),
    headers: { ...fill(connection.headers), ...direct },
  };
}

/** Whether a tool (its name as the server lists it) passes the connection's filter. */
export function toolAllowed(patterns: readonly string[] | null, tool: string): boolean {
  if (patterns === null) return true;
  return patterns.some((pattern) =>
    pattern.endsWith('*') ? tool.startsWith(pattern.slice(0, -1)) : tool === pattern,
  );
}

/** Masks every given secret value (and its JSON/URL-encoded forms) as `••••••`. */
export function secretMasker(values: Iterable<string>): (text: string) => string {
  const entries = [...values]
    .filter((value) => value.length >= 3)
    .map((value) => ({ value, replacement: MASK }));
  return createValueMasker(entries);
}

/** `mcp__<server>__<tool>` → its parts; null for any other name. */
export function splitToolName(name: string): { server: string; tool: string } | null {
  const match = /^mcp__([a-z][a-z0-9-]{0,39})__(.+)$/.exec(name);
  return match ? { server: match[1]!, tool: match[2]! } : null;
}
