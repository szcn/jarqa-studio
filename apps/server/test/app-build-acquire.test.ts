import { describe, expect, it, vi } from 'vitest';
import { RunReport } from '@studio/contracts';
import type { ToolResult } from '../src/providers/types.ts';
import { MOCK_SIGNATURE } from '../../../tests/fixtures/bitrise-mock/server.ts';
import { agentOf } from './agent-helpers.ts';
import { installLink, template } from './app-build-examples.ts';
import {
  AVD,
  ended,
  everythingWritten,
  EXPERT,
  ISSUE,
  LEAD,
  noSecretIn,
  PACKAGE,
  play,
  rig,
  START,
} from './app-build-rig.ts';
import { ANDROID_APP } from './app-build-helpers.ts';
import { ofType, send } from './chat-helpers.ts';

/* `app.acquire` from the link to the test run's record. The refusals: `app-build-safety.test.ts`. */

// Every `adb` call is a process of its own.
vi.setConfig({ testTimeout: 60_000 });

describe('app.acquire: uçtan uca', () => {
  it('link → seçim → indirme → kurulum → doğrulama → koşu kaydı; hiçbir yerde sır yok', async () => {
    const world = await rig();
    const { adb, chat, agentRun, acquired, sha256, testRuns, rows, downloads, events } = world;
    const texts: string[] = [];
    const { conversation } = await chat(async (call) => {
      texts.push((await call('app.acquire', ISSUE))?.text ?? '');
      await call('run.start', START);
      // Already there: nothing is downloaded or installed again.
      texts.push((await call('app.acquire', ISSUE))?.text ?? '');
      await call('run.finish', { summary: 'Bitti' });
    });

    const run = agentRun(conversation.id);
    const calls = run.toolCalls.filter(({ tool }) => tool === 'app.acquire');
    const [first, second] = calls.map(acquired);
    expect(calls.map(({ status }) => status)).toEqual(['completed', 'completed']);
    expect(first).toMatchObject({
      code: 'kuruldu',
      source: 'issue',
      warnings: [],
      build: { buildNumber: 1937, packageName: PACKAGE, sha256, branch: 'feature/XYZ-6940' },
    });
    expect(second).toMatchObject({ code: 'kuruldu', warnings: [{ code: 'veri_korundu' }] });
    expect(texts[0]).toContain('[kuruldu]');
    expect(texts[0]).toContain('Build #1937');

    expect(adb.device('emulator-5554').packages).toMatchObject({ [PACKAGE]: { sha256 } });
    expect(adb.callsWith('install')).toHaveLength(1);
    expect(adb.shellAttempts()).toEqual([]);
    // The token goes to Bitrise only, not to the server the file is on.
    expect(downloads().map(({ auth }) => auth)).toEqual(['none']);

    const [testRun] = testRuns();
    expect(testRun!.appBuilds).toEqual([
      {
        appBuildId: second!.appBuildId,
        issueKey: 'XYZ-6940',
        build: second!.build,
        source: 'issue',
        warnings: [{ code: 'veri_korundu', buildNumbers: [] }],
        device: AVD,
        installedAt: expect.any(String) as string,
      },
    ]);
    expect(rows()).toMatchObject([
      { state: 'finished', code: 'kuruldu', device: AVD, agent_run_id: run.id },
      { state: 'finished', code: 'kuruldu', device: AVD, conversation_id: conversation.id },
    ]);
    expect(ofType(events, 'app.build.changed').map(({ payload }) => payload)).toMatchObject([
      { appBuildId: first!.appBuildId, agentRunId: run.id, state: 'running', code: null },
      { appBuildId: first!.appBuildId, state: 'finished', code: 'kuruldu' },
      { appBuildId: second!.appBuildId, state: 'running', code: null },
      { appBuildId: second!.appBuildId, conversationId: conversation.id, state: 'finished' },
    ]);

    expect(everythingWritten(world, texts)).toContain('app build acquired');
    noSecretIn(everythingWritten(world, texts), world);
  });

  it('hata yollarında da sır yok: Bitrise belirteci yansıtır, indirme ve adb hata verir', async () => {
    const world = await rig();
    const { acquire, bitrise, adb } = world;
    const told: unknown[] = [];
    const fails = async (code: string): Promise<void> => {
      const { answer, record, result } = await acquire(ISSUE);
      told.push(answer, record);
      expect(result.code).toBe(code);
    };
    const echo = (match: RegExp, status: number) =>
      bitrise.fail({
        match,
        status,
        body: (authorization) => `${authorization} ${bitrise.url}/indir/x?${MOCK_SIGNATURE}`,
        headers: { location: `${bitrise.url}/indir/x?X-Goog-Signature=${MOCK_SIGNATURE}` },
      });
    echo(/^\/v0\.1\//, 403);
    await fails('yetki_yok');
    echo(/^\/v0\.1\/.*\/artifacts\/[^/]+$/, 403);
    await fails('yetki_yok');
    for (const status of [302, 404, 500]) {
      echo(/^\/indir\//, status);
      echo(/^\/indir\//, status);
      echo(/^\/indir\//, status);
      await fails('indirme_basarisiz');
      bitrise.clearFaults();
    }
    // `adb` names the local file in its message.
    adb.fail({
      match: ' install ',
      stderr: `adb: failed to install ${world.dataDir}/app-builds/x`,
    });
    await fails('kurulum_basarisiz');
    adb.clearFaults();
    noSecretIn(everythingWritten(world, told), world);
  });

  it('koşu sürerken kurulan build o koşuya yazılır; olay geldiğinde koşu kaydı hazırdır', async () => {
    const { app, chat, events, testRuns } = await rig();
    const seen: unknown[] = [];
    app.studio.bus.subscribe((event) => {
      if (event.type === 'app.build.changed' && event.payload.state === 'finished')
        seen.push(testRuns()[0]?.appBuilds?.length);
    });
    await chat(async (call) => {
      await call('run.start', START);
      expect(testRuns()[0]!.appBuilds).toBeUndefined();
      await call('app.acquire', ISSUE);
      await call('run.finish', { summary: 'Bitti' });
    });
    expect(testRuns()[0]!.appBuilds).toMatchObject([{ device: AVD }]);
    expect(seen).toEqual([1]);
    expect(ofType(events, 'app.build.changed')).toHaveLength(2);
  });

  it('yalnız aynı kök çalıştırmanın kurulumu bağlanır: sonraki turun koşusunda eski kurulum yok', async () => {
    const { app, chat, provider, testRuns } = await rig();
    const { conversation } = await chat(async (call) => {
      await call('app.acquire', ISSUE);
    });
    provider.script = (input) =>
      play(input, async (call) => {
        await call('run.start', START);
        await call('run.finish', { summary: 'Bitti' });
      });
    await send(app, conversation.id, 'Şimdi koş');
    await ended(app, conversation.id);
    expect(testRuns()).toHaveLength(1);
    expect(testRuns()[0]!.appBuilds).toBeUndefined();
  });

  it('işi devralan uzmanın kurduğu build, orkestratörün koşusuna yazılır', async () => {
    const { chat, testRuns, rows } = await rig();
    await chat(async (call, input) => {
      if (agentOf(input) === EXPERT) return void (await call('app.acquire', ISSUE));
      await call('agent.run', { agentId: EXPERT, task: 'Uygulamayı kur' });
      await call('run.start', START);
      await call('run.finish', { summary: 'Bitti' });
    }, LEAD);
    expect(rows()).toMatchObject([{ code: 'kuruldu' }]);
    expect(testRuns()[0]!.appBuilds).toMatchObject([{ issueKey: 'XYZ-6940', device: AVD }]);
  });

  it('doğrulanamayan kurulum koşuya yazılmaz', async () => {
    const { adb, chat, testRuns, rows } = await rig();
    adb.fail({ match: ' install ', corrupt: true });
    await chat(async (call) => {
      const answer = await call('app.acquire', ISSUE);
      expect(answer).toMatchObject({ isError: true, code: 'dogrulama_tutmadi' });
      await call('run.start', START);
      await call('run.finish', { summary: 'Bitti' });
    });
    expect(rows()).toMatchObject([{ state: 'finished', code: 'dogrulama_tutmadi' }]);
    expect(testRuns()[0]!.appBuilds).toBeUndefined();
  });

  it('cihaz verilmezse yalnız indirilir; aynı dosya ikinci kez indirilmez', async () => {
    const { acquire, adb, downloads } = await rig();
    const { answer, result } = await acquire({ issueKey: 'XYZ-6940' });
    expect(result.code).toBe('indirildi');
    expect(answer!.text).toContain('`device`');
    expect(adb.calls()).toEqual([]);
    expect((await acquire(ISSUE)).result.code).toBe('kuruldu');
    expect(downloads()).toHaveLength(1);
  });

  it('soru: seçenekler yanıtta, hiçbir şey indirilmez', async () => {
    const { acquire, jira, downloads, adb } = await rig();
    jira.refs = [
      installLink(1410, 'KLM-7049'),
      template(1409, 'KLM-7049', { branchKey: 'KLM-7008' }),
    ];
    const { answer, result } = await acquire({ issueKey: 'KLM-7049', device: AVD });
    expect(result).toMatchObject({ code: 'secim_gerekli', build: null });
    expect(answer).toMatchObject({ isError: true, code: 'secim_gerekli' });
    expect(answer!.text).toContain('#1612');
    expect(answer!.text).toContain('kurulamaz');
    expect(downloads()).toEqual([]);
    expect(adb.calls()).toEqual([]);
  });

  it('geçersiz girdi: kayıt açılmaz', async () => {
    const { chat, rows } = await rig();
    await chat(async (call) => {
      for (const args of [{}, { issueKey: 'XYZ-6940', url: 'https://ornek.com/a.apk' }])
        expect(await call('app.acquire', args)).toMatchObject({ code: 'invalid_input' });
    });
    expect(rows()).toEqual([]);
  });

  it('beklenmeyen hata: kayıt kapanır, hata metni hiçbir yere yazılmaz', async () => {
    const { app, chat, rows, lines, sqlite } = await rig();
    sqlite.exec(`CREATE TRIGGER bozuk BEFORE UPDATE OF artifact_slug ON app_builds
      BEGIN SELECT RAISE(ABORT, 'uydurma-gizli-ayrinti'); END`);
    let answer: ToolResult | null = null;
    await chat(async (call) => {
      answer = await call('app.acquire', ISSUE);
    });
    expect(answer).toMatchObject({ isError: true, code: 'technical_error' });
    expect(rows()).toMatchObject([{ state: 'interrupted', code: null }]);
    expect(JSON.stringify([answer, lines])).not.toContain('uydurma-gizli-ayrinti');
    await app.close();
  });
});

describe('raporda "Test edilen uygulama"', () => {
  it('JSON ve HTML raporda kurulan build var; sır yok', async () => {
    const world = await rig();
    const { app, chat, testRuns, sha256 } = world;
    await chat(async (call) => {
      await call('app.acquire', ISSUE);
      await call('app.acquire', ISSUE);
      await call('run.start', START);
      await call('run.finish', { summary: 'Bitti' });
    });
    const [run] = testRuns();
    expect(run!.appBuilds).toHaveLength(1);
    const report = async (name: string) =>
      (await app.inject({ method: 'GET', url: `/api/test-runs/${run!.id}/${name}` })).body;
    const json = await report('report.json');
    expect(RunReport.parse(JSON.parse(json)).run.appBuilds).toEqual(run!.appBuilds);
    const html = await report('report.html');
    const section = html.slice(html.indexOf('Test edilen uygulama'));
    for (const fact of [
      ...['XYZ-6940', '#1937', PACKAGE, '6.1.8 (579)', 'feature/XYZ-6940', sha256, AVD],
      ...['İşin kendi linki', 'eski verisi korundu'],
    ])
      expect(section, fact).toContain(fact);
    noSecretIn(json + html, world);
  });

  it('dışarıdan gelen metin (dal adı) HTML olarak yorumlanmaz', async () => {
    const { app, bitrise, jira, chat, testRuns } = await rig();
    const branch = 'feature/<img src=x>';
    bitrise.setBuilds(ANDROID_APP, [{ number: 1937, branch }]);
    jira.refs = [template(1937, 'XYZ-6940', { branchKey: null })];
    await chat(async (call) => {
      await call('app.acquire', ISSUE);
      await call('run.start', START);
      await call('run.finish', { summary: 'Bitti' });
    });
    const [run] = testRuns();
    expect(run!.appBuilds?.[0]?.build.branch).toBe(branch);
    const url = `/api/test-runs/${run!.id}/report.html`;
    const html = (await app.inject({ method: 'GET', url })).body;
    expect(html).toContain('feature/&lt;img src=x&gt;');
    expect(html).not.toContain('<img src=x>');
  });

  it('mobil build kurulmamış koşunun raporunda bölüm yok', async () => {
    const { app, chat, testRuns } = await rig();
    await chat(async (call) => {
      await call('run.start', START);
      await call('run.finish', { summary: 'Bitti' });
    });
    const url = `/api/test-runs/${testRuns()[0]!.id}/report.html`;
    const html = (await app.inject({ method: 'GET', url })).body;
    expect(html).not.toContain('Test edilen uygulama');
  });
});
