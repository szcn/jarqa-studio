import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { StudioTool } from '@studio/contracts';
import { skillModePrompt } from '../src/agents/prompt.ts';
import { SKILL_MODE_ALWAYS, skillModeTools } from '../src/agents/runtime.ts';
import { AppBuildStore } from '../src/app-builds/store.ts';
import type { ToolResult } from '../src/providers/types.ts';
import { mockApk } from '../../../tests/fixtures/adb-mock/apk.ts';
import { mockArtifactSlug } from '../../../tests/fixtures/bitrise-mock/server.ts';
import { installLink } from './app-build-examples.ts';
import {
  AVD,
  emulator,
  ended,
  EXPERT,
  ISSUE,
  LEAD,
  PACKAGE,
  phone,
  PHONE,
  play,
  PRODUCTION,
  rig,
  SLOW,
} from './app-build-rig.ts';
import type { World } from './app-build-rig.ts';
import { create, ofType, post } from './chat-helpers.ts';
import { untilAborted } from './fake-provider.ts';
import { startApp, waitFor } from './helpers.ts';

/*
 * What `app.acquire` must not do: install the production app, touch a phone on the network or
 * somebody else's emulator, go on after it was stopped, be offered to an agent that did not ask for it.
 */

// Every `adb` call is a process of its own.
vi.setConfig({ testTimeout: 60_000 });

describe('app.acquire: üretim paketi kurulmaz', () => {
  const nothingInstalled = ({ adb }: Pick<World, 'adb'>): void => {
    expect(adb.callsWith('install')).toEqual([]);
    expect(adb.callsWith('uninstall')).toEqual([]);
  };

  it('numarayla ve elle linkle seçilince: indirilmez', async () => {
    const world = await rig();
    const { acquire, jira, downloads, file } = world;
    file(1410, PRODUCTION);
    jira.refs = [];
    const byNumber = { issueKey: 'KLM-7008', buildNumber: 1410, device: AVD };
    expect((await acquire(byNumber)).result.code).toBe('uretim_paketi');
    jira.refs = [installLink(1410, 'KLM-7008')];
    expect((await acquire({ issueKey: 'KLM-7008', device: AVD })).result.code).not.toBe('kuruldu');
    expect(downloads()).toEqual([]);
    nothingInstalled(world);
  });

  it('Bitrise test paketi dese de dosyanın içindeki ad sayılır; önbellekte duran dosyada da', async () => {
    const world = await rig();
    const { acquire, downloads, file } = world;
    file(1937, PRODUCTION);
    for (const _ of ['indirilen', 'önbellekteki']) {
      const { result, answer } = await acquire(ISSUE);
      expect(result).toMatchObject({ code: 'uretim_paketi', build: { packageName: PRODUCTION } });
      expect(answer).toMatchObject({ isError: true, code: 'uretim_paketi' });
    }
    // Without a device as well: it is not reported as downloaded and ready.
    expect((await acquire({ issueKey: 'XYZ-6940' })).result.code).toBe('uretim_paketi');
    expect(downloads()).toHaveLength(1);
    nothingInstalled(world);
  });

  it('paket adı okunamayan dosya kurulmaz', async () => {
    const world = await rig();
    world.file(1937, PACKAGE, mockApk({ packageName: PACKAGE, manifest: null }));
    expect((await world.acquire(ISSUE)).result.code).toBe('indirme_basarisiz');
    nothingInstalled(world);
  });
});

describe('app.acquire: cihaz', () => {
  it('ağdaki telefon, bağlı olmayan ad ve adb yokluğu: indirmeden önce reddedilir', async () => {
    const { acquire, adb, downloads } = await rig();
    const networked = '192.168.1.20:5555';
    adb.setDevices(emulator(), phone({ serials: [networked] }));
    const code = async (device: string) =>
      (await acquire({ issueKey: 'XYZ-6940', device })).result.code;
    expect(await code(networked)).toBe('cihaz_desteklenmiyor');
    expect(await code(PHONE)).toBe('cihaz_yok');
    expect(await code('Baska_AVD')).toBe('cihaz_yok');
    expect(await code('x; rm -rf /sdcard')).toBe('cihaz_yok');
    expect(downloads()).toEqual([]);
    expect(adb.callsWith('install')).toEqual([]);
    expect(adb.shellAttempts()).toEqual([]);
    expect(JSON.stringify(adb.calls())).not.toContain('sdcard');
    const without = await rig({ adb: false });
    expect((await without.acquire(ISSUE)).result.code).toBe('cihaz_yok');
  });

  it('başkasının test ettiği emülatöre dokunulmaz; işi bitince kurulur', async () => {
    const { app, adb, provider, chat, acquire, downloads, rows } = await rig();
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    provider.script = (input) =>
      play(input, async (call) => {
        await call('app.acquire', ISSUE);
        await held;
      });
    const first = await create(app, 'Kur ve bekle', { agentId: EXPERT });
    await waitFor(() => rows()[0]?.state === 'finished', SLOW);
    const before = adb.callsWith('install').length;

    const { conversation } = await chat(async (call) => {
      expect(await call('app.acquire', ISSUE)).toMatchObject({ code: 'cihaz_mesgul' });
    });
    expect(rows()[1]).toMatchObject({ code: 'cihaz_mesgul', conversation_id: conversation.id });
    expect(adb.callsWith('install')).toHaveLength(before);
    expect(downloads()).toHaveLength(1);

    release();
    await ended(app, first.conversation.id);
    expect((await acquire(ISSUE)).result.code).toBe('kuruldu');
  });

  it('aynı emülatöre aynı anda tek kurulum', async () => {
    const { adb, chat, file, jira, rows } = await rig();
    file(1612);
    jira.refs = [];
    await chat(async (call) => {
      await Promise.all([
        call('app.acquire', ISSUE),
        call('app.acquire', { issueKey: 'KLM-7008', device: AVD }),
      ]);
    });
    expect(rows().map(({ code }) => code)).toEqual(['kuruldu', 'kuruldu']);
    const steps = adb
      .calls()
      .map((args) => (args.includes('install') ? 'kur' : args.includes('sha256sum') ? 'ozet' : ''))
      .filter((step) => step !== '');
    // Each one verifies its own file before the other one starts; the second first looks at what
    // is there.
    expect(steps).toEqual(['kur', 'ozet', 'ozet', 'kur', 'ozet']);
  });
});

describe('app.acquire: iptal ve kapanış', () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** Starts a conversation whose turn hangs in the tool, and stops it once `reached`. */
  const stopAt = async (world: World, reached: () => boolean) => {
    const { app, provider, rows, agentRun, acquire, adb } = world;
    let answer: ToolResult | null = null;
    provider.script = (input) =>
      play(input, async (call) => {
        answer = await call('app.acquire', ISSUE);
      });
    const { conversation } = await create(app, 'Kur', { agentId: EXPERT });
    await waitFor(reached, SLOW);
    const response = await post(app, `/api/conversations/${conversation.id}/cancel`);
    expect(response.statusCode).toBe(200);
    await waitFor(() => rows()[0]?.state === 'interrupted', SLOW);
    await ended(app, conversation.id);
    expect(rows()[0]).toMatchObject({ code: null, finished_at: expect.any(String) as string });
    expect(agentRun(conversation.id).status).toBe('cancelled');
    expect(answer).toMatchObject({ isError: true, code: 'cancelled' });
    expect(adb.pids().filter(alive)).toEqual([]);
    adb.clearFaults();
    // The emulator is free again.
    expect((await acquire(ISSUE)).result.code).toBe('kuruldu');
  };

  it('indirme sürerken durdurulunca indirme biter', async () => {
    const world = await rig();
    world.bitrise.fail({ match: /^\/indir\//, hang: true });
    await stopAt(world, () => world.downloads().length === 1);
    expect(world.adb.callsWith('install')).toHaveLength(1);
  });

  it('kurulum sürerken durdurulunca adb süreci biter ve kilit bırakılır', async () => {
    const world = await rig();
    world.adb.fail({ match: ' install ', hang: true });
    await stopAt(world, () => world.adb.callsWith('install').length === 1);
  });

  it('sunucu kapanırken süren çağrı beklenir: adb süreci biter, kayıt kapanır', async () => {
    const { app, adb, provider, dataDir, events } = await rig();
    adb.fail({ match: ' install ', hang: true, stubborn: true });
    let answer: Promise<ToolResult | null> | undefined;
    provider.script = async function* (input) {
      yield { type: 'session', sessionId: null, mode: 'new' };
      const tool = input.profile!.tools.find(({ id }) => id === 'app.acquire')!;
      answer = Promise.resolve(tool.run(ISSUE));
      // As the real provider: a stopped turn ends at once and does not wait for its tool.
      await untilAborted(input.signal);
    };
    await create(app, 'Kur', { agentId: EXPERT });
    await waitFor(() => adb.callsWith('install').length === 1, SLOW);
    await app.close();
    expect(adb.pids().filter(alive)).toEqual([]);
    expect(ofType(events, 'app.build.changed').map(({ payload }) => payload.state)).toEqual([
      'running',
      'interrupted',
    ]);
    expect(await answer).toMatchObject({ isError: true, code: 'cancelled' });
    const again = await startApp({ dataDir });
    const states = again.app.studio.database.sqlite.prepare('SELECT state FROM app_builds').all();
    expect(states).toEqual([{ state: 'interrupted' }]);
  });

  it('açılışta yarım kalmış kayıt interrupted olur ve olayı yayınlanır', async () => {
    const first = await rig();
    first.sqlite
      .prepare(
        `INSERT INTO app_builds (id, issue_key, state, agent_run_id, conversation_id, started_at)
         VALUES ('b-1', 'XYZ-6940', 'running', 'r-1', NULL, '2026-12-29T09:00:00.000Z')`,
      )
      .run();
    await first.app.close();
    const { app } = await startApp({
      dataDir: first.dataDir,
      appBuildAdb: null,
      config: { appBuilds: first.appBuilds },
    });
    await app.ready();
    const { database } = app.studio;
    expect(database.sqlite.prepare('SELECT * FROM app_builds').all()).toMatchObject([
      { id: 'b-1', state: 'interrupted', code: null, finished_at: expect.any(String) as string },
    ]);
    const stored = database.sqlite.prepare("SELECT * FROM events WHERE type = 'app.build.changed'");
    expect(JSON.stringify(stored.all())).toContain('b-1');
  });
});

describe('app.acquire: kime sunulur', () => {
  it('tanım dosyası yoksa araç kapalı; varsa yalnız tanımında isteyen ajana', async () => {
    const offered: Array<string[] | undefined> = [];
    const tools = async (options: Parameters<typeof rig>[0], agentId = EXPERT): Promise<void> => {
      const { chat } = await rig(options);
      await chat(async (_call, input) => {
        offered.push(input.profile?.tools.map(({ id }) => id));
      }, agentId);
    };
    await tools({ definitions: false });
    await tools({});
    await tools({ guards: 'off' });
    await tools({}, LEAD);
    await tools({ guards: 'off' }, LEAD);
    expect(offered.map((ids) => ids!.includes('app.acquire'))).toEqual([
      ...[false, true, true],
      ...[false, false],
    ]);
    expect(SKILL_MODE_ALWAYS).not.toContain('app.acquire');
    expect(skillModeTools(['run.case'])).not.toContain('app.acquire');
  });

  // Without it, "APK'sını indir, kur, aç" loads no skill and the agent fetches the file itself.
  it('skill kipinin genel metni aracı anlatır; araç sunulmuyorsa adı geçmez', () => {
    const textFor = (...ids: StudioTool[]): string =>
      skillModePrompt(
        ids.map((id) => ({
          id,
          title: id,
          description: '',
          mutating: false,
          available: true,
          plannedPhase: null,
        })),
        { workspace: '/w', playwright: true, hindsight: false, jira: true },
      );
    const offered = textFor('run.start', 'app.acquire');
    const line = offered.split('\n').find((text) => text.includes('`app.acquire`'));
    expect(line).toMatch(/indir, kur, aç, test et/);
    expect(line).toMatch(/tarayıcı, `curl`, `adb install`/);
    expect(line).toMatch(/`secim_gerekli` dönerse build'i kendin seçme/);
    expect(line).toMatch(/dosya yolu verdiyse/);
    expect(textFor('run.start')).not.toContain('app.acquire');

    // A phone is somebody's, and the skill that says so may not be loaded.
    const asking = textFor('app.acquire', 'user.ask');
    expect(asking).toMatch(
      /telefonda istemediyse, .*kurmadan önce kullanıcıya sor \(`user\.ask`\)/,
    );
    expect(asking).not.toContain('oraya kurma');
    // Given the work by another agent, it cannot ask: it must not install then.
    expect(line).toMatch(/telefonda istemediyse, .*oraya kurma, .*işi veren ajana bildir/);
    expect(line).not.toContain('user.ask');
    for (const text of [asking, line])
      expect(text).toMatch(/kullanıcı istese de uygulamayı sen kaldırma, verisini silme/);
  });

  const library = (file: string): string =>
    readFileSync(new URL(`../../../library/${file}`, import.meta.url), 'utf8');

  // The issue may name a phone, but its owner is the one to ask.
  it('skill: telefonu yalnız iş adlandırdıysa da önce sorulur; soramayan kurmaz', () => {
    const skill = library('skills/mobile-app-testing/SKILL.md');
    expect(skill).toMatch(/kendisi istemediyse \(yalnız iş adlandırdıysa .*\) önce sor/);
    expect(skill).toMatch(/`user\.ask` sunulmuyorsa telefona kurma/);
  });

  // The expert that may not ask tells the one that gave it the work; that one must pass it on.
  it('orkestratör, uzmanın kullanıcıdan istediği onayı ya da işlemi aynen iletir', () => {
    expect(library('agents/qa-orchestrator/AGENT.md')).toMatch(
      /telefona kurma izni, telefonda bir işlem\) onu da aynen ilet/,
    );
  });

  it('aracın kendi açıklaması da telefona sormadan kurdurmaz ve hangi kimliği istediğini söyler', async () => {
    const { provider, chat } = await rig();
    await chat(() => Promise.resolve());
    const { description } = provider.calls[0]!.profile!.tools.find(
      ({ id }) => id === 'app.acquire',
    )!;
    expect(description).toMatch(
      /telefonda istemediyse, .*kurmadan önce sor; soramıyorsan telefona/,
    );
    expect(description).toMatch(/telefonda seri numarası; telefonun model adı kabul edilmez/);
  });
});

describe('önbellekte kullanımda olan dosyalar', () => {
  it('süren çağrının ve süren çalıştırmanın dosyası kullanımda; bitince değil', async () => {
    const { app, provider, sqlite, rows, dataDir } = await rig();
    const store = new AppBuildStore(sqlite);
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    provider.script = (input) =>
      play(input, async (call) => {
        await call('app.acquire', ISSUE);
        await held;
      });
    const { conversation } = await create(app, 'Kur ve bekle', { agentId: EXPERT });
    await waitFor(() => typeof rows()[0]?.artifact_slug === 'string', SLOW);
    expect(store.artifactsInUse()).toEqual(new Set([mockArtifactSlug(1937)]));
    await waitFor(() => rows()[0]?.state === 'finished', SLOW);
    expect(store.artifactsInUse()).toEqual(new Set([mockArtifactSlug(1937)]));
    release();
    await ended(app, conversation.id);
    expect(store.artifactsInUse()).toEqual(new Set());
    // The file is still there for the next one.
    const files = readdirSync(dataDir, { recursive: true, encoding: 'utf8' });
    expect(files.some((name) => name.endsWith('.apk'))).toBe(true);
  });
});
