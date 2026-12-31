import { describe, expect, it, vi } from 'vitest';
import { APP_PHONE_REASON_TEXT, APP_ACQUIRE_TEXT } from '@studio/contracts';
import { installLink } from './app-build-examples.ts';
import {
  emulator,
  ended,
  EXPERT,
  PACKAGE,
  phone,
  PHONE,
  PHONE_LABEL,
  play,
  PRODUCTION,
  rig as anyRig,
  SLOW,
  START,
} from './app-build-rig.ts';
import { create, ofType } from './chat-helpers.ts';
import { waitFor } from './helpers.ts';

/*
 * `app.acquire` with a phone on a cable. The phone is somebody's: whatever happens, the app and its
 * data stay on it, and its serial number is not written down. Mock `adb` only; what a real phone
 * answers was read from one.
 */

// Every `adb` call is a process of its own.
vi.setConfig({ testTimeout: 60_000 });

const ISSUE = { issueKey: 'XYZ-6940', device: PHONE };
const OTHER_ISSUE = { issueKey: 'KLM-7008', device: PHONE };
const REFUSED =
  'adb: failed to install /gizli/yol/app.apk: Failure [INSTALL_FAILED_USER_RESTRICTED: Install canceled by user]';

async function rig() {
  const world = await anyRig();
  world.adb.setDevices(emulator(), phone());
  return world;
}
const nothingRemoved = ({ adb }: Pick<Awaited<ReturnType<typeof rig>>, 'adb'>): void => {
  for (const command of ['uninstall', 'clear', '-d']) expect(adb.callsWith(command)).toEqual([]);
};

describe('app.acquire: USB ile bağlı telefon', () => {
  it('indirilir, kurulur, koşuya ve rapora yazılır; seri numarası hiçbirine yazılmaz', async () => {
    const world = await rig();
    const { app, adb, chat, rows, testRuns, events, lines, sha256 } = world;
    let told = '';
    await chat(async (call) => {
      told = JSON.stringify(await call('app.acquire', ISSUE));
      await call('run.start', START);
      await call('run.finish', { summary: 'Bitti' });
    });
    expect(adb.device(PHONE).packages).toMatchObject({ [PACKAGE]: { sha256 } });
    expect(adb.device('emulator-5554').packages ?? {}).toEqual({});
    expect(rows()).toMatchObject([{ code: 'kuruldu', device: PHONE_LABEL }]);
    const [run] = testRuns();
    expect(run!.appBuilds).toMatchObject([{ device: PHONE_LABEL }]);
    const report = async (name: string) =>
      (await app.inject({ method: 'GET', url: `/api/test-runs/${run!.id}/${name}` })).body;
    const [json, html] = await Promise.all([report('report.json'), report('report.html')]);
    expect(json).toContain(PHONE_LABEL);
    expect(html).toContain(PHONE_LABEL);
    // The conversation keeps what the agent asked for; what Studio writes about the build does not.
    const written = {
      ...{ told, json, html, rows: rows(), builds: run!.appBuilds },
      events: ofType(events, 'app.build.changed'),
      log: lines.filter((line) => JSON.stringify(line).includes('app build')),
    };
    expect(written.log).not.toEqual([]);
    for (const [where, content] of Object.entries(written))
      expect(JSON.stringify(content).includes(PHONE), `seri numarası: ${where}`).toBe(false);
    nothingRemoved(world);
  });

  it('telefon reddederse neden kullanıcının diliyle döner; önceki build koşuya yazılmaz', async () => {
    const world = await rig();
    const { adb, chat, file, jira, rows, agentRun, acquired, testRuns } = world;
    file(1612);
    jira.refs = [];
    let text = '';
    const { conversation } = await chat(async (call) => {
      await call('app.acquire', ISSUE);
      adb.fail({ match: 'install -r', stderr: REFUSED });
      const answer = await call('app.acquire', OTHER_ISSUE);
      expect(answer).toMatchObject({ isError: true, code: 'telefonda_islem_gerekli' });
      text = answer!.text;
      await call('run.start', START);
    });
    expect(text).toContain(APP_ACQUIRE_TEXT.telefonda_islem_gerekli);
    expect(text).toContain(APP_PHONE_REASON_TEXT.kurulum_engellendi);
    expect(text).toMatch(/yanıtını bekle.*kaldırma, verisini silme/);
    expect(text).not.toContain('gizli');
    expect(acquired(agentRun(conversation.id).toolCalls[1])).toMatchObject({
      phoneReason: 'kurulum_engellendi',
    });
    expect(rows().map(({ code }) => code)).toEqual(['kuruldu', 'telefonda_islem_gerekli']);
    expect(testRuns()[0]!.appBuilds).toBeUndefined();
    nothingRemoved(world);
  });

  it('bilgisayara izin vermemiş telefon: indirmeden önce söylenir', async () => {
    const { acquire, adb, downloads } = await rig();
    adb.setDevices(phone({ state: 'unauthorized' }));
    const { result, answer } = await acquire(ISSUE);
    expect(result).toMatchObject({
      code: 'telefonda_islem_gerekli',
      phoneReason: 'izin_verilmedi',
    });
    expect(answer!.text).toContain(APP_PHONE_REASON_TEXT.izin_verilmedi);
    expect(downloads()).toEqual([]);
  });

  it('izin verilince aynı yanıtta kurulur; koşuya yalnız kurulan build yazılır', async () => {
    const { app, adb, chat, rows, testRuns } = await rig();
    adb.setDevices(phone({ state: 'unauthorized' }));
    await chat(async (call) => {
      expect(await call('app.acquire', ISSUE)).toMatchObject({ code: 'telefonda_islem_gerekli' });
      adb.setDevices(phone());
      expect((await call('app.acquire', ISSUE))?.isError).not.toBe(true);
      await call('run.start', START);
      await call('run.finish', { summary: 'Bitti' });
    });
    // Nothing was known about the phone yet when it refused: that record names neither.
    expect(rows()).toMatchObject([
      { code: 'telefonda_islem_gerekli', device: null },
      { code: 'kuruldu', device: PHONE_LABEL },
    ]);
    const [run] = testRuns();
    expect(run!.appBuilds).toMatchObject([{ device: PHONE_LABEL }]);
    for (const name of ['report.json', 'report.html']) {
      const report = await app.inject({
        method: 'GET',
        url: `/api/test-runs/${run!.id}/${name}`,
      });
      expect(report.statusCode).toBe(200);
      expect(report.body).toContain(PHONE_LABEL);
    }
  });

  it('clearData istense de veri durur ve bu söylenir', async () => {
    const world = await rig();
    await world.acquire(ISSUE);
    const { result, answer } = await world.acquire({ ...ISSUE, clearData: true });
    expect(result.code).toBe('kuruldu');
    expect(result.warnings.map(({ code }) => code)).toEqual(
      expect.arrayContaining(['veri_korundu', 'veri_temizlenmedi']),
    );
    expect(answer!.text).toContain('Studio bu cihazda uygulama verisini silmez');
    nothingRemoved(world);
  });

  it('üretim uygulaması telefona da kurulmaz: numarayla, linkle, dosyanın içinden, önbellekten', async () => {
    const world = await rig();
    const { acquire, jira, file, adb } = world;
    const issueRefs = jira.refs;
    file(1410, PRODUCTION);
    jira.refs = [];
    expect((await acquire({ ...OTHER_ISSUE, buildNumber: 1410 })).result.code).toBe(
      'uretim_paketi',
    );
    jira.refs = [installLink(1410, 'KLM-7008')];
    expect((await acquire(OTHER_ISSUE)).result.code).not.toBe('kuruldu');
    jira.refs = issueRefs;
    file(1937, PRODUCTION);
    for (const _ of ['indirilen', 'önbellekteki'])
      expect((await acquire(ISSUE)).result.code).toBe('uretim_paketi');
    expect(adb.callsWith('install')).toEqual([]);
    nothingRemoved(world);
  });

  it('aynı telefona aynı anda tek kurulum', async () => {
    const { adb, chat, file, jira, rows } = await rig();
    file(1612);
    jira.refs = [];
    await chat(async (call) => {
      await Promise.all([call('app.acquire', ISSUE), call('app.acquire', OTHER_ISSUE)]);
    });
    expect(rows().map(({ code }) => code)).toEqual(['kuruldu', 'kuruldu']);
    const steps = adb
      .calls()
      .map((args) => (args.includes('install') ? 'kur' : args.includes('sha256sum') ? 'ozet' : ''))
      .filter((step) => step !== '');
    expect(steps).toEqual(['kur', 'ozet', 'ozet', 'kur', 'ozet']);
  });

  it('kilitte bekleyen, sırası gelince yeniden bakar: telefon artık başkasınınsa dokunmaz', async () => {
    const { app, adb, bitrise, provider, file, jira, rows } = await rig();
    file(1612);
    jira.refs = [];
    const downloaded = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    bitrise.fail({ match: /^\/indir\//, times: 2, until: downloaded.promise });
    const issues = [ISSUE, OTHER_ISSUE];
    provider.script = (input) =>
      play(input, async (call) => {
        await call('app.acquire', issues.shift()!);
        await held.promise;
      });
    const both = await Promise.all(
      ['Biri', 'Öbürü'].map((text) => create(app, text, { agentId: EXPERT })),
    );
    // Both have found the phone free: an artifact is written down after that.
    await waitFor(
      () => rows().filter(({ artifact_slug }) => artifact_slug !== null).length === 2,
      SLOW,
    );
    expect(rows().map(({ state }) => state)).toEqual(['running', 'running']);
    downloaded.resolve();
    await waitFor(() => rows().every(({ state }) => state === 'finished'), SLOW);
    expect(
      rows()
        .map(({ code }) => code)
        .sort(),
    ).toEqual(['cihaz_mesgul', 'kuruldu']);
    expect(adb.callsWith('install')).toHaveLength(1);
    held.resolve();
    await Promise.all(both.map(({ conversation }) => ended(app, conversation.id)));
  });

  it('indirme sırasında telefonun izni kalkarsa kurulmaz, nedeni söylenir', async () => {
    const { acquire, adb } = await rig();
    const listed = (state: string) => ({
      ...{ match: 'devices', code: 0 },
      stdout: `List of devices attached\n${PHONE}\t${state}`,
    });
    adb.fail({ ...listed('device'), times: 1 }, listed('unauthorized'));
    const { result } = await acquire(ISSUE);
    expect(result).toMatchObject({
      code: 'telefonda_islem_gerekli',
      phoneReason: 'izin_verilmedi',
    });
    expect(adb.callsWith('install')).toEqual([]);
  });

  it('indirme sırasında aynı adla başka bir telefon gelirse kurulmaz', async () => {
    const { acquire, adb, lines } = await rig();
    const model = (stdout: string) => ({ match: 'getprop ro.product.model', code: 0, stdout });
    adb.fail({ ...model('Uydurma Telefon 8'), times: 1 }, model('Baska Telefon'));
    expect((await acquire(ISSUE)).result.code).toBe('cihaz_yok');
    expect(JSON.stringify(lines)).toContain('"reason":"cihaz_degisti"');
    expect(adb.callsWith('install')).toEqual([]);
  });

  it('başkasının test ettiği telefona dokunulmaz; emülatör o sırada boştur', async () => {
    const { app, adb, provider, acquire, chat, file, jira, rows } = await rig();
    file(1612);
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    provider.script = (input) =>
      play(input, async (call) => {
        await call('app.acquire', ISSUE);
        await held;
      });
    const first = await create(app, 'Kur ve bekle', { agentId: EXPERT });
    await waitFor(() => rows()[0]?.state === 'finished', SLOW);
    // Another build: the same one would be found installed, and nothing would be installed anyway.
    jira.refs = [];
    await chat(async (call) => void (await call('app.acquire', OTHER_ISSUE)));
    expect(rows()).toMatchObject([
      { code: 'kuruldu', device: PHONE_LABEL },
      { code: 'cihaz_mesgul', device: PHONE_LABEL },
    ]);
    expect(adb.callsWith('install')).toHaveLength(1);
    expect((await acquire({ ...ISSUE, device: 'emulator-5554' })).result.code).toBe('kuruldu');
    release();
    await ended(app, first.conversation.id);
  });
});
