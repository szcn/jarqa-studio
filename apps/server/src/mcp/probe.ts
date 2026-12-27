/**
 * K-332: `POST /api/mcp-connections/:id/test`. Starts the connection's server the way a run does
 * (same environment, same secrets from the keychain), lists its tools through the official MCP
 * client, and stops it. Every text that leaves here (error, stderr tail) is masked: the
 * connection's secret values, then `redact`.
 */
import type { Readable } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { McpConnectionTestResponse, SaveMcpConnectionRequest } from '@studio/contracts';
import { redact } from '../providers/redact.ts';
import { secretMasker, serverConfig, toolAllowed } from './launch.ts';

export const PROBE_TIMEOUT_MS = 90_000;
const STDERR_TAIL = 2000;
const TOOLS_MAX = 500;

export interface ProbeOptions {
  /** The process environment a stdio server starts with (the one Claude Code gives it). */
  env: Record<string, string>;
  /** Working directory of a stdio server without its own `cwd`. */
  defaultCwd: string;
  timeoutMs?: number;
  clientVersion: string;
}

function errorCode(err: unknown, timedOut: boolean): string {
  if (timedOut) return 'timeout';
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'ENOENT' || code === 'EACCES') return 'spawn';
  const name = err instanceof Error ? err.name : '';
  if (/Streamable|SSE|Http/i.test(name)) return 'http';
  if (/ECONNREFUSED|ENOTFOUND|fetch failed/i.test(err instanceof Error ? err.message : ''))
    return 'http';
  return 'protocol';
}

export async function probeConnection(
  connection: SaveMcpConnectionRequest,
  values: ReadonlyMap<string, string>,
  missingSecrets: string[],
  options: ProbeOptions,
): Promise<McpConnectionTestResponse> {
  const started = Date.now();
  const mask = secretMasker(values.values());
  const clean = (text: string): string => redact(mask(text), 2000);
  // The client transport takes the working directory itself (no shell wrapper).
  const config = serverConfig(
    connection.transport === 'stdio' ? { ...connection, cwd: null } : connection,
    values,
  );
  let stderr = '';
  let transport: Transport;
  if (config.type === 'stdio') {
    const stdio = new StdioClientTransport({
      command: config.command,
      args: config.args,
      env: { ...options.env, ...config.env },
      cwd:
        connection.transport === 'stdio' && connection.cwd !== null
          ? connection.cwd
          : options.defaultCwd,
      stderr: 'pipe',
    });
    (stdio.stderr as Readable | null)?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_TAIL);
    });
    transport = stdio;
  } else {
    const url = new URL(config.url);
    const headers = config.headers;
    transport =
      config.type === 'http'
        ? new StreamableHTTPClientTransport(url, { requestInit: { headers } })
        : new SSEClientTransport(url, {
            requestInit: { headers },
            eventSourceInit: {
              fetch: (input, init) =>
                fetch(input, {
                  ...init,
                  headers: { ...(init?.headers as Record<string, string>), ...headers },
                }),
            },
          });
  }
  const client = new Client({ name: 'jarqa-studio', version: options.clientVersion });
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const deadline = AbortSignal.timeout(timeoutMs);
  const base = {
    serverName: null,
    serverVersion: null,
    toolCount: 0,
    tools: [],
    missingSecrets,
  };
  try {
    await client.connect(transport, { signal: deadline, timeout: timeoutMs });
    const tools: McpConnectionTestResponse['tools'] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor !== undefined ? { cursor } : {}, {
        signal: deadline,
        timeout: timeoutMs,
      });
      for (const tool of page.tools) {
        if (tools.length >= TOOLS_MAX) break;
        tools.push({
          name: tool.name.slice(0, 200),
          description: clean(tool.description ?? '').slice(0, 500),
          allowed: toolAllowed(connection.toolsAllow, tool.name),
        });
      }
      cursor = page.nextCursor;
    } while (cursor !== undefined && tools.length < TOOLS_MAX);
    const server = client.getServerVersion();
    return {
      ...base,
      ok: true,
      durationMs: Date.now() - started,
      serverName: server?.name ? clean(server.name).slice(0, 200) : null,
      serverVersion: server?.version ? clean(server.version).slice(0, 100) : null,
      toolCount: tools.length,
      tools,
      errorCode: null,
      error: null,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const tail = stderr.trim() !== '' ? ` · stderr: ${stderr.trim().slice(-800)}` : '';
    return {
      ...base,
      ok: false,
      durationMs: Date.now() - started,
      errorCode: errorCode(err, deadline.aborted),
      error: clean(`${message}${tail}`),
    };
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  }
}
