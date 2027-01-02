/**
 * K-456: one request to test may open several runs (K-453), and its Jira issue has one open fix
 * request at a time. So what failed in each of those runs goes with the one that is sent, and the
 * fix passes only when all of it was tested again. Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import type { FixBrief, TestRun } from '@studio/contracts';
import { rid } from './chat-helpers.ts';
import { AYSE, FAILED, fixWorld, KEY, STUDIO, web } from './fix-helpers.ts';
import type { FixWorld } from './fix-helpers.ts';

const API = 'Yorum ucu boş metni reddeder';

async function connected(w: FixWorld) {
  const agent = w.agentOf(await w.issue());
  await agent.list();
  return agent;
}
/** As if the run had driven that platform: the engine here has a browser only. */
const onPlatform = (w: FixWorld, run: TestRun, platform: string): void =>
  void w.sqlite
    .prepare('UPDATE test_cases SET platform = ? WHERE run_id = ?')
    .run(platform, run.id);

describe('K-456: the findings of the whole test', () => {
  it('what failed in the other runs of the same test goes with it, and can be read', async () => {
    const w = await fixWorld();
    const agent = await connected(w);
    const conversationId = await w.conversation(AYSE);
    const screens = await w.run(conversationId, { title: 'İlan formu (arayüz)' });
    const api = await w.run(conversationId, {
      title: 'Yorum uçları (API)',
      failed: [API],
      passed: ['Yorum listesi döner'],
      jiraKey: null,
    });
    const alone = await w.run(conversationId, { title: 'Favoriler', failing: false });
    // From the first run's report: its own first, then the others'. A run that passed gives none.
    expect(await w.statusOf(screens.id)).toMatchObject({
      blocker: null,
      failed: [FAILED, API],
      runIds: [screens.id, api.id],
    });
    expect((await w.statusOf(alone.id)).blocker).toBe('no_failed_tests');

    // The other run's report tells of the same request, and takes it back too.
    const first = (await w.send(screens.id)).json() as { id: string };
    expect(await w.statusOf(api.id)).toMatchObject({ fix: { id: first.id, state: 'waiting' } });
    const back = await w.call('POST', `/api/test-runs/${api.id}/fix/cancel`, web(AYSE));
    expect(back.json()).toMatchObject({ id: first.id, state: 'cancelled' });

    const { id } = (await w.send(screens.id)).json();
    expect((await agent.get(id)).json()).toMatchObject({
      runId: screens.id,
      runIds: [screens.id, api.id],
      failed: [FAILED, API],
    });
    await agent.say(id, { state: 'taken' });
    const brief = (await agent.get(`${id}/brief`)).json() as FixBrief;
    expect(brief.markdown).toContain('Bulgular aynı testin 2 koşusundan gelir.');
    expect(brief.markdown).toContain('## Kalan testler (2)');
    for (const run of [screens, api])
      expect(brief.markdown).toContain(`- Rapor: ${STUDIO}/runs/${run.id}/report`);
    expect(brief.markdown).toMatch(
      /### 2\. .*Yorum ucu boş metni reddeder\n\n- Koşu: Yorum uçları/,
    );
    expect(brief.markdown).toContain('Yorum listesi döner');
    // Pictures of both runs, under names that do not clash.
    const owners = new Set<string>();
    for (const shot of brief.evidence) {
      expect((await agent.get(`${id}/evidence/${shot.id}`)).statusCode).toBe(200);
      owners.add(w.execution.evidence.get(shot.id).runId);
    }
    expect(owners).toEqual(new Set([screens.id, api.id]));
    expect(new Set(brief.evidence.map((shot) => shot.fileName)).size).toBe(brief.evidence.length);
  });

  it('a run of another issue, or of another request in the conversation, stays out', async () => {
    const w = await fixWorld();
    await connected(w);
    const conversationId = await w.conversation(AYSE);
    const earlier = await w.run(conversationId, { failed: ['Eski istek testi'] });
    const asked = await w.call('POST', `/api/conversations/${conversationId}/messages`, web(AYSE), {
      text: 'Şimdi de yalnız fiyatı test et.',
      clientRequestId: rid(),
    });
    expect(asked.statusCode, asked.body).toBe(202);
    await w.quiet(conversationId);
    const run = await w.run(conversationId);
    await w.run(conversationId, { failed: ['Başka iş testi'], jiraKey: 'PROJE-9' });
    expect(await w.statusOf(run.id)).toMatchObject({ failed: [FAILED], runIds: [run.id] });
    expect(await w.statusOf(earlier.id)).toMatchObject({
      failed: ['Eski istek testi'],
      runIds: [earlier.id],
    });
  });

  it('waits for the runs that are still going, and takes none that comes later', async () => {
    const w = await fixWorld();
    const agent = await connected(w);
    const conversationId = await w.conversation(AYSE);
    const run = await w.run(conversationId);
    const going = await w.run(conversationId, { failed: [API], finish: false });
    expect(await w.statusOf(run.id)).toMatchObject({
      blocker: 'request_not_finished',
      failed: [],
      runIds: [],
    });
    const refused = await w.send(run.id);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.message).toBe(
      'Bu testin işi sürüyor; bulgular bütün koşuları bitince birlikte gönderilir.',
    );
    await w.tools.finish(going.id, { summary: '' }, w.caller({ conversationId }));
    const { id } = (await w.send(run.id)).json();
    const later = await w.run(conversationId, { failed: ['Sonradan açılan'] });
    expect((await agent.get(id)).json().runIds).toEqual([run.id, going.id]);
    await agent.say(id, { state: 'taken' });
    expect((await agent.get(`${id}/brief`)).json().markdown).not.toContain('Sonradan açılan');
    expect(await w.statusOf(later.id)).toMatchObject({ blocker: 'already_open', fix: null });
  });

  it('nor while the answer that opens them is still being written', async () => {
    const w = await fixWorld();
    await connected(w);
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let run: TestRun | undefined;
    const conversationId = await w.conversation(AYSE);
    w.provider.script = async function* () {
      run = await w.run(conversationId);
      await held;
      yield { type: 'text', text: 'tamam' };
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    await w.call('POST', `/api/conversations/${conversationId}/messages`, web(AYSE), {
      text: 'Yeniden test et.',
      clientRequestId: rid(),
    });
    await expect.poll(() => run?.state).toBe('completed');
    expect((await w.statusOf(run!.id)).blocker).toBe('request_not_finished');
    release();
    await w.quiet(conversationId);
    expect((await w.statusOf(run!.id)).blocker).toBeNull();
  });

  it('the same test on two platforms is two; twice on one is one', async () => {
    const w = await fixWorld();
    await connected(w);
    const conversationId = await w.conversation(AYSE);
    const android = await w.run(conversationId, { title: 'Android' });
    const ios = await w.run(conversationId, { title: 'iOS' });
    const again = await w.run(conversationId, { title: 'iOS, ikinci' });
    onPlatform(w, android, 'android');
    for (const run of [ios, again]) onPlatform(w, run, 'ios');
    expect(await w.statusOf(android.id)).toMatchObject({
      failed: [`[Android] ${FAILED}`, `[iOS] ${FAILED}`],
      runIds: [android.id, ios.id, again.id],
    });
    // One platform passed: the name still says on which one it failed.
    const other = await w.conversation(AYSE);
    const failed = await w.run(other, { jiraKey: 'PROJE-5' });
    const passed = await w.run(other, { jiraKey: 'PROJE-5', failing: false });
    onPlatform(w, failed, 'android');
    onPlatform(w, passed, 'ios');
    expect((await w.statusOf(failed.id)).failed).toEqual([`[Android] ${FAILED}`]);
  });

  it('a phone is named even when it was the only platform; the web only beside another', async () => {
    const w = await fixWorld();
    await connected(w);
    for (const [platforms, names] of [
      [['android'], [`[Android] ${FAILED}`]],
      [['web'], [FAILED]],
      [
        ['web', 'mobile_web'],
        [`[Web] ${FAILED}`, `[Mobil web] ${FAILED}`],
      ],
    ] as const) {
      const conversationId = await w.conversation(AYSE);
      const runs: TestRun[] = [];
      for (const platform of platforms) {
        const run = await w.run(conversationId, { title: `Koşu (${platform})` });
        onPlatform(w, run, platform);
        runs.push(run);
      }
      expect((await w.statusOf(runs[0]!.id)).failed, platforms.join()).toEqual(names);
    }
  });

  it('a name too long with its platform in front is shown short and kept whole', async () => {
    const w = await fixWorld();
    await connected(w);
    const long = 'Uzun ilan başlığı yazılınca uyarı çıkar '.repeat(8).slice(0, 299) + 'x';
    const run = await w.run(await w.conversation(AYSE), { failed: [long] });
    onPlatform(w, run, 'android');
    const [name] = (await w.statusOf(run.id)).failed;
    expect(name).toHaveLength(300);
    expect(name).toMatch(/^\[Android\] Uzun .*…$/);
    const { id } = (await w.send(run.id)).json();
    const kept = w.sqlite.prepare('SELECT failed_json FROM fix_requests WHERE id = ?').pluck();
    expect(JSON.parse(kept.get(id) as string)).toEqual([`[Android] ${long}`]);
  });

  it('a name that failed twice in one run stays twice', async () => {
    const w = await fixWorld();
    await connected(w);
    const conversationId = await w.conversation(AYSE);
    const first = await w.run(conversationId, { failed: [FAILED, FAILED] });
    await w.run(conversationId, { title: 'İkinci', failed: [FAILED] });
    expect((await w.statusOf(first.id)).failed).toEqual([FAILED, FAILED]);
  });
});

describe('K-456: the retest of all of it', () => {
  const OTHERS = ['Açıklama kısa kalınca uyarı çıkar', 'Fotoğrafsız ilan yayına alınmaz'];

  /** A deployed fix of three failed tests; `answer`: what the retest runs. */
  async function deployed(
    w: FixWorld,
    answer: (conversationId: string) => Promise<void>,
    failed = [FAILED, ...OTHERS],
  ) {
    await w.connectClaude(AYSE);
    const conversationId = await w.conversation(AYSE);
    const agent = await connected(w);
    const run = await w.run(conversationId, { failed });
    const { id } = (await w.send(run.id)).json();
    w.provider.script = async function* (input) {
      if (input.prompt.startsWith(KEY + ' için bir düzeltme')) await answer(conversationId);
      yield { type: 'text', text: 'tamam' };
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    expect((await agent.say(id, { state: 'deployed' })).statusCode).toBe(200);
    await w.settled(id);
    return w.fixOf(id);
  }

  it('one of three run again and passed is not a passed fix', async () => {
    const w = await fixWorld();
    let retest = '';
    const fix = await deployed(w, async (id) => {
      retest = (await w.run(id, { failing: false, passed: [FAILED] })).id;
    });
    expect(fix).toMatchObject({
      state: 'unverified',
      message:
        'Yeniden testte koşulanlar geçti, ama kalan testlerin hepsi koşulmadı: ' +
        '"Açıklama kısa kalınca uyarı çıkar", "Fotoğrafsız ilan yayına alınmaz".',
      retest: { runId: retest, verdict: 'passed' },
    });
  });

  it('nor is one whose retest ran only tests that had passed before', async () => {
    const w = await fixWorld();
    const fix = await deployed(w, async (id) => {
      await w.run(id, { failing: false, passed: ['Başlık yazılır'] });
    });
    expect(fix.state).toBe('unverified');
    expect(fix.message).toContain(FAILED);
  });

  it('nor one whose retest has a test of a longer name instead', async () => {
    const w = await fixWorld();
    const fix = await deployed(w, async (id) => {
      const longer = `${OTHERS[1]} ve taslak kalır`;
      await w.run(id, { failing: false, passed: [FAILED, OTHERS[0]!, longer] });
    });
    expect(fix.state).toBe('unverified');
    expect(fix.message).toContain(`koşulmadı: "${OTHERS[1]}".`);
  });

  it('all three, over two runs and two with a mark of the second time, is', async () => {
    const w = await fixWorld();
    const fix = await deployed(w, async (id) => {
      await w.run(id, { failing: false, passed: [FAILED], title: 'Yeniden: fiyat' });
      await w.run(id, {
        failing: false,
        passed: [`${OTHERS[0]} (yeniden test)`, `3. ${OTHERS[1]}`, 'Başlık yazılır'],
        title: 'Yeniden: ötekiler',
      });
    });
    expect(fix).toMatchObject({ state: 'passed', message: null });
  });

  it('a name that failed twice in one run passes twice in one run, not once in two', async () => {
    const w = await fixWorld();
    const twice = [FAILED, FAILED];
    const once = await deployed(
      w,
      async (id) => {
        await w.run(id, { failing: false, passed: [FAILED], title: 'Yeniden: bir' });
        await w.run(id, { failing: false, passed: [FAILED], title: 'Yeniden: iki' });
      },
      twice,
    );
    expect(once.state).toBe('unverified');
    const other = await fixWorld();
    const both = await deployed(
      other,
      async (id) => void (await other.run(id, { failing: false, passed: twice })),
      twice,
    );
    expect(both.state).toBe('passed');
  });

  it('a test left in any of its runs is counted, wherever it is', async () => {
    const w = await fixWorld();
    const fix = await deployed(w, async (id) => {
      await w.run(id, { failed: [OTHERS[0]!], passed: [FAILED], title: 'Yeniden: bir' });
      await w.run(id, { failed: [OTHERS[1]!], passed: [], title: 'Yeniden: iki' });
    });
    expect(fix).toMatchObject({ state: 'failed', message: 'Yeniden testte 2 test kaldı.' });
  });

  it('a run that ended without a test keeps the rest from being called passed', async () => {
    const w = await fixWorld();
    const fix = await deployed(w, async (id) => {
      await w.run(id, { failing: false, passed: [FAILED, ...OTHERS], title: 'Yeniden: web' });
      await w.run(id, { failing: false, passed: [], title: 'Yeniden: mobil' });
    });
    expect(fix.state).toBe('unverified');
    expect(fix.message).toMatch(/^Yeniden test karara bağlanamadı: Belirsiz\. /);
    expect(fix.message).toContain('Yeniden: mobil');
  });
});
