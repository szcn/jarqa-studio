/**
 * K-446: bitmiş koşunun bulguları geliştirme ajanına gönderilir (kişi sohbetten onaylar) ve düzeltmenin
 * durumu koşunun durumuyla birlikte döner. Ayrıca geliştirme ajanının MCP'den okuduğu alanlar
 * sabitlenir (docs/EXTERNAL-APPS.md, bölüm 5). Sahte bir Studio'ya karşı HTTP; veri sentetiktir.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { Json } from '../src/findings.js';
import { FIX_STATE_TEXT } from '../src/followup.js';
import { outcome } from './outcome.js';

const TOKEN = 'test-ana-belirtec-0123456789abcdef';
const AT = '2026-12-31T10:00:00.000Z';
const run = (id: string, over: object = {}) => ({
  id,
  conversationId: 'conv-1',
  jiraKey: 'PROJE-1',
  title: 'İlan formu',
  state: 'completed',
  result: 'failed',
  verdict: 'failed',
  verdictLabel: 'Başarısız',
  verdictReason: 'Bir test kaldı.',
  environment: { id: 'e1', name: 'deneme', baseUrl: 'https://test.ornek.invalid', kind: 'web' },
  counts: { total: 1, passed: 0, failed: 1, blocked: 0, inconclusive: 0, error: 0 },
  createdAt: AT,
  startedAt: AT,
  finishedAt: AT,
  ...over,
});
const CASE = {
  id: 'c1',
  index: 0,
  title: 'Fiyat boş bırakılınca uyarı çıkar',
  requirement: 'Fiyat zorunludur',
  expected: 'Uyarı görünür',
  kind: 'ui',
  state: 'completed',
  result: 'failed',
  resultReason: 'Uyarı çıkmadı',
};
const FIX = {
  id: 'fix-1',
  state: 'ready',
  jiraKey: 'PROJE-1',
  runId: 'run-1',
  openedBy: 'person',
  note: null,
  failed: [CASE.title],
  message: 'PR hazır; Authorization: Bearer sizdirilmamasigerekendeger1',
  pullRequests: ['https://git.example.test/ornek/web/pulls/7'],
  retest: null,
  createdAt: AT,
  updatedAt: AT,
};
const AGENT = { state: 'connected', seenAt: AT };

let runs: Json[] = [];
let final = true;
/** Studio'nun `GET …/fix` yanıtı; null: bu Studio'da böyle bir uç yok (eski sürüm). */
let fix: Json | null = null;
let seen: { method: string; path: string; body: Json }[] = [];
let studio: Server;
let mcp: Server;
let base = '';

beforeAll(async () => {
  studio = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const p = url.pathname;
    let raw = '';
    for await (const part of req) raw += String(part);
    seen.push({ method: req.method ?? '', path: p, body: raw === '' ? {} : JSON.parse(raw) });
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (p === '/api/agents') return json({ items: [], defaultAgentId: 'qa' });
    if (p === '/api/conversations' && req.method === 'POST')
      return json({ conversation: { id: 'conv-1' }, message: { id: 'm1' } }, 202);
    if (p === '/api/conversations/conv-1')
      return json({
        conversation: { id: 'conv-1', messageCount: 2 },
        messages: [
          {
            id: 'm1',
            role: 'user',
            status: 'completed',
            parts: [{ type: 'text', text: 'test et' }],
          },
          {
            id: 'm2',
            role: 'assistant',
            status: 'completed',
            parts: [{ type: 'text', text: 'Bu işte test yok.' }],
          },
        ],
      });
    if (p === '/api/conversations/conv-1/outcome') return json(outcome(runs));
    if (p === '/api/test-runs') return json({ items: runs, hasMore: false });
    const m = /^\/api\/test-runs\/([^/]+)(\/[\w.]+)?$/.exec(p);
    const found = m === null ? undefined : runs.find((item) => item.id === m[1]);
    if (m === null || found === undefined) return json({ error: { message: 'yok' } }, 404);
    if (m[2] === undefined) return json({ run: found, cases: [CASE] });
    if (m[2] === '/summary')
      return json({
        run: found,
        final,
        verdict: final ? found.result : 'in_progress',
        verdictLabel: final ? 'Başarısız' : 'Koşu sürüyor',
        counts: found.counts,
        cases: [CASE],
        assertions: {},
      });
    if (m[2] === '/fix' && fix !== null) {
      if (req.method === 'GET') return json(fix);
      return fix.blocker === null
        ? json({ ...FIX, state: 'waiting', message: null, pullRequests: [] }, 201)
        : json({ error: { code: 'conflict', message: 'Bu kurulumda bağlı ajan yok.' } }, 409);
    }
    if (['/assertions', '/evidence', '/steps'].includes(m[2]!)) return json({ items: [] });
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
      studioPublicUrl: 'https://studio.ornek.invalid',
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
  runs = [run('run-1')];
  final = true;
  fix = { agent: AGENT, blocker: null, fix: null };
  seen = [];
});

async function call(name: string, args: object): Promise<{ error: boolean; text: string }> {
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
  const raw = await res.text();
  const line = /^data: (.*)$/m.exec(raw);
  const { result } = JSON.parse(line ? line[1]! : raw) as Json;
  return { error: result.isError === true, text: result.content[0].text as string };
}
const tool = async (name: string, args: object): Promise<Json> => {
  const { error, text } = await call(name, args);
  expect(error, text).toBe(false);
  return JSON.parse(text) as Json;
};
const asked = (answer: Json): string[] => answer.nextActions.map((item: Json) => item.id);

describe('K-446: bulgular geliştirme ajanına', () => {
  it('gönderilebilen koşuda soru olarak gelir; onaysız hiçbir şey gönderilmez', async () => {
    for (const name of ['get_run_status', 'get_report']) {
      const answer = await tool(name, { runId: 'run-1' });
      expect(asked(answer), name).toEqual(['jira_comment', 'jira_bugs', 'dev_agent']);
      expect(answer.nextActions[2]).toMatchObject({
        requiresExplicitApproval: true,
        writer: 'studio',
        draft: { runId: 'run-1', relatedIssue: 'PROJE-1' },
      });
      expect(answer.nextActions[2].note).toContain('send_to_dev_agent');
      expect(answer.devAgent).toBeUndefined();
    }
    expect(seen.filter((item) => item.method !== 'GET')).toEqual([]);
  });

  it('gönderilemeyen, süren, Jira işi olmayan koşuda ve eski Studio’da sorulmaz', async () => {
    fix = { agent: { state: 'absent', seenAt: null }, blocker: 'no_agent', fix: null };
    expect(asked(await tool('get_run_status', { runId: 'run-1' }))).not.toContain('dev_agent');
    fix = null;
    const old = await tool('get_run_status', { runId: 'run-1' });
    expect(old.verdict).toBe('failed');
    expect(asked(old)).not.toContain('dev_agent');
    fix = { agent: AGENT, blocker: null, fix: null };
    runs = [run('run-1', { jiraKey: null })];
    expect(asked(await tool('get_run_status', { runId: 'run-1' }))).toEqual([]);
    runs = [run('run-1', { state: 'running', result: null })];
    final = false;
    expect(asked(await tool('get_run_status', { runId: 'run-1' }))).toEqual([]);
    // Yalnız Jira işine bağlı, bitmiş koşuda sorulur.
    expect(seen.filter((item) => item.path.endsWith('/fix'))).toHaveLength(2);
  });

  it('araç koşuyu ve kişinin notunu Studio’ya iletir', async () => {
    const answer = await tool('send_to_dev_agent', { runId: 'run-1', note: '  Önce fiyat ' });
    expect(answer).toEqual({
      runId: 'run-1',
      jiraKey: 'PROJE-1',
      // K-469: ajanın cümlesi ve PR adresleri yerine PR sayısı ve Studio raporunun adresi.
      devAgent: {
        state: 'waiting',
        text: 'Geliştirme ajanına gönderildi; ajan henüz almadı.',
        pullRequestCount: 0,
        studioReportUrl: 'https://studio.ornek.invalid/runs/run-1/report',
        retestReportUrl: null,
      },
    });
    await tool('send_to_dev_agent', { runId: 'run-1' });
    expect(seen).toEqual([
      { method: 'POST', path: '/api/test-runs/run-1/fix', body: { note: 'Önce fiyat' } },
      { method: 'POST', path: '/api/test-runs/run-1/fix', body: {} },
    ]);
  });

  it('gönderilemiyorsa Studio’nun söylediği nedeni döner', async () => {
    fix = { agent: { state: 'absent', seenAt: null }, blocker: 'no_agent', fix: null };
    const refused = await call('send_to_dev_agent', { runId: 'run-1' });
    expect(refused.error).toBe(true);
    expect(refused.text).toContain('Bu kurulumda bağlı ajan yok.');
    expect(
      (await call('send_to_dev_agent', { runId: 'run-1', note: 'x'.repeat(2001) })).error,
    ).toBe(true);
  });

  it('gönderilmiş koşunun düzeltmesi durumla birlikte döner; yeniden testin raporu da', async () => {
    fix = { agent: AGENT, blocker: 'already_open', fix: FIX };
    const answer = await tool('get_run_status', { runId: 'run-1' });
    expect(asked(answer)).not.toContain('dev_agent');
    expect(answer.devAgent).toMatchObject({
      state: 'ready',
      text: 'Düzeltme hazır; test ortamına alınması bekleniyor.',
      pullRequestCount: FIX.pullRequests.length,
      retestReportUrl: null,
    });
    // K-469: ajanın yazdığı metin ve PR adresleri hiç taşınmaz (eskiden maskelenip taşınırdı).
    // The sentence is Studio's own fixed one for the state, whole: the constant itself, not a copy.
    expect(FIX_STATE_TEXT.ready).toEqual(expect.any(String));
    expect(answer.devAgent.text).toBe(FIX_STATE_TEXT.ready);
    expect(answer.devAgent.message).toBeUndefined();
    expect(answer.devAgent.pullRequests).toBeUndefined();
    expect(JSON.stringify(answer)).not.toContain('sizdirilmamasi');

    fix = {
      agent: AGENT,
      blocker: null,
      fix: { ...FIX, state: 'failed', retest: { runId: 'run-2', verdict: 'failed' } },
    };
    const after = await tool('get_report', { runId: 'run-1' });
    expect(after.devAgent.text).toBe('Yeniden testte kalan test var.');
    expect(after.devAgent.retestReportUrl).toContain('/r/run-2?');
    // Kapanan istekten sonra yeniden sorulabilir.
    expect(asked(after)).toContain('dev_agent');
  });

  it('yeniden testin kendi koşusu sınadığı düzeltmeyi söyler; yeniden gönderildiyse onu', async () => {
    const message = 'Kalan testlerin hepsi koşulmadı.';
    const retest = { runId: 'run-1', verdict: 'passed' };
    const retestOf = { ...FIX, state: 'unverified', message, retest };
    fix = { agent: AGENT, blocker: 'no_failed_tests', fix: null, retestOf };
    expect((await tool('get_run_status', { runId: 'run-1' })).devAgent).toMatchObject({
      state: 'unverified',
      text: 'Yeniden test sonuç vermedi.',
      retestReportUrl: expect.stringContaining('/r/run-1?'),
    });
    fix = { agent: AGENT, blocker: 'already_open', fix: FIX, retestOf };
    expect((await tool('get_run_status', { runId: 'run-1' })).devAgent.state).toBe('ready');
  });
});

describe('K-469: ajanın cümlesi ve PR adresleri araç sonucuna girmez (K-448 md. 1)', () => {
  const REPORT = 'https://studio.ornek.invalid/runs/run-1/report';

  it('durum, Studio’nun kendi cümlesi, PR sayısı ve Studio raporunun adresi döner', async () => {
    fix = { agent: AGENT, blocker: 'already_open', fix: FIX };
    for (const name of ['get_run_status', 'get_report']) {
      const { error, text } = await call(name, { runId: 'run-1' });
      expect(error, text).toBe(false);
      // Ham sonuçta ajanın yazdığı hiçbir şey yok: maskeli hâli de, PR adresi de.
      expect(text, name).not.toContain('PR hazır');
      expect(text, name).not.toContain('git.example.test');
      expect((JSON.parse(text) as Json).devAgent, name).toEqual({
        state: 'ready',
        text: 'Düzeltme hazır; test ortamına alınması bekleniyor.',
        pullRequestCount: 1,
        studioReportUrl: REPORT,
        retestReportUrl: null,
      });
    }
  });

  it('send_to_dev_agent dönüşü de aynı alanları taşır', async () => {
    fix = { agent: AGENT, blocker: null, fix: null };
    const sent = await tool('send_to_dev_agent', { runId: 'run-1' });
    expect(Object.keys(sent.devAgent).sort()).toEqual([
      'pullRequestCount',
      'retestReportUrl',
      'state',
      'studioReportUrl',
      'text',
    ]);
    expect(sent.devAgent).toMatchObject({ pullRequestCount: 0, studioReportUrl: REPORT });
  });

  it('bilinmeyen durumda da, PR listesi bozuk gelse de ajanın yazdığı taşınmaz', async () => {
    const odd = { ...FIX, state: 'ajanın uydurduğu durum', pullRequests: 'https://kotu.invalid/1' };
    fix = { agent: AGENT, blocker: 'already_open', fix: odd };
    const { text } = await call('get_run_status', { runId: 'run-1' });
    expect(text).not.toContain('kotu.invalid');
    expect(text).not.toContain('PR hazır');
    expect((JSON.parse(text) as Json).devAgent).toMatchObject({ text: null, pullRequestCount: 0 });
  });

  it('araç açıklamaları ajanın cümlesini aktarmayı istemez', async () => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    const raw = await res.text();
    const line = /^data: (.*)$/m.exec(raw);
    const { result } = JSON.parse(line ? line[1]! : raw) as Json;
    const described = (name: string): string =>
      String(result.tools.find((item: Json) => item.name === name).description);
    for (const name of ['get_run_status', 'send_to_dev_agent']) {
      expect(described(name), name).not.toMatch(/\bmessage\b/);
      expect(described(name), name).toContain('studioReportUrl');
    }
  });
});

describe('K-446: geliştirme ajanının okuduğu alanlar', () => {
  it('run_jira_test: koşu açılınca kimlikler ve adresler', async () => {
    const started = await tool('run_jira_test', { jira_key: 'PROJE-1' });
    expect(started).toMatchObject({
      conversationId: 'conv-1',
      runId: 'run-1',
      reportUrl: expect.stringContaining('/r/run-1?'),
      watchUrl: expect.stringContaining('/w/run-1?'),
      studioUrl: 'https://studio.ornek.invalid/c/conv-1',
    });
    expect(started.started).not.toBe(false);
  });

  it('get_run_status: biten koşunun sonucu ve kalan ölçütleri', async () => {
    const answer = await tool('get_run_status', { conversationId: 'conv-1', waitSeconds: 0 });
    expect(answer).toMatchObject({
      runId: 'run-1',
      status: 'completed',
      final: true,
      verdict: 'failed',
      verdictLabel: 'Başarısız',
      verdictReason: 'Bir test kaldı.',
      counts: { total: 1, passed: 0, failed: 1, blocked: 0, inconclusive: 0, error: 0 },
      criteria: [{ title: CASE.title, result: 'failed', reason: 'Uyarı çıkmadı' }],
      reportUrl: expect.stringContaining('/r/run-1?'),
      studioUrl: 'https://studio.ornek.invalid/c/conv-1',
    });
  });

  it('get_run_status: koşu açmadan biten konuşma nedenini söyler', async () => {
    runs = [];
    const answer = await tool('get_run_status', { conversationId: 'conv-1' });
    expect(answer).toMatchObject({
      runId: null,
      status: 'not_started',
      preparation: { reply: 'Bu işte test yok.' },
    });
  });
});
