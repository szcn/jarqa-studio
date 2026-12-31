/**
 * K-413: `app.acquire` in a run that the device bridge drives. The build Studio found on Bitrise
 * goes to the person's own computer by the bridge's install job, and to that computer alone. The
 * mock Bitrise and a "bridge" of a few lines; no device, no `adb`, no network.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AgentRun,
  AppAcquireResult,
  DEVICE_BRIDGE_MODEL_NOTE,
  TestApp,
  TestRun,
} from '@studio/contracts';
import { AndroidInstaller } from '../src/app-builds/adb.ts';
import { AppBuildService } from '../src/app-builds/service.ts';
import type { AppBuildServiceDeps } from '../src/app-builds/service.ts';
import { resultText } from '../src/app-builds/tool.ts';
import { REPO_ROOT } from '../src/paths.ts';
import type { ToolResult, TurnInput } from '../src/providers/types.ts';
import type { InspectResult } from '../src/test-apps/inspect.ts';
import { mockApk, sha256Of } from '../../../tests/fixtures/adb-mock/apk.ts';
import {
  MOCK_BITRISE_TOKEN,
  mockArtifactSlug,
  startBitriseMock,
} from '../../../tests/fixtures/bitrise-mock/server.ts';
import { MemoryJiraSecrets } from '../../../tests/fixtures/jira-mock/secrets.ts';
import { agentChat, agentMd, FIXTURE_SKILLS, writeLibrary } from './agent-helpers.ts';
import { KLM_7008, template, XYZ_6940 } from './app-build-examples.ts';
import { ANDROID_APP } from './app-build-helpers.ts';
import { ended, PACKAGE, play, START, TARGET } from './app-build-rig.ts';
import type { Call } from './app-build-rig.ts';
import { FakeBrowser, FakeHttp } from './execution-fakes.ts';
import { onCleanup, tempDir, waitFor } from './helpers.ts';

const AYSE = 'ayse@example.test';
const BORA = 'bora@example.test';
const EXPERT = 'mobile-test-expert';
const COMPUTER: Record<string, string> = { [AYSE]: 'aaaaaaaa-0001', [BORA]: 'bbbbbbbb-0002' };
const BRIDGE = '/api/device-bridge';
const web = (who: string) => ({ 'x-forwarded-email': who });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

const ANDROID = {
  id: 'Uydurma_Pixel',
  platform: 'android',
  kind: 'emulator',
  name: 'Uydurma Pixel',
  osVersion: '15',
  online: true,
};
const IPHONE = { ...ANDROID, id: 'SIM-1', platform: 'ios', kind: 'simulator', name: 'iPhone 17' };

interface Answer {
  exit?: number;
  body?: string | Buffer;
}
const said = (value: object): Answer => ({ body: JSON.stringify(value) });
const installed = (detail = '') => said({ status: 'installed', reason: null, detail });

async function world(options: { token?: boolean; fillerBytes?: number } = {}) {
  const bitrise = await startBitriseMock();
  onCleanup(() => bitrise.close());
  const keychain = new MemoryJiraSecrets();
  if (options.token !== false) keychain.values.set('bitrise-api-token', MOCK_BITRISE_TOKEN);
  const dataDir = tempDir();
  const inspect = async (): Promise<InspectResult> => ({
    ok: true,
    app: { platform: 'android', name: 'Örnek', package: PACKAGE, version: '1.0', build: '7' },
  });
  const { app, provider } = await agentChat({
    dataDir,
    libraryDir: writeLibrary(
      {
        [EXPERT]: agentMd(EXPERT, {
          tools: ['run.start', 'run.case', 'run.finish', 'app.acquire'],
          capabilities: ['mobile_testing'],
          tasks: ['mobile_test'],
        }),
      },
      FIXTURE_SKILLS,
    ),
    skillModePlaywright: () => null,
    environmentSecrets: keychain,
    execution: {
      browser: new FakeBrowser(),
      http: new FakeHttp(),
      probe: () => Promise.resolve(true),
    },
    bitriseRefs: {
      bitriseRefs: async () => ({ refs: [template(1937, 'XYZ-6940')], incomplete: false }),
    },
    // A pod: there is no `adb` beside the server.
    appBuildAdb: null,
    config: {
      deployment: 'pod',
      identityHeader: 'x-forwarded-email',
      delegateSecret: 'kume-mcp-ortak-sirri-0123456789',
      mcpPublicUrl: 'https://studio.example.test/mcp',
      mcpKeysFile: path.join(dataDir, 'mcp-keys.json'),
      guards: 'off',
      appBuilds: {
        file: `${REPO_ROOT}/config/mobile-builds/example.json`,
        testMode: true,
        apiBase: bitrise.url,
        cacheMaxBytes: 1e9,
        cacheMaxAgeMs: 1e9,
      },
    },
    deviceBridgeHub: {
      pollMs: 100,
      timeouts: { cli: 700, screenshot: 700, prepare: 700, release: 200, app: 5000 },
    },
    testApps: { inspect },
  });
  await app.studio.execution.environments.create({
    name: 'Mobil arka uç',
    baseUrl: TARGET,
    extraOrigins: [],
    kind: 'test',
    allowWrites: false,
  });
  bitrise.setBuilds(ANDROID_APP, [...XYZ_6940, ...KLM_7008]);
  const apk = mockApk({
    packageName: PACKAGE,
    content: '#1937',
    entries: [['assets/dolgu', randomBytes(options.fillerBytes ?? 0)]],
  });
  bitrise.setFile(mockArtifactSlug(1937), apk);

  const call = (
    method: 'GET' | 'POST' | 'PUT',
    url: string,
    headers: Record<string, string> = {},
    payload?: object | Buffer,
  ) =>
    app.inject({
      method,
      url,
      headers,
      remoteAddress: '10.42.0.17',
      ...(payload === undefined ? {} : { payload }),
    });
  /** The person's computer signs in; its id is the person's name. */
  const connect = async (who: string, devices: object[] = [ANDROID]): Promise<string> => {
    const { key } = (await call('POST', '/api/me/mcp-key', web(who))).json() as { key: string };
    const opened = await call('POST', `${BRIDGE}/sessions`, bearer(key), {
      protocol: 1,
      bridge: 'mac/3',
      computerId: COMPUTER[who],
      computer: `${who.slice(0, 4)} MacBook`,
      os: 'macos',
      osVersion: '27.0',
      mobilecli: '1.0.32',
    });
    expect(opened.statusCode, opened.body).toBe(201);
    const { session } = opened.json() as { session: string };
    const state = {
      android: devices.includes(ANDROID) ? 'ready' : 'no_device',
      ios: devices.includes(IPHONE) ? 'ready' : 'no_xcode',
      starting: null,
      iphonePlugged: false,
      devices,
    };
    expect((await call('PUT', `${BRIDGE}/state`, bearer(session), state)).statusCode).toBe(204);
    return session;
  };
  /** What the computer gets for an id, as the real bridge asks for a file. */
  const fetched = (session: string, id: string) =>
    call('GET', `${BRIDGE}/apps/${id}`, bearer(session));
  /**
   * The computer works: a device for `prepare`, `app` for an installation, `{}` for the rest.
   * Null: the answer is lost on its way, and the computer asks for work again.
   */
  const work = (
    session: string,
    install: (args: string[]) => Promise<Answer | null> | Answer | null,
    device: (args: string[]) => object = ([platform]) => (platform === 'ios' ? IPHONE : ANDROID),
  ) => {
    const seen: Array<{ kind: string; args: string[] }> = [];
    let over = false;
    const done = (async () => {
      while (!over) {
        const next = await call('GET', `${BRIDGE}/next?lane=action`, bearer(session));
        if (next.statusCode === 401) return;
        if (next.statusCode !== 200) continue;
        const [id = '', kind = '', ...rest] = next.body.split(' ');
        const args = rest.map((word) => Buffer.from(word.slice(1), 'base64').toString('utf8'));
        seen.push({ kind, args });
        const answer: Answer | null =
          kind === 'prepare'
            ? said({ status: 'ready', device: device(args), android: 'ready', ios: 'ready' })
            : kind === 'app'
              ? await install(args)
              : said({ status: 'ok' });
        if (answer === null) continue;
        await app.inject({
          method: 'POST',
          url: `${BRIDGE}/results/${id}`,
          remoteAddress: '10.42.0.17',
          headers: {
            ...bearer(session),
            'content-type': 'application/octet-stream',
            'x-exit': String(answer.exit ?? 0),
            'x-stderr': '',
          },
          payload: Buffer.from(answer.body ?? ''),
        });
      }
    })();
    const stop = async (): Promise<void> => {
      over = true;
      await done;
    };
    return { seen, stop, apps: () => seen.filter(({ kind }) => kind === 'app') };
  };
  const upload = async (): Promise<TestApp> => {
    const bytes = Buffer.from('önceden yüklenen uygulama');
    const opened = await call('POST', '/api/test-apps/uploads', web(AYSE), {
      fileName: 'ornek.apk',
      sizeBytes: bytes.length,
    });
    const { uploadId } = opened.json() as { uploadId: string };
    const part = { ...web(AYSE), 'content-type': 'application/octet-stream' };
    await call('PUT', `/api/test-apps/uploads/${uploadId}/0`, part, bytes);
    const done = await call('POST', `/api/test-apps/uploads/${uploadId}/complete`, web(AYSE));
    expect(done.statusCode, done.body).toBe(201);
    return TestApp.parse(done.json());
  };
  /** A mobile run of Ayşe's: the bridge is ready before the first call, as Studio does it. */
  const run = async (
    text: string,
    turn: (call: Call, tool: { after: string; input: TurnInput }) => Promise<void>,
    extra: object = {},
  ) => {
    provider.script = (input) =>
      play(input, async (use) => {
        const mobile = input.profile!.externalMcp!;
        await mobile.launch();
        await turn(use, { after: mobile.promptAfterLaunch?.() ?? '', input });
      });
    const sent = await call('POST', '/api/conversations', web(AYSE), {
      text,
      clientRequestId: randomUUID(),
      agentId: EXPERT,
      ...extra,
    });
    expect(sent.statusCode, sent.body).toBe(202);
    const conversationId = (sent.json() as { conversation: { id: string } }).conversation.id;
    return { conversationId, over: ended(app, conversationId) };
  };
  const record = (conversationId: string) => {
    const agentRun = AgentRun.parse(app.studio.agents.runs.listByConversation(conversationId)[0]);
    const made = agentRun.toolCalls.find(({ outcome }) => outcome?.kind === 'app_build');
    return { agentRun, made, result: AppAcquireResult.parse(made?.outcome) };
  };
  const rows = () =>
    app.studio.database.sqlite.prepare('SELECT * FROM app_builds ORDER BY rowid').all() as Array<
      Record<string, unknown>
    >;
  return {
    ...{ app, apk, sha256: sha256Of(apk), call, connect, fetched, work, upload, run, record, rows },
    hold: (until: Promise<void>) => bitrise.holdFiles(until),
    stop: async (conversationId: string) => {
      const url = `/api/conversations/${conversationId}/cancel`;
      const stopped = await call('POST', url, web(AYSE), {});
      expect(stopped.statusCode, stopped.body).toBeLessThan(300);
    },
    downloads: () => bitrise.requests.filter(({ url }) => url.startsWith('/indir/')).length,
  };
}

const ISSUE = { issueKey: 'XYZ-6940' };
const ASKED = 'XYZ-6940 işini Android telefonda test et';

describe('K-413: a Bitrise build on the device of a bridged run', () => {
  it('the image carries the definition file: a pod told to read it would not start without it', () => {
    expect(existsSync(`${REPO_ROOT}/config/mobile-builds/example.json`)).toBe(true);
    expect(readFileSync(`${REPO_ROOT}/Dockerfile`, 'utf8')).toContain(
      'COPY config/mobile-builds ./config/mobile-builds',
    );
  });

  it('goes to the person’s own computer, and to nobody else’s', async () => {
    const w = await world();
    const [ayse, bora] = [await w.connect(AYSE), await w.connect(BORA)];
    const got: Array<{ who: string; status: number; same: boolean }> = [];
    const job = w.work(ayse, async ([id = '']) => {
      for (const [who, session] of Object.entries({ ayse, bora })) {
        const file = await w.fetched(session, id);
        const same = sha256Of(file.rawPayload) === w.sha256;
        got.push({ who, status: file.statusCode, same });
      }
      return installed('kept');
    });
    let answer: ToolResult | null = null;
    const { conversationId, over } = await w.run(ASKED, async (call) => {
      answer = await call('app.acquire', ISSUE);
      await call('run.start', START);
    });
    await over;
    await job.stop();

    const { result } = w.record(conversationId);
    expect(result).toMatchObject({
      code: 'kuruldu',
      build: { buildNumber: 1937, packageName: PACKAGE, sha256: w.sha256 },
      // The app was there before: its data still is.
      warnings: expect.arrayContaining([{ code: 'veri_korundu', buildNumbers: [] }]) as unknown,
    });
    expect(result.message).toBeUndefined();
    expect(job.apps().map(({ args }) => args)).toEqual([
      [result.appBuildId, w.sha256, 'android', PACKAGE],
    ]);
    expect(got).toEqual([
      { who: 'ayse', status: 200, same: true },
      { who: 'bora', status: 404, same: false },
    ]);
    // Once it is installed the file is nobody's any more.
    expect((await w.fetched(ayse, result.appBuildId!)).statusCode).toBe(404);
    expect((answer as ToolResult | null)?.text).toContain('Test build’i cihaza kuruldu');

    // The device as the person knows it, in the record and on the test run.
    expect(w.rows()).toMatchObject([{ code: 'kuruldu', device: ANDROID.name }]);
    const [testRun] = w.app.studio.execution.store.listRuns({ limit: 1 });
    expect(TestRun.parse(testRun).appBuilds).toMatchObject([
      { appBuildId: result.appBuildId, device: ANDROID.name, build: { buildNumber: 1937 } },
    ]);
  });

  it('does not need a device name, and does not listen to another one', async () => {
    const w = await world();
    const job = w.work(await w.connect(AYSE), () => installed('new'));
    const { conversationId, over } = await w.run(ASKED, async (call) => {
      await call('app.acquire', { ...ISSUE, device: 'emulator-5554' });
    });
    await over;
    await job.stop();
    const { result } = w.record(conversationId);
    // Not on the device before: there is no old data to warn about.
    expect(result).toMatchObject({ code: 'kuruldu', warnings: [] });
    expect(w.rows()).toMatchObject([{ device: ANDROID.name }]);
  });

  it('says that old data stays when a clean start was asked for', async () => {
    const w = await world();
    // An older bridge: it does not tell whether the app was there.
    const job = w.work(await w.connect(AYSE), () => installed());
    const { conversationId, over } = await w.run(ASKED, async (call) => {
      await call('app.acquire', { ...ISSUE, clearData: true });
    });
    await over;
    await job.stop();
    expect(w.record(conversationId).result.warnings).toEqual([
      { code: 'veri_korundu', buildNumbers: [] },
      { code: 'veri_temizlenmedi', buildNumbers: [] },
    ]);
  });

  it('a refused installation: the bridge’s sentence goes to the person', async () => {
    const w = await world();
    const job = w.work(await w.connect(AYSE), () =>
      said({ status: 'failed', reason: 'system', detail: 'en az Android API 24 istiyor' }),
    );
    let answer: ToolResult | null = null;
    const { conversationId, over } = await w.run(ASKED, async (call) => {
      answer = await call('app.acquire', ISSUE);
      await call('run.start', START);
    });
    await over;
    await job.stop();
    const message = 'Bu uygulama Uydurma Pixel için uygun değil (en az Android API 24 istiyor).';
    const { result, made } = w.record(conversationId);
    expect(result).toMatchObject({ code: 'kurulum_basarisiz', message, phoneReason: null });
    expect(made).toMatchObject({ status: 'failed' });
    expect(answer).toMatchObject({ isError: true, code: 'kurulum_basarisiz' });
    expect((answer as ToolResult | null)?.text).toContain(`Kullanıcıya aynen ilet: ${message}`);
    // K-394: the person's computer, not the machine Studio runs on.
    expect((answer as ToolResult | null)?.text).toContain(DEVICE_BRIDGE_MODEL_NOTE);
    // Not the tested app of the run that was opened after it.
    const [testRun] = w.app.studio.execution.store.listRuns({ limit: 1 });
    expect(TestRun.parse(testRun).appBuilds).toBeUndefined();
  });

  it.each([
    ['older', 'surum_yeni', 'daha yeni bir sürümü kurulu'],
    ['signature', 'imza_farkli', 'başka imzalı bir sürümü kurulu'],
    ['user_restricted', 'kurulum_engellendi', 'Telefon kuruluma izin vermedi'],
    ['space', 'yer_yok', 'Uydurma Pixel üzerinde yer kalmamış.'],
    ['timeout', 'sure_doldu', 'Uydurma Pixel ekranında bir soru varsa yanıtla'],
  ])(
    'K-414: %s is for the person to put right, and then one more call installs it',
    async (reason, phoneReason, sentence) => {
      const w = await world();
      let fixed = false;
      const job = w.work(await w.connect(AYSE), () =>
        fixed ? installed('kept') : said({ status: 'failed', reason, detail: '' }),
      );
      const answers: Array<ToolResult | null> = [];
      const { over } = await w.run(ASKED, async (call) => {
        answers.push(await call('app.acquire', ISSUE));
        fixed = true;
        answers.push(await call('app.acquire', ISSUE));
        await call('run.start', START);
      });
      await over;
      await job.stop();
      const [first, second] = answers as [ToolResult, ToolResult];
      expect(first).toMatchObject({ isError: true, code: 'telefonda_islem_gerekli' });
      expect(AppAcquireResult.parse(first.outcome)).toMatchObject({ phoneReason });
      expect(first.text).toContain(sentence);
      expect(first.text).toContain('Yaptığını söyleyince aynı girdilerle bir kez yeniden çağır');
      // One sentence for the person: the bridge's, not a second one about the same thing.
      expect(first.text).not.toContain('Neden:');
      expect(second.isError ?? false).toBe(false);
      expect(second.text).toContain('Test build’i cihaza kuruldu');
      // Both reached the computer, and the run was opened with what is on the device now.
      expect(job.apps()).toHaveLength(2);
      const [testRun] = w.app.studio.execution.store.listRuns({ limit: 1 });
      expect(TestRun.parse(testRun).appBuilds).toMatchObject([
        { appBuildId: AppAcquireResult.parse(second.outcome).appBuildId },
      ]);
    },
  );

  it('K-414: a build the device refused is not the tested one, nor is the one before it', async () => {
    const w = await world();
    let calls = 0;
    const job = w.work(await w.connect(AYSE), () =>
      (calls += 1) === 1
        ? installed('new')
        : said({ status: 'failed', reason: 'user_restricted', detail: '' }),
    );
    const { over } = await w.run(ASKED, async (call) => {
      await call('app.acquire', ISSUE);
      await call('app.acquire', ISSUE);
      await call('run.start', START);
    });
    await over;
    await job.stop();
    expect(w.rows().map(({ code }) => code)).toEqual(['kuruldu', 'telefonda_islem_gerekli']);
    const [testRun] = w.app.studio.execution.store.listRuns({ limit: 1 });
    expect(TestRun.parse(testRun).appBuilds).toBeUndefined();
  });

  it('an iPhone is the active device: nothing is downloaded, the way to Android is said', async () => {
    const w = await world();
    const job = w.work(await w.connect(AYSE, [IPHONE]), () => installed());
    let answer: ToolResult | null = null;
    const { conversationId, over } = await w.run(
      'XYZ-6940 işini iPhone simülatöründe test et',
      async (call) => {
        answer = await call('app.acquire', ISSUE);
      },
    );
    await over;
    await job.stop();
    expect(w.record(conversationId).result.code).toBe('cihaz_desteklenmiyor');
    expect((answer as ToolResult | null)?.text).toContain("device.use ile Android'e geç");
    expect([w.downloads(), job.apps().length]).toEqual([0, 0]);
  });

  it('a run without a device: nothing is downloaded, the sentence is the bridge’s own', async () => {
    const w = await world();
    const session = await w.connect(AYSE);
    const job = w.work(session, () => installed());
    const { conversationId, over } = await w.run(ASKED, async (call, { input }) => {
      const [agentRun] = w.app.studio.agents.runs.listByConversation(input.conversationId);
      w.app.studio.deviceBridge!.hub.block(agentRun!.id, 'device_gone', 'Cihaz çekildi.');
      await call('app.acquire', ISSUE);
    });
    await over;
    await job.stop();
    expect(w.record(conversationId).result).toMatchObject({
      code: 'cihaz_yok',
      message: 'Cihaz çekildi.',
    });
    expect([w.downloads(), job.apps().length]).toEqual([0, 0]);
  });

  it('a stopped run does not wait for the computer', async () => {
    const w = await world();
    const { promise: busy, resolve: finish } = Promise.withResolvers<Answer>();
    const job = w.work(await w.connect(AYSE), () => busy);
    const { conversationId, over } = await w.run(ASKED, async (call) => {
      await call('app.acquire', ISSUE);
    });
    await waitFor(() => job.apps().length === 1);
    await w.stop(conversationId);
    await over;
    await waitFor(() => w.rows()[0]?.state === 'interrupted');
    finish(installed());
    await job.stop();
    expect(w.rows()).toMatchObject([{ state: 'interrupted', code: null }]);
  });

  it('a stopped run: the file is nobody’s any more, and its lost job does not come back', async () => {
    const w = await world();
    const session = await w.connect(AYSE);
    const { promise: broken, resolve: breakOff } = Promise.withResolvers<null>();
    const job = w.work(session, () => broken);
    const { conversationId, over } = await w.run(ASKED, async (call) => {
      await call('app.acquire', ISSUE);
    });
    await waitFor(() => job.apps().length === 1);
    const id = job.apps()[0]!.args[0]!;
    expect((await w.fetched(session, id)).statusCode).toBe(200);
    await w.stop(conversationId);
    await over;
    // The computer still has the job in hand; the build is closed to it already.
    expect((await w.fetched(session, id)).statusCode).toBe(404);
    breakOff(null);
    const next = await w.run('Android uygulamasında ilan ara', async () => undefined);
    await next.over;
    await job.stop();
    // The next run got its device; nothing of the stopped one was installed after it.
    expect(job.seen.map(({ kind }) => kind)).toEqual([
      ...['prepare', 'app', 'release', 'prepare', 'release'],
    ]);
  });

  it('a stopped run: a download still on its way to the computer breaks off', async () => {
    const w = await world({ fillerBytes: 48 * 1024 * 1024 });
    const session = await w.connect(AYSE);
    const { promise: busy, resolve: finish } = Promise.withResolvers<Answer>();
    const job = w.work(session, () => busy);
    await w.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = w.app.server.address() as AddressInfo;
    const { conversationId, over } = await w.run(ASKED, async (call) => {
      await call('app.acquire', ISSUE);
    });
    await waitFor(() => job.apps().length === 1, 20_000);
    const url = `http://127.0.0.1:${port}${BRIDGE}/apps/${job.apps()[0]!.args[0]!}`;
    const file = await fetch(url, { headers: bearer(session) });
    expect([file.status, file.headers.get('content-length')]).toEqual([200, `${w.apk.length}`]);
    const reader = file.body!.getReader();
    let got = (await reader.read()).value!.length;
    await w.stop(conversationId);
    await over;
    await expect(
      (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          got += value.length;
        }
      })(),
    ).rejects.toThrow();
    expect(got).toBeLessThan(w.apk.length);
    finish(said({ status: 'failed', reason: 'download', detail: '' }));
    await job.stop();
  }, 40_000);

  it('the run moved to the iPhone while the file was on its way: nothing is installed', async () => {
    const w = await world();
    const { promise: sent, resolve: send } = Promise.withResolvers<void>();
    w.hold(sent);
    const job = w.work(await w.connect(AYSE, [ANDROID, IPHONE]), () => installed());
    const { conversationId, over } = await w.run(ASKED, async (call, { input }) => {
      const acquiring = call('app.acquire', ISSUE);
      await waitFor(() => w.downloads() === 1);
      const [agentRun] = w.app.studio.agents.runs.listByConversation(input.conversationId);
      const moved = await w.app.studio.deviceBridge!.hub.use(agentRun!.id, 'ios');
      expect(moved).toMatchObject({ ok: true, device: { name: IPHONE.name } });
      send();
      await acquiring;
    });
    await over;
    await job.stop();
    expect(w.record(conversationId).result.code).toBe('cihaz_desteklenmiyor');
    // The record names the device the run had then, not the one it began with.
    expect(w.rows()).toMatchObject([{ code: 'cihaz_desteklenmiyor', device: IPHONE.name }]);
    expect(job.apps()).toEqual([]);
  });

  it('a run no bridge drives, on a server without adb: says that it cannot install, and what helps', () => {
    const result = AppAcquireResult.parse({
      ...{ code: 'indirildi', appBuildId: randomUUID(), source: 'issue', build: null },
      ...{ questionReason: null, candidates: [], warnings: [] },
    });
    expect(resultText(result)).toContain('Kurmak için `device` ile yeniden çağır.');
    const text = resultText(result, 'nowhere');
    expect(text).toContain('Bilgisayarını bağla');
    expect(text).not.toContain('Kurmak için');
    // Only where people connect their computers: a personal installation without adb is not told so.
    const installer = new AndroidInstaller(null);
    const target = (bridge?: () => null) =>
      new AppBuildService({ installer, bridge } as unknown as AppBuildServiceDeps).target('run-1');
    expect([target(() => null), target()]).toEqual(['nowhere', 'here']);
  });

  it('no Bitrise token: the uploaded app is put on the device as before', async () => {
    const w = await world({ token: false });
    const uploaded = await w.upload();
    const job = w.work(await w.connect(AYSE), () => installed());
    const { over } = await w.run(ASKED, async () => undefined);
    await over;
    await job.stop();
    expect(job.apps().map(({ args }) => args[1])).toEqual([uploaded.sha256]);
  });

  it('comes before the only uploaded app when the request names an issue', async () => {
    const w = await world();
    const uploaded = await w.upload();
    const job = w.work(await w.connect(AYSE), () => installed());
    let prompt = '';
    const { over } = await w.run(ASKED, async (call, { after }) => {
      prompt = after;
      await call('app.acquire', ISSUE);
    });
    await over;
    // Without an issue, or chosen by hand, the uploaded app is put on the device as before.
    const plain = await w.run('Android uygulamasında ilan ara', async () => undefined);
    await plain.over;
    const chosen = await w.run(ASKED, async () => undefined, {
      device: { computerId: COMPUTER[AYSE], appIds: [uploaded.id] },
    });
    await chosen.over;
    await job.stop();
    expect(prompt).toContain('istekte Jira işi var, henüz hiçbir şey kurulmadı');
    expect(prompt).toContain('Örnek, paket com.example.shop.test, sürüm 1.0 (7)');
    expect(job.apps().map(({ args }) => args[1])).toEqual([
      w.sha256,
      uploaded.sha256,
      uploaded.sha256,
    ]);
  });
});
