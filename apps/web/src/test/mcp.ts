import type {
  McpConnection,
  McpConnectionListResponse,
  McpConnectionTestResponse,
} from '@studio/contracts';

/** Test helpers only: synthetic MCP connections (K-332). No real server, command or secret. */

const AT = '2026-12-21T10:00:00.000Z';

export function stdioConnection(
  id = 'mcp-1',
  over: Partial<Extract<McpConnection, { transport: 'stdio' }>> = {},
): McpConnection {
  return {
    id,
    transport: 'stdio',
    name: 'fixture',
    title: 'Fixture MCP',
    description: 'Deneme sunucusu (sentetik)',
    enabled: true,
    secretEnv: ['FIXTURE_TOKEN'],
    scope: { agents: 'executors', orchestrator: false },
    toolsAllow: null,
    command: 'node',
    args: ['fixture-server.ts'],
    cwd: null,
    env: { FIXTURE_MODE: 'deneme' },
    origin: 'api',
    secretsSet: [],
    createdAt: AT,
    updatedAt: AT,
    ...over,
  };
}

export function httpConnection(
  id = 'mcp-2',
  over: Partial<Extract<McpConnection, { transport: 'http' }>> = {},
): McpConnection {
  return {
    id,
    transport: 'http',
    name: 'uzak',
    title: 'Uzak MCP',
    description: '',
    enabled: false,
    secretEnv: [],
    scope: { agents: ['ui-test-expert'], orchestrator: true },
    toolsAllow: ['list_*', 'query'],
    url: 'http://127.0.0.1:8893/mcp',
    headers: { 'X-Kipi': 'deneme' },
    origin: 'file',
    secretsSet: [],
    createdAt: AT,
    updatedAt: AT,
    ...over,
  };
}

export function mcpList(
  items: McpConnection[] = [],
  policy: Partial<McpConnectionListResponse['policy']> = {},
): McpConnectionListResponse {
  return { items, policy: { attached: true, guards: 'off', withGuards: false, ...policy } };
}

export function mcpTestResult(
  over: Partial<McpConnectionTestResponse> = {},
): McpConnectionTestResponse {
  return {
    ok: true,
    durationMs: 640,
    serverName: 'studio-fixture',
    serverVersion: '0.0.1',
    toolCount: 2,
    tools: [
      { name: 'echo', description: 'Metni aynen döndürür', allowed: true },
      { name: 'show_env', description: 'Bir ortam değişkenini gösterir', allowed: false },
    ],
    missingSecrets: [],
    errorCode: null,
    error: null,
    ...over,
  };
}
