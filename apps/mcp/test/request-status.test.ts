/**
 * K-453: `get_run_status {conversationId}` isteğin bütün koşularını birlikte söyler, sonucu raporun
 * kararıdır. Karşı taraf en yeni koşuya bakıp "geçti" diyemez. Sahte Studio.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { Json } from '../src/findings.js';
import { outcome } from './outcome.js';

const TOKEN = 'test-ana-belirtec-0123456789abcdef';
const NONE = { total: 0, passed: 0, failed: 0, blocked: 0, inconclusive: 0, error: 0 };

const mkRun = (id: string, minute: number, change: Json): Json => ({
  id,
  conversationId: 'conv-1',
  jiraKey: 'ABC-7',
  title: id === 'run-ui' ? 'Arayüz testi' : 'API testi',
  state: 'completed',
  result: null,
  environment: { name: 'deneme ortamı' },
  createdAt: `2027-01-01T09:0${minute}:00.000Z`,
  startedAt: `2027-01-01T09:0${minute}:00.000Z`,
  finishedAt: `2027-01-01T09:0${minute + 1}:00.000Z`,
  ...change,
  counts: { ...NONE, ...change.counts },
});
const FAILED = mkRun('run-ui', 1, {
  verdict: 'failed',
  verdictLabel: 'Başarısız',
  verdictReason: '1 test başarısız.',
  counts: { total: 2, passed: 1, failed: 1 },
});
const PASSED = mkRun('run-api', 4, {
  verdict: 'passed',
  verdictLabel: 'Geçti',
  counts: { total: 3, passed: 3 },
});
const running = (run: Json): Json => ({ ...run, state: 'running', finishedAt: null });

const ASKED = { role: 'user', status: 'completed', parts: [{ type: 'text', text: 'test et' }] };
const world = {
  runs: [] as Json[],
  over: {} as Json,
  questions: [] as Json[],
  messages: [] as Json[],
  reads: 0,
};
let studio: Server;
let mcp: Server;
let base = '';

beforeAll(async () => {
  studio = createServer((req, res) => {
    const p = new URL(req.url ?? '/', 'http://x').pathname;
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (p === '/api/conversations/conv-1/outcome') {
      world.reads += 1;
      return json(outcome(world.runs, world.over));
    }
    if (p === '/api/conversations/conv-1/workspace') return json({ questions: world.questions });
    if (p === '/api/conversations/conv-1')
      return json({ conversation: { id: 'conv-1' }, messages: world.messages });
    const m = /^\/api\/test-runs\/([^/]+)(\/[\w.]+)?$/.exec(p);
    const run = world.runs.find((r) => r.id === m?.[1]);
    if (!m || !run) return json({ error: { message: 'yok' } }, 404);
    const cases: Json[] = [
      {
        id: `${run.id}-c1`,
        index: 0,
        title: `${run.title} ilk test`,
        state: 'finished',
        result: run.verdict,
        verdictSource: 'deterministic',
      },
    ];
    if (m[2] === undefined) return json({ run, cases });
    if (m[2] === '/summary')
      return json({
        run,
        final: run.finishedAt !== null,
        counts: run.counts,
        verdict: run.finishedAt === null ? 'in_progress' : run.verdict,
        verdictLabel: run.finishedAt === null ? 'Koşu sürüyor' : run.verdictLabel,
        verdictReason: run.verdictReason ?? null,
        durationMs: run.finishedAt === null ? null : 60_000,
        environmentName: 'deneme ortamı',
        steps: { total: 5, failed: 1 },
        assertions: { total: 2 },
        cases,
      });
    if (m[2] === '/assertions' || m[2] === '/evidence') return json({ items: [], hasMore: false });
    json({ error: { message: 'yok' } }, 404);
  });
  await new Promise<void>((r) => studio.listen(0, '127.0.0.1', r));
  mcp = createServer(
    createApp({
      studioBase: `http://127.0.0.1:${(studio.address() as AddressInfo).port}`,
      token: TOKEN,
      timeoutMs: 5000,
      publicBase: 'https://rapor.ornek.invalid',
      linkTtlSec: 3600,
      mediaTtlSec: 3600,
      statusWaitStepMs: 20,
    }),
  );
  await new Promise<void>((r) => mcp.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((r) => mcp.close(r));
  await new Promise((r) => studio.close(r));
});
beforeEach(() => {
  world.runs = [PASSED, FAILED];
  world.over = {};
  world.questions = [];
  world.messages = [];
  world.reads = 0;
});

async function tool(name: string, args: Json): Promise<Json> {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const line = /^data: (.*)$/m.exec(await res.text())!;
  return JSON.parse((JSON.parse(line[1]!) as Json).result.content[0].text) as Json;
}
const status = (args: Json = {}): Promise<Json> =>
  tool('get_run_status', { conversationId: 'conv-1', ...args });

describe('K-453: isteğin bütün koşuları', () => {
  it('en yeni koşu geçti, öteki kaldı: test kalmıştır; koşular tek tek de yazılır', async () => {
    const d = await status();
    expect(d).toMatchObject({
      final: true,
      status: 'completed',
      verdict: 'failed',
      verdictLabel: 'Başarısız',
      verdictReason: '1 test başarısız.',
      runId: 'run-ui',
      title: 'Arayüz testi',
      counts: { total: 5, passed: 4, failed: 1 },
      steps: { total: 10, failed: 2 },
      startedAt: '2027-01-01T09:01:00.000Z',
      finishedAt: '2027-01-01T09:05:00.000Z',
      durationMs: 240_000,
      runs: [
        { runId: 'run-api', final: true, verdict: 'passed', verdictLabel: 'Geçti' },
        { runId: 'run-ui', final: true, verdict: 'failed', counts: { total: 2 } },
      ],
    });
    expect(d.reportUrl).toContain('/r/run-ui?');
    expect(d.runs[0].reportUrl).toContain('/r/run-api?');
    expect(d.criteria.map((c: Json) => c.runId)).toEqual(['run-api', 'run-ui']);
    // Yorum taslağı isteğin sonucunu söyler ve bütün koşuları listeleyen sayfayı gösterir.
    expect(d.nextActions[0].draft.body).toContain('Sonuç: Başarısız · 4/5 kriter geçti');
    expect(d.nextActions[0].draft.body).toContain('/c/conv-1?');
    expect(d.findings.map((f: Json) => f.title)).toEqual(['Arayüz testi ilk test']);
  });

  it('biri sürerken sonuç yoktur; süren koşu gösterilir ve sorusu görünür', async () => {
    world.runs = [running(PASSED), FAILED];
    world.questions = [
      { id: 'q-1', status: 'open', waiting: true, questions: [{ id: 'i-1', text: 'Hangi il?' }] },
    ];
    const d = await status();
    expect(d).toMatchObject({
      final: false,
      status: 'running',
      verdict: null,
      verdictLabel: null,
      runId: 'run-api',
      finishedAt: null,
      durationMs: null,
      nextActions: [],
      openQuestions: [{ questionId: 'q-1', text: 'Hangi il?' }],
    });
    // Biten koşunun kendi sonucu bilinir; isteğin sonucu değildir.
    expect(d.runs.map((r: Json) => r.verdict)).toEqual([null, 'failed']);
  });

  it('koşular bitti, ajan daha susmadı: kesin değil; soru sorduysa yanıt bekler', async () => {
    world.over = { settled: false };
    const writing = await status();
    expect(writing).toMatchObject({ final: false, status: 'running', verdict: null });
    expect(writing.note).toMatch(/ajan sonucu yazıyor/);
    world.questions = [
      { id: 'q-1', status: 'open', waiting: false, questions: [{ id: 'i-1', text: 'Devam mı?' }] },
    ];
    const asked = await status();
    expect(asked).toMatchObject({ final: false, status: 'waiting_for_input', verdict: null });
    expect(asked.openQuestions).toHaveLength(1);
  });

  it('beklerken bir koşunun bitmesi "değişti" sayılır', async () => {
    world.runs = [running(PASSED), running(FAILED)];
    setTimeout(() => {
      world.runs = [running(PASSED), FAILED];
    }, 60);
    const d = await status({ waitSeconds: 5 });
    expect(d.waited.changed).toBe(true);
    expect(d.runs.map((r: Json) => r.final)).toEqual([false, true]);
  });
});

describe('K-453: koşu yokken', () => {
  const answered = (change: Json): Json => ({
    role: 'assistant',
    status: 'completed',
    parts: [{ type: 'text', text: 'Testi uzman ajana verdim.' }],
    ...change,
  });
  beforeEach(() => {
    world.runs = [];
  });

  it('yanıt bitti ama istek sonuçlanmadı: devredilen iş koşu açabilir, "başlamadı" denmez', async () => {
    world.messages = [ASKED, answered({})];
    world.over = { settled: false };
    const early = await status();
    expect(early).toMatchObject({ status: 'no_run_yet', runId: null, verdict: null });
    expect(early.preparation).toBeUndefined();
    expect(JSON.stringify(early)).not.toMatch(/başlamadı/);

    world.over = { settled: true };
    const late = await status();
    expect(late).toMatchObject({
      status: 'not_started',
      preparation: { state: 'ended', reply: 'Testi uzman ajana verdim.' },
    });
    expect(late.note).toMatch(/Test başlamadı/);
  });

  it('yanıtı hata ile kesilen istek başlamamıştır; önceki isteğin koşuları sonuç diye verilmez', async () => {
    world.messages = [
      ASKED,
      answered({ status: 'failed', parts: [], error: { message: 'Sağlayıcıyla bağlantı koptu.' } }),
    ];
    world.over = { settled: true, otherRunIds: ['run-api'] };
    expect(await status()).toMatchObject({
      status: 'not_started',
      runId: null,
      verdict: null,
      preparation: { state: 'ended', error: 'Sağlayıcıyla bağlantı koptu.' },
    });
  });
});

describe('K-453: tek koşu', () => {
  it('yalnız kendisini anlatır ve isteğin başka koşusu olduğunu söyler', async () => {
    const d = await tool('get_run_status', { runId: 'run-api' });
    expect(d).toMatchObject({
      final: true,
      verdict: 'passed',
      verdictLabel: 'Geçti',
      otherRunIds: ['run-ui'],
    });
    expect(d.note).toMatch(/birden çok koşu açtı/);
    world.runs = [PASSED];
    const alone = await tool('get_run_status', { runId: 'run-api' });
    expect(alone.otherRunIds).toEqual([]);
    expect(alone.note).toBeUndefined();
  });

  it('istek geçmediyse geçen koşusu bunu söyler', async () => {
    world.runs = [PASSED];
    world.over = {
      verdict: 'inconclusive',
      verdictLabel: 'Belirsiz',
      verdictReason: 'Ajanın yanıtı yarıda kesildi; yürütülmemiş test kalmış olabilir.',
    };
    const d = await tool('get_run_status', { runId: 'run-api' });
    expect(d).toMatchObject({ verdict: 'passed', verdictLabel: 'Geçti', otherRunIds: [] });
    expect(d.note).toBe(
      'Bu, yalnız bu koşunun sonucu. İsteğin sonucu: Belirsiz. Ajanın yanıtı yarıda kesildi; yürütülmemiş test kalmış olabilir.',
    );
    // Eski bir isteğin koşusu: konuşmanın son isteği onun hakkında bir şey söylemez.
    world.over = { ...world.over, runs: [] };
    expect((await tool('get_run_status', { runId: 'run-api' })).note).toBeUndefined();
  });

  it('ajan "geçti" dese de raporun kararı söylenir', async () => {
    world.runs = [
      { ...PASSED, result: 'passed', verdict: 'blocked', verdictLabel: 'Engelli', counts: NONE },
    ];
    const expected = { verdict: 'blocked', verdictLabel: 'Engelli' };
    expect(await status()).toMatchObject(expected);
    expect(await tool('get_run_status', { runId: 'run-api' })).toMatchObject(expected);
    expect(await tool('get_report', { runId: 'run-api' })).toMatchObject(expected);
  });
});
