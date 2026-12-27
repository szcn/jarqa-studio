/**
 * K-355 gerçek duman: skill kipinde canlı izleme kareleri.
 *
 * (1) Web: gerçek Playwright MCP, oturum betiği (K-351) ile BİRLİKTE kare betiği; sayfa değişince
 *     kare ve sıra değişiyor mu, değişmeyince sıra aynı mı, ajanın araçları etkileniyor mu.
 * (2) Android (isteğe bağlı, `K355_DEVICE=emulator-5554`): gerçek `adb` ile kare, boyut ve süre.
 *     Cihazda hiçbir şey değiştirilmez (yalnız ekran okunur).
 * Model çağrısı yok. Yerel sayfa için port: varsayılan 8890.
 *
 * Çalıştırma: `cd apps/server && node test/real-k355-frames.ts [port=8890]`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SkillFrames } from '../src/agents/skill-frames.ts';
import { SkillSessions } from '../src/agents/skill-session.ts';
import { playwrightMcp } from '../src/agents/skill-workspace.ts';

const port = Number(process.argv[2] ?? 8890);
const RUN = '11111111-1111-4111-8111-111111111111';
const EXPERT = '22222222-2222-4222-8222-222222222222';
const root = mkdtempSync(path.join(tmpdir(), 'studio-k355-'));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let served = 0;
const server = http.createServer((_req, res) => {
  served += 1;
  res
    .writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'k355=1; Path=/' })
    .end(`<title>Sayfa ${served}</title><h1 style="font-size:120px">SAYFA-${served}</h1>`);
});
await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));

const frames = new SkillFrames({ dir: path.join(root, 'frames') });
const sessions = new SkillSessions(path.join(root, 'sessions'));
const plan = frames.plan({ agentRunId: EXPERT, rootRunId: RUN, mobile: false });
const session = sessions.forEnvironment(`http://127.0.0.1:${port}`);
if (plan === null || session === null) throw new Error('plan');
const command = playwrightMcp({
  workspace: path.join(root, 'ws'),
  proxy: null,
  session,
  frames: plan,
  ...(process.env.K355_HEADED === '1' ? { headed: true } : {}),
});
if (command === null) throw new Error('Playwright MCP is not installed');
const client = new Client({ name: 'k355', version: '1' });
const ask = () => frames.frame({ testRunId: 't', agentRunIds: [RUN], live: true });
const report: Record<string, unknown> = {};
try {
  await client.connect(
    new StdioClientTransport({
      command: command.command,
      args: command.args,
      env: { ...(process.env as Record<string, string>), ...(command.env ?? {}) },
      stderr: 'pipe',
    }),
  );
  report.beforeAnyPage = (await ask()) === null;
  const started = Date.now();
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: `http://127.0.0.1:${port}/` },
  });
  let first = await ask();
  while (first === null && Date.now() - started < 8000) {
    await wait(100);
    first = await ask();
  }
  report.firstFrameMs = Date.now() - started;
  report.firstIsJpeg =
    first !== null && first.contentType === 'image/jpeg' && first.body[0] === 0xff;
  report.firstBytes = first?.body.length ?? 0;
  await wait(2500);
  const still = await ask();
  report.unchangedPageSameSequence =
    still !== null && first !== null && still.sequence === first.sequence;
  const moved = Date.now();
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: `http://127.0.0.1:${port}/b` },
  });
  let next = await ask();
  while (
    next !== null &&
    first !== null &&
    next.sequence === first.sequence &&
    Date.now() - moved < 8000
  ) {
    await wait(100);
    next = await ask();
  }
  report.changedPageNewSequence =
    next !== null && first !== null && next.sequence === first.sequence + 1;
  report.changeSeenAfterMs = Date.now() - moved;
  report.changedBody = next !== null && first !== null && !next.body.equals(first.body);
  const snapshot = await client.callTool({ name: 'browser_snapshot', arguments: {} });
  report.agentToolsStillWork =
    snapshot.isError !== true && JSON.stringify(snapshot.content).includes('SAYFA-');
  await wait(1500);
  report.sessionSaved = sessions.list().some((stored) => stored.cookies > 0);
} finally {
  await client.close().catch(() => undefined);
  server.close();
}
report.afterBrowserClosedLastFrameStays =
  (await frames.frame({ testRunId: 't', agentRunIds: [RUN], live: false })) !== null;

const device = process.env.K355_DEVICE;
if (device !== undefined) {
  frames.note({
    agentRunId: EXPERT,
    rootRunId: RUN,
    tool: 'mobile:mobile_take_screenshot',
    device,
  });
  const times: number[] = [];
  let last = await ask();
  for (let i = 0; i < 4; i += 1) {
    await wait(1100);
    const at = Date.now();
    last = await ask();
    times.push(Date.now() - at);
  }
  report.android = {
    contentType: last?.contentType ?? null,
    bytes: last?.body.length ?? 0,
    sequence: last?.sequence ?? null,
    captureMs: times,
  };
}
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
const ok =
  report.beforeAnyPage === true &&
  report.firstIsJpeg === true &&
  report.unchangedPageSameSequence === true &&
  report.changedPageNewSequence === true &&
  report.agentToolsStillWork === true &&
  (device === undefined || (report.android as { bytes: number }).bytes > 0);
process.stdout.write(`${ok ? 'K-355 GERÇEK DUMAN: GEÇTİ' : 'K-355 GERÇEK DUMAN: KALDI'}\n`);
rmSync(root, { recursive: true, force: true });
process.exitCode = ok ? 0 : 1;
