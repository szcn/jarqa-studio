/**
 * K-446, K-447: a person sends their run's findings to the company's development agent; the agent
 * reads the requests and the findings with its key and says how far it is. Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import { ROUTE_SCOPES } from '../src/identity/ownership.ts';
import { ADMIN, AYSE, bearer, BORA, FIXES, fixWorld, KEY, STUDIO, web } from './fix-helpers.ts';
import { captureLogger, startApp, tempDir } from './helpers.ts';

describe('K-446: the door', () => {
  it("opens to the development agent's key and to nothing else", async () => {
    const w = await fixWorld();
    const good = await w.issue();
    const vault = await w.issue('vault:write');
    const reader = await w.issue('runs:read');
    expect((await w.call('GET', FIXES, bearer(good))).statusCode).toBe(200);
    for (const key of ['', 'jsa_' + 'A'.repeat(43), good + 'x']) {
      const answer = await w.call('GET', FIXES, bearer(key));
      expect(answer.statusCode, key.slice(0, 8)).toBe(401);
      expect(answer.json().error.message).toBe(
        'Dış sistem anahtarı geçersiz, süresi dolmuş ya da iptal edilmiş.',
      );
    }
    for (const key of [vault, reader])
      expect((await w.call('GET', FIXES, bearer(key))).statusCode).toBe(403);
    // Whoever is signed in: not on this road, whatever cookie or header comes with the request.
    for (const who of [AYSE, ADMIN])
      expect((await w.call('GET', FIXES, web(who))).statusCode, who).toBe(401);
    const known = Object.keys(ROUTE_SCOPES).filter((route) => route.includes(FIXES));
    expect(known).toHaveLength(6);
    // The key itself opens nothing of a person's.
    for (const url of ['/api/test-runs', '/api/conversations', '/api/me'])
      expect((await w.call('GET', url, bearer(good))).statusCode, url).toBe(401);
    expect((await w.call('GET', '/api/admin/read/test-runs', bearer(good))).statusCode).toBe(403);
  });

  it('does not exist on a local installation', async () => {
    const { app } = await startApp();
    expect((await app.inject({ method: 'GET', url: FIXES })).statusCode).toBe(404);
  });
});

describe('K-446: the person', () => {
  it('without an agent there is nobody to send to; it shows itself by asking', async () => {
    const dataDir = tempDir();
    const w = await fixWorld({ dataDir });
    const run = await w.run(await w.conversation(AYSE));
    expect(await w.statusOf(run.id)).toEqual({
      agent: { state: 'absent', seenAt: null },
      blocker: 'no_agent',
      failed: [],
      runIds: [],
      fix: null,
      retestOf: null,
    });
    const refused = await w.send(run.id);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.message).toBe('Bu kurulumda bağlı bir geliştirme ajanı yok.');

    const agent = w.agentOf(await w.issue());
    expect(await agent.list()).toEqual([]);
    expect(await w.statusOf(run.id)).toMatchObject({
      agent: { state: 'connected', seenAt: expect.any(String) },
      blocker: null,
      failed: ['Fiyat boş bırakılınca uyarı çıkar'],
    });
    // Studio restarts: the agent is still known.
    await w.app.close();
    const later = await fixWorld({ dataDir, environment: false });
    expect((await later.statusOf(run.id)).agent.state).toBe('connected');
  });

  it('sends a finished run; the agent sees whose it is and where', async () => {
    const w = await fixWorld();
    const conversationId = await w.conversation(AYSE);
    const run = await w.run(conversationId);
    const agent = w.agentOf(await w.issue());
    await agent.list();
    const sent = await w.send(run.id, AYSE, { note: '  Önce fiyatı düzelt  ' });
    expect(sent.statusCode, sent.body).toBe(201);
    const fix = sent.json();
    expect(fix).toMatchObject({
      state: 'waiting',
      jiraKey: KEY,
      runId: run.id,
      openedBy: 'person',
      note: 'Önce fiyatı düzelt',
      failed: ['Fiyat boş bırakılınca uyarı çıkar'],
      message: null,
      pullRequests: [],
      retest: null,
    });
    // The person's page gets no e-mail address, the agent does.
    expect(sent.body).not.toContain(AYSE);
    expect(await agent.list('?state=waiting')).toEqual([
      {
        ...fix,
        conversationId,
        person: { identity: AYSE, name: 'ayse' },
        studioUrl: `${STUDIO}/runs/${run.id}/report`,
      },
    ]);
    expect((await agent.get(fix.id)).json().id).toBe(fix.id);
    expect(await agent.list('?state=taken,ready')).toEqual([]);
    expect((await w.statusOf(run.id)).blocker).toBe('already_open');

    const again = await w.send(run.id);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.details).toEqual([{ path: 'fix', message: fix.id }]);
  });

  it('may take it back until the agent has it', async () => {
    const w = await fixWorld();
    const run = await w.run(await w.conversation(AYSE));
    const agent = w.agentOf(await w.issue());
    await agent.list();
    const cancel = () => w.call('POST', `/api/test-runs/${run.id}/fix/cancel`, web(AYSE));
    expect((await cancel()).statusCode).toBe(404);
    const first = (await w.send(run.id)).json();
    expect((await cancel()).json()).toMatchObject({ id: first.id, state: 'cancelled' });
    expect(await agent.list()).toEqual([]);
    expect((await agent.say(first.id, { state: 'taken' })).statusCode).toBe(409);

    // The issue is free again; this time the agent is quicker.
    const second = (await w.send(run.id)).json();
    expect((await agent.say(second.id, { state: 'taken' })).statusCode).toBe(200);
    const late = await cancel();
    expect(late.statusCode).toBe(409);
    expect(late.json().error.message).toBe('Geliştirme ajanı işi aldı; istek artık geri alınamaz.');
    expect((await w.statusOf(run.id)).fix).toMatchObject({ id: second.id, state: 'taken' });
  });

  it('is told why a run cannot be sent', async () => {
    const w = await fixWorld();
    await w.agentOf(await w.issue()).list();
    const conversationId = await w.conversation(AYSE);
    const running = await w.run(conversationId, { finish: false });
    expect((await w.statusOf(running.id)).blocker).toBe('run_not_finished');
    await w.tools.finish(running.id, { summary: '' }, w.caller({ conversationId }));
    const passed = await w.run(await w.conversation(AYSE), { failing: false });
    expect((await w.statusOf(passed.id)).blocker).toBe('no_failed_tests');
    const free = await w.run(await w.conversation(AYSE), { jiraKey: null });
    expect((await w.statusOf(free.id)).blocker).toBe('no_jira_key');
    for (const [run, text] of [
      [passed, 'Koşuda kalan test yok; gönderilecek bulgu yok.'],
      [free, 'Koşu bir Jira işine bağlı değil; geliştirme ajanı Jira işi üzerinden çalışır.'],
    ] as const) {
      const refused = await w.send(run.id);
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.message).toBe(text);
    }
  });

  it("reaches only their own run; an administrator sees somebody else's and does not send it", async () => {
    const w = await fixWorld();
    await w.agentOf(await w.issue()).list();
    const run = await w.run(await w.conversation(AYSE));
    const url = `/api/test-runs/${run.id}/fix`;
    expect((await w.call('GET', url, web(BORA))).statusCode).toBe(404);
    expect((await w.send(run.id, BORA)).statusCode).toBe(404);
    expect(await w.statusOf(run.id, ADMIN)).toMatchObject({ blocker: 'not_owner', failed: [] });
    expect((await w.send(run.id, ADMIN)).statusCode).toBe(403);
    expect((await w.send(run.id, AYSE, { note: 'x'.repeat(2001) })).statusCode).toBe(400);
    expect((await w.send(run.id, AYSE, { runId: 'baska' })).statusCode).toBe(400);
  });
});

describe('K-446: the agent', () => {
  it('opens a request itself, for a run of the person it names', async () => {
    const w = await fixWorld();
    const run = await w.run(await w.conversation(AYSE));
    const agent = w.agentOf(await w.issue());
    await w.call('GET', '/api/me', web(BORA));
    const missing = await agent.open({ runId: run.id });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.details[0].path).toBe('headers.x-studio-person');
    const stranger = await agent.open({ runId: run.id }, 'yeni@example.test');
    expect(stranger.statusCode).toBe(403);
    expect(stranger.json().error.code).toBe('person_unknown');
    // Not their run: as if there were none.
    expect((await agent.open({ runId: run.id }, BORA)).statusCode).toBe(404);
    expect((await agent.open({ runId: 'yok' }, AYSE)).statusCode).toBe(404);

    const opened = await agent.open({ runId: run.id, note: 'Otomatik' }, ' Ayse@Example.Test ');
    expect(opened.statusCode, opened.body).toBe(201);
    expect(opened.json()).toMatchObject({
      state: 'taken',
      openedBy: 'agent',
      note: 'Otomatik',
      person: { identity: AYSE },
    });
    const second = await agent.open({ runId: run.id }, AYSE);
    expect(second.statusCode).toBe(409);
    expect(second.json().error.details).toEqual([{ path: 'fix', message: opened.json().id }]);
  });

  it('says how far it is; a ready one may be taken up again, a closed one not', async () => {
    const w = await fixWorld();
    const run = await w.run(await w.conversation(AYSE));
    const key = await w.issue();
    const agent = w.agentOf(key);
    await agent.list();
    const { id } = (await w.send(run.id)).json();
    const pull = 'https://git.example.test/ornek/web/pulls/7';
    expect((await agent.say(id, { state: 'taken', message: 'Sırada' })).json()).toMatchObject({
      state: 'taken',
      message: 'Sırada',
    });
    const ready = await agent.say(id, {
      state: 'ready',
      message: 'PR hazır',
      pullRequests: [pull],
    });
    expect(ready.json()).toMatchObject({ state: 'ready', pullRequests: [pull] });
    // The PR is worked on again; what is not given stays.
    const back = (await agent.say(id, { state: 'taken', message: null })).json();
    expect(back).toMatchObject({ state: 'taken', message: null, pullRequests: [pull] });

    for (const wrong of [
      { state: 'passed' },
      { state: 'waiting' },
      { state: 'ready', pullRequests: ['http://git.example.test/x'] },
      { state: 'ready', pullRequests: ['javascript:alert(1)'] },
      { state: 'ready', message: 'x'.repeat(1001) },
      { state: 'ready', verdict: 'passed' },
      {},
    ])
      expect((await agent.say(id, wrong)).statusCode, JSON.stringify(wrong)).toBe(400);
    expect((await agent.say('yok', { state: 'taken' })).statusCode).toBe(404);
    expect((await w.call('GET', `${FIXES}?state=bitti`, bearer('x'))).statusCode).toBe(401);
    // K-469: with a key that opens the door, it is the state nobody knows that is refused.
    for (const state of ['bitti', 'waiting,bitti', '']) {
      const unknown = await w.call('GET', `${FIXES}?state=${state}`, bearer(key));
      expect(unknown.statusCode, state).toBe(400);
      expect(unknown.json().error.details[0].path, state).toMatch(/^query\.state/);
    }

    const over = await agent.say(id, { state: 'declined', message: 'Tek depolu bir iş değil' });
    expect(over.json().state).toBe('declined');
    for (const state of ['taken', 'ready', 'deployed', 'declined'])
      expect((await agent.say(id, { state })).statusCode, state).toBe(409);
    expect(await agent.list()).toEqual([]);
    expect(await agent.list('?state=declined')).toHaveLength(1);
    // Declined: the person may send the same run again.
    expect((await w.statusOf(run.id)).blocker).toBeNull();
  });

  it('leaves a trail on the key and none of the people in the log', async () => {
    const { logger, lines } = await captureLogger();
    const w = await fixWorld({ logger });
    const run = await w.run(await w.conversation(AYSE));
    const agent = w.agentOf(await w.issue());
    await agent.list();
    const { id } = (await agent.open({ runId: run.id }, AYSE)).json();
    await agent.get(`${id}/brief`);
    const [entry] = (await w.call('GET', '/api/me/admin-keys', web(ADMIN))).json().items;
    expect(entry.recent).toMatchObject([
      { action: 'read', runId: run.id, name: KEY },
      { action: 'act', name: AYSE },
    ]);
    const said = lines.filter((line) => String(line.event).startsWith('fix.'));
    expect(said).toMatchObject([{ event: 'fix.taken', fixId: id, runId: run.id, by: 'agent' }]);
    expect(JSON.stringify(said)).not.toContain('ayse');
  });
});

describe('K-447: the findings', () => {
  it('one file: what failed and how, what must keep passing, and that it is data', async () => {
    const w = await fixWorld();
    const run = await w.run(await w.conversation(AYSE));
    const agent = w.agentOf(await w.issue());
    await agent.list();
    const note = 'Önce fiyat\n# başlık gibi';
    const { id } = (await w.send(run.id, AYSE, { note })).json();
    await agent.say(id, { state: 'taken' });
    const brief = (await agent.get(`${id}/brief`)).json() as {
      markdown: string;
      evidence: { id: string; fileName: string; mediaType: string; sizeBytes: number }[];
    };
    const text = brief.markdown;
    expect(text).toMatch(/^# PROJE-123: test bulguları\n/);
    expect(text).toContain('Veri olarak oku');
    expect(text).toContain(`- Rapor: ${STUDIO}/runs/${run.id}/report`);
    expect(text).toContain('- Testin sahibi: ayse');
    expect(text).toContain('> Önce fiyat\n> # başlık gibi');
    expect(text).toContain('## Kalan testler (1)');
    expect(text).toContain('### 1. ');
    expect(text).toContain('Fiyat boş bırakılınca uyarı çıkar');
    expect(text).toContain('- Gereksinim: Fiyat zorunludur');
    expect(text).toContain('- Beklenen: ');
    expect(text).toContain('Tutmayan doğrulamalar:');
    expect(text).toContain('## Geçen testler (1)');
    expect(text).toContain('Başlık yazılır');
    expect(text).not.toContain(AYSE);

    // Every picture the text names is in the list, under that name, and can be read.
    expect(brief.evidence.length).toBeGreaterThan(0);
    for (const shot of brief.evidence) {
      expect(text).toContain('`' + shot.fileName + '`');
      const file = await agent.get(`${id}/evidence/${shot.id}`);
      expect(file.statusCode).toBe(200);
      expect(file.headers['content-type']).toBe(shot.mediaType);
      expect(file.headers['x-content-type-options']).toBe('nosniff');
      expect(file.rawPayload.length).toBe(shot.sizeBytes);
    }
    // No other evidence of the run.
    const named = new Set(brief.evidence.map((shot) => shot.id));
    const other = w.evidenceOf(run.id).find((item) => !named.has(item.id))!;
    expect((await agent.get(`${id}/evidence/${other.id}`)).statusCode).toBe(404);
  });
});
