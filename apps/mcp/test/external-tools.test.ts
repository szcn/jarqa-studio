/**
 * K-454: şirketin bir başka uygulaması yalnız sözleşmedeki araçları görür ve aldığı hiçbir bağlantı
 * iş görmez: bağlantı kimin eline geçerse geçsin canlı ekranda soru yanıtlanamaz, hesap bağlanamaz.
 * Sahte Studio; bütün değerler sentetiktir.
 */
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { renderReportHtml } from '../../server/src/reports/html.ts';
import { reportCase, runReport } from '../../web/src/test/reports.ts';
import { createApp, EXTERNAL_TOOLS } from '../src/app.js';
import type { Json } from '../src/findings.js';
import { makeLinks, makeSigner } from '../src/links.js';
import { outcome } from './outcome.js';

const TOKEN = 'test-ana-belirtec-0123456789abcdef';
const SECRET = 'test-ortak-sir-0123456789abcdef';
const KEY = 'jsa_' + 'S'.repeat(43);
const AYSE = 'ayse@example.test';
const BORA = 'bora@example.test';
const RUN: Json = {
  id: 'run-1',
  conversationId: 'conv-1',
  jiraKey: 'ABC-7',
  title: 'Araç arama',
  state: 'running',
  startedAt: '2027-01-01T09:00:00.000Z',
  counts: { total: 1, passed: 0 },
};
const LIVE_REPORT = renderReportHtml(
  runReport('run-1', {
    run: { title: 'Araç arama', finishedAt: null, durationMs: null },
    technical: { state: 'running', final: false, endedNormally: false, label: 'Çalışıyor' },
    verdict: {
      overall: 'in_progress',
      label: 'Sürüyor',
      result: null,
      reasons: [{ code: 'run_in_progress', message: 'Koşu henüz bitmedi.' }],
    },
    cases: [reportCase('c1', { index: 0, title: 'Sayfa açılır', evidenceIds: [] })],
    evidence: [],
  }),
  new Map(),
);

interface Seen {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: Json | null;
}
let seen: Seen[] = [];
let connected = true;
let item: Json = {};
const servers: Server[] = [];
let base = '';

const listen = async (server: Server): Promise<string> => {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

beforeAll(async () => {
  const studio = createServer((req, res) => {
    const p = new URL(req.url ?? '/', 'http://x').pathname;
    let raw = '';
    req.on('data', (chunk) => (raw += String(chunk)));
    req.on('end', () => {
      seen.push({
        method: req.method ?? '',
        path: p,
        headers: req.headers,
        body: raw === '' ? null : (JSON.parse(raw) as Json),
      });
      const json = (body: unknown, status = 200) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (p === '/api/external/person')
        return json({ identity: String(req.headers['x-studio-person'] ?? AYSE), name: 'Kişi' });
      if (p === '/api/me')
        return json({
          identity: { present: true },
          provider: {
            account: connected
              ? { state: 'connected', expiresAt: '2027-12-27T00:00:00.000Z' }
              : { state: 'missing' },
          },
        });
      if (p === '/api/conversations') return json({ conversation: { id: 'conv-1' } }, 202);
      if (p === '/api/conversations/conv-1/outcome') return json(outcome([RUN]));
      if (p === '/api/conversations/conv-1/workspace')
        return json({
          questions: [{ id: 'q-1', status: 'open', waiting: true, questions: [item] }],
        });
      if (p === '/api/questions/q-1')
        return json({ id: 'q-1', conversationId: 'conv-1', status: 'open', questions: [item] });
      if (p === '/api/questions/q-1/answer')
        return json({ question: { id: 'q-1', status: 'answered' } });
      if (p === '/api/test-runs') return json({ items: [RUN] });
      if (p === '/api/test-runs/run-1') return json({ run: RUN, cases: [] });
      if (p === '/api/test-runs/run-1/summary')
        return json({ run: RUN, final: false, verdict: 'in_progress', cases: [] });
      if (p === '/api/test-runs/run-1/report.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(LIVE_REPORT);
      }
      if (/^\/api\/test-runs\/run-1\/(steps|evidence|assertions)$/.test(p))
        return json({ items: [] });
      if (p === '/api/test-runs/run-1/frame') {
        res.writeHead(200, { 'content-type': 'image/jpeg', 'x-frame-sequence': '1' });
        return res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      }
      json({ error: { message: 'yok' } }, 404);
    });
  });
  base = await listen(
    createServer(
      createApp({
        studioBase: await listen(studio),
        token: TOKEN,
        timeoutMs: 5000,
        publicBase: 'https://studio.ornek.invalid/mcp',
        basePath: '/mcp',
        linkTtlSec: 3600,
        mediaTtlSec: 3600,
        studioPublicUrl: 'https://studio.ornek.invalid',
        identitySecret: SECRET,
        instructions: 'Kurulum sahibinin kendi istemcisine notu.',
      }),
    ),
  );
});
afterAll(async () => {
  for (const server of servers) await new Promise((r) => server.close(r));
});
beforeEach(() => {
  seen = [];
  connected = true;
  item = { id: 'i-1', kind: 'text', text: 'Hangi şehir?' };
});

interface As {
  key?: string;
  person?: string;
}
async function rpc(method: string, params: Json, as: As = {}): Promise<Json> {
  const { key = KEY, person = AYSE } = as;
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(key === KEY && person !== '' ? { 'x-studio-person': person } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params }),
  });
  const raw = await res.text();
  const line = /^data: (.*)$/m.exec(raw);
  return JSON.parse(line ? line[1]! : raw) as Json;
}
const call = async (name: string, args: Json = {}, as: As = {}): Promise<Json> =>
  (await rpc('tools/call', { name, arguments: args }, as)).result as Json;
const data = (result: Json): Json => JSON.parse(result.content[0].text) as Json;
const names = async (as: As = {}): Promise<string[]> =>
  (await rpc('tools/list', {}, as)).result.tools.map((tool: Json) => tool.name as string).sort();
/** İş gören sayfaların adresleri. */
const ACTING = /\/(w|kod|hesap|kayit)\//;
const local = (url: string): string => url.replace('https://studio.ornek.invalid', base);
/** Bir sayfanın içindeki kendi adresleri. */
const inside = (html: string): string[] =>
  [...html.matchAll(/\/mcp\/[rcjmwfd]\/[^"'\s<>\\]+/g)].map((m) =>
    m[0].replaceAll('&amp;', '&').replaceAll('\\u0026', '&'),
  );

describe('K-454: araçlar', () => {
  it('kişi belliyken de belli değilken de yalnız sözleşmedekiler vardır', async () => {
    const allowed = [...EXTERNAL_TOOLS].sort();
    expect(await names()).toEqual(allowed);
    expect(await names({ person: '' })).toEqual(allowed);
    // Kendi kullanıcımızın istemcisi eskisi gibi hepsini görür.
    expect(await names({ key: TOKEN })).toEqual(
      [
        ...allowed,
        ...['ask_user', 'card_opened', 'list_agents'],
        ...['remove_claude_account', 'save_claude_account', 'submit_answer'],
      ].sort(),
    );
  });

  it('listede olmayan araç çağrılamaz ve Studio’ya hiçbir şey gitmez', async () => {
    for (const [name, args] of [
      ['save_claude_account', { token: 'sk-ant-oat01-uydurma' }],
      ['remove_claude_account', {}],
      ['submit_answer', { questionId: 'q-1', itemId: 'i-1', value: 'x' }],
      ['ask_user', { questionId: 'q-1' }],
    ] as [string, Json][]) {
      const answer = await rpc('tools/call', { name, arguments: args });
      expect(answer.result?.isError ?? answer.error !== undefined, name).toBe(true);
      expect(JSON.stringify(answer), name).toContain('not found');
    }
    expect(new Set(seen.map((s) => s.path))).toEqual(new Set(['/api/external/person']));
  });

  it('kart ve kurulum notu yoktur; yönerge karta ya da izleme sayfasına yollamaz', async () => {
    expect((await rpc('resources/list', {})).result.resources).toEqual([]);
    const tools = (await rpc('tools/list', {})).result.tools as Json[];
    expect(tools.every((tool) => tool._meta?.ui === undefined)).toBe(true);
    const started = (
      await rpc('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'deneme', version: '1' },
      })
    ).result;
    const texts = JSON.stringify([started.instructions, tools]);
    expect(texts).not.toMatch(/watchUrl|codeEntryUrl|ask_user|KART/);
    expect(started.instructions).toContain('studioUrl');
    expect(started.instructions).not.toContain('Kurulum sahibinin');
  });
});

describe('K-454: iş gören bağlantı verilmez', () => {
  it('başlatma, durum ve rapor yalnız okuyan adres taşır; canlı ekran Studio’dadır', async () => {
    item = { id: 'i-1', kind: 'secret', text: 'SMS kodu' };
    const answers = [
      data(await call('run_jira_test', { jira_key: 'ABC-7' })),
      data(await call('get_run_status', { conversationId: 'conv-1' })),
      data(await call('get_run_status', { runId: 'run-1' })),
      data(await call('get_report', { runId: 'run-1' })),
    ];
    for (const answer of answers) {
      expect(JSON.stringify(answer)).not.toMatch(ACTING);
      expect(answer.watchUrl).toBeUndefined();
      expect(answer.reportUrl).toMatch(/\/mcp\/r\/run-1\?e=\d+&k=[\w-]{43}&o=1$/);
      expect(answer.conversationReportUrl).toMatch(/&o=1$/);
      expect(answer.studioUrl).toBe('https://studio.ornek.invalid/c/conv-1');
    }
    expect(answers[1]!.runs[0].reportUrl).toMatch(/&o=1$/);
    expect(answers[3]!.downloadUrl).toMatch(/&o=1$/);
    const [question] = answers[1]!.openQuestions as Json[];
    expect(question).toMatchObject({ questionId: 'q-1', kind: 'secret', text: 'SMS kodu' });
    expect(question!.codeEntryUrl).toBeUndefined();
    expect(question!.card).toBeUndefined();
    // Kendi kullanıcımız eskisi gibi ikisini de alır.
    const own = data(await call('get_run_status', { runId: 'run-1' }, { key: TOKEN }));
    expect(own.watchUrl).toContain('/w/run-1?');
    expect(own.reportUrl).not.toContain('o=1');
    expect(own.openQuestions[0].codeEntryUrl).toContain('/kod/');
  });

  it('hesap: tek kullanımlık sayfa değil, Studio’nun kendi ayar sayfası', async () => {
    connected = false;
    const place = 'https://studio.ornek.invalid/settings';
    const blocked = data(await call('run_jira_test', { jira_key: 'ABC-7' }));
    expect(blocked).toMatchObject({
      started: false,
      reason: 'claude_account_required',
      studioUrl: place,
    });
    expect(blocked.next).toContain(place);
    const account = await call('connect_claude_account');
    expect(account.structuredContent).toMatchObject({ personal: true, studioUrl: place });
    expect(JSON.stringify([blocked, account])).not.toMatch(ACTING);
    expect(seen.some((s) => s.method === 'POST')).toBe(false);
  });

  /** Konuşmanın bağlantısı süren koşuda durum sayfasına gider: o sayfanın adresi. */
  const statusPage = async (): Promise<string> => {
    const { conversationReportUrl } = data(
      await call('get_run_status', { conversationId: 'conv-1' }),
    );
    const list = await fetch(local(conversationReportUrl as string), { redirect: 'manual' });
    expect(list.status).toBe(302);
    const page = list.headers.get('location')!;
    expect(page).toMatch(/^\/mcp\/w\/run-1\?.*&o=1$/);
    return page;
  };

  it('ne canlı ekran ne yanıt: bağlantı testin durumunu söyler, ekranını göstermez', async () => {
    const { reportUrl } = data(await call('get_run_status', { conversationId: 'conv-1' }));
    const report = await (await fetch(local(reportUrl as string))).text();
    const found = inside(report);
    expect(found.length).toBeGreaterThan(0);
    for (const url of found) expect(url).toContain('&o=1');
    expect(report).not.toContain('Canlı ekranı izle');

    const page = await statusPage();
    const live = await (await fetch(base + page)).text();
    expect(live).toContain('"answerUrl":null');
    expect(live).toContain('"frameUrl":null');
    expect(live).toContain('Canlı ekran bu bağlantıda gösterilmez');
    for (const url of inside(live)) {
      expect(url).toContain('&o=1');
      expect(url).not.toContain('/f/');
    }
    const state = (await (await fetch(`${base}${page}&s=1`)).json()) as Json;
    expect(state.questions[0]).toMatchObject({ text: 'Hangi şehir?', answerable: false });

    // Kare yalnız okuyan imzayla, imza doğru üretilse bile verilmez; kendi kişimizinkiyle verilir.
    const signer = makeSigner(TOKEN);
    const frame = (readOnly: boolean): Promise<Response> =>
      fetch(
        base +
          makeLinks(signer, '/mcp', { pageSec: 3600, mediaSec: 3600 }, undefined, readOnly).frame(
            'run-1',
          ),
      );
    expect((await frame(true)).status).toBe(401);
    expect((await frame(false)).status).toBe(200);

    const answer = (query: string) =>
      fetch(`${base}/mcp/w/run-1/answer?${query}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ questionId: 'q-1', itemId: 'i-1', value: 'Ankara' }),
      });
    const query = page.split('?')[1]!;
    expect((await answer(query)).status).toBe(401);
    // İşareti silmek imzayı bozar: ne sayfa açılır ne yanıt gider.
    const bare = query.replace('&o=1', '');
    expect((await answer(bare)).status).toBe(401);
    expect((await fetch(`${base}/mcp/w/run-1?${bare}`)).status).toBe(401);
    expect(seen.some((s) => s.path === '/api/questions/q-1/answer')).toBe(false);

    // Kendi kullanıcımızın izleme bağlantısı yanıtlar; ona işaret eklemek de imzayı bozar.
    const own = data(await call('get_run_status', { runId: 'run-1' }, { key: TOKEN }));
    const mine = (own.watchUrl as string).split('?')[1]!;
    expect((await fetch(`${base}/mcp/w/run-1?${mine}&o=1`)).status).toBe(401);
    expect((await answer(mine)).status).toBe(200);
  });

  it('sayfanın içindeki adresler sayfanın kendisinden uzun yaşamaz', async () => {
    const ends = (url: string): number => Number(/[?&]e=(\d+)/.exec(url)![1]);
    // Süresi bitmek üzere olan bir rapor bağlantısı: içindeki hiçbir adres onu uzatmaz.
    const soon = Math.floor(Date.now() / 1000) + 60;
    const short = makeLinks(
      makeSigner(TOKEN),
      '/mcp',
      { pageSec: 60, mediaSec: 60 },
      undefined,
      true,
    );
    const report = short.run('run-1');
    expect(ends(report)).toBeLessThanOrEqual(soon);
    const first = inside(await (await fetch(base + report)).text());
    expect(first.length).toBeGreaterThan(0);
    for (const url of first) expect(ends(url), url).toBeLessThanOrEqual(ends(report));
    const hop = await fetch(base + short.conversation('conv-1'), { redirect: 'manual' });
    expect(ends(hop.headers.get('location')!)).toBeLessThanOrEqual(soon);
  });

  it('hesabın yalnız bağlı olduğu söylenir; bitiş günü başka uygulamaya gitmez', async () => {
    const account = await call('connect_claude_account');
    expect(account.structuredContent).toEqual({
      personal: true,
      state: 'connected',
      statusText: 'bağlı',
      studioUrl: 'https://studio.ornek.invalid/settings',
    });
    const started = await call('run_jira_test', { jira_key: 'ABC-7' });
    expect(data(started).claudeAccountWarning).toBeUndefined();
    expect(JSON.stringify([account, started])).not.toMatch(
      /2027-12-27|27\.12\.2027|expiresAt|daysLeft/,
    );
  });
});

describe('K-454: soru yanıtı', () => {
  const answered = () => seen.filter((s) => s.path === '/api/questions/q-1/answer');

  it('gizli değer bu yoldan geçmez; Studio’daki sohbet gösterilir', async () => {
    item = { id: 'i-1', kind: 'secret', text: 'SMS kodu' };
    const refused = await call('answer_question', { questionId: 'q-1', answer: '000000' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('https://studio.ornek.invalid/c/conv-1');
    expect(answered()).toEqual([]);
    // Kendi kullanıcımız değeri sohbetten iletebilir (eskisi gibi).
    const own = await call('answer_question', { questionId: 'q-1', answer: 'x' }, { key: TOKEN });
    expect(own.isError).toBeUndefined();
    expect(answered()).toHaveLength(1);
  });

  it('metin ve çok seçimli yanıt iletilir', async () => {
    await call('answer_question', { questionId: 'q-1', answer: 'Ankara' });
    item = {
      id: 'i-1',
      kind: 'text',
      text: 'Hangileri?',
      options: ['A', 'B', 'C'],
      multiple: true,
    };
    const many = await call('answer_question', {
      questionId: 'q-1',
      answers: [{ itemId: 'i-1', values: ['A', 'C'] }],
    });
    expect(many.isError).toBeUndefined();
    const [one, two] = answered().map((s) => JSON.stringify(s.body));
    expect(one).toContain('Ankara');
    expect(two).toContain('["A","C"]');
    const empty = await call('answer_question', {
      questionId: 'q-1',
      answers: [{ itemId: 'i-1' }],
    });
    expect(empty.isError).toBe(true);
    expect(answered()).toHaveLength(2);
  });
});

describe('K-454: aynı istek iki kez', () => {
  const started = async (args: Json, as: As = {}): Promise<string> => {
    seen = [];
    await call('run_jira_test', { jira_key: 'ABC-7', ...args }, as);
    return String(seen.find((s) => s.path === '/api/conversations')!.body!.clientRequestId);
  };

  it('aynı kişinin aynı requestId’si Studio’ya aynı kimlikle gider; başkasınınki ya da kimliksiz istek gitmez', async () => {
    const first = await started({ requestId: 'brain-42' });
    expect(first).toMatch(/^[\w-]{8,64}$/);
    expect(await started({ requestId: 'brain-42' })).toBe(first);
    const others = [
      await started({ requestId: 'brain-43' }),
      await started({ requestId: 'brain-42' }, { person: BORA }),
      await started({}),
      await started({}),
    ];
    expect(new Set([first, ...others]).size).toBe(5);
    const refused = await call('run_jira_test', { jira_key: 'ABC-7', requestId: 'x'.repeat(201) });
    expect(refused.isError).toBe(true);
  });

  it('serbest metin ve şablonla başlatan araçlar da alır', async () => {
    const tools = (await rpc('tools/list', {})).result.tools as Json[];
    for (const name of ['run_test', 'run_test_template', 'run_jira_test'])
      expect(
        tools.find((tool) => tool.name === name)!.inputSchema.properties.requestId,
        name,
      ).toMatchObject({ type: 'string', maxLength: 200 });
    const ids: unknown[] = [];
    for (let i = 0; i < 2; i++) {
      seen = [];
      await call('run_test', { criterion: 'Giriş açılır', requestId: 'aynı' });
      ids.push(seen.find((s) => s.path === '/api/conversations')!.body!.clientRequestId);
    }
    expect(ids[0]).toBe(ids[1]);
  });
});
