/**
 * K-396: an "expected result" that only points at where the expectation stands ("Görev
 * metnindeki T111 beklentisi.") tells the reader of the report nothing. `run.case` gives it back
 * to the agent once per run; the skill's own result file is read after the agent has ended, so
 * there the pointer is left out. A test's result is never refused because of the field.
 */
import { describe, expect, it } from 'vitest';
import { TestCase } from '@studio/contracts';
import type { TestRun } from '@studio/contracts';
import { skillModePrompt } from '../src/agents/prompt.ts';
import { parseSkillResult } from '../src/agents/skill-workspace.ts';
import { isExpectationPlaceholder } from '../src/execution/report-fields.ts';
import type { RuntimeEvent, TurnInput } from '../src/providers/types.ts';
import { agentChat, agentMd, FIXTURE_SKILLS, writeLibrary } from './agent-helpers.ts';
import { BASE_URL, CASE, FakeBrowser, FakeHttp, rig } from './execution-fakes.ts';
import { callTool, ScriptedProvider } from './fake-provider.ts';

describe('K-396: a pointer is not an expectation (pure)', () => {
  it.each([
    'Görev metnindeki T111 beklentisi.',
    'görev metnindeki T12 beklentisi',
    'İstekteki kabul kriteri',
    'Plandaki S3 beklenen sonucu',
    "Jira'daki AC-2 maddesi.",
    'Senaryodaki beklenti',
    'Yukarıdaki beklenti',
    'TBD',
    'n/a',
    '-',
    '…',
    'bkz. görev metni',
    'Bkz. görev metni, madde 3',
    'Jira kaydındaki 2. kabul kriteri',
    'See task description',
    'The expectation in the task for T12',
    'As described in the task.',
  ])('%s', (text) => {
    expect(isExpectationPlaceholder(text)).toBe(true);
  });

  it.each([
    'Düğme kapanır.',
    'Sepetteki toplam, indirimden sonra 90 TL olur.',
    'Giriş sonrası ana sayfa açılır ve kullanıcının adı görünür.',
    'İlan detayındaki fiyat, listedeki fiyatla aynıdır.',
    'Kayıttaki telefon numarası maskeli görünür.',
    'Plandaki kriteri karşılayan ilanlar listelenir.',
    'Görev metnindeki T111 beklentisi: ilan yayına alınınca "Yayında" etiketi görünür.',
    'HTTP 200 ve gövdede "ok": true',
    'Yok yazısı görünür',
    'Bkz. kabul kriteri 3: başlık 90 karakterle sınırlıdır.',
    'As described in the task, the title is limited to 90 characters.',
  ])('left alone: %s', (text) => {
    expect(isExpectationPlaceholder(text)).toBe(false);
  });

  it('nothing but text; a long text is never a pointer', () => {
    expect(isExpectationPlaceholder(undefined)).toBe(false);
    expect(isExpectationPlaceholder(12)).toBe(false);
    expect(
      isExpectationPlaceholder(`${'Uzun bir açıklama. '.repeat(12)}Görev metnindeki beklenti`),
    ).toBe(false);
  });
});

const EXECUTOR = agentMd('ui-test-expert', {
  title: 'UI Test Expert',
  tools: ['run.start', 'run.case', 'run.finish', 'browser.open', 'browser.assert'],
  capabilities: ['ui_testing'],
  tasks: ['ui_test'],
});

describe('K-396: run.case gives a pointer back once per run', () => {
  it('the first is refused with what to write; the second opens the test with an empty field; a real one is kept', async () => {
    const provider = new ScriptedProvider();
    const { app } = await agentChat({
      provider,
      libraryDir: writeLibrary({ 'ui-test-expert': EXECUTOR }, FIXTURE_SKILLS),
      config: { guards: 'off' },
      skillModePlaywright: () => null,
      execution: {
        browser: new FakeBrowser(),
        http: new FakeHttp(),
        probe: () => Promise.resolve(true),
        appVersion: () => Promise.resolve(null),
      },
    });
    await app.studio.execution.environments.create({
      name: 'Mağaza',
      baseUrl: BASE_URL,
      extraOrigins: [],
      kind: 'test',
      allowWrites: false,
    });
    const { requirement: _none, ...begin } = CASE;
    const answers: Array<{ text: string; isError: boolean }> = [];
    provider.script = async function* (input: TurnInput): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield* callTool(input, 'run.start', { title: 'İlan', baseUrl: BASE_URL });
      const note = async function* (args: Record<string, unknown>) {
        const answer = yield* callTool(input, 'run.case', args);
        answers.push({ text: answer?.text ?? '', isError: answer?.isError === true });
      };
      const pointer = { action: 'begin', ...begin, expected: 'Görev metnindeki T111 beklentisi.' };
      yield* note({ ...pointer, title: 'T111' });
      // The agent corrects it: the expectation itself.
      yield* note({ ...pointer, title: 'T111', expected: 'İlan yayına alınınca "Yayında" yazar.' });
      yield* note({ action: 'end', outcome: 'blocked', reason: 'Tarayıcı başlatılamadı.' });
      // The same kind of pointer again in this run: not refused a second time.
      yield* note({ ...pointer, title: 'T112', expected: 'Plandaki T112 beklentisi' });
      yield* note({ action: 'end', outcome: 'blocked', reason: 'Tarayıcı başlatılamadı.' });
      yield* callTool(input, 'run.finish', { summary: 'Bitti.' });
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const agentRun = await app.studio.agents.runtime.run({
      agentId: 'ui-test-expert',
      input: 'İlanı test et',
      depth: 0,
      rootRunId: 'root-k396',
    });
    expect(agentRun.status).toBe('completed');
    expect(answers.map((item) => item.isError)).toEqual([true, false, false, false, false]);
    expect(answers[0]!.text).toContain('"Görev metnindeki T111 beklentisi."');
    expect(answers[0]!.text).toContain('AYNEN al');
    expect(answers[0]!.text).toContain('bir kez');

    const list = (await app.inject({ method: 'GET', url: '/api/test-runs' })).json() as {
      items: TestRun[];
    };
    const detail = (
      await app.inject({ method: 'GET', url: `/api/test-runs/${list.items[0]!.id}` })
    ).json() as { cases: TestCase[] };
    expect(detail.cases.map((item) => TestCase.parse(item))).toMatchObject([
      { title: 'T111', expected: 'İlan yayına alınınca "Yayında" yazar.', result: 'blocked' },
      { title: 'T112', expected: '', result: 'blocked' },
    ]);
  });
});

describe('K-396: skill mode is told', () => {
  const prompt = (playwright: boolean): string =>
    skillModePrompt([], { playwright } as Parameters<typeof skillModePrompt>[1]);

  it('the expectation itself, also for a test that cannot run', () => {
    expect(prompt(false)).toContain('beklentinin KENDİSİDİR');
    expect(prompt(false)).toContain('Test koşulamasa da');
  });

  it('a browser that does not start: one more try, then one sentence; only where there is a browser', () => {
    expect(prompt(true)).toContain('BİR kez yeniden dene');
    expect(prompt(true)).toContain('kalan senaryoları tek tek deneme');
    expect(prompt(true)).toContain('Tarayıcı başlatılamadı: <hatanın ilk satırı>');
    expect(prompt(false)).not.toContain('Tarayıcı açılmıyorsa');
  });
});

describe('K-396: the skill’s own result file', () => {
  it('a pointer is left out, an expectation is kept; no scenario is lost ("engelli" counts as blocked)', async () => {
    const parsed = parseSkillResult(
      'ORN-1/sonuc.json',
      JSON.stringify({
        verdict: 'KOŞULAMADI',
        scenarios: [
          {
            id: 'T111',
            title: 'İlan yayını',
            result: 'engelli',
            beklenen: 'Görev metnindeki T111 beklentisi.',
            gerceklesen: 'Tarayıcı başlatılamadı (Chromium: "No usable sandbox").',
          },
          {
            id: 'T112',
            title: 'İlan düzenleme',
            result: 'koşulamadı',
            beklenen: 'Kaydet sonrası yeni başlık listede görünür.',
            gerceklesen: 'Tarayıcı başlatılamadı (Chromium: "No usable sandbox").',
          },
        ],
      }),
    )!;
    const r = await rig({ config: { guards: 'off' } });
    const runId = await r.startRun();
    await r.tools.finish(runId, { summary: 'Bitti.' }, r.caller());
    r.tools.importSkillResult!(runId, parsed, 'ui-test-expert');
    const { cases } = r.execution.runs.detail(runId);
    expect(cases.map((item) => TestCase.parse(item))).toMatchObject([
      { title: 'T111 · İlan yayını', result: 'blocked', expected: '' },
      {
        title: 'T112 · İlan düzenleme',
        result: 'blocked',
        expected: 'Kaydet sonrası yeni başlık listede görünür.',
      },
    ]);
  });
});
