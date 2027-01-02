/**
 * K-385: what a test's record holds for the reader of the report: platform, type, one-sentence
 * summary, what happened, the steps in words, the question for the product owner; and the tested
 * app's version on the run. The agent writes them; Studio cuts and masks them, never refuses a
 * test because of them, and knows the platform (and, on a device, the version) itself.
 */
import { cpSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  APP_VERSION_MAX,
  RunReport,
  TEST_ACTUAL_MAX,
  TEST_QUESTION_MAX,
  TEST_STEP_MAX,
  TEST_STEPS_MAX,
  TEST_SUMMARY_MAX,
  TestCase,
  TestRun,
} from '@studio/contracts';
import { parseSkillResult } from '../src/agents/skill-workspace.ts';
import { openDatabase } from '../src/db/connection.ts';
import { createAppVersionReader } from '../src/devices/app-version.ts';
import type { AgentStepInput } from '../src/execution/engine-api.ts';
import {
  normalizeReportFields,
  parseAppVersion,
  parsePlatform,
  parseTestType,
} from '../src/execution/report-fields.ts';
import { browserPlatform, devicePlatform, DrivenSurfaces } from '../src/execution/surfaces.ts';
import { MIGRATIONS_DIR } from '../src/paths.ts';
import { targetOf } from '../src/providers/claude-code.ts';
import type { RuntimeEvent, TurnInput } from '../src/providers/types.ts';
import { agentChat, agentMd, FIXTURE_SKILLS, writeLibrary } from './agent-helpers.ts';
import {
  BASE_URL,
  button,
  CASE,
  FakeBrowser,
  FakeHttp,
  gate,
  rig,
  VISIBLE,
} from './execution-fakes.ts';
import type { Rig } from './execution-fakes.ts';
import { callTool, ScriptedProvider } from './fake-provider.ts';
import { get, world } from './faz6-helpers.ts';
import { tempDir, waitFor } from './helpers.ts';

const SIMULATOR = '2F1B7C1E-1111-4222-8333-0123456789AB';
const IPHONE = '00008110-001A2B3C4D5E601E';

describe('K-385: the words an agent may use (pure)', () => {
  it('platform: the team’s names; nothing when it names none or two', () => {
    for (const [text, platform] of [
      ['web', 'web'],
      ['Web masaüstü (Chromium)', 'web'],
      ['mobile_web', 'mobile_web'],
      ['mWeb', 'mobile_web'],
      ['Mobil web, Android Chrome', 'mobile_web'],
      ['iOS 18.2', 'ios'],
      ['İOS', 'ios'],
      ['iPhone 15', 'ios'],
      ['ANDROID 15', 'android'],
      ['API', 'api'],
      ['ios | android', undefined],
      ['Web ve mobil web', undefined],
      ['masa', undefined],
      ['', undefined],
      [42, undefined],
    ] as const)
      expect(parsePlatform(text), String(text)).toBe(platform);
  });

  it('type: known words map to the known types; any other short word is a type of its own', () => {
    for (const [text, type] of [
      ['functional', 'functional'],
      ['Fonksiyonel', 'functional'],
      ['İşlevsel', 'functional'],
      ['Event', 'event'],
      ['analitik', 'event'],
      ['Tasarım', 'design'],
      ['Erişilebilirlik', 'erisilebilirlik'],
      ['yük testi', 'yuk-testi'],
      ['functional | event | design', undefined],
      ['x'.repeat(30), undefined],
      [null, undefined],
    ] as const)
      expect(parseTestType(text), String(text)).toBe(type);
  });

  it('long text is cut, step numbers are dropped, more than twelve steps lose nothing at the end', () => {
    const fields = normalizeReportFields({
      summary: `  ${'uzun '.repeat(100)}`,
      actual: 'a'.repeat(5000),
      steps: ['1. Sayfayı aç.', '- Kaydet’e bas.', '', '3) Listeye dön.'],
      productQuestion: 'soru '.repeat(300),
    });
    expect(fields.summary!.length).toBeLessThanOrEqual(TEST_SUMMARY_MAX);
    expect(fields.summary).toMatch(/^uzun .*…$/);
    expect(fields.actual).toHaveLength(TEST_ACTUAL_MAX);
    expect(fields.productQuestion!.length).toBeLessThanOrEqual(TEST_QUESTION_MAX);
    expect(fields.steps).toEqual(['Sayfayı aç.', 'Kaydet’e bas.', 'Listeye dön.']);

    const many = normalizeReportFields({
      steps: Array.from({ length: 15 }, (_, index) => `Adım ${index + 1}`).join('\n'),
    }).steps!;
    expect(many).toHaveLength(TEST_STEPS_MAX);
    expect(many.at(-1)).toBe('Adım 12 → Adım 13 → Adım 14 → Adım 15');
    expect(normalizeReportFields({ steps: ['a'.repeat(1000)] }).steps![0]).toHaveLength(
      TEST_STEP_MAX,
    );
    expect(parseAppVersion('5'.repeat(200))).toHaveLength(APP_VERSION_MAX);
    // What the contract takes is what comes out.
    expect(TestCase.shape.steps.safeParse(many).success).toBe(true);
    expect(TestCase.shape.summary.safeParse(fields.summary).success).toBe(true);
  });

  it('what holds nothing is left out; a secret is hidden before the text is cut', () => {
    expect(
      normalizeReportFields({
        platform: 'bilinmiyor',
        testType: '',
        summary: '  ',
        actual: 7,
        steps: [],
        productQuestion: null,
      }),
    ).toEqual({});
    const mask = (text: string) => text.replaceAll('sentetik-parola-1', '•••');
    const atTheCut = `${'a'.repeat(TEST_SUMMARY_MAX - 5)}sentetik-parola-1`;
    const masked = normalizeReportFields(
      { summary: atTheCut, steps: ['Parola sentetik-parola-1 yazıldı.'] },
      mask,
    );
    expect(JSON.stringify(masked)).not.toContain('sent');
    expect(masked.steps).toEqual(['Parola ••• yazıldı.']);
  });
});

describe('K-385: the surface a test drove (pure)', () => {
  it('a browser by its width, a device by its id', () => {
    expect(browserPlatform({ mobile: false, width: 1440 })).toBe('web');
    expect(browserPlatform({ mobile: false, width: 390 })).toBe('mobile_web');
    expect(browserPlatform({ mobile: true, width: 1024 })).toBe('mobile_web');
    expect(devicePlatform(SIMULATOR)).toBe('ios');
    expect(devicePlatform(IPHONE)).toBe('ios');
    for (const android of ['emulator-5554', 'Pixel_8_API_35', '10.0.0.7:5555', 'R58M000TEST'])
      expect(devicePlatform(android), android).toBe('android');
  });

  it('external tools count by what they drive; a tool that drives no screen does not', () => {
    const only = (...calls: Parameters<DrivenSurfaces['noteTool']>[0][]) => {
      const surfaces = new DrivenSurfaces();
      for (const call of calls) surfaces.noteTool(call, true);
      return surfaces.platformOf('ui', undefined, true);
    };
    expect(only({ tool: 'playwright:browser_click' })).toBe('web');
    expect(only({ tool: 'playwright-mobil:browser_click' })).toBe('mobile_web');
    expect(only({ tool: 'mobile:mobile_tap', device: SIMULATOR })).toBe('ios');
    expect(only({ tool: 'mobile:mobile_tap', device: 'emulator-5554' })).toBe('android');
    expect(only({ tool: 'Bash' })).toBeUndefined();
    // A resized window is a phone's page until the browser is closed.
    const narrow = { tool: 'playwright:browser_resize', width: 390 };
    expect(only(narrow, { tool: 'playwright:browser_click' })).toBe('mobile_web');
    expect(
      only(
        narrow,
        { tool: 'playwright:browser_close' },
        { tool: 'playwright:browser_navigate' },
        { tool: 'playwright:browser_click' },
      ),
    ).toBe('web');
  });

  it('the agent’s word counts only where Studio saw nothing else', () => {
    const surfaces = new DrivenSurfaces();
    surfaces.note('web', true);
    expect(surfaces.platformOf('ui', 'ios', true)).toBe('web');
    expect(surfaces.platformOf('ui', 'web', true)).toBe('web');
    // Two screens were driven: the word chooses between them.
    surfaces.note('mobile_web', true);
    expect(surfaces.platformOf('ui', 'web', true)).toBe('web');
    expect(surfaces.platformOf('ui', undefined, true)).toBe('mobile_web');
    // An API test that also looked at the page stays one.
    expect(surfaces.platformOf('api', undefined, true)).toBe('api');
    surfaces.endCase();
    // Nothing driven while it was open: the word, else the run's only screen (here two).
    expect(surfaces.platformOf('ui', 'ios', true)).toBe('ios');
    expect(surfaces.platformOf('ui', undefined, true)).toBeUndefined();
    surfaces.note('api', true);
    expect(surfaces.platformOf('other', undefined, true)).toBe('api');
  });
});

describe('K-385: the app’s version is read from the device', () => {
  const reader = (
    answers: Record<string, string>,
    over: Partial<Parameters<typeof createAppVersionReader>[0]> = {},
  ) => {
    const ran: string[] = [];
    const read = createAppVersionReader({
      adb: '/opt/adb',
      serialOf: (device) => Promise.resolve(device === 'yok' ? null : 'emulator-5554'),
      platform: 'darwin',
      run: (file, args) => {
        const line = [path.basename(file), ...args].join(' ');
        ran.push(line);
        const hit = Object.entries(answers).find(([part]) => line.includes(part));
        return Promise.resolve(hit ? hit[1] : null);
      },
      ...over,
    });
    return { read, ran };
  };

  it('Android: the package manager’s version name and code', async () => {
    const { read, ran } = reader({
      'dumpsys package com.example.shop':
        'Packages:\n  versionCode=812 minSdk=24\n  versionName=5.2.0\nHidden system packages:\n  versionCode=1\n  versionName=1.0',
    });
    expect(await read({ device: 'Pixel_8', app: 'com.example.shop' })).toBe('5.2.0 (812)');
    expect(ran).toEqual(['adb -s emulator-5554 shell dumpsys package com.example.shop']);
  });

  it('iOS simulator: the installed bundle’s Info.plist', async () => {
    const { read } = reader({
      get_app_container: '/Users/x/Shop.app\n',
      CFBundleShortVersionString: '4.2.0\n',
      CFBundleVersion: '318\n',
    });
    expect(await read({ device: SIMULATOR, app: 'com.example.shop' })).toBe('4.2.0 (318)');
  });

  it('null when it cannot be told; nothing that is not an app’s name reaches a command', async () => {
    const { read, ran } = reader({});
    for (const target of [
      { device: 'yok', app: 'com.example.shop' },
      { device: SIMULATOR, app: 'com.apple.mobilesafari' },
      { device: 'emulator-5554', app: 'com.android.chrome' },
      { device: 'emulator-5554', app: 'com.example.shop; rm -rf /' },
      { device: 'emulator-5554', app: '$(id)' },
      { device: 'emulator-5554', app: '-x.y' },
    ])
      expect(await read(target), target.app).toBeNull();
    expect(ran).toEqual([]);
    // Not installed; no adb beside the server; no Xcode there.
    expect(await read({ device: 'emulator-5554', app: 'com.example.shop' })).toBeNull();
    const none = reader({}, { adb: null, platform: 'linux' });
    expect(await none.read({ device: 'emulator-5554', app: 'com.example.shop' })).toBeNull();
    expect(await none.read({ device: SIMULATOR, app: 'com.example.shop' })).toBeNull();
    expect(none.ran).toEqual([]);
  });

  it('the provider passes on only what a tool call works on', () => {
    expect(
      targetOf({
        device: 'emulator-5554',
        packageName: 'com.example.shop',
        text: 'gizli',
        width: '390',
      }),
    ).toEqual({ device: 'emulator-5554', app: 'com.example.shop' });
    expect(targetOf({ bundleId: 'com.example.shop' })).toEqual({ app: 'com.example.shop' });
    expect(targetOf({ width: 390, height: 844 })).toEqual({ width: 390 });
    expect(targetOf({ url: 'https://shop.test' })).toEqual({});
  });
});

/* ------------------------------ through the tools ------------------------------ */

const EXECUTOR = agentMd('ui-test-expert', {
  title: 'UI Test Expert',
  tools: ['run.start', 'run.case', 'run.finish', 'browser.open', 'browser.assert'],
  capabilities: ['ui_testing'],
  tasks: ['ui_test'],
});

async function toolRig(guards: 'off' | 'on') {
  const provider = new ScriptedProvider();
  const built = await agentChat({
    provider,
    libraryDir: writeLibrary({ 'ui-test-expert': EXECUTOR }, FIXTURE_SKILLS),
    config: { guards },
    skillModePlaywright: () => null,
    execution: {
      browser: new FakeBrowser(),
      http: new FakeHttp(),
      probe: () => Promise.resolve(true),
      appVersion: () => Promise.resolve(null),
    },
  });
  await built.app.studio.execution.environments.create({
    name: 'Mağaza',
    baseUrl: BASE_URL,
    extraOrigins: [],
    kind: 'test',
    allowWrites: false,
  });
  return { ...built, provider };
}

describe('K-385: run.case takes the fields, in both modes', () => {
  it.each(['off', 'on'] as const)('guards %s', async (guards) => {
    const { app, provider } = await toolRig(guards);
    const texts: string[] = [];
    const { requirement: _none, ...begin } = CASE;
    provider.script = async function* (input: TurnInput): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield* callTool(input, 'run.start', { title: 'Sepet', baseUrl: BASE_URL });
      yield* callTool(input, 'run.case', {
        action: 'begin',
        ...begin,
        title: 'Tükenen ürün sepette nasıl görünür',
        testType: 'Tasarım',
      });
      const asked = yield* callTool(input, 'run.case', {
        action: 'end',
        outcome: 'inconclusive',
        reason: 'Kural yazılı değil.',
        platform: 'iOS',
        appVersion: '4.2.0 (318)',
        summary: 'Satır sepette soluk duruyor.',
        actual: 'Satır soluk, adet değiştirilemiyor.',
        steps: '1. Ürünü sepete ekle.\n2. Ürünü stoktan düşür.\n3. Sepeti aç.',
        productQuestion: 'Tükenen ürün sepetten silinsin mi, etiketle kalsın mı?',
      });
      texts.push(asked?.text ?? '');
      // An agent that gives none of them: the test is recorded all the same.
      yield* callTool(input, 'run.case', { action: 'begin', ...begin, title: 'Alan verilmeyen' });
      const plain = yield* callTool(input, 'run.case', {
        action: 'end',
        outcome: 'blocked',
        reason: 'Hesap yok.',
      });
      texts.push(plain?.text ?? '');
      yield* callTool(input, 'run.finish', { summary: 'Bitti.' });
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const agentRun = await app.studio.agents.runtime.run({
      agentId: 'ui-test-expert',
      input: 'Sepeti test et',
      depth: 0,
      rootRunId: `root-k385-${guards}`,
    });
    expect(agentRun.status).toBe('completed');
    expect(provider.toolResults.filter((item) => item.result?.isError === true)).toEqual([]);

    const list = (await app.inject({ method: 'GET', url: '/api/test-runs' })).json() as {
      items: TestRun[];
    };
    const runId = list.items[0]!.id;
    const detail = (await app.inject({ method: 'GET', url: `/api/test-runs/${runId}` })).json() as {
      run: TestRun;
      cases: TestCase[];
    };
    const [first, second] = detail.cases.map((item) => TestCase.parse(item));
    expect(first).toMatchObject({
      result: 'inconclusive',
      platform: 'ios',
      testType: 'design',
      summary: 'Satır sepette soluk duruyor.',
      actual: 'Satır soluk, adet değiştirilemiyor.',
      steps: ['Ürünü sepete ekle.', 'Ürünü stoktan düşür.', 'Sepeti aç.'],
      productQuestion: 'Tükenen ürün sepetten silinsin mi, etiketle kalsın mı?',
    });
    expect(TestRun.parse(detail.run).appVersions).toEqual([
      { platform: 'ios', version: '4.2.0 (318)', source: 'agent' },
    ]);
    // Told once, never refused; a field nobody gave is absent, not empty.
    expect(texts[0]).not.toContain('Rapor: bu testte');
    expect(texts[1]).toContain('Rapor: bu testte `summary` ve `steps` yok; kayıt geçerli.');
    expect(second!.result).toBe('blocked');
    for (const key of ['platform', 'testType', 'summary', 'actual', 'steps', 'productQuestion'])
      expect(second, key).not.toHaveProperty(key);

    // The prompt of both modes asks for them, by the names the tool takes.
    const prompt = provider.calls[0]!.profile!.systemPrompt;
    for (const name of ['`summary`', '`steps`', '`actual`', '`productQuestion`'])
      expect(prompt, name).toContain(name);
    if (guards === 'off')
      for (const name of ['`ozet`', '`adimlar`', '`beklenen`', '`gerceklesen`', '`urunSorusu`'])
        expect(prompt, name).toContain(name);
  });
});

/* ------------------------------ in the engine ------------------------------ */

const appStep = (
  tool: string,
  target: AgentStepInput['target'],
  status: AgentStepInput['status'] = 'succeeded',
): AgentStepInput => ({
  tool,
  title: tool,
  kind: 'browser',
  status,
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  target,
});
const casesOf = (r: Rig, runId: string) => r.execution.runs.detail(runId).cases;

describe('K-385: Studio knows the platform and the version', () => {
  it('its own browser, a phone sized view, an HTTP only test; the agent’s word gives way', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, { ...CASE, title: 'Geniş', platform: 'ios' }, caller);
    await r.tools.open(runId, '/', caller);
    await r.tools.assertUi(runId, { description: 'Görünür', spec: VISIBLE }, caller);
    await r.tools.endCase(runId, { report: { platform: 'android' } }, caller);

    await r.tools.beginCase(runId, { ...CASE, title: 'Dar' }, caller);
    await r.tools.act(runId, { action: 'viewport', viewport: { width: 390, height: 844 } }, caller);
    await r.tools.act(runId, { action: 'click', target: button('Menü') }, caller);
    await r.tools.assertUi(runId, { description: 'Görünür', spec: VISIBLE }, caller);
    await r.tools.endCase(runId, {}, caller);

    await r.tools.beginCase(runId, { ...CASE, title: 'Uç', kind: 'api' }, caller);
    await r.tools.request(
      runId,
      {
        description: 'Ürünler',
        spec: { method: 'GET', url: '/api/urunler' },
        assertions: [{ type: 'status', expected: 200 }],
      },
      caller,
    );
    await r.tools.endCase(runId, {}, caller);
    await r.tools.finish(runId, { summary: '' }, caller);
    expect(casesOf(r, runId).map((item) => [item.title, item.platform])).toEqual([
      ['Geniş', 'web'],
      ['Dar', 'mobile_web'],
      ['Uç', 'api'],
    ]);
  });

  it('a test that drove nothing gets the run’s only screen when the run ends', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, { ...CASE, title: 'Koşulamayan' }, caller);
    await r.tools.endCase(runId, { outcome: 'blocked', reason: 'Hesap yok' }, caller);
    expect(casesOf(r, runId)[0]!.platform).toBeUndefined();
    await r.tools.beginCase(runId, CASE, caller);
    await r.tools.open(runId, '/', caller);
    await r.tools.assertUi(runId, { description: 'Görünür', spec: VISIBLE }, caller);
    await r.tools.endCase(runId, {}, caller);
    await r.tools.finish(runId, { summary: '' }, caller);
    expect(casesOf(r, runId).map((item) => item.platform)).toEqual(['web', 'web']);
  });

  it('a device: platform from its id; the version once, before the agent’s own word', async () => {
    const asked: string[] = [];
    const r = await rig({
      config: { guards: 'off' },
      execution: {
        appVersion: ({ device, app }) => {
          asked.push(`${device} ${app}`);
          return Promise.resolve(device === SIMULATOR ? '4.2.0 (318)' : null);
        },
      },
    });
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, { ...CASE, title: 'iOS' }, caller);
    const ios = { device: SIMULATOR, app: 'com.example.shop' };
    await r.tools.recordAgentStep!(runId, appStep('mobile:mobile_launch_app', ios), null);
    await r.tools.recordAgentStep!(runId, appStep('mobile:mobile_launch_app', ios), null);
    await r.tools.recordAgentStep!(
      runId,
      appStep('mobile:mobile_tap', { device: SIMULATOR }),
      null,
    );
    await r.tools.endCase(
      runId,
      {
        outcome: 'passed',
        reason: 'ölçüldü',
        report: { platform: 'Android', appVersion: '9.9.9' },
      },
      caller,
    );
    // Nothing could be read from the Android device: what the agent says is kept, as its word.
    await r.tools.beginCase(runId, { ...CASE, title: 'Android' }, caller);
    const android = { device: 'emulator-5554', app: 'com.example.shop' };
    await r.tools.recordAgentStep!(
      runId,
      appStep('mobile:mobile_launch_app', android, 'failed'),
      null,
    );
    await r.tools.recordAgentStep!(runId, appStep('mobile:mobile_launch_app', android), null);
    await r.tools.endCase(
      runId,
      { outcome: 'passed', reason: 'ölçüldü', report: { appVersion: '4.2.1 (902)' } },
      caller,
    );
    await r.tools.finish(runId, { summary: '', verdict: 'passed' }, caller);
    expect(casesOf(r, runId).map((item) => item.platform)).toEqual(['ios', 'android']);
    expect(r.execution.runs.get(runId).appVersions).toEqual([
      { platform: 'ios', version: '4.2.0 (318)', source: 'device' },
      { platform: 'android', version: '4.2.1 (902)', source: 'agent' },
    ]);
    // Each app once; a call that failed is not a reason to ask.
    expect(asked).toEqual([`${SIMULATOR} com.example.shop`, 'emulator-5554 com.example.shop']);
  });

  it('a version that arrives after the run ended completes the record, and the report', async () => {
    const hold = gate();
    const r = await rig({
      config: { guards: 'off' },
      execution: { appVersion: () => hold.promise.then(() => '5.2.0 (812)') },
    });
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.recordAgentStep!(
      runId,
      appStep('mobile:mobile_launch_app', { device: 'emulator-5554', app: 'com.example.shop' }),
      null,
    );
    await r.tools.beginCase(runId, CASE, caller);
    await r.tools.endCase(runId, { outcome: 'passed', reason: 'ölçüldü' }, caller);
    await r.tools.finish(runId, { summary: '', verdict: 'passed' }, caller);
    const read = async () =>
      RunReport.parse((await get(r, `/api/test-runs/${runId}/report`)).json()).run.appVersions;
    expect(await read()).toBeUndefined();
    hold.open();
    await waitFor(() => r.execution.runs.get(runId).appVersions !== undefined);
    expect(await read()).toEqual([
      { platform: 'android', version: '5.2.0 (812)', source: 'device' },
    ]);
  });

  it('a withdrawn test keeps its steps, not the sentence and the question about its result', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    r.browser.onAssert = () => ({ status: 'failed', reason: 'görünmüyor' });
    await r.tools.beginCase(runId, CASE, caller);
    await r.tools.open(runId, '/', caller);
    await r.tools.assertUi(runId, { description: 'Görünür', spec: VISIBLE }, caller);
    const { testCase } = await r.tools.endCase(
      runId,
      { report: { summary: 'Düğme yok.', steps: ['Sayfayı aç.'] } },
      caller,
    );
    expect(testCase).toMatchObject({ result: 'failed', summary: 'Düğme yok.' });
    await r.tools.retractCase(
      runId,
      testCase.id,
      'Beklenti yanlış kuruldu: düğme bu rolde hiç gösterilmez.',
      caller,
    );
    const [kept] = casesOf(r, runId);
    expect(kept).toMatchObject({ result: 'inconclusive', steps: ['Sayfayı aç.'] });
    expect(kept).not.toHaveProperty('summary');
    expect(kept).not.toHaveProperty('productQuestion');
  });
});

describe('K-385: the skill’s own result file carries them too', () => {
  const FILE = JSON.stringify({
    verdict: 'KALDI',
    platform: 'ios',
    app: 'com.example.shop/4.2.0 (318)',
    scenarios: [
      {
        id: 'F1',
        title: 'Boş sepet',
        result: 'kaldı',
        note: 'Düğme açık kaldı.',
        tur: 'Fonksiyonel',
        ozet: 'Son ürün silinince düğme açık kalıyor.',
        adimlar: ['Sepeti aç.', 'Son ürünü sil.'],
        beklenen: 'Düğme kapanır.',
        gerceklesen: 'Düğme açık.',
      },
      {
        id: 'F2',
        title: 'Tükenen ürün',
        result: 'ürüne sorulacak',
        platform: 'Android',
        urunSorusu: 'Satır silinsin mi?',
      },
      // A file in the old form keeps working.
      { id: 'F3', title: 'Eski biçim', result: 'geçti', note: 'liste geldi' },
    ],
  });

  it('team names and Studio names alike; the scenarios become the cases', async () => {
    const parsed = parseSkillResult('ORN-1/sonuc.json', FILE)!;
    expect(parsed.cases.map((item) => [item.outcome, item.expected ?? null])).toEqual([
      ['failed', 'Düğme kapanır.'],
      ['inconclusive', null],
      ['passed', null],
    ]);
    const english = parseSkillResult(
      'ORN-1/sonuc.json',
      JSON.stringify({
        cases: [
          {
            title: 'A',
            outcome: 'failed',
            testType: 'event',
            summary: 'Özet.',
            actual: 'Oldu.',
            steps: ['Bir.'],
            expected: 'Olur.',
            appVersion: '1.0',
          },
        ],
      }),
    )!.cases[0]!;
    expect(english).toMatchObject({
      expected: 'Olur.',
      report: {
        testType: 'event',
        summary: 'Özet.',
        actual: 'Oldu.',
        steps: ['Bir.'],
        appVersion: '1.0',
      },
    });

    const r = await rig({ config: { guards: 'off' } });
    const runId = await r.startRun();
    await r.tools.finish(runId, { summary: 'Bitti.' }, r.caller());
    r.tools.importSkillResult!(runId, parsed, 'ui-test-expert');
    const { run, cases } = r.execution.runs.detail(runId);
    expect(cases.map((item) => TestCase.parse(item))).toMatchObject([
      {
        title: 'F1 · Boş sepet',
        result: 'failed',
        expected: 'Düğme kapanır.',
        platform: 'ios',
        testType: 'functional',
        summary: 'Son ürün silinince düğme açık kalıyor.',
        actual: 'Düğme açık.',
        steps: ['Sepeti aç.', 'Son ürünü sil.'],
      },
      { result: 'inconclusive', platform: 'android', productQuestion: 'Satır silinsin mi?' },
      { result: 'passed', platform: 'ios', expected: '' },
    ]);
    expect(run.appVersions).toEqual([
      { platform: 'ios', version: '4.2.0 (318)', source: 'agent' },
      { platform: 'android', version: '4.2.0 (318)', source: 'agent' },
    ]);
  });
});

describe('K-385: a data folder of the version before (migration 0030)', () => {
  it('opens, keeps every row, and an old run’s report has no trace of the new fields', async () => {
    const dataDir = tempDir();
    const before = path.join(tempDir(), 'migrations');
    cpSync(MIGRATIONS_DIR, before, { recursive: true });
    for (const file of readdirSync(before)) if (file >= '0030') rmSync(path.join(before, file));
    const old = openDatabase(dataDir, before);
    old.sqlite
      .prepare(
        `INSERT INTO test_runs (id, title, task, mode, state, result, agents_json, skills_json,
           environment_json, browser_json, limits_json, created_at, started_at, finished_at)
         VALUES ('eski', 'Eski koşu', 'Sepeti sına', 'agent', 'completed', 'failed', '[]', '[]', ?, ?, ?,
           '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:01.000Z', '2026-12-01T10:00:09.000Z')`,
      )
      .run(
        JSON.stringify({
          id: 'env-1',
          name: 'Mağaza',
          baseUrl: BASE_URL,
          extraOrigins: [],
          kind: 'test',
          allowWrites: true,
        }),
        JSON.stringify({
          engine: 'chromium',
          headless: true,
          viewport: { width: 1280, height: 720 },
          mobile: false,
          trace: true,
        }),
        JSON.stringify({ maxDurationMs: 60_000, maxSteps: 10, maxEvidenceBytes: 1000 }),
      );
    const insert = old.sqlite.prepare(
      `INSERT INTO test_cases (id, run_id, idx, title, kind, technique, expected, state, result, result_reason, agent_id)
       VALUES (?, 'eski', ?, ?, 'ui', 'positive', ?, 'finished', ?, ?, 'ui-test-expert')`,
    );
    insert.run('c1', 0, 'Geçen', 'Liste açılır.', 'passed', null);
    insert.run('c2', 1, 'Kalan', 'Uyarı görünür.', 'failed', 'Uyarı görünmedi. Form kapandı.');
    insert.run('c3', 2, 'Belirsiz', '', 'inconclusive', null);
    const runs = old.sqlite.prepare('SELECT * FROM test_runs').all() as object[];
    const cases = old.sqlite.prepare('SELECT * FROM test_cases ORDER BY idx').all() as object[];
    await old.close();

    const w = await world({ dataDir });
    const sqlite = w.app.studio.database.sqlite;
    expect(sqlite.prepare('SELECT * FROM test_runs').all()).toEqual(
      // K-390 (migration 0031) adds the run's devices, 0033 its mobile builds, 0035 its sources; an
      // old run has none.
      runs.map((row) => ({
        ...row,
        app_versions_json: null,
        devices_json: null,
        app_builds_json: null,
        sources_json: null,
      })),
    );
    expect(sqlite.prepare('SELECT * FROM test_cases ORDER BY idx').all()).toEqual(
      cases.map((row) => ({
        ...row,
        platform: null,
        test_type: null,
        summary: null,
        actual: null,
        steps_json: null,
        product_question: null,
      })),
    );
    const detail = w.execution.runs.detail('eski');
    expect(TestRun.parse(detail.run)).not.toHaveProperty('appVersions');
    for (const item of detail.cases)
      for (const key of ['platform', 'testType', 'summary', 'actual', 'steps', 'productQuestion'])
        expect(TestCase.parse(item), key).not.toHaveProperty(key);

    const report = RunReport.parse((await get(w, '/api/test-runs/eski/report')).json());
    expect(report.run).not.toHaveProperty('appVersions');
    // What the old record does say is used: the first sentence of the reason is the summary.
    expect(report.cases.map((item) => item.summary ?? null)).toEqual([
      null,
      'Uyarı görünmedi.',
      null,
    ]);
    const html = (await get(w, '/api/test-runs/eski/report.html')).body;
    const main = html.slice(html.indexOf('<main'), html.indexOf('class="kart kayit"'));
    expect(main).toContain('Uyarı görünmedi.');
    expect(main).not.toMatch(/undefined|>null<|NaN/);
    // No empty heading or box, no filter for what no test has.
    expect(main).not.toMatch(
      /<h[1-6][^>]*>\s*<\/h[1-6]>|<(?:p|li|dd|ol|ul)[^>]*>\s*<\/(?:p|li|dd|ol|ul)>/,
    );
    expect(html).not.toMatch(/name="[pt]"/);
  });
});
