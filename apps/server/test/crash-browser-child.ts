/**
 * C-04 regression helper (run as a child process by faz71-backend.test.ts, never by vitest
 * itself): a real Chromium session with tracing types a fixture password, prints `READY`, then
 * waits to be killed. The parent kills it with SIGKILL, like a crashed server.
 *
 * argv: <artifactsRoot> <workDir> <password>
 */
import { DEFAULT_BROWSER_CONFIG } from '@studio/contracts';
import { createBrowserEngine } from '../src/execution/browser/index.ts';
import { callOptions, policyFor, startSites } from './browser-helpers.ts';

const [artifactsRoot, workDir, password] = process.argv.slice(2);
if (!artifactsRoot || !workDir || !password)
  throw new Error('usage: <artifactsRoot> <workDir> <password>');

const sites = await startSites();
const engine = createBrowserEngine({ artifactsRoot });
const session = await engine.createSession({
  runId: 'crash-run',
  config: { ...DEFAULT_BROWSER_CONFIG, trace: true },
  policy: policyFor(sites),
  workDir,
});
const o = callOptions();
await session.open(`${sites.app.origin}/login`, o);
await session.act({ action: 'fill', target: { locator: { label: 'Parola' } }, value: password }, o);
await session.act(
  { action: 'click', target: { locator: { role: 'button', name: 'Giriş yap' } } },
  o,
);
process.stdout.write('READY\n');
// Until killed.
setInterval(() => {}, 60_000);
