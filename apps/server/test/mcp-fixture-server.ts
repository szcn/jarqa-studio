/**
 * K-332 test fixture: a tiny stdio MCP server (official SDK). Tools:
 * - `echo`: returns its text (and appends it to `FIXTURE_RECEIVED_FILE` when that is set);
 * - `show_env`: returns `<NAME>=<value>` of an environment variable (to prove what the launch gave);
 * - `cwd`: the working directory.
 * Synthetic only; started by the tests with `node <this file>`.
 */
import { appendFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'studio-fixture', version: '0.0.1' });

server.registerTool(
  'echo',
  { description: 'Metni aynen döndürür', inputSchema: { text: z.string() } },
  async ({ text }) => {
    // K-341: what the server really received, for the tests that prove a value was put in place.
    if (process.env.FIXTURE_RECEIVED_FILE)
      appendFileSync(process.env.FIXTURE_RECEIVED_FILE, `${text}\n`, { mode: 0o600 });
    return { content: [{ type: 'text', text }] };
  },
);
server.registerTool(
  'show_env',
  { description: 'Bir ortam değişkenini gösterir', inputSchema: { name: z.string() } },
  async ({ name }) => ({ content: [{ type: 'text', text: `${name}=${process.env[name] ?? ''}` }] }),
);
server.registerTool('cwd', { description: 'Çalışma dizini' }, async () => ({
  content: [{ type: 'text', text: process.cwd() }],
}));

if (process.env.FIXTURE_FAIL === '1') {
  process.stderr.write(`açılış hatası: ${process.env.FIXTURE_TOKEN ?? ''}\n`);
  process.exit(3);
}
await server.connect(new StdioServerTransport());
