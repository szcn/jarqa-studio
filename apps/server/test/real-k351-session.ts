/**
 * K-351, real check (no fakes): the bundled Playwright MCP server with a stored session.
 * Usage: node apps/server/test/real-k351-session.ts [port=8890]
 * A local page gives a cookie on the first visit. Run 1 has no stored session; run 2 must arrive
 * with the cookie; then the site forgets the session (expiry) and run 3 gets a new one. Prints
 * counts and yes/no only; the cookie value is never printed.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SkillSessions, sessionCounts } from '../src/agents/skill-session.ts';
import { playwrightMcp } from '../src/agents/skill-workspace.ts';

const port = Number(process.argv[2] ?? 8890);
const root = mkdtempSync(path.join(os.tmpdir(), 'k351-'));
const valid = new Set<string>();
const seen: boolean[] = [];
const server = http.createServer((req, res) => {
  if (req.url !== '/') return void res.writeHead(404).end();
  const sid = /(?:^|;\s*)sid=([a-f0-9]+)/.exec(req.headers.cookie ?? '')?.[1];
  const known = sid !== undefined && valid.has(sid);
  seen.push(known);
  if (known)
    return void res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>GIRIS-ACIK</h1>');
  const fresh = randomBytes(16).toString('hex');
  valid.add(fresh);
  res
    .writeHead(200, { 'content-type': 'text/html', 'set-cookie': `sid=${fresh}; HttpOnly; Path=/` })
    .end('<h1>GIRIS-YOK</h1>');
});
await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${port}`;
const sessions = new SkillSessions(path.join(root, 'skill-sessions'));

async function run(label: string): Promise<void> {
  // The live combination (25.12): K351_SHARED=1 (environment not known), K351_HEADED=1,
  // K351_PROXY_PORT=<socks5 port> (local addresses bypass it), K351_SECRETS=1 (`--secrets`).
  const plan = process.env.K351_SHARED === '1' ? sessions.shared() : sessions.forEnvironment(base)!;
  const proxyPort = Number(process.env.K351_PROXY_PORT ?? 0);
  const secretsFile = path.join(root, 'secrets.env');
  if (process.env.K351_SECRETS === '1')
    writeFileSync(secretsFile, 'SYNTH_NAME=synthetic-value\n', { mode: 0o600 });
  const command = playwrightMcp({
    workspace: path.join(root, 'ws'),
    proxy: proxyPort > 0 ? { kind: 'socks5', host: '127.0.0.1', port: proxyPort } : null,
    session: plan,
    ...(process.env.K351_HEADED === '1' ? { headed: true } : {}),
    ...(process.env.K351_SECRETS === '1' ? { secretsFile } : {}),
  });
  if (command === null) throw new Error('Playwright MCP is not installed');
  const client = new Client({ name: 'k351', version: '1' });
  await client.connect(
    new StdioClientTransport({
      command: command.command,
      args: command.args,
      env: { ...(process.env as Record<string, string>), ...command.env },
      stderr: 'ignore',
    }),
  );
  const before = seen.length;
  const result = await client.callTool({
    name: 'browser_navigate',
    arguments: { url: `${base}/` },
  });
  const text = JSON.stringify(result);
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const tools = (await client.listTools()).tools.map((tool) => tool.name);
  await client.close();
  const stat = statSync(plan.file);
  const stored = readFileSync(plan.file, 'utf8');
  process.stdout.write(
    `${JSON.stringify({
      label,
      startedWithStoredSession: plan.load,
      firstRequestLoggedIn: seen[before],
      fileMode: (stat.mode & 0o777).toString(8),
      counts: sessionCounts(stored),
      valueInToolResult: [...valid].some((sid) => text.includes(sid)),
      cookieToolsOffered: tools.filter((name) => /cookie|storage_state/.test(name)).length,
    })}\n`,
  );
}

try {
  await run('1 ilk giriş');
  await run('2 saklı oturumla');
  valid.clear(); // the site forgets every session: an expired login
  await run('3 süresi dolmuş');
  await run('4 yenilenen oturumla');
  process.stdout.write(
    `${JSON.stringify({
      listed: sessions.list().length,
      deleted: sessions.remove(),
      left: sessions.list().length,
    })}\n`,
  );
} finally {
  server.close();
  rmSync(root, { recursive: true, force: true });
}
