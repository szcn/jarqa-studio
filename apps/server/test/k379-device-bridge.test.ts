/**
 * K-379: the device bridge. A person's computer signs in with that person's MCP key and waits
 * for work (long polling); a mobile run of the same person sends the mobile tool's commands
 * through it, checked against an allow-list at Studio's door. Synthetic data only; the "bridge"
 * here is a few lines that answer jobs the way the real one does.
 */
import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEVICE_BRIDGE_IPHONE_NOTE,
  DEVICE_BRIDGE_REAL_IPHONE_MODEL_NOTE,
  DEVICE_BRIDGE_REAL_IPHONE_NOTE,
  DeviceBridgeView,
  deviceBridgeText,
  parseDeviceWaitCode,
  SaveMcpConnectionRequest,
  TestApp,
} from '@studio/contracts';
import type { InspectResult } from '../src/test-apps/inspect.ts';
import {
  BRIDGE_HIDDEN_MOBILE_TOOLS,
  BRIDGE_MOBILE_TOOLS,
  MOBILECLI_VERSION,
  checkCli,
  MOBILE_MCP_VERSION,
  narrowDevices,
} from '../src/device-bridge/allowlist.ts';
import { SkillFrames, type SkillFramesOptions } from '../src/agents/skill-frames.ts';
import { maskOutput } from '../src/device-bridge/hub.ts';
import { judgeMeasurement, measureSourceOf } from '../src/execution/measured.ts';
import { unsoundPass } from '../src/reports/outcome.ts';
import { CASE, rig } from './execution-fakes.ts';
import { deviceKindOf, PROXY_PATH, platformOf } from '../src/device-bridge/index.ts';
import { isClassifiedRoute } from '../src/identity/ownership.ts';
import { McpKeys } from '../src/identity/mcp-keys.ts';
import { serverConfig } from '../src/mcp/launch.ts';
import { isDeviceBridgeDoor } from '../src/routes/device-bridge.ts';
import type { RuntimeEvent, TurnInput } from '../src/providers/types.ts';
import { agentChat, agentMd, FIXTURE_SKILLS, writeLibrary } from './agent-helpers.ts';
import { idle } from './chat-helpers.ts';
import type { Logger } from '../src/logger.ts';
import { captureLogger, listen, startApp, tempDir } from './helpers.ts';

const AYSE = 'ayse@example.test';
const BORA = 'bora@example.test';
const DEVICE = 'emulator-5554';
const ctx = { deviceId: DEVICE, allowedOrigins: ['https://test.example.test'] };
const dev = (...args: string[]) => [...args, '--device', DEVICE];
const web = (who: string) => ({ 'x-forwarded-email': who });
const bearer = (token: string) => ({ authorization: 'Bearer ' + token });
const BRIDGE = '/api/device-bridge';
const STUDIO_URL = 'https://studio.example.test';
const hello = (computerId = 'aaaaaaaa-0001', computer = 'Ayse MacBook') => ({
  protocol: 1,
  bridge: 'mac/2',
  computerId,
  computer,
  os: 'macos',
  osVersion: '27.0',
  mobilecli: '1.0.32',
});
const READY = {
  android: 'ready',
  ios: 'no_xcode',
  starting: null,
  iphonePlugged: false,
  devices: [
    {
      id: DEVICE,
      platform: 'android',
      kind: 'emulator',
      name: 'Pixel 8',
      osVersion: '15',
      online: true,
    },
  ],
};

/** What the pinned mobile tool really calls: let through at Studio's door AND by the bridge. */
const PINNED_CALLS: string[][] = [
  ['--version'],
  ['devices'],
  ['devices', '--include-offline', '--platform', 'android', '--type', 'emulator'],
  dev('device', 'info'),
  dev('device', 'orientation', 'get'),
  dev('device', 'orientation', 'set', 'landscape'),
  dev('device', 'fold', 'half_open'),
  dev('device', 'location', 'set', '41.01,28.97'),
  dev('device', 'location', 'clear'),
  [
    'device',
    'logs',
    '--limit',
    '200',
    '--filter',
    'tag=App',
    '--filter',
    'level>=warn',
    '--device',
    DEVICE,
  ],
  dev('device', 'crashes', 'list'),
  ['device', 'crashes', 'get', 'App-2026-12-30-101500.ips', '--device', DEVICE],
  dev('apps', 'list'),
  dev('apps', 'foreground'),
  dev('apps', 'launch', 'com.example.app'),
  dev('apps', 'terminate', 'com.example.app'),
  dev('io', 'tap', '120,640'),
  dev('io', 'tap', 'e12'),
  // The tool names an element as its screen list does: `@e11`.
  dev('io', 'tap', '@e12'),
  dev('io', 'doubletap', '@e12'),
  dev('io', 'longpress', '@e12', '--duration', '800'),
  dev('io', 'drag', '@e3,@e9'),
  dev('io', 'doubletap', '120,640'),
  dev('io', 'longpress', '120,640', '--duration', '800'),
  dev('io', 'swipe', '540,1200,540,800'),
  dev('io', 'drag', '10,20,300,400'),
  dev('io', 'drag', 'e3,e9', '--hold', '300'),
  dev('io', 'button', 'HOME'),
  ['io', 'text', '--device', DEVICE, '--', 'merhaba --help'],
  ['io', 'fill', '--device', DEVICE, '--', '-5'],
  dev('dump', 'ui'),
  dev('dump', 'ui', '--format', 'raw', '--full'),
  ['screenshot', '--device', DEVICE, '--format', 'png', '--output', '-'],
  [
    'screenshot',
    '--device',
    DEVICE,
    '--format',
    'jpeg',
    '--output',
    '-',
    '--quality',
    '60',
    '--max-size',
    '960',
    '--scale',
    '0.5',
    '--clip',
    '0,0,100,200',
  ],
  dev('url', 'https://test.example.test/ilan/1'),
  dev('url', 'ornekapp://ilan/1'),
  dev('agent', 'status'),
  dev('agent', 'install'),
];

describe('K-379: the allow-list', () => {
  it('is tied to the mobile tool the image installs', () => {
    const dockerfile = readFileSync(
      path.resolve(import.meta.dirname, '../../../Dockerfile'),
      'utf8',
    );
    expect(/^ARG MOBILE_MCP_VERSION=(.+)$/m.exec(dockerfile)?.[1]).toBe(MOBILE_MCP_VERSION);
  });

  it('lets through what the pinned tool really calls', () => {
    for (const args of PINNED_CALLS)
      expect(checkCli(args, ctx), args.join(' ')).toMatchObject({ ok: true });
    expect(checkCli(dev('agent', 'install'), ctx)).toMatchObject({ timeoutMs: 180_000 });
    expect(
      checkCli(['screenshot', '--device', DEVICE, '--format', 'png', '--output', '-'], ctx),
    ).toMatchObject({ timeoutMs: 25_000 });
    expect(checkCli(['io', 'text', '--device', DEVICE, '--', 'x'], ctx)).toMatchObject({
      textAt: 5,
    });
  });

  // Düzeltme 7: the bridge on the person's computer keeps its own copy of the list (the script
  // cannot ask Studio what is allowed). The two lists once drifted apart ("io drag --hold" passed
  // here and was refused there); this holds them together wherever zsh is there to run it.
  it.skipIf(!existsSync('/bin/zsh'))(
    "the bridge's own list (jarqa-kopru.zsh) lets the same calls through",
    () => {
      const script = path.resolve(
        import.meta.dirname,
        '../src/device-bridge/install/jarqa-kopru.zsh',
      );
      const home = tempDir();
      // The script is loaded for its functions only ("yalniz-tanimlar"); nothing runs.
      const allowed = (args: string[]): number | null =>
        spawnSync(
          '/bin/zsh',
          [
            '-f',
            '-c',
            'source "$1" yalniz-tanimlar; SELECTED=$2; shift 2; allowed "$@"',
            'zsh',
            script,
            DEVICE,
            ...args,
          ],
          { env: { HOME: home, JARQA_DIR: path.join(home, 'jarqa'), PATH: '/usr/bin:/bin' } },
        ).status;
      for (const args of PINNED_CALLS) expect(allowed(args), args.join(' ')).toBe(0);
      // And it is a list, not a yes: what Studio refuses outright is refused there too.
      for (const args of [
        dev('apps', 'install', '/tmp/a.apk'),
        dev('fs', 'pull', '/sdcard/x'),
        ['device', 'info', '--device', 'emulator-5556'],
        ['device', 'info'],
      ])
        expect(allowed(args), args.join(' ')).not.toBe(0);
    },
  );

  it('refuses everything else', () => {
    const refused: [string[], string][] = [
      [[], 'empty'],
      [dev('fs', 'pull', '/sdcard/x'), 'not_listed'],
      [['server', 'start'], 'device'],
      [['auth', 'login', '--provider', 'mobilenext'], 'device'],
      [['remote', 'list-devices'], 'device'],
      [dev('webview', 'eval', '1+1'), 'not_listed'],
      [dev('io', 'clipboard', 'get'), 'not_listed'],
      [['io', 'clipboard', 'set', '--device', DEVICE, '--', 'x'], 'not_listed'],
      [dev('apps', 'install', '/tmp/a.apk'), 'not_listed'],
      [dev('apps', 'uninstall', 'com.example.app'), 'not_listed'],
      [dev('apps', 'clear', 'com.example.app'), 'not_listed'],
      [dev('apps', 'launch', 'com.example.app', '--env', 'A=B'), 'not_listed'],
      [dev('apps', 'launch', '--help'), 'bad_argument'],
      [dev('screenrecord', 'start'), 'not_listed'],
      [dev('device', 'boot'), 'not_listed'],
      [dev('device', 'shutdown'), 'not_listed'],
      [dev('device', 'reboot'), 'not_listed'],
      [dev('device', 'crashes', 'get', '--help'), 'bad_argument'],
      [['device', 'logs', '--limit', '5000', '--device', DEVICE], 'bad_argument'],
      [
        ['screenshot', '--device', DEVICE, '--format', 'png', '--output', '/tmp/x.png'],
        'bad_argument',
      ],
      [['screenshot', '--device', DEVICE, '--format', 'png'], 'bad_argument'],
      [dev('agent', 'install', '--provisioning-profile', '/x'), 'not_listed'],
      [dev('url', 'file:///etc/passwd'), 'url_scheme'],
      [dev('url', 'intent://x#Intent;end'), 'url_scheme'],
      [dev('url', 'javascript:alert(1)'), 'url_scheme'],
      [dev('url', 'https://baska.example.test/'), 'url_origin'],
      // Another device, no device, the device twice.
      [['device', 'info', '--device', 'emulator-5556'], 'device'],
      [['device', 'info'], 'device'],
      [['device', 'info', '--device', DEVICE, '--device', DEVICE], 'device'],
      [['device', 'info', '--device=' + DEVICE], 'device'],
      [['devices', '--platform', 'windows'], 'bad_argument'],
      [['--version', '--help'], 'device'],
      // Text only after "--", and only for typing.
      [['io', 'text', 'merhaba', '--device', DEVICE], 'not_listed'],
      [['io', 'tap', '--device', DEVICE, '--', '1,2'], 'not_listed'],
      [['io', 'text', '--device', DEVICE, '--', 'a', 'b'], 'bad_argument'],
    ];
    for (const [args, reason] of refused)
      expect(checkCli(args, ctx), args.join(' ')).toEqual({ ok: false, reason });
  });

  it("shows the tool only the run's own device, and offers no tool that writes a file", () => {
    const listed = Buffer.from(
      JSON.stringify({
        status: 'ok',
        data: {
          devices: [
            { id: DEVICE, name: 'Pixel 8' },
            { id: 'R5CX-BASKASI', name: 'Telefon' },
          ],
        },
      }),
    );
    expect(JSON.parse(narrowDevices(listed, DEVICE).toString()).data.devices).toEqual([
      { id: DEVICE, name: 'Pixel 8' },
    ]);
    expect(JSON.parse(narrowDevices(Buffer.from('bozuk'), DEVICE).toString()).data.devices).toEqual(
      [],
    );
    for (const tool of [
      'mobile_save_screenshot',
      'mobile_install_app',
      'mobile_clipboard',
      'mobile_batch_commands',
      'mobile_login_to_cloud_provider',
      'get_more_tools',
    ])
      expect(BRIDGE_MOBILE_TOOLS).not.toContain(tool);
    expect(platformOf('Android uygulamasında ilan ara')).toBe('android');
    expect(platformOf('iPhone simülatöründe giriş')).toBe('ios');
    expect(platformOf('uygulamayı aç, BMW ara')).toBe('any');
    // Which kind of device the request names: an emulator request never touches a plugged phone.
    expect(deviceKindOf('Android emülatörde ilan ara')).toBe('virtual');
    expect(deviceKindOf('iPhone simulator üzerinde giriş')).toBe('virtual');
    expect(deviceKindOf('sanal cihazda dene')).toBe('virtual');
    expect(deviceKindOf('gerçek cihazda ilan ver')).toBe('real');
    expect(deviceKindOf('Gerçek telefonda dene')).toBe('real');
    expect(deviceKindOf('fiziksel cihaz')).toBe('real');
    expect(deviceKindOf('run on a real device')).toBe('real');
    expect(deviceKindOf('telefonda ilan ara')).toBe('');
    expect(deviceKindOf('emülatörde değil gerçek cihazda')).toBe('');
    expect(deviceKindOf('uygulamayı aç')).toBe('');
    // As people type it: no Turkish letters, capitals, a suffix on the word.
    for (const said of [
      'emulatorde aç',
      'emülatorde',
      'simulatörde',
      'simülatorda çalıştır',
      'iphone simulatoru',
      'SİMÜLATÖRDE',
      'sanal telefonda',
    ])
      expect(deviceKindOf(said), said).toBe('virtual');
    for (const said of [
      'gercek cihazda',
      'telefonumda aç',
      'GERÇEK TELEFONDA',
      'takılı telefonda dene',
      'gerçek iphone',
      'on a real phone',
    ])
      expect(deviceKindOf(said), said).toBe('real');
    expect(deviceKindOf('gerçek cihaz yoksa emülatörde')).toBe('');
    for (const said of ['androidde ilan ara', 'emulatorde aç', 'ANDROID', 'apkyı kur'])
      expect(platformOf(said), said).toBe('android');
    for (const said of ['iosta giriş', 'iphone simulatoru', 'SİMÜLATÖRDE', 'IOS', 'ipadde'])
      expect(platformOf(said), said).toBe('ios');
    // Both named (Düzeltme 6): the run starts on Android and moves on with `device.use`.
    expect(platformOf('androidde ve iosta')).toBe('android');
    expect(platformOf('telefonumda aç')).toBe('any');
  });
});

const MOBILE_AGENTS = {
  'mobile-test-expert': agentMd('mobile-test-expert', {
    tools: ['skill.read', 'run.start', 'run.case', 'run.finish'],
    capabilities: ['mobile_testing'],
    skills: ['test-design'],
  }),
  'ui-test-expert': agentMd('ui-test-expert', { tools: ['skill.read'], skills: ['test-design'] }),
  // Düzeltme 8: the agent people talk to by default; it hands the work out and drives no device.
  'qa-orchestrator': agentMd('qa-orchestrator', { tools: ['agent.run'] }),
};

async function world(
  options: {
    keysFile?: boolean;
    guards?: 'on' | 'off';
    logger?: Logger;
    onEvent?: (event: { type: string; detail?: string }) => void;
    now?: () => number;
    /** K-391: the hub's own time limits (ms), on top of the short ones below. */
    timeouts?: Record<string, number>;
    /** K-391: what the uploaded file "is" (the real reader has its own test). */
    inspect?: (filePath: string, fileName: string) => Promise<InspectResult>;
  } = {},
) {
  const dataDir = tempDir();
  const keysFile = path.join(dataDir, 'mcp-keys.json');
  const { app, provider } = await agentChat({
    dataDir,
    libraryDir: writeLibrary(MOBILE_AGENTS, FIXTURE_SKILLS),
    skillModePlaywright: () => null,
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    config: {
      deployment: 'pod',
      identityHeader: 'x-forwarded-email',
      delegateSecret: 'kume-mcp-ortak-sirri-0123456789',
      mcpPublicUrl: 'https://studio.example.test/mcp',
      guards: options.guards ?? 'off',
      ...(options.keysFile === false ? {} : { mcpKeysFile: keysFile }),
    },
    deviceBridgeHub: {
      pollMs: 150,
      timeouts: { cli: 700, screenshot: 700, prepare: 700, release: 200, ...options.timeouts },
      ...(options.onEvent !== undefined ? { onEvent: options.onEvent } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    },
    ...(options.inspect !== undefined ? { testApps: { inspect: options.inspect } } : {}),
  });
  const call = (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    headers: Record<string, string> = {},
    payload?: unknown,
    remoteAddress = '10.42.0.17',
  ) =>
    app.inject({
      method,
      url,
      headers,
      remoteAddress,
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
  const key = async (who: string): Promise<string> => {
    const issued = await call('POST', '/api/me/mcp-key', web(who));
    expect(issued.statusCode, issued.body).toBe(201);
    return issued.json().key as string;
  };
  const connect = async (who: string, body = hello(), state: object | null = READY) => {
    const opened = await call('POST', BRIDGE + '/sessions', bearer(await key(who)), body);
    expect(opened.statusCode, opened.body).toBe(201);
    const session = opened.json().session as string;
    if (state !== null)
      expect((await call('PUT', BRIDGE + '/state', bearer(session), state)).statusCode).toBe(204);
    return session;
  };
  const userId = async (who: string): Promise<string> =>
    (await call('GET', '/api/me', web(who))).json().identity.user.id as string;
  /** One poll; answers the job with `answer` (or leaves it unanswered). */
  const serve = async (
    session: string,
    answer: (
      kind: string,
      args: string[],
    ) => { exit?: number; body?: string | Buffer; stderr?: string } | null,
    lane = 'action',
  ) => {
    const next = await call('GET', BRIDGE + '/next?lane=' + lane, bearer(session));
    if (next.statusCode !== 200)
      return { status: next.statusCode, kind: null, args: [] as string[] };
    const [id = '', kind = '', ...rest] = next.body.split(' ');
    const args = rest.map((word) => Buffer.from(word.slice(1), 'base64').toString('utf8'));
    const reply = answer(kind, args);
    if (reply !== null) {
      const posted = await app.inject({
        method: 'POST',
        url: BRIDGE + '/results/' + id,
        headers: {
          ...bearer(session),
          'content-type': 'application/octet-stream',
          'x-exit': String(reply.exit ?? 0),
          'x-stderr': Buffer.from(reply.stderr ?? '').toString('base64'),
        },
        payload:
          typeof reply.body === 'string'
            ? Buffer.from(reply.body)
            : (reply.body ?? Buffer.alloc(0)),
      });
      expect(posted.statusCode, posted.body).toBe(204);
    }
    return { status: 200, kind, args, id };
  };
  const prepared = JSON.stringify({
    status: 'ready',
    device: READY.devices[0],
    android: 'ready',
    ios: 'no_xcode',
  });
  /** A bridge that answers until told to stop: prepare, then every command with `run`. */
  const bridgeLoop = (
    session: string,
    run: (args: string[]) => { exit?: number; body?: string | Buffer; stderr?: string },
    /** What `prepare` answers (platform, kind, device id); default: the Android emulator. */
    prepare?: (args: string[]) => string,
  ) => {
    const seen: { kind: string; args: string[] }[] = [];
    let stop = false;
    const done = (async () => {
      while (!stop) {
        const got = await serve(session, (kind, args) => {
          seen.push({ kind, args });
          if (kind === 'prepare') return { body: prepare?.(args) ?? prepared };
          if (kind === 'release' || kind === 'close') return kind === 'close' ? null : {};
          return run(args);
        });
        if (got.status === 401) break;
      }
    })();
    return {
      seen,
      stop: async () => {
        stop = true;
        await done;
      },
    };
  };
  /** One message of `who` to an agent; what the provider was given (null: it was never called). */
  const ask = async (
    who: string,
    agentId: string,
    text: string,
    during?: (input: TurnInput) => Promise<void>,
    /** K-391: more fields of the request (the choice made by hand). */
    extra: object = {},
  ) => {
    let seen: TurnInput | null = null;
    provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      seen = input;
      yield { type: 'session', sessionId: null, mode: 'new' };
      if (during !== undefined) await during(input);
      yield { type: 'text', text: 'tamam' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    };
    const sent = await call('POST', '/api/conversations', web(who), {
      text,
      clientRequestId: randomUUID(),
      agentId,
      ...extra,
    });
    if (sent.statusCode === 202) await idle(app, sent.json().conversation.id as string);
    return { sent, seen: seen as TurnInput | null };
  };
  return {
    app,
    dataDir,
    keysFile,
    call,
    key,
    connect,
    userId,
    serve,
    bridgeLoop,
    prepared,
    ask,
    bridge: app.studio.deviceBridge!,
  };
}

describe('K-379: the door', () => {
  it('exists only where people have personal MCP keys', async () => {
    const without = await world({ keysFile: false });
    expect(without.app.studio.deviceBridge).toBeNull();
    expect((await without.call('GET', BRIDGE, web(AYSE))).json()).toMatchObject({
      available: false,
      computers: [],
    });
    expect(
      (await without.call('POST', BRIDGE + '/sessions', bearer('jsk_x'), hello())).statusCode,
    ).toBe(404);
    const local = await startApp();
    expect(local.app.studio.deviceBridge).toBeNull();
    expect((await local.app.inject({ method: 'GET', url: BRIDGE })).json().available).toBe(false);
  });

  it("opens a session with the person's own MCP key and nothing else", async () => {
    const w = await world();
    const session = await w.connect(AYSE);
    expect(session.startsWith('dbs_')).toBe(true);
    const mine = (await w.call('GET', BRIDGE, web(AYSE))).json();
    expect(mine).toMatchObject({
      available: true,
      code: 'ready',
      installMac: 'https://studio.example.test/api/device-bridge/install/mac',
      installWindows: 'https://studio.example.test/api/device-bridge/install/windows',
    });
    expect(DeviceBridgeView.safeParse(mine).success).toBe(true);
    expect(mine.computers).toHaveLength(1);
    expect(mine.computers[0]).toMatchObject({
      computer: 'Ayse MacBook',
      connected: true,
      busy: false,
      android: 'ready',
    });
    // Somebody else sees nothing of it.
    expect((await w.call('GET', BRIDGE, web(BORA))).json()).toMatchObject({
      code: 'not_connected',
      computers: [],
    });
    // No key, a wrong key, a session token in a key's place, the web sign-in alone.
    expect((await w.call('POST', BRIDGE + '/sessions', {}, hello())).statusCode).toBe(401);
    expect(
      (await w.call('POST', BRIDGE + '/sessions', bearer('jsk_' + 'x'.repeat(43)), hello()))
        .statusCode,
    ).toBe(401);
    expect((await w.call('POST', BRIDGE + '/sessions', bearer(session), hello())).statusCode).toBe(
      401,
    );
    expect((await w.call('POST', BRIDGE + '/sessions', web(AYSE), hello())).statusCode).toBe(401);
    // The door's routes are in the ownership table and nowhere a signed-in person's.
    for (const route of w.app.routePatterns.filter((r) => r.includes(BRIDGE)))
      expect(isClassifiedRoute(route.replace(/^HEAD /, 'GET ')), route).toBe(true);
    expect(isDeviceBridgeDoor(BRIDGE + '/next')).toBe(true);
    expect(isDeviceBridgeDoor(BRIDGE)).toBe(false);
    expect(isDeviceBridgeDoor(BRIDGE + '/computers/:computerId')).toBe(false);
  });

  it('stops answering a stream of wrong keys', async () => {
    const w = await world();
    for (let i = 0; i < 5; i += 1)
      expect(
        (await w.call('POST', BRIDGE + '/sessions', bearer('jsk_yanlis' + String(i)), hello()))
          .statusCode,
      ).toBe(401);
    expect(
      (await w.call('POST', BRIDGE + '/sessions', bearer('jsk_yanlis9'), hello())).statusCode,
    ).toBe(429);
    // The right key is never held back.
    const good = await w.call('POST', BRIDGE + '/sessions', bearer(await w.key(AYSE)), hello());
    expect(good.statusCode).toBe(201);
  });

  it('refuses an old bridge (426) and a sixth computer; the same computer takes its own place', async () => {
    const w = await world();
    const key = await w.key(AYSE);
    const old = await w.call('POST', BRIDGE + '/sessions', bearer(key), {
      ...hello(),
      bridge: 'mac/0',
    });
    expect(old.statusCode).toBe(426);
    expect(old.json().error.message).toContain('yeni sürümü var');
    const first = await w.call('POST', BRIDGE + '/sessions', bearer(key), hello());
    const again = await w.call('POST', BRIDGE + '/sessions', bearer(key), hello());
    expect(again.statusCode).toBe(201);
    // The earlier session of that computer is over.
    expect((await w.call('GET', BRIDGE + '/next', bearer(first.json().session))).statusCode).toBe(
      401,
    );
    for (let i = 2; i <= 5; i += 1)
      expect(
        (
          await w.call(
            'POST',
            BRIDGE + '/sessions',
            bearer(key),
            hello('aaaaaaaa-000' + String(i), 'Bilgisayar ' + String(i)),
          )
        ).statusCode,
      ).toBe(201);
    const sixth = await w.call(
      'POST',
      BRIDGE + '/sessions',
      bearer(key),
      hello('aaaaaaaa-0006', 'Altıncı'),
    );
    expect(sixth.statusCode).toBe(409);
    expect((await w.call('GET', BRIDGE, web(AYSE))).json().computers).toHaveLength(5);
  });

  it('answers a poll with 204 when there is no work, and the state it is told is shown', async () => {
    const w = await world();
    const session = await w.connect(AYSE, hello(), {
      ...READY,
      android: 'unauthorized',
      devices: [],
    });
    expect((await w.call('GET', BRIDGE + '/next', bearer(session))).statusCode).toBe(204);
    const view = (await w.call('GET', BRIDGE, web(AYSE))).json();
    expect(view.code).toBe('unauthorized');
    expect(view.message).toContain('USB hata ayıklamasına izin ver');
    // A state that is not the agreed shape is refused.
    expect(
      (
        await w.call('PUT', BRIDGE + '/state', bearer(session), {
          android: 'uydurma',
          ios: 'ready',
        })
      ).statusCode,
    ).toBe(400);
  });

  it('serves the install script with the configured address, without a sign-in', async () => {
    const w = await world();
    const script = await w.call('GET', BRIDGE + '/install/mac', { host: 'kotu.example.test' });
    // The host header is not this server's: refused before any route (DNS rebinding rule).
    expect(script.statusCode).toBe(403);
    const ok = await w.call('GET', BRIDGE + '/install/mac');
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.headers['content-type']).toContain('text/plain');
    expect(ok.headers['cache-control']).toBe('no-store');
    expect((await w.call('GET', BRIDGE, web(AYSE))).headers['cache-control']).toBe('no-store');
    expect(ok.body).toContain('https://studio.example.test');
    expect(ok.body).not.toContain('__STUDIO_URL__');
  });

  it('sends the setup as one script that carries its two programs', async () => {
    const w = await world();
    const body = (await w.call('GET', BRIDGE + '/install/mac')).body;
    const install = path.resolve(import.meta.dirname, '../src/device-bridge/install');
    const programs = ['jarqa-mcp.zsh', 'jarqa-kopru.zsh'].map((name) =>
      readFileSync(path.join(install, name), 'utf8'),
    );
    // Every `@@file@@` line was replaced by that file, and no placeholder is left anywhere.
    expect(body.split('\n').filter((line) => /^@@.*@@$/.test(line))).toEqual([]);
    expect(body).not.toContain('__STUDIO_URL__');
    for (const program of programs) {
      expect(body).toContain(program.trimEnd().split('__STUDIO_URL__').join(STUDIO_URL));
      // The setup writes each program up to this line: a program may not hold it.
      expect(program.split('\n')).not.toContain('JARQA_DOSYA_SONU');
    }
    // The shell reads the whole of it without a syntax error.
    const file = path.join(tempDir(), 'kur.zsh');
    writeFileSync(file, body);
    const checked = await new Promise<string>((resolve) => {
      execFile('zsh', ['-n', file], (error, _stdout, stderr) =>
        resolve(error === null ? '' : stderr || String(error)),
      );
    });
    expect(checked).toBe('');
    // The image copies the server's sources whole, and nothing keeps these three out of it.
    const root = path.resolve(import.meta.dirname, '../../..');
    expect(readFileSync(path.join(root, 'Dockerfile'), 'utf8')).toContain(
      'COPY apps/server ./apps/server',
    );
    const ignored = readFileSync(path.join(root, '.dockerignore'), 'utf8');
    expect(/zsh|install|device-bridge/.test(ignored)).toBe(false);
    for (const name of ['kur-mac.zsh', 'jarqa-mcp.zsh', 'jarqa-kopru.zsh'])
      expect(existsSync(path.join(install, name)), name).toBe(true);
    expect(existsSync(path.join(install, 'mac.sh'))).toBe(false);
  });

  // Düzeltme 7: the Windows setup, fetched by `irm <address> | iex`. Not yet run on Windows.
  it('serves the Windows setup as one script that carries its two programs', async () => {
    const w = await world();
    const refused = await w.call('GET', BRIDGE + '/install/windows', {
      host: 'kotu.example.test',
    });
    expect(refused.statusCode).toBe(403);
    const ok = await w.call('GET', BRIDGE + '/install/windows');
    expect(ok.statusCode, ok.body).toBe(200);
    // Windows PowerShell 5.1 spoils the Turkish letters without the charset.
    expect(ok.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.body.split('\n').filter((line) => /^@@.*@@$/.test(line))).toEqual([]);
    expect(ok.body).not.toContain('__STUDIO_URL__');
    expect(ok.body).toContain("$ADDRESS = '" + STUDIO_URL + "'");
    expect(ok.body).toContain('Anahtar doğru');

    const install = path.resolve(import.meta.dirname, '../src/device-bridge/install');
    for (const name of ['jarqa-mcp.ps1', 'jarqa-kopru.ps1']) {
      const program = readFileSync(path.join(install, name), 'utf8');
      expect(ok.body, name).toContain(
        "@'\n" + program.trimEnd().split('__STUDIO_URL__').join(STUDIO_URL) + "\n'@",
      );
      // Each goes inside a single-quoted here-string: a line that starts with '@ would end it.
      expect(
        program.split('\n').filter((line) => line.startsWith("'@")),
        name,
      ).toEqual([]);
    }
    expect(readFileSync(path.join(install, 'jarqa-kopru.ps1'), 'utf8')).toContain(
      "$VERSION = 'windows/3'",
    );
    // In the repository the three are LF, without a BOM (the setup adds it on the person's disk),
    // and git is told to keep them so on every checkout.
    for (const name of ['kur-windows.ps1', 'jarqa-mcp.ps1', 'jarqa-kopru.ps1']) {
      const bytes = readFileSync(path.join(install, name));
      expect(bytes.includes(13), name + ' has a CR').toBe(false);
      expect(bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), name + ' BOM').toBe(
        false,
      );
    }
    const root = path.resolve(import.meta.dirname, '../../..');
    expect(readFileSync(path.join(root, '.gitattributes'), 'utf8')).toMatch(
      /^\*\.ps1 text eol=lf$/m,
    );
    expect(/ps1/.test(readFileSync(path.join(root, '.dockerignore'), 'utf8'))).toBe(false);
  });
});

describe("K-379: a run and its owner's computer", () => {
  it('sends a command through, checks it at the door, and narrows the device list', async () => {
    const w = await world();
    const session = await w.connect(AYSE);
    const ayse = await w.userId(AYSE);
    const bound = w.bridge.hub.bind({
      runId: 'run-1',
      userId: ayse,
      platform: 'android',
      allowedOrigins: () => [],
    });
    expect(bound.computer).toBe('Ayse MacBook');
    const loop = w.bridgeLoop(session, (args) =>
      args[0] === 'devices'
        ? {
            body: JSON.stringify({
              status: 'ok',
              data: { devices: [{ id: DEVICE }, { id: 'baska-cihaz' }] },
            }),
          }
        : args[0] === 'apps'
          ? { exit: 3, stderr: 'uygulama yok', body: '' }
          : { body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]) },
    );
    const devices = await w.bridge.exec(bound.token, ['devices']);
    expect(JSON.parse(devices!.body.toString()).data.devices).toEqual([{ id: DEVICE }]);
    const shot = (await w.bridge.exec(bound.token, [
      'screenshot',
      '--device',
      DEVICE,
      '--format',
      'png',
      '--output',
      '-',
    ]))!;
    expect([...shot!.body]).toEqual([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]);
    const failed = await w.bridge.exec(bound.token, dev('apps', 'launch', 'com.example.app'));
    expect(failed).toMatchObject({ exit: 3, stderr: 'uygulama yok' });
    // Not on the list: never reaches the computer.
    const refused = await w.bridge.exec(bound.token, dev('apps', 'install', '/tmp/a.apk'));
    expect(refused).toMatchObject({ exit: 126 });
    expect(refused!.stderr).toContain('izinli değil');
    const other = await w.bridge.exec(bound.token, ['device', 'info', '--device', 'baska-cihaz']);
    expect(other).toMatchObject({ exit: 126 });
    // A token that is nobody's.
    expect(await w.bridge.exec('dbr_' + 'y'.repeat(43), ['devices'])).toBeNull();
    // The computer is busy while the run holds it; free again afterwards.
    expect((await w.call('GET', BRIDGE, web(AYSE))).json().computers[0].busy).toBe(true);
    expect(() =>
      w.bridge.hub.bind({
        runId: 'run-2',
        userId: ayse,
        platform: 'any',
        allowedOrigins: () => [],
      }),
    ).toThrow(/başka bir test sürüyor/);
    w.bridge.hub.release('run-1');
    expect(await w.bridge.exec(bound.token, ['devices'])).toBeNull();
    await loop.stop();
    expect(loop.seen.map((job) => job.kind)).toEqual(['prepare', 'cli', 'cli', 'cli', 'release']);
    expect(loop.seen[0]!.args).toEqual(['android', '', '']);
    expect(loop.seen.some((job) => job.args.includes('install'))).toBe(false);
  });

  it("never gives a run somebody else's computer", async () => {
    const w = await world();
    const ayseSession = await w.connect(AYSE);
    const bora = await w.userId(BORA);
    // Bora has no computer: his run cannot start, and Ayse's bridge gets no work.
    expect(() =>
      w.bridge.hub.bind({
        runId: 'run-b',
        userId: bora,
        platform: 'any',
        allowedOrigins: () => [],
      }),
    ).toThrow(/Studio'ya bağlı değil/);
    const boraSession = await w.connect(BORA, hello('bbbbbbbb-0001', 'Bora PC'));
    const bound = w.bridge.hub.bind({
      runId: 'run-b',
      userId: bora,
      platform: 'any',
      allowedOrigins: () => [],
    });
    expect(bound.computer).toBe('Bora PC');
    const pending = w.bridge.exec(bound.token, dev('device', 'info'));
    expect((await w.call('GET', BRIDGE + '/next', bearer(ayseSession))).statusCode).toBe(204);
    const got = await w.serve(boraSession, () => ({ body: w.prepared }));
    expect(got.kind).toBe('prepare');
    await w.serve(boraSession, () => ({ body: '{}' }));
    expect((await pending)!.exit).toBe(0);
    // A result posted with another person's session does not count.
    const second = w.bridge.exec(bound.token, dev('device', 'info'));
    const next = await w.call('GET', BRIDGE + '/next', bearer(boraSession));
    const id = next.body.split(' ')[0]!;
    const forged = await w.app.inject({
      method: 'POST',
      url: BRIDGE + '/results/' + id,
      headers: {
        ...bearer(ayseSession),
        'content-type': 'application/octet-stream',
        'x-exit': '0',
      },
      payload: Buffer.from('sahte'),
    });
    expect(forged.statusCode).toBe(404);
    expect((await second)!.exit).toBe(124);
  });

  it('ends the sessions of a key the moment it is removed', async () => {
    const w = await world();
    const session = await w.connect(AYSE);
    const waiting = w.call('GET', BRIDGE + '/next', bearer(session));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((await w.call('DELETE', '/api/me/mcp-key', web(AYSE))).statusCode).toBe(204);
    const told = await waiting;
    expect(told.statusCode).toBe(200);
    const [, kind, reason] = told.body.split(' ');
    expect(kind).toBe('close');
    expect(Buffer.from(reason!.slice(1), 'base64').toString()).toBe('key_revoked');
    expect((await w.call('GET', BRIDGE + '/next', bearer(session))).statusCode).toBe(401);
    expect((await w.call('PUT', BRIDGE + '/state', bearer(session), READY)).statusCode).toBe(401);
    expect((await w.call('GET', BRIDGE, web(AYSE))).json().computers[0].connected).toBe(false);
    const gone = (await w.call('GET', BRIDGE, web(AYSE))).json();
    expect(gone.code).toBe('disconnected');
    // What the computer said before it went away is not shown as if it were still so.
    expect(gone.computers[0]).toMatchObject({ devices: [], android: null, iphonePlugged: false });
  });

  it('lets a person disconnect their own computer, and only their own', async () => {
    const w = await world();
    const session = await w.connect(AYSE);
    expect(
      (await w.call('DELETE', BRIDGE + '/computers/aaaaaaaa-0001', web(BORA))).statusCode,
    ).toBe(404);
    expect(
      (await w.call('DELETE', BRIDGE + '/computers/aaaaaaaa-0001', web(AYSE))).statusCode,
    ).toBe(204);
    const told = await w.call('GET', BRIDGE + '/next', bearer(session));
    expect(told.body.split(' ')[1]).toBe('close');
    expect(Buffer.from(told.body.split(' ')[2]!.slice(1), 'base64').toString()).toBe('stopped');
    expect((await w.call('GET', BRIDGE + '/next', bearer(session))).statusCode).toBe(401);
  });

  it('says what is missing instead of starting: no device, a start that failed', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    const session = await w.connect(AYSE, hello(), {
      android: 'no_device',
      ios: 'needs_mac',
      starting: null,
      devices: [],
    });
    expect(() =>
      w.bridge.hub.bind({
        runId: 'r1',
        userId: ayse,
        platform: 'android',
        allowedOrigins: () => [],
      }),
    ).toThrow(/Android telefon ya da emülatör yok/);
    expect(() =>
      w.bridge.hub.bind({ runId: 'r1', userId: ayse, platform: 'ios', allowedOrigins: () => [] }),
    ).toThrow(/iPhone testi Mac ister/);
    await w.call('PUT', BRIDGE + '/state', bearer(session), { ...READY, android: 'startable' });
    const bound = w.bridge.hub.bind({
      runId: 'r1',
      userId: ayse,
      platform: 'android',
      allowedOrigins: () => [],
    });
    const pending = w.bridge.exec(bound.token, dev('device', 'info'));
    await w.serve(session, () => ({
      body: JSON.stringify({ status: 'start_failed', device: null }),
    }));
    const result = await pending;
    expect(result!.exit).toBe(1);
    expect(result!.stderr).toContain('açılamadı');
    expect(w.bridge.runNote('r1')).toContain('açılamadı');
  });

  it('counts the computer as connected while it prepares a device, however long that takes', async () => {
    let clock = Date.now();
    const w = await world({ now: () => clock });
    const ayse = await w.userId(AYSE);
    const session = await w.connect(AYSE);
    const connected = async () =>
      (await w.call('GET', BRIDGE, web(AYSE))).json().computers[0].connected as boolean;
    w.bridge.hub.bind({
      runId: 'r-uzun',
      userId: ayse,
      platform: 'android',
      allowedOrigins: () => [],
    });
    const prepared = w.bridge.hub.prepare('r-uzun');
    // The bridge took the job and asks nothing while the emulator starts.
    const got = await w.serve(session, () => null);
    expect(got.kind).toBe('prepare');
    clock += 120_000;
    expect(await connected()).toBe(true);
    // The job's own time limit ends it (700 ms here); then silence means gone, as before.
    await prepared;
    expect(await connected()).toBe(false);
    // An old bridge is told to update.
    const old = await w.call('POST', BRIDGE + '/sessions', bearer(await w.key(BORA)), {
      ...hello('bbbbbbbb-0002', 'Bora MacBook'),
      bridge: 'mac/1',
    });
    expect(old.statusCode).toBe(426);
  });

  it('tells the bridge which kind of device was asked for, and says what is missing', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    const session = await w.connect(AYSE);
    const cases = [
      ['virtual', 'no_emulator', /Android emülatörü yok/],
      ['real', 'no_phone', /Takılı ve izinli Android telefon yok/],
      ['', 'device_gone', /Seçtiğin cihaz şu an bağlı değil/],
    ] as const;
    for (const [kind, status, sentence] of cases) {
      const runId = 'r-' + status;
      const bound = w.bridge.hub.bind({
        runId,
        userId: ayse,
        platform: 'android',
        kind,
        allowedOrigins: () => [],
      });
      const pending = w.bridge.exec(bound.token, dev('device', 'info'));
      const job = await w.serve(session, () => ({
        body: JSON.stringify({ status, device: null, failed: null }),
      }));
      // Platform, kind, device id: an emulator request never reaches for the plugged phone.
      expect(job).toMatchObject({ kind: 'prepare', args: ['android', kind, ''] });
      const result = await pending;
      expect(result!.exit).toBe(1);
      expect(result!.stderr).toMatch(sentence);
      expect(w.bridge.runNote(runId)).toMatch(sentence);
      w.bridge.hub.release(runId);
      await w.serve(session, () => ({}));
    }
    // The name of the device that would not start comes from the bridge.
    const bound = w.bridge.hub.bind({
      runId: 'r-ad',
      userId: ayse,
      platform: 'android',
      allowedOrigins: () => [],
    });
    const pending = w.bridge.exec(bound.token, dev('device', 'info'));
    await w.serve(session, () => ({
      body: JSON.stringify({ status: 'start_failed', device: null, failed: 'Pixel 9 API 36' }),
    }));
    expect((await pending)!.stderr).toContain('Pixel 9 API 36 açılamadı');
  });

  it('keeps the live frame on its own lane', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    const session = await w.connect(AYSE);
    w.bridge.hub.bind({ runId: 'r1', userId: ayse, platform: 'any', allowedOrigins: () => [] });
    const prepared = w.bridge.hub.prepare('r1');
    await w.serve(session, () => ({ body: w.prepared }));
    await prepared;
    const frame = w.bridge.hub.frame('r1');
    // Nothing for the frame on the action lane.
    expect((await w.call('GET', BRIDGE + '/next?lane=action', bearer(session))).statusCode).toBe(
      204,
    );
    const got = await w.serve(
      session,
      () => ({ body: Buffer.from([0xff, 0xd8, 0xff, 1]) }),
      'frame',
    );
    expect(got.args.slice(0, 3)).toEqual(['screenshot', '--device', DEVICE]);
    const shot = (await frame)!;
    expect([...shot.body]).toEqual([0xff, 0xd8, 0xff, 1]);
    expect(shot.platform).toBe('android');
  });
});

describe('K-379: a mobile run (skill mode)', () => {
  it("does not start without the owner's computer, and says why", async () => {
    const w = await world();
    const { sent, seen } = await w.ask(
      AYSE,
      'mobile-test-expert',
      'Android uygulamasında ilan ara',
    );
    expect(sent.statusCode, sent.body).toBe(409);
    expect(sent.json().error.message).toBe(
      'Bilgisayarın Studio\'ya bağlı değil. "MCP anahtarım" ekranındaki komutu Terminal\'e yapıştır, sonra testi yeniden iste.',
    );
    expect(sent.json().error.details).toEqual([
      { path: 'deviceBridge', message: 'not_connected' },
      { path: 'deviceBridge.platform', message: 'android' },
      { path: 'deviceBridge.kind', message: 'any' },
    ]);
    expect(seen).toBeNull();
    // The same sentence on the person's own screen.
    expect((await w.call('GET', BRIDGE, web(AYSE))).json().message).toBe(sent.json().error.message);
    // A computer that is connected but has no device: its own sentence, still no run.
    await w.connect(AYSE, hello(), {
      android: 'no_device',
      ios: 'needs_mac',
      starting: null,
      devices: [],
    });
    const none = await w.ask(AYSE, 'mobile-test-expert', 'Android uygulamasında ilan ara');
    expect(none.sent.statusCode).toBe(409);
    expect(none.sent.json().error.details[0].message).toBe('no_android');
    expect(none.seen).toBeNull();
    // K-394: the sentence names the person's computer, on the refusal and on their own screen.
    const SENTENCE =
      " Android telefon ya da emülatör yok. USB hata ayıklaması açık bir telefon tak ya da Android Studio'yu kurup bir sanal cihaz oluştur.";
    expect(none.sent.json().error.message).toBe('Ayse MacBook üzerinde' + SENTENCE);
    expect((await w.call('GET', BRIDGE + '?platform=android', web(AYSE))).json().message).toBe(
      'Ayse MacBook üzerinde' + SENTENCE,
    );
    expect((await w.call('GET', BRIDGE + '?platform=ios', web(AYSE))).json().message).toBe(
      "iPhone testi Mac ister. İstersen aynı testi Android'de koşabilirim.",
    );
    // A second connected computer, no device there either: all of them, no name. (One key
    // for both: a new key ends the sessions the old one opened.)
    const shared = await w.key(AYSE);
    for (const body of [hello(), hello('aaaaaaaa-0002', 'Ayse iMac')]) {
      const opened = await w.call('POST', BRIDGE + '/sessions', bearer(shared), body);
      expect(opened.statusCode, opened.body).toBe(201);
      const state = { android: 'no_device', ios: 'no_xcode', starting: null, devices: [] };
      expect(
        (await w.call('PUT', BRIDGE + '/state', bearer(opened.json().session as string), state))
          .statusCode,
      ).toBe(204);
    }
    const both = await w.ask(AYSE, 'mobile-test-expert', 'Android uygulamasında ilan ara');
    expect(both.sent.json().error.message).toBe('Bağlı bilgisayarlarında' + SENTENCE);
    expect((await w.call('GET', BRIDGE + '?platform=ios', web(AYSE))).json().message).toBe(
      "Bağlı bilgisayarlarında iPhone simülatörü yok. App Store'dan Xcode'u kur ve bir kez aç. Büyük indirme: toplam yaklaşık 12 GB.",
    );
    // Asked about one of them by hand: that one's name.
    expect(
      (await w.call('GET', BRIDGE + '?platform=ios&computerId=aaaaaaaa-0002', web(AYSE))).json()
        .message,
    ).toMatch(/^Ayse iMac üzerinde iPhone simülatörü yok\./);
  });

  it('does not start with guards on: one sentence, on the web too', async () => {
    const w = await world({ guards: 'on' });
    await w.connect(AYSE);
    const { sent, seen } = await w.ask(
      AYSE,
      'mobile-test-expert',
      'Android uygulamasında ilan ara',
    );
    expect(sent.statusCode, sent.body).toBe(409);
    expect(sent.json().error.message).toBe(
      "Bu Studio'da mobil test kapalı, çünkü ajan korumaları açık. Studio yöneticisine sor.",
    );
    expect(sent.json().error.details).toEqual([{ path: 'deviceBridge', message: 'guards_on' }]);
    expect(seen).toBeNull();
    const view = (await w.call('GET', BRIDGE, web(AYSE))).json();
    expect(view).toMatchObject({ code: 'guards_on', message: sent.json().error.message });
    // Everything else runs as before.
    expect((await w.ask(AYSE, 'ui-test-expert', 'Mağazayı denetle')).sent.statusCode).toBe(202);
  });

  it("gets the mobile tool wired to the owner's computer, and nothing else", async () => {
    const w = await world();
    const session = await w.connect(AYSE);
    const loop = w.bridgeLoop(session, () => ({ body: '{}' }));
    let launched: Record<string, unknown> = {};
    const { sent, seen } = await w.ask(
      AYSE,
      'mobile-test-expert',
      'Android uygulamasında ilan ara',
      async (input) => {
        launched = await input.profile!.externalMcp!.launch();
        expect((await w.call('GET', BRIDGE, web(AYSE))).json().computers[0].busy).toBe(true);
      },
    );
    expect(sent.statusCode, sent.body).toBe(202);
    const profile = seen!.profile!;
    expect(profile.skillMode).toBeDefined();
    expect(profile.externalMcp!.vaultInput?.('mobile', 'mobile_type_keys')).toBe(true);
    expect(profile.externalMcp!.vaultInput?.('mobile', 'mobile_open_url')).toBe(false);
    expect(profile.externalMcp!.names).toEqual(['mobile']);
    expect(profile.externalMcp!.allows('mobile', 'mobile_take_screenshot')).toBe(true);
    expect(profile.externalMcp!.allows('mobile', 'mobile_install_app')).toBe(false);
    expect(profile.externalMcp!.allows('baska', 'mobile_take_screenshot')).toBe(false);
    expect(profile.systemPrompt).toContain('cihaz köprüsü');
    expect(profile.systemPrompt).toContain('Ayse MacBook');
    const server = launched.mobile as { command: string; env: Record<string, string> };
    const token = server.env.STUDIO_BRIDGE_RUN_TOKEN ?? '';
    expect(server.command).toBe('mcp-server-mobile');
    expect(server.env.MOBILECLI_PATH).toBe(PROXY_PATH);
    expect(server.env.MOBILEMCP_DISABLE_TELEMETRY).toBe('1');
    expect(token.startsWith('dbr_')).toBe(true);
    expect(profile.systemPrompt).not.toContain(token);
    expect(profile.externalMcp!.mask('x ' + token)).not.toContain('dbr_');
    // The run is over: the device is released and the token is nobody's.
    await loop.stop();
    expect(loop.seen.map((job) => job.kind)).toEqual(['prepare', 'release']);
    expect((await w.call('GET', BRIDGE, web(AYSE))).json().computers[0].busy).toBe(false);
    expect(await w.bridge.exec(token, ['devices'])).toBeNull();
  });

  it('moves to the other platform with device.use, and goes back when there is no device', async () => {
    const w = await world();
    const session = await w.connect(AYSE);
    const IPHONE = {
      id: 'A1B2C3D4-0000-4000-8000-000000000001',
      platform: 'ios',
      kind: 'simulator',
      name: 'iPhone 17',
      osVersion: '26.1',
      online: true,
    };
    let iosThere = true;
    const loop = w.bridgeLoop(
      session,
      () => ({
        body: JSON.stringify({
          status: 'ok',
          data: { devices: [{ id: DEVICE }, { id: IPHONE.id }] },
        }),
      }),
      (args) =>
        args[0] === 'ios'
          ? iosThere
            ? JSON.stringify({ status: 'ready', device: IPHONE, android: 'ready', ios: 'ready' })
            : JSON.stringify({
                status: 'no_simulator',
                device: null,
                android: 'ready',
                ios: 'no_simulator',
              })
          : w.prepared,
    );
    const said: { text: string; isError?: boolean }[] = [];
    const shown: string[] = [];
    const { sent, seen } = await w.ask(
      AYSE,
      'mobile-test-expert',
      'Hem Androidde hem iPhoneda ilan ara',
      async (input) => {
        const launched = await input.profile!.externalMcp!.launch();
        const token = (launched.mobile as { env: Record<string, string> }).env
          .STUDIO_BRIDGE_RUN_TOKEN!;
        const tool = input.profile!.tools.find((spec) => spec.id === 'device.use')!;
        const use = (platform: string) =>
          tool.run({ platform }) as Promise<{
            text: string;
            isError?: boolean;
          }>;
        const devices = async () =>
          (
            JSON.parse((await w.bridge.exec(token, ['devices']))!.body.toString()) as {
              data: { devices: { id: string }[] };
            }
          ).data.devices.map((device) => device.id);
        shown.push((await devices()).join());
        said.push(await use('ios'));
        shown.push((await devices()).join());
        said.push(await use('android'));
        shown.push((await devices()).join());
        // No simulator now: the sentence comes back and the run keeps the Android device.
        iosThere = false;
        said.push(await use('ios'));
        shown.push((await devices()).join());
      },
    );
    expect(sent.statusCode, sent.body).toBe(202);
    // Two platforms named: the run starts on Android.
    expect(shown).toEqual([DEVICE, IPHONE.id, DEVICE, DEVICE]);
    expect(said[0]).toMatchObject({
      text: expect.stringContaining('iPhone 17 (iOS 26.1, simülatör)'),
    });
    expect(said[0]!.isError).toBeUndefined();
    expect(said[1]!.text).toContain('Pixel 8 (Android 15, emülatör)');
    expect(said[2]!.isError).toBe(true);
    expect(said[2]!.text).toContain('iOS cihazına geçilemedi');
    expect(said[2]!.text).toContain('önceki cihazla sürüyor');
    expect(seen!.profile!.systemPrompt).toContain('device.use');
    expect(seen!.profile!.systemPrompt).not.toContain("Studio'da seç");
    await loop.stop();
    expect(loop.seen.filter((job) => job.kind === 'prepare').map((job) => job.args)).toEqual([
      ['android', '', ''],
      ['ios', '', ''],
      ['android', '', ''],
      ['ios', '', ''],
      // Back to the device the run had, by its id.
      ['android', '', DEVICE],
    ]);
  });

  it('does not offer device.use to a run that is not a mobile one', async () => {
    const w = await world();
    await w.connect(AYSE);
    const other = await w.ask(AYSE, 'ui-test-expert', 'Mağazayı denetle');
    expect(other.seen!.profile!.tools.some((spec) => spec.id === 'device.use')).toBe(false);
  });

  it('leaves every other run as it was', async () => {
    const w = await world();
    await w.connect(AYSE);
    const other = await w.ask(AYSE, 'ui-test-expert', 'Mağazayı denetle');
    expect(other.sent.statusCode).toBe(202);
    expect(other.seen!.profile!.externalMcp).toBeUndefined();
    // Bora's mobile run never gets Ayse's computer.
    const bora = await w.ask(BORA, 'mobile-test-expert', 'Android uygulamasında ilan ara');
    expect(bora.seen).toBeNull();
  });
});

describe('K-379: the live frame of a bridged run', () => {
  const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const frames = (remote: SkillFramesOptions['remote'], local: string[]) =>
    new SkillFrames({
      dir: path.join(tempDir(), 'frames'),
      adb: null,
      remote,
      capture: async (device) => {
        local.push(device);
        return PNG;
      },
      shrink: async (png) => ({ contentType: 'image/png', body: png }),
    });

  it("comes from the owner's computer, never from a device beside the server", async () => {
    const local: string[] = [];
    const asked: string[] = [];
    const store = frames((id) => {
      if (id !== 'run-kopru') return undefined;
      asked.push(id);
      // The run is on its way to the iPhone; its last tool call named the Android device.
      return Promise.resolve({ body: Buffer.concat([PNG, Buffer.from([7])]), platform: 'ios' });
    }, local);
    for (const agentRunId of ['run-kopru', 'run-yerel'])
      store.note({
        agentRunId,
        rootRunId: agentRunId,
        tool: 'mobile:mobile_take_screenshot',
        device: DEVICE,
      });
    const far = await store.frame({ testRunId: 't1', agentRunIds: ['run-kopru'], live: true });
    expect(far!.body.at(-1)).toBe(7);
    expect(far!.platform).toBe('ios');
    expect(asked).toEqual(['run-kopru']);
    expect(local).toEqual([]);
    // A run without a bridge is read here, as before.
    const near = await store.frame({ testRunId: 't2', agentRunIds: ['run-yerel'], live: true });
    expect(near!.body.equals(PNG)).toBe(true);
    expect(near!.platform).toBe('android');
    expect(local).toEqual([DEVICE]);
  });

  it('shows nothing when the computer does not answer (no fallback to a local device)', async () => {
    const local: string[] = [];
    const store = frames(() => Promise.resolve(null), local);
    store.note({
      agentRunId: 'run-kopru',
      rootRunId: 'run-kopru',
      tool: 'mobile:mobile_click_on_screen_at_coordinates',
      device: DEVICE,
    });
    expect(
      await store.frame({ testRunId: 't1', agentRunIds: ['run-kopru'], live: true }),
    ).toBeNull();
    expect(local).toEqual([]);
  });
});

describe('K-379: the proxy in the image', () => {
  const proxy = (env: Record<string, string>, args: string[]) =>
    new Promise<{ code: number; stdout: Buffer; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        [PROXY_PATH, ...args],
        { env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'buffer' },
        (error, stdout, stderr) =>
          resolve({
            code: error ? Number((error as { code?: unknown }).code ?? 1) : 0,
            stdout,
            stderr: stderr.toString(),
          }),
      );
    });

  it("carries a call to the owner's computer and back, byte for byte, with its exit code", async () => {
    const w = await world();
    const port = await listen(w.app);
    const url = 'http://127.0.0.1:' + String(port) + BRIDGE + '/exec';
    const ayse = await w.userId(AYSE);
    const session = await w.connect(AYSE);
    const bound = w.bridge.hub.bind({
      runId: 'run-1',
      userId: ayse,
      platform: 'any',
      allowedOrigins: () => [],
    });
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 255, 254]);
    const loop = w.bridgeLoop(session, (args) =>
      args[0] === 'screenshot'
        ? { body: bytes }
        : args[0] === 'apps'
          ? { exit: 7, stderr: 'paket yok' }
          : { body: '{"status":"ok"}' },
    );
    const env = { STUDIO_BRIDGE_EXEC_URL: url, STUDIO_BRIDGE_RUN_TOKEN: bound.token };
    const shot = await proxy(env, [
      'screenshot',
      '--device',
      DEVICE,
      '--format',
      'png',
      '--output',
      '-',
    ]);
    expect(shot.code).toBe(0);
    expect(shot.stdout.equals(bytes)).toBe(true);
    const failed = await proxy(env, dev('apps', 'launch', 'com.example.app'));
    expect(failed).toMatchObject({ code: 7, stderr: 'paket yok' });
    const refused = await proxy(env, dev('fs', 'pull', '/sdcard/x'));
    expect(refused.code).toBe(126);
    expect(refused.stderr).toContain('izinli değil');
    // Without the run's token, or with a made-up one, nothing happens.
    expect((await proxy({ STUDIO_BRIDGE_EXEC_URL: url }, ['devices'])).code).toBe(125);
    expect(
      (await proxy({ ...env, STUDIO_BRIDGE_RUN_TOKEN: 'dbr_uydurma' }, ['devices'])).code,
    ).toBe(125);
    // It only ever talks to this machine.
    expect(
      (
        await proxy(
          { ...env, STUDIO_BRIDGE_EXEC_URL: 'http://example.test/api/device-bridge/exec' },
          ['devices'],
        )
      ).code,
    ).toBe(125);
    await loop.stop();
    expect(loop.seen.some((job) => job.args[0] === 'fs')).toBe(false);
  });

  it('is not reachable from outside the machine', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    await w.connect(AYSE);
    const bound = w.bridge.hub.bind({
      runId: 'run-1',
      userId: ayse,
      platform: 'any',
      allowedOrigins: () => [],
    });
    const outside = await w.call('POST', BRIDGE + '/exec', bearer(bound.token), {
      args: ['devices'],
    });
    expect(outside.statusCode).toBe(401);
    const forwarded = await w.call(
      'POST',
      BRIDGE + '/exec',
      { ...bearer(bound.token), 'x-forwarded-for': '10.1.1.1' },
      { args: ['devices'] },
      '127.0.0.1',
    );
    expect(forwarded.statusCode).toBe(401);
    const nobody = await w.call(
      'POST',
      BRIDGE + '/exec',
      bearer('dbr_uydurma'),
      { args: ['devices'] },
      '127.0.0.1',
    );
    expect(nobody.statusCode).toBe(401);
  });

  it("masks the run's vault values in what the device shows back", async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    const session = await w.connect(AYSE);
    // A value with a quote and a backslash: escaped inside JSON, so not found in the raw text.
    const secret = 'Gizli"9f3a\\x';
    const mask = (text: string) => text.split(secret).join('{{vault:uye.parola}}');
    const bound = w.bridge.hub.bind({
      runId: 'run-kasa',
      userId: ayse,
      platform: 'any',
      allowedOrigins: () => [],
      mask,
    });
    const screen = JSON.stringify({
      status: 'ok',
      data: { elements: [{ type: 'EditText', text: secret, label: 'Not', ref: '@e4' }] },
    });
    expect(screen).not.toContain(secret);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, ...Buffer.from(secret)]);
    const loop = w.bridgeLoop(session, (args) =>
      args[0] === 'screenshot'
        ? { body: png }
        : args[0] === 'device' && args[1] === 'logs'
          ? { body: 'I/App: yazilan ' + secret + '\n', stderr: 'uyari ' + secret }
          : { body: screen },
    );
    const dumped = (await w.bridge.exec(bound.token, dev('dump', 'ui')))!;
    expect(dumped.exit).toBe(0);
    expect(JSON.parse(dumped.body.toString('utf8')).data.elements[0]).toEqual({
      type: 'EditText',
      text: '{{vault:uye.parola}}',
      label: 'Not',
      ref: '@e4',
    });
    const logs = (await w.bridge.exec(bound.token, [
      'device',
      'logs',
      '--limit',
      '50',
      '--device',
      DEVICE,
    ]))!;
    expect(logs.body.toString('utf8')).toBe('I/App: yazilan {{vault:uye.parola}}\n');
    expect(logs.stderr).toBe('uyari {{vault:uye.parola}}');
    const crashes = (await w.bridge.exec(bound.token, dev('device', 'crashes', 'list')))!;
    expect(crashes.body.toString('utf8')).not.toContain('9f3a');
    // A picture is bytes, not text: it goes through as it came.
    const shot = (await w.bridge.exec(bound.token, [
      'screenshot',
      '--device',
      DEVICE,
      '--format',
      'png',
      '--output',
      '-',
    ]))!;
    expect(shot.body.equals(png)).toBe(true);
    await loop.stop();
    // Keys are masked too; what is not JSON is masked as text.
    expect(maskOutput(Buffer.from(JSON.stringify({ [secret]: 1 })), mask).toString()).toBe(
      '{"{{vault:uye.parola}}":1}',
    );
    expect(maskOutput(Buffer.from('duz ' + secret), mask).toString()).toBe(
      'duz {{vault:uye.parola}}',
    );
  });

  it('keeps typed text, the key and the tokens out of the log', async () => {
    const { logger, lines } = await captureLogger('debug');
    const w = await world({ logger });
    const ayse = await w.userId(AYSE);
    const session = await w.connect(AYSE);
    const bound = w.bridge.hub.bind({
      runId: 'run-1',
      userId: ayse,
      platform: 'any',
      allowedOrigins: () => [],
    });
    const loop = w.bridgeLoop(session, () => ({ body: '{}' }));
    await w.bridge.exec(bound.token, [
      'io',
      'text',
      '--device',
      DEVICE,
      '--',
      'cok-gizli-parola-9f3a',
    ]);
    await w.bridge.exec(bound.token, dev('fs', 'pull', '/sdcard/cok-gizli-yol'));
    const port = await listen(w.app);
    const viaHttp = await fetch('http://127.0.0.1:' + String(port) + BRIDGE + '/exec', {
      method: 'POST',
      headers: { ...bearer(bound.token), 'content-type': 'application/json' },
      body: JSON.stringify({
        args: ['io', 'fill', '--device', DEVICE, '--', 'cok-gizli-parola-9f3a'],
      }),
    });
    expect(viaHttp.status).toBe(200);
    await loop.stop();
    const log = JSON.stringify(lines);
    expect(lines.some((line) => 'deviceBridge' in line)).toBe(true);
    for (const secret of ['cok-gizli-parola-9f3a', 'cok-gizli-yol', bound.token, session, 'jsk_'])
      expect(log.includes(secret), secret.slice(0, 4)).toBe(false);
    expect(loop.seen.find((job) => job.args[0] === 'io')!.args.at(-1)).toBe(
      'cok-gizli-parola-9f3a',
    );
  });
});

/**
 * The pinned mobile MCP server itself, started the way a bridged run starts it (the proxy in
 * place of `mobilecli`), against a fake bridge. Runs only where the package is at hand:
 * `STUDIO_TEST_MOBILE_MCP=<directory of @mobilenext/mobile-mcp>` (it is in the image, not in
 * this repository). What it proves: every tool a bridged run is offered exists in that version,
 * and none of the calls it makes for them is refused by the allow-list.
 */
describe.skipIf(!process.env.STUDIO_TEST_MOBILE_MCP)('K-379: the real mobile MCP server', () => {
  const dir = process.env.STUDIO_TEST_MOBILE_MCP ?? '';
  const fake = (args: string[]): { exit?: number; body?: string | Buffer } => {
    const ok = (data: unknown) => ({ body: JSON.stringify({ status: 'ok', data }) });
    const device = {
      id: DEVICE,
      name: 'Pixel 8',
      platform: 'android',
      type: 'emulator',
      version: '15',
      state: 'online',
    };
    const [a, b] = args;
    if (a === '--version') return { body: 'mobilecli version 1.0.32\n' };
    if (a === 'devices') return ok({ devices: [device] });
    if (a === 'screenshot')
      return {
        body: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
          'base64',
        ),
      };
    if (a === 'device' && b === 'info')
      return ok({ device: { ...device, screenSize: { width: 1080, height: 2400, scale: 1 } } });
    if (a === 'device' && b === 'orientation') return ok({ orientation: 'portrait' });
    if (a === 'device' && b === 'logs') return ok({ lines: [] });
    if (a === 'device' && b === 'crashes') return ok(args[2] === 'list' ? [] : { content: '' });
    if (a === 'apps' && b === 'list')
      return ok([{ packageName: 'com.example.app', appName: 'Ornek' }]);
    if (a === 'apps' && b === 'foreground') return ok({ packageName: 'com.example.app' });
    if (a === 'dump') return ok({ elements: [] });
    if (a === 'agent') return ok({ installed: true, running: true });
    return ok({});
  };
  const fill = (name: string, schema: { type?: string; enum?: unknown[] }): unknown => {
    if (name === 'device') return DEVICE;
    if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
    if (/scale/i.test(name)) return 0.5;
    if (/latitude/i.test(name)) return 41;
    if (/longitude/i.test(name)) return 29;
    if (schema.type === 'number' || schema.type === 'integer') return 100;
    if (schema.type === 'boolean') return false;
    if (schema.type === 'array') return [];
    if (/package|bundle|app/i.test(name)) return 'com.example.app';
    if (/url/i.test(name)) return 'https://test.example.test/ilan/1';
    if (/direction/i.test(name)) return 'up';
    if (/button/i.test(name)) return 'HOME';
    if (/orientation/i.test(name)) return 'portrait';
    return 'deneme';
  };

  it('offers every tool of the bridge list, and none of their calls is refused', async () => {
    const refused: string[] = [];
    const w = await world({
      onEvent: (event) => {
        if (event.type === 'refused') refused.push(String(event.detail));
      },
    });
    const port = await listen(w.app);
    const ayse = await w.userId(AYSE);
    const session = await w.connect(AYSE);
    const bound = w.bridge.hub.bind({
      runId: 'run-gercek',
      userId: ayse,
      platform: 'android',
      allowedOrigins: () => ['https://test.example.test'],
    });
    const loop = w.bridgeLoop(session, fake);
    const child = spawn(process.execPath, [path.join(dir, 'lib/index.js')], {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: tempDir(),
        MOBILECLI_PATH: PROXY_PATH,
        STUDIO_BRIDGE_EXEC_URL: 'http://127.0.0.1:' + String(port) + BRIDGE + '/exec',
        STUDIO_BRIDGE_RUN_TOKEN: bound.token,
        MOBILEMCP_DISABLE_TELEMETRY: '1',
        DO_NOT_TRACK: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const waiting = new Map<number, (message: Record<string, unknown>) => void>();
    let buffer = '';
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const at = buffer.indexOf('\n');
        if (at < 0) break;
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (line === '') continue;
        const message = JSON.parse(line) as Record<string, unknown>;
        if (typeof message.id === 'number') waiting.get(message.id)?.(message);
      }
    });
    let nextId = 0;
    const rpc = (method: string, params: object) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const id = (nextId += 1);
        const timer = setTimeout(() => reject(new Error('no answer: ' + method)), 20_000);
        waiting.set(id, (message) => {
          clearTimeout(timer);
          resolve(message);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    try {
      await rpc('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'k379', version: '1' },
      });
      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n',
      );
      const listed = (await rpc('tools/list', {})).result as {
        tools: {
          name: string;
          inputSchema: { properties?: Record<string, object>; required?: string[] };
        }[];
      };
      const names = listed.tools.map((tool) => tool.name);
      for (const tool of BRIDGE_MOBILE_TOOLS) expect(names, tool).toContain(tool);
      // Düzeltme 8: every other tool of the pinned server is on the hidden list (not shown to
      // the model), so a new version cannot bring a tool that is neither offered nor hidden.
      for (const name of names)
        expect(
          BRIDGE_MOBILE_TOOLS.includes(name) || BRIDGE_HIDDEN_MOBILE_TOOLS.includes(name),
          name,
        ).toBe(true);
      // Telemetry off also hides the tool that opens the remote ones.
      expect(names).not.toContain('get_more_tools');
      const failures: string[] = [];
      const answers: string[] = [];
      for (const tool of listed.tools.filter((entry) => BRIDGE_MOBILE_TOOLS.includes(entry.name))) {
        const properties = tool.inputSchema.properties ?? {};
        // Required inputs, and every optional number or choice (coordinates, posture, place);
        // element references are left out so the tools take the coordinates.
        const required = new Set(tool.inputSchema.required ?? []);
        const input = Object.fromEntries(
          Object.entries(properties)
            .filter(
              ([name, schema]) =>
                !/ref$/i.test(name) &&
                name !== 'angle' &&
                (required.has(name) ||
                  ['number', 'integer'].includes((schema as { type?: string }).type ?? '') ||
                  Array.isArray((schema as { enum?: unknown[] }).enum)),
            )
            .map(([name, schema]) => [name, fill(name, schema)]),
        );
        const before = refused.length;
        const answer = await rpc('tools/call', { name: tool.name, arguments: input });
        if ((answer.result as { isError?: boolean } | undefined)?.isError === true)
          answers.push(tool.name + ': ' + JSON.stringify(answer.result).slice(0, 200));
        if (refused.length > before)
          failures.push(
            tool.name +
              ': ' +
              refused.slice(before).join(',') +
              ' ' +
              JSON.stringify(answer).slice(0, 300),
          );
      }
      // The same tools by element reference, the way a model calls them after listing the screen
      // (`@e5`): the reference reaches the door as the tool writes it.
      const byRef: string[] = [];
      for (const tool of listed.tools.filter((entry) => BRIDGE_MOBILE_TOOLS.includes(entry.name))) {
        const refs = Object.keys(tool.inputSchema.properties ?? {}).filter((name) =>
          /ref$/i.test(name),
        );
        if (refs.length === 0) continue;
        byRef.push(tool.name);
        const before = refused.length;
        const answer = await rpc('tools/call', {
          name: tool.name,
          arguments: {
            device: DEVICE,
            ...Object.fromEntries(refs.map((name, index) => [name, '@e' + String(index + 3)])),
          },
        });
        if ((answer.result as { isError?: boolean } | undefined)?.isError === true)
          answers.push(tool.name + ' (ref): ' + JSON.stringify(answer.result).slice(0, 200));
        if (refused.length > before)
          failures.push(tool.name + ' (ref): ' + refused.slice(before).join(','));
      }
      expect(byRef.length).toBeGreaterThanOrEqual(4);
      expect(failures).toEqual([]);
      // Every tool of the list did its work against the fake device.
      expect(answers).toEqual([]);
      const sentRefs = loop.seen
        .filter((job) => job.kind === 'cli' && job.args[0] === 'io')
        .flatMap((job) => job.args.filter((arg) => arg.startsWith('@e')));
      expect(sentRefs).toContain('@e3');
      expect(sentRefs.some((arg) => arg.includes(','))).toBe(true);
      const ops = new Set(
        loop.seen.filter((job) => job.kind === 'cli').map((job) => job.args.slice(0, 2).join(' ')),
      );
      for (const op of [
        'devices',
        'io tap',
        'io doubletap',
        'io longpress',
        'io drag',
        'io swipe',
        'io text',
        'io fill',
        'io button',
        'dump ui',
        'apps launch',
        'apps terminate',
        'screenshot',
        'url',
        'device fold',
        'device location',
        'device logs',
        'device crashes',
      ])
        expect(
          [...ops].some((seen) => seen.startsWith(op)),
          op,
        ).toBe(true);
    } finally {
      child.kill();
      await loop.stop();
    }
  }, 120_000);
});

describe('K-379: the mobile tool reports nothing to its maker', () => {
  it('telemetry is off for a connection named mobile, and only for it', () => {
    const connection = (name: string, env: Record<string, string> = {}) =>
      SaveMcpConnectionRequest.parse({
        name,
        title: 'Mobil',
        transport: 'stdio',
        command: 'mcp-server-mobile',
        env,
      });
    const quiet = serverConfig(connection('mobile'), new Map()) as { env: Record<string, string> };
    expect(quiet.env).toMatchObject({ MOBILEMCP_DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1' });
    const other = serverConfig(connection('fixture'), new Map()) as { env: Record<string, string> };
    expect(other.env.DO_NOT_TRACK).toBeUndefined();
    // The connection's own value still wins.
    const own = serverConfig(connection('mobile', { DO_NOT_TRACK: '0' }), new Map()) as {
      env: Record<string, string>;
    };
    expect(own.env.DO_NOT_TRACK).toBe('0');
    const dockerfile = readFileSync(
      path.resolve(import.meta.dirname, '../../../Dockerfile'),
      'utf8',
    );
    expect(dockerfile).toContain('MOBILEMCP_DISABLE_TELEMETRY=1');
  });
});

describe('K-379: keys', () => {
  it('verifies a key against the file as it is now', () => {
    const file = path.join(tempDir(), 'keys.json');
    const keys = new McpKeys({ file });
    expect(keys.verify('jsk_yok')).toBeNull();
    const issued = keys.issue(AYSE);
    const found = keys.verify(issued.key);
    expect(found?.identity).toBe(AYSE);
    expect(keys.holds(found!.sha256)).toBe(true);
    keys.revoke(AYSE);
    expect(keys.verify(issued.key)).toBeNull();
    expect(keys.holds(found!.sha256)).toBe(false);
    expect(keys.verify('baska_onek')).toBeNull();
  });
});

describe('K-379: the screen list is a measurement the server judges', () => {
  const TOOL = 'mobile:mobile_list_elements_on_screen';
  const LIST = [
    'Found these elements on screen:',
    '@e1 Button "Ara" (540,180)',
    '@e2 StaticText "128 ilan bulundu" (540,320)',
  ].join('\n');
  const listed = (output: string, status: 'succeeded' | 'failed' = 'succeeded') => ({
    tool: TOOL,
    kind: 'browser' as const,
    title: 'mobile_list_elements_on_screen',
    status,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    output,
  });

  it('judges contains / notContains, and nothing else', () => {
    expect(measureSourceOf(TOOL)).toBe('screen');
    expect(measureSourceOf('mobile:mobile_take_screenshot')).toBeNull();
    const seen = { succeeded: true, output: LIST };
    expect(judgeMeasurement('screen', seen, { contains: '128 ilan bulundu' })).toMatchObject({
      type: 'mcp.screen.contains',
      status: 'passed',
    });
    expect(judgeMeasurement('screen', seen, { contains: 'Sonuç yok' }).status).toBe('failed');
    expect(judgeMeasurement('screen', seen, { notContains: 'Hata' }).status).toBe('passed');
    expect(judgeMeasurement('screen', seen, { notContains: 'Ara' }).status).toBe('failed');
    expect(judgeMeasurement('screen', seen, { equals: true }).status).toBe('error');
    expect(
      judgeMeasurement('screen', { succeeded: true, output: ' ' }, { contains: 'x' }),
    ).toMatchObject({
      status: 'error',
    });
    expect(
      judgeMeasurement('screen', { succeeded: false, output: LIST }, { contains: 'Ara' }).status,
    ).toBe('error');
    // A list cut when it was recorded still shows what it holds, but proves no absence.
    const cut = { succeeded: true, output: 'a'.repeat(19_999) + String.fromCharCode(8230) };
    expect(judgeMeasurement('screen', cut, { contains: 'aaa' }).status).toBe('passed');
    expect(judgeMeasurement('screen', cut, { notContains: 'Hata' }).status).toBe('error');
    expect(judgeMeasurement('screen', cut, { notContains: 'aaa' }).status).toBe('failed');
  });

  it('a mobile case with a screen check is passed by the engine, sound for the report', async () => {
    const r = await rig({ config: { guards: 'off' } });
    const runId = await r.startRun();
    await r.tools.beginCase(runId, CASE, r.caller());
    const recorded = await r.tools.recordAgentStep!(runId, listed(LIST), 'mobile-test-expert');
    const { assertion, measured } = await r.tools.checkMeasured!(
      runId,
      {
        description: 'Arama sonucu listelenir',
        source: 'screen',
        expect: { contains: '128 ilan' },
      },
      r.caller(),
    );
    expect(measured.tool).toBe('screen');
    expect(assertion).toMatchObject({
      type: 'mcp.screen.contains',
      status: 'passed',
      source: 'deterministic',
      stepId: recorded!.id,
    });
    const ended = await r.tools.endCase(runId, {}, r.caller());
    expect(ended.testCase).toMatchObject({ result: 'passed', verdictSource: 'engine' });
    const store = r.execution.store;
    expect(
      unsoundPass(
        {
          testCase: ended.testCase,
          steps: store.listCaseSteps(ended.testCase.id).map(({ step: s }) => ({
            id: s.id,
            index: s.index,
            status: s.status,
            error: s.error,
          })),
          assertions: store.listCaseAssertions(ended.testCase.id).map((row) => row.assertion),
        },
        { has: (id) => store.getEvidence(id) !== undefined },
      ),
    ).toBeNull();
  });
});

describe('K-391: a run whose computer goes away', () => {
  const BLIP = 'Bağlantı bir an koptu. Ekranı yeniden oku, sonra sürdür.';
  const LOST =
    "Ayse MacBook ile bağlantı koptu. Bilgisayarın açık ve VPN'in bağlıyken testi yeniden iste.";
  const started = async (w: Awaited<ReturnType<typeof world>>, session: string) => {
    const bound = w.bridge.hub.bind({
      runId: 'run-1',
      userId: await w.userId(AYSE),
      platform: 'android',
      allowedOrigins: () => [],
    });
    const first = w.bridge.exec(bound.token, dev('device', 'info'));
    expect((await w.serve(session, () => ({ body: w.prepared }))).kind).toBe('prepare');
    expect((await w.serve(session, () => ({ body: '{}' }))).kind).toBe('cli');
    expect((await first)!.exit).toBe(0);
    return bound;
  };

  it('does not send a lost command again: the tool is told to read the screen, the device is asked for again', async () => {
    const w = await world();
    const session = await w.connect(AYSE);
    const bound = await started(w, session);
    const tap = w.bridge.exec(bound.token, dev('io', 'tap', '10,20'));
    // The bridge takes the command and never answers it.
    expect((await w.serve(session, () => null)).kind).toBe('cli');
    // It asks the lane again: what Studio handed over is lost.
    expect((await w.serve(session, () => null)).status).toBe(204);
    expect(await tap).toMatchObject({ exit: 125, stderr: BLIP });
    const next = w.bridge.exec(bound.token, dev('device', 'info'));
    // Before the next command: the same device, by its id.
    expect(await w.serve(session, () => ({ body: w.prepared }))).toMatchObject({
      kind: 'prepare',
      args: ['any', '', DEVICE],
    });
    const sent = await w.serve(session, () => ({ body: '{}' }));
    expect(sent).toMatchObject({ kind: 'cli' });
    expect(sent.args.slice(0, 2)).toEqual(['device', 'info']);
    expect((await next)!.exit).toBe(0);
  });

  it('waits for a computer that is away, and goes on when it is back in time', async () => {
    let clock = 1_000_000;
    const w = await world({ now: () => clock, timeouts: { returnTick: 20 } });
    const session = await w.connect(AYSE);
    const bound = await started(w, session);
    // Silence: longer than "connected" lasts, shorter than the 90 seconds a run is kept.
    clock += 60_000;
    let done = false;
    const waiting = w.bridge.exec(bound.token, dev('device', 'info')).then((result) => {
      done = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(done).toBe(false);
    // Its first request is the moment it is back.
    expect(await w.serve(session, () => ({ body: w.prepared }))).toMatchObject({
      kind: 'prepare',
      args: ['any', '', DEVICE],
    });
    expect((await w.serve(session, () => ({ body: '{}' }))).kind).toBe('cli');
    expect((await waiting)!.exit).toBe(0);
  });

  it('Düzeltme 8: a command that arrives right after the computer went silent waits for it', async () => {
    let clock = 1_000_000;
    const w = await world({ now: () => clock, timeouts: { returnTick: 20, cli: 150 } });
    const session = await w.connect(AYSE);
    const bound = await started(w, session);
    // Ten seconds of silence: Studio still counts the computer as connected, so the command is
    // queued. Its own time (150 ms here) must not run while nobody has taken it.
    clock += 10_000;
    let done = false;
    const waiting = w.bridge.exec(bound.token, dev('device', 'info')).then((result) => {
      done = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(done).toBe(false);
    clock += 60_000;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(done).toBe(false);
    // Back within 90 seconds: the command is handed over and answered.
    expect((await w.serve(session, () => ({ body: '{}' }))).kind).toBe('cli');
    expect((await waiting)!.exit).toBe(0);

    // The same, and the computer never comes back: the sentence, and the run is over.
    clock += 10_000;
    const lost = w.bridge.exec(bound.token, dev('device', 'info'));
    await new Promise((resolve) => setTimeout(resolve, 300));
    clock += 81_000;
    expect(await lost).toMatchObject({ exit: 1, stderr: LOST });
    expect(w.bridge.hub.runInfo('run-1')!.blocked).toMatchObject({ code: 'connection_lost' });
  });

  it('Düzeltme 8: a command nobody takes is lost after 90 seconds, though the live view goes on asking', async () => {
    let clock = 1_000_000;
    const w = await world({ now: () => clock, timeouts: { returnTick: 20, cli: 150 } });
    const session = await w.connect(AYSE);
    const bound = await started(w, session);
    // The bridge's command loop is stuck; its frame loop asks every half minute.
    let done = false;
    const waiting = w.bridge.exec(bound.token, dev('device', 'info')).then((result) => {
      done = true;
      return result;
    });
    for (let step = 0; step < 2; step++) {
      clock += 40_000;
      expect((await w.serve(session, () => null, 'frame')).status).toBe(204);
      expect(done).toBe(false);
    }
    clock += 11_000;
    expect((await w.serve(session, () => null, 'frame')).status).toBe(204);
    expect(await waiting).toMatchObject({ exit: 1, stderr: LOST });
    expect(w.bridge.hub.runInfo('run-1')!.blocked).toMatchObject({ code: 'connection_lost' });
  });

  it('Düzeltme 8: a run that is over sends nothing more: its queued command never reaches the device', async () => {
    let clock = 1_000_000;
    const w = await world({ now: () => clock, timeouts: { returnTick: 20 } });
    const session = await w.connect(AYSE);
    const bound = await started(w, session);
    // The network is cut; a command is queued; the person stops the test; the network is back.
    clock += 10_000;
    const typed = w.bridge.exec(bound.token, dev('io', 'tap', '10,20'));
    await new Promise((resolve) => setTimeout(resolve, 60));
    w.bridge.hub.release('run-1');
    expect(await typed).toMatchObject({ exit: 125 });
    expect((await typed)!.stderr).not.toBe('');
    // A late command of the same run is not queued either.
    expect(await w.bridge.exec(bound.token, dev('io', 'tap', '1,1'))).toBeNull();
    clock += 3_000;
    const got: string[] = [];
    for (let poll = 0; poll < 3; poll++) {
      const next = await w.serve(session, () => ({}));
      if (next.kind !== null) got.push(next.kind);
    }
    expect(got).toEqual(['release']);

    // The person's next run starts with a clean queue: its own preparation, its own command.
    const again = w.bridge.hub.bind({
      runId: 'run-2',
      userId: await w.userId(AYSE),
      platform: 'android',
      allowedOrigins: () => [],
    });
    const first = w.bridge.exec(again.token, dev('device', 'info'));
    expect((await w.serve(session, () => ({ body: w.prepared }))).kind).toBe('prepare');
    const sent = await w.serve(session, () => ({ body: '{}' }));
    expect(sent.args.slice(0, 2)).toEqual(['device', 'info']);
    expect((await first)!.exit).toBe(0);
  });

  it('Düzeltme 8: Studio answers the version question itself; the computer is not asked', async () => {
    const w = await world();
    const session = await w.connect(AYSE);
    const bound = w.bridge.hub.bind({
      runId: 'run-1',
      userId: await w.userId(AYSE),
      platform: 'android',
      allowedOrigins: () => [],
    });
    const answer = await w.bridge.exec(bound.token, ['--version']);
    expect(answer).toMatchObject({ exit: 0, stderr: '' });
    expect(answer!.body.toString('utf8')).toBe('mobilecli version ' + MOBILECLI_VERSION + '\n');
    // Nothing was queued for the computer, not even the device's preparation.
    expect((await w.serve(session, () => ({}))).status).toBe(204);
  });

  it('ends the run when the computer is not back in 90 seconds, or its device is gone', async () => {
    let clock = 1_000_000;
    const w = await world({ now: () => clock, timeouts: { returnTick: 20 } });
    const session = await w.connect(AYSE);
    const bound = await started(w, session);
    clock += 60_000;
    const waiting = w.bridge.exec(bound.token, dev('device', 'info'));
    await new Promise((resolve) => setTimeout(resolve, 60));
    clock += 31_000;
    expect(await waiting).toMatchObject({ exit: 1, stderr: LOST });
    expect(w.bridge.hub.runInfo('run-1')!.blocked).toMatchObject({ code: 'connection_lost' });
    // Nothing reaches the computer any more.
    expect(await w.bridge.exec(bound.token, dev('device', 'info'))).toMatchObject({ stderr: LOST });
    w.bridge.hub.release('run-1');

    // Back in time, but the device is not there any more. (Its next request takes the first
    // run's release; then it is connected again.)
    expect((await w.serve(session, () => ({}))).kind).toBe('release');
    const again = w.bridge.hub.bind({
      runId: 'run-2',
      userId: await w.userId(AYSE),
      platform: 'android',
      allowedOrigins: () => [],
    });
    const first = w.bridge.exec(again.token, dev('device', 'info'));
    expect((await w.serve(session, () => ({ body: w.prepared }))).kind).toBe('prepare');
    expect((await w.serve(session, () => ({ body: '{}' }))).kind).toBe('cli');
    await first;
    clock += 60_000;
    const cut = w.bridge.exec(again.token, dev('device', 'info'));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(
      await w.serve(session, () => ({
        body: JSON.stringify({ status: 'device_gone', device: null, failed: null }),
      })),
    ).toMatchObject({ kind: 'prepare', args: ['any', '', DEVICE] });
    expect(await cut).toMatchObject({ exit: 1, stderr: LOST });
  });
});

describe('K-391: the test app on the run’s device', () => {
  const APP_SHA = 'c'.repeat(64);
  const APP = {
    id: '11111111-2222-4333-8444-555555555555',
    sha256: APP_SHA,
    platform: 'android' as const,
    package: 'com.example.app',
  };
  const bound = async (w: Awaited<ReturnType<typeof world>>, session: string, runId: string) => {
    w.bridge.hub.bind({
      runId,
      userId: await w.userId(AYSE),
      platform: 'android',
      allowedOrigins: () => [],
    });
    const prepared = w.bridge.hub.prepare(runId);
    // The run before this one left its release in the queue.
    expect((await w.serve(session, () => ({}))).kind).toBe('release');
    expect((await w.serve(session, () => ({ body: w.prepared }))).kind).toBe('prepare');
    await prepared;
  };

  it('is one job after prepare, once per app and device; a failure has its sentence', async () => {
    const w = await world({ timeouts: { app: 700 } });
    const session = await w.connect(AYSE);
    w.bridge.hub.bind({
      runId: 'run-1',
      userId: await w.userId(AYSE),
      platform: 'android',
      allowedOrigins: () => [],
    });
    const prepared = w.bridge.hub.prepare('run-1');
    expect((await w.serve(session, () => ({ body: w.prepared }))).kind).toBe('prepare');
    await prepared;
    const installing = w.bridge.hub.installApp('run-1', APP);
    // The computer counts as connected while it downloads and installs.
    const job = await w.serve(session, () => ({
      body: JSON.stringify({ status: 'installed', reason: null, detail: '' }),
    }));
    expect(job).toMatchObject({
      kind: 'app',
      args: [APP.id, APP_SHA, 'android', 'com.example.app'],
    });
    // An older bridge does not say whether the device had the app before.
    expect(await installing).toEqual({ status: 'installed', kept: null, device: 'Pixel 8' });
    // The same app on the same device: not asked again.
    expect(await w.bridge.hub.installApp('run-1', APP)).toMatchObject({ status: 'installed' });
    // The wrong platform never reaches the computer.
    expect(await w.bridge.hub.installApp('run-1', { ...APP, platform: 'ios' })).toMatchObject({
      status: 'failed',
      reason: 'other',
    });
    w.bridge.hub.release('run-1');

    const cases = [
      [
        { status: 'failed', reason: 'signature', detail: '' },
        'Pixel 8 üzerinde bu uygulamanın başka imzalı bir sürümü kurulu. Onu silip testi yeniden iste.',
      ],
      [
        {
          status: 'failed',
          reason: 'system',
          detail: 'en az Android API 35 istiyor, cihazda API 34 var',
        },
        'Bu uygulama Pixel 8 için uygun değil (en az Android API 35 istiyor, cihazda API 34 var).',
      ],
      [
        { status: 'failed', reason: 'download', detail: '' },
        'Test uygulaması bilgisayarına indirilemedi. Bağlantını denetleyip testi yeniden iste.',
      ],
      // A reason this Studio does not know is "other".
      [{ status: 'failed', reason: 'yeni-neden', detail: 'x' }, 'Test uygulaması kurulamadı: x'],
    ] as const;
    for (const [index, [answer, sentence]] of cases.entries()) {
      const runId = 'run-f' + String(index);
      await bound(w, session, runId);
      const failing = w.bridge.hub.installApp(runId, APP);
      expect((await w.serve(session, () => ({ body: JSON.stringify(answer) }))).kind).toBe('app');
      expect(await failing).toMatchObject({ status: 'failed', message: sentence });
      w.bridge.hub.release(runId);
    }
  });

  const ready = async (w: Awaited<ReturnType<typeof world>>, runId: string) => {
    const session = await w.connect(AYSE);
    w.bridge.hub.bind({
      runId,
      userId: await w.userId(AYSE),
      platform: 'android',
      allowedOrigins: () => [],
    });
    const prepared = w.bridge.hub.prepare(runId);
    expect((await w.serve(session, () => ({ body: w.prepared }))).kind).toBe('prepare');
    await prepared;
    return session;
  };

  it('K-413: a stopped run closes its file at once, and its job is not handed out again', async () => {
    const w = await world({ timeouts: { app: 60_000 } });
    const session = await ready(w, 'run-1');
    const installing = w.bridge.hub.installApp('run-1', { ...APP, file: '/olmayan/build.apk' });
    // The bridge takes the job and says nothing more.
    expect((await w.serve(session, () => null)).kind).toBe('app');
    const own = w.bridge.hub.bySession(session)!;
    const offer = w.bridge.hub.offered(own, APP.id)!;
    expect(offer).toMatchObject({ path: '/olmayan/build.apk', ended: { aborted: false } });
    w.bridge.hub.release('run-1');
    expect(await installing).toMatchObject({ status: 'failed' });
    expect(offer.ended.aborted).toBe(true);
    expect(w.bridge.hub.offered(own, APP.id)).toBeNull();
    // It asks for work again: the goodbye of the run, not its installation.
    expect((await w.serve(session, () => ({}))).kind).toBe('release');
    expect((await w.serve(session, () => null)).status).toBe(204);
  });

  it('K-413: a computer that went away while it installed for a stopped run holds the next one no longer than a lost one', async () => {
    const w = await world({ timeouts: { app: 60_000, return: 150, returnTick: 20 } });
    const session = await ready(w, 'run-1');
    void w.bridge.hub.installApp('run-1', APP);
    expect((await w.serve(session, () => null)).kind).toBe('app');
    w.bridge.hub.release('run-1');
    w.bridge.hub.bind({
      runId: 'run-2',
      userId: await w.userId(AYSE),
      platform: 'android',
      allowedOrigins: () => [],
    });
    await w.bridge.hub.prepare('run-2');
    expect(w.bridge.hub.runInfo('run-2')).toMatchObject({ device: null });
    expect(w.bridge.hub.runInfo('run-2')!.blocked).not.toBeNull();
  });

  it('K-413: an installation asked for during a switch goes by the device the switch ends with', async () => {
    const w = await world();
    const session = await ready(w, 'run-1');
    const moving = w.bridge.hub.use('run-1', 'ios');
    let installing: Promise<unknown> | null = null;
    const iphone = { ...READY.devices[0], id: 'SIM-1', platform: 'ios', kind: 'simulator' };
    const switched = await w.serve(session, () => {
      installing = w.bridge.hub.installApp('run-1', APP);
      return {
        body: JSON.stringify({ status: 'ready', device: iphone, android: 'ready', ios: 'ready' }),
      };
    });
    expect(switched).toMatchObject({ kind: 'prepare', args: ['ios', '', ''] });
    expect(await moving).toMatchObject({ ok: true });
    expect(await installing).toMatchObject({ status: 'failed', reason: 'other' });
    // An Android package never reached the iPhone.
    expect((await w.serve(session, () => null)).status).toBe(204);
  });

  const uploaded = async (w: Awaited<ReturnType<typeof world>>, fileName: string) => {
    const bytes = Buffer.from('ornek uygulama ' + fileName);
    const opened = await w.call('POST', '/api/test-apps/uploads', web(AYSE), {
      fileName,
      sizeBytes: bytes.length,
    });
    expect(opened.statusCode, opened.body).toBe(201);
    const { uploadId } = opened.json() as { uploadId: string };
    const put = await w.app.inject({
      method: 'PUT',
      url: '/api/test-apps/uploads/' + uploadId + '/0',
      headers: { ...web(AYSE), 'content-type': 'application/octet-stream' },
      payload: bytes,
    });
    expect(put.statusCode, put.body).toBe(204);
    const done = await w.call(
      'POST',
      '/api/test-apps/uploads/' + uploadId + '/complete',
      web(AYSE),
    );
    expect(done.statusCode, done.body).toBe(201);
    return TestApp.parse(done.json());
  };
  const inspect = async (_file: string, fileName: string): Promise<InspectResult> => ({
    ok: true,
    app: fileName.endsWith('.zip')
      ? {
          platform: 'ios',
          name: 'Ornek',
          package: 'com.example.ios',
          version: '4.2.0',
          build: '318',
        }
      : {
          platform: 'android',
          name: 'Ornek',
          package: 'com.example.app',
          version: '4.2.1',
          build: '902',
        },
  });
  const isApp = (args: string[]) => args.length === 4 && /^[0-9a-f]{64}$/.test(args[1] ?? '');

  it('is installed before the model’s first turn, and the prompt says which one and what became of it', async () => {
    const w = await world({ inspect, timeouts: { app: 700 } });
    const session = await w.connect(AYSE);
    const app = await uploaded(w, 'ornek.apk');
    const loop = w.bridgeLoop(session, (args) =>
      isApp(args)
        ? { body: JSON.stringify({ status: 'installed', reason: null, detail: '' }) }
        : { body: '{}' },
    );
    let after = '';
    const { sent } = await w.ask(
      AYSE,
      'mobile-test-expert',
      'Android uygulamasında ilan ara',
      async (input) => {
        await input.profile!.externalMcp!.launch();
        after = input.profile!.externalMcp!.promptAfterLaunch?.() ?? '';
      },
    );
    expect(sent.statusCode, sent.body).toBe(202);
    await loop.stop();
    expect(loop.seen.map((job) => job.kind)).toEqual(['prepare', 'app', 'release']);
    expect(loop.seen[1]!.args).toEqual([app.id, app.sha256, 'android', 'com.example.app']);
    expect(after).toContain('## Test uygulaması (cihaz köprüsü)');
    expect(after).toContain(
      '- Test uygulaması (Android): Ornek, paket com.example.app, sürüm 4.2.1 (902)',
    );
    expect(after).toContain(
      'Studio cihaza kurdu; sen kurma, test bu uygulama içinse bu paketi aç.',
    );
  });

  // Düzeltme 8: the list of test apps is shared; the newest upload is not "the app under test".
  const inspectMany = async (_file: string, fileName: string): Promise<InspectResult> => {
    const android = (name: string, pkg: string, version: string, build: string) => ({
      ok: true as const,
      app: { platform: 'android' as const, name, package: pkg, version, build },
    });
    if (fileName === 'notes-1.0.apk') return android('Notes', 'com.example.notes', '1.0', '10');
    if (fileName === 'notes-1.1.apk') return android('Notes', 'com.example.notes', '1.1', '11');
    if (fileName === 'takvim.apk') return android('Takvim.com', 'com.example.takvim', '2.0', '20');
    return {
      ok: true,
      app: {
        platform: 'ios',
        name: 'Notes',
        package: 'com.example.notes.ios',
        version: '1.0',
        build: '10',
      },
    };
  };
  const installs = { body: JSON.stringify({ status: 'installed', reason: null, detail: '' }) };

  it('Düzeltme 8: the app the request names is installed, not the newest upload', async () => {
    const w = await world({ inspect: inspectMany, timeouts: { app: 700 } });
    const session = await w.connect(AYSE);
    await uploaded(w, 'notes-1.0.apk');
    const notes = await uploaded(w, 'notes-1.1.apk');
    const takvim = await uploaded(w, 'takvim.apk');
    const run = async (text: string) => {
      const loop = w.bridgeLoop(session, (args) => (isApp(args) ? installs : { body: '{}' }));
      let after = '';
      await w.ask(AYSE, 'mobile-test-expert', text, async (input) => {
        await input.profile!.externalMcp!.launch();
        after = input.profile!.externalMcp!.promptAfterLaunch?.() ?? '';
      });
      await loop.stop();
      return {
        after,
        apps: loop.seen.filter((job) => job.kind === 'app').map((job) => job.args[0]),
      };
    };
    // Named in capitals, with a Turkish ending: the newest version of that app.
    const named = await run("Android emülatöründe NOTES'u test et");
    expect(named.apps).toEqual([notes.id]);
    expect(named.after).toContain('Notes, paket com.example.notes, sürüm 1.1 (11)');
    // A name that carries ".com" answers to the name without it; so does the package.
    expect((await run('Android emülatöründe takvim uygulamasını test et')).apps).toEqual([
      takvim.id,
    ]);
    expect((await run('Androidde com.example.notes paketini test et')).apps).toEqual([notes.id]);
    // "Notesu" is another word: nobody is named, and with two apps none is installed.
    const open = await run('Android emülatöründe Notesu ve ilanları test et');
    expect(open.apps).toEqual([]);
    expect(open.after).toContain(
      "Studio'da bu platform için birden çok uygulama yüklü ve istekte hiçbirinin adı geçmiyor; hiçbiri kurulmadı.",
    );
    expect(open.after).toContain('Takvim.com, paket com.example.takvim, sürüm 2.0 (20)');
    expect(open.after).toContain('Notes, paket com.example.notes, sürüm 1.1 (11)');
    // The older version of an app is not offered beside its newest.
    expect(open.after).not.toContain('sürüm 1.0 (10)');
    expect(open.after).toContain("device.use ile kurdur ({ platform: 'android', app:");
  });

  it('Düzeltme 8: device.use installs the app the agent names, on the device the run has', async () => {
    const w = await world({ inspect: inspectMany, timeouts: { app: 700 } });
    const session = await w.connect(AYSE);
    const old = await uploaded(w, 'notes-1.0.apk');
    const notes = await uploaded(w, 'notes-1.1.apk');
    await uploaded(w, 'takvim.apk');
    const loop = w.bridgeLoop(session, (args) => (isApp(args) ? installs : { body: '{}' }));
    const said: { text: string; isError?: boolean }[] = [];
    await w.ask(
      AYSE,
      'mobile-test-expert',
      'Android emülatöründe ilanları test et',
      async (input) => {
        await input.profile!.externalMcp!.launch();
        const tool = input.profile!.tools.find((spec) => spec.id === 'device.use')!;
        const use = async (app: string) =>
          said.push((await tool.run({ platform: 'android', app })) as (typeof said)[number]);
        await use('Olmayan');
        await use('notes');
        await use('Notes 1.0');
        await use(old.id);
      },
    );
    await loop.stop();
    // A word that names no app costs nothing: the device stays, the list is given.
    expect(said[0]).toMatchObject({ isError: true });
    expect(said[0]!.text).toContain(
      'Studio\'da Android için "Olmayan" adında yüklü test uygulaması yok.',
    );
    expect(said[0]!.text).toContain('Takvim.com, paket com.example.takvim');
    expect(said[0]!.text).toContain('Cihaz değişmedi');
    // By name: the newest version. By name and version, or by id: that one.
    expect(said[1]!.isError).toBeUndefined();
    expect(said[1]!.text).toContain('Etkin cihaz: Pixel 8');
    expect(said[1]!.text).toContain('Notes, paket com.example.notes, sürüm 1.1 (11)');
    expect(said[2]!.text).toContain('sürüm 1.0 (10)');
    expect(said[3]!.text).toContain('sürüm 1.0 (10)');
    // One prepare (the device never changed); each app is put on it once.
    expect(loop.seen.filter((job) => job.kind !== 'cli').map((job) => job.kind)).toEqual([
      'prepare',
      'app',
      'app',
      'release',
    ]);
    expect(loop.seen.filter((job) => job.kind === 'app').map((job) => job.args[0])).toEqual([
      notes.id,
      old.id,
    ]);
  });

  it('Düzeltme 8: the app version is the run’s only once the run opened that app', async () => {
    const w = await world({ inspect: inspectMany, timeouts: { app: 700 } });
    const session = await w.connect(AYSE);
    await uploaded(w, 'notes-1.1.apk');
    const loop = w.bridgeLoop(session, (args) =>
      isApp(args)
        ? installs
        : args[1] === 'foreground'
          ? {
              body: JSON.stringify({ status: 'ok', data: { packageName: 'com.android.settings' } }),
            }
          : { body: '{}' },
    );
    const run = w.bridge.attach({
      runId: 'run-surum',
      userId: await w.userId(AYSE),
      text: 'Android emülatöründe Ayarlar uygulamasını test et',
      allowedOrigins: () => [],
    });
    const launched = await run.profile.launch();
    const token = (launched.mobile as { env: Record<string, string> }).env.STUDIO_BRIDGE_RUN_TOKEN!;
    // The only uploaded app is on the device, but the test is of another app: no version.
    expect(run.appVersion('android')).toBeNull();
    await w.bridge.exec(token, dev('apps', 'launch', 'com.android.settings'));
    await w.bridge.exec(token, dev('apps', 'foreground'));
    expect(run.appVersion('android')).toBeNull();
    expect(w.bridge.hub.launched('run-surum', 'android', 'com.android.settings')).toBe(true);
    await w.bridge.exec(token, dev('apps', 'launch', 'com.example.notes'));
    expect(run.appVersion('android')).toBe('1.1 (11)');
    expect(run.appVersion('ios')).toBeNull();
    run.release();
    await loop.stop();
  });

  it('Düzeltme 8: the agent that hands the work out is told the choice, or the apps there are', async () => {
    const w = await world({ inspect: inspectMany });
    // Nobody connected: nothing about mobile is said.
    const cold = await w.ask(AYSE, 'qa-orchestrator', 'Notes uygulamasını test et');
    expect(cold.seen!.profile!.systemPrompt).not.toContain('Mobil uygulamalar');
    await w.connect(AYSE);
    await uploaded(w, 'notes-1.0.apk');
    const notes = await uploaded(w, 'notes-1.1.apk');
    await uploaded(w, 'notes.zip');
    const told = await w.ask(AYSE, 'qa-orchestrator', 'Notes uygulamasını test et');
    const prompt = told.seen!.profile!.systemPrompt;
    expect(prompt).toContain('## Mobil uygulamalar (cihaz köprüsü)');
    expect(prompt).toContain('Notes (iOS), Notes (Android)');
    expect(prompt).toContain('web adresi sorma');
    // A choice by hand: the device and the app by name.
    const chosen = await w.ask(AYSE, 'qa-orchestrator', 'Giriş ekranına bak', undefined, {
      device: { computerId: 'aaaaaaaa-0001', deviceId: DEVICE, appIds: [notes.id] },
    });
    expect(chosen.sent.statusCode, chosen.sent.body).toBe(202);
    const picked = chosen.seen!.profile!.systemPrompt;
    expect(picked).toContain('## Mobil test (kişinin seçimi)');
    expect(picked).toContain('Pixel 8 (Android 15); test uygulaması: Notes 1.1 (Android)');
    expect(picked).toContain('Bu bir mobil testtir: işi mobil test yapan ajana ver');
    // The mobile agent itself is not told this (it has the device's own lines).
    const loop = w.bridgeLoop(await w.connect(AYSE), () => ({ body: '{}' }));
    const mobile = await w.ask(AYSE, 'mobile-test-expert', 'Android emülatöründe Notes test et');
    await loop.stop();
    expect(mobile.seen!.profile!.systemPrompt).not.toContain('## Mobil uygulamalar');
  });

  it('Düzeltme 8: a refusal on the way to the mobile agent is a sentence for the person and a code for the screen', async () => {
    const w = await world();
    let got: { text: string; isError?: boolean; code?: string } | null = null;
    await w.ask(AYSE, 'qa-orchestrator', 'Android emülatöründe Notes test et', async (input) => {
      const tool = input.profile!.tools.find((spec) => spec.id === 'agent.run')!;
      got = (await tool.run({
        agentId: 'mobile-test-expert',
        task: 'Android emülatöründe Notes uygulamasını test et',
      })) as typeof got;
    });
    expect(got).toMatchObject({
      isError: true,
      code: 'device_wait_android_virtual_not_connected',
    });
    expect(parseDeviceWaitCode(got!.code)).toEqual({
      code: 'not_connected',
      platform: 'android',
      kind: 'virtual',
    });
    // Nothing of the inside reaches the model: no code, no field name.
    expect(got!.text).not.toMatch(/deviceBridge|not_connected|virtual/);
    expect(got!.text).toContain('Bu cümleyi kişiye aynen ilet');
    // K-394: whose computer the sentence speaks of (the model took it for Studio's machine).
    expect(got!.text).toContain(
      "Cümledeki bilgisayar kişinin kendi bilgisayarıdır; Studio'nun çalıştığı makine değildir.",
    );
    // No way to go on is made up: the screen (or the MCP client) has its own.
    expect(got!.text).toContain('Başka yönerge ekleme ("tekrar dene yaz", "devam yaz" gibi).');
    expect(got!.text).not.toContain('kendisi dener');
    expect(got!.text.split('\n')[0]).toBe(deviceBridgeText('not_connected'));
  });

  it('nothing uploaded for the platform: nothing is installed, the prompt says so', async () => {
    const w = await world({ inspect });
    const session = await w.connect(AYSE);
    const loop = w.bridgeLoop(session, () => ({ body: '{}' }));
    let after = '';
    await w.ask(AYSE, 'mobile-test-expert', 'Android uygulamasında ilan ara', async (input) => {
      await input.profile!.externalMcp!.launch();
      after = input.profile!.externalMcp!.promptAfterLaunch?.() ?? '';
    });
    await loop.stop();
    expect(loop.seen.map((job) => job.kind)).toEqual(['prepare', 'release']);
    expect(after).toContain(
      "- Test uygulaması (Android): Studio'da bu platform için yüklü test uygulaması yok; cihazda kurulu olan kullanılır.",
    );
  });

  it('an app that cannot be installed ends the run: every mobile tool answers with the sentence', async () => {
    const w = await world({ inspect, timeouts: { app: 700 } });
    const session = await w.connect(AYSE);
    await uploaded(w, 'ornek.apk');
    const loop = w.bridgeLoop(session, (args) =>
      isApp(args)
        ? { body: JSON.stringify({ status: 'failed', reason: 'space', detail: '' }) }
        : { body: '{}' },
    );
    let after = '';
    let answer: { exit: number; stderr: string } | null = null;
    await w.ask(AYSE, 'mobile-test-expert', 'Android uygulamasında ilan ara', async (input) => {
      const launched = await input.profile!.externalMcp!.launch();
      after = input.profile!.externalMcp!.promptAfterLaunch?.() ?? '';
      const token = (launched.mobile as { env: Record<string, string> }).env
        .STUDIO_BRIDGE_RUN_TOKEN!;
      answer = await w.bridge.exec(token, ['devices']);
    });
    await loop.stop();
    expect(answer).toMatchObject({ exit: 1, stderr: 'Pixel 8 üzerinde yer kalmamış.' });
    expect(after).toContain('Cihaza KURULAMADI: Pixel 8 üzerinde yer kalmamış.');
    expect(after).toContain('run.finish ile blocked kapat');
    // No device command reached the computer.
    expect(loop.seen.map((job) => job.kind)).toEqual(['prepare', 'app', 'release']);
  });

  it('device.use installs the other platform’s app; when that fails the run goes back and is not ended', async () => {
    const w = await world({ inspect, timeouts: { app: 700 } });
    const session = await w.connect(AYSE);
    await uploaded(w, 'ornek.apk');
    const ios = await uploaded(w, 'ornek.zip');
    const IPHONE = {
      id: 'A1B2C3D4-0000-4000-8000-000000000001',
      platform: 'ios',
      kind: 'simulator',
      name: 'iPhone 17',
      osVersion: '26.1',
      online: true,
    };
    let iosInstalls = true;
    const loop = w.bridgeLoop(
      session,
      (args) =>
        isApp(args)
          ? {
              body: JSON.stringify(
                args[2] === 'ios' && !iosInstalls
                  ? { status: 'failed', reason: 'abi', detail: 'işlemci türü uymuyor' }
                  : {
                      status: args[2] === 'ios' ? 'installed' : 'present',
                      reason: null,
                      detail: '',
                    },
              ),
            }
          : { body: '{}' },
      (args) =>
        args[0] === 'ios' || args[2] === IPHONE.id
          ? JSON.stringify({ status: 'ready', device: IPHONE, android: 'ready', ios: 'ready' })
          : w.prepared,
    );
    const said: { text: string; isError?: boolean }[] = [];
    await w.ask(
      AYSE,
      'mobile-test-expert',
      'Hem Androidde hem iPhoneda ilan ara',
      async (input) => {
        await input.profile!.externalMcp!.launch();
        const tool = input.profile!.tools.find((spec) => spec.id === 'device.use')!;
        said.push((await tool.run({ platform: 'ios' })) as { text: string; isError?: boolean });
      },
    );
    await loop.stop();
    expect(said[0]!.isError).toBeUndefined();
    expect(said[0]!.text).toContain('Etkin cihaz: iPhone 17');
    expect(said[0]!.text).toContain(
      '- Test uygulaması (iOS): Ornek, paket com.example.ios, sürüm 4.2.0 (318)',
    );
    expect(loop.seen.filter((job) => job.kind !== 'cli').map((job) => job.kind)).toEqual([
      'prepare',
      'app',
      'prepare',
      'app',
      'release',
    ]);
    expect(loop.seen[3]!.args).toEqual([ios.id, ios.sha256, 'ios', 'com.example.ios']);

    // A second run: the iPhone app does not install.
    iosInstalls = false;
    const loop2 = w.bridgeLoop(
      session,
      (args) =>
        isApp(args)
          ? {
              body: JSON.stringify(
                args[2] === 'ios'
                  ? { status: 'failed', reason: 'abi', detail: 'işlemci türü uymuyor' }
                  : { status: 'present', reason: null, detail: '' },
              ),
            }
          : { body: '{}' },
      (args) =>
        args[0] === 'ios'
          ? JSON.stringify({ status: 'ready', device: IPHONE, android: 'ready', ios: 'ready' })
          : w.prepared,
    );
    let back: { text: string; isError?: boolean } | null = null;
    let shown = '';
    await w.ask(
      AYSE,
      'mobile-test-expert',
      'Hem Androidde hem iPhoneda ilan ara',
      async (input) => {
        const launched = await input.profile!.externalMcp!.launch();
        const token = (launched.mobile as { env: Record<string, string> }).env
          .STUDIO_BRIDGE_RUN_TOKEN!;
        const tool = input.profile!.tools.find((spec) => spec.id === 'device.use')!;
        back = (await tool.run({ platform: 'ios' })) as { text: string; isError?: boolean };
        // The run is not ended: it drives the Android device again.
        shown = (await w.bridge.exec(token, dev('device', 'info')))!.stderr;
      },
    );
    await loop2.stop();
    expect(back).toMatchObject({ isError: true });
    expect(back!.text).toContain('Bu uygulama iPhone 17 için uygun değil (işlemci türü uymuyor).');
    expect(shown).toBe('');
    const prepares = loop2.seen.filter((job) => job.kind === 'prepare').map((job) => job.args);
    expect(prepares.at(-1)).toEqual(['android', '', DEVICE]);
  });

  it('a computer, a device and an app chosen by hand are the ones the run gets', async () => {
    const w = await world({ inspect, timeouts: { app: 700 } });
    const old = await uploaded(w, 'eski.apk');
    await uploaded(w, 'yeni.apk');
    // Two computers; the second connected later, so Studio's own choice would be the second.
    // (One key for both: a new key ends the sessions of the one before it.)
    const key = await w.key(AYSE);
    const open = async (body: object) => {
      const opened = await w.call('POST', BRIDGE + '/sessions', bearer(key), body);
      expect(opened.statusCode, opened.body).toBe(201);
      const session = opened.json().session as string;
      await w.call('PUT', BRIDGE + '/state', bearer(session), READY);
      return session;
    };
    const first = await open(hello());
    const second = await open(hello('aaaaaaaa-0002', 'Ayse Mini'));
    const idle2 = w.bridgeLoop(second, () => ({ body: '{}' }));
    const loop = w.bridgeLoop(first, (args) =>
      isApp(args)
        ? { body: JSON.stringify({ status: 'installed', reason: null, detail: '' }) }
        : { body: '{}' },
    );
    const { sent } = await w.ask(
      AYSE,
      'mobile-test-expert',
      'Android uygulamasında ilan ara',
      async (input) => {
        await input.profile!.externalMcp!.launch();
      },
      { device: { computerId: 'aaaaaaaa-0001', deviceId: DEVICE, appIds: [old.id] } },
    );
    expect(sent.statusCode, sent.body).toBe(202);
    await loop.stop();
    await idle2.stop();
    expect(idle2.seen).toEqual([]);
    expect(loop.seen.map((job) => job.kind)).toEqual(['prepare', 'app', 'release']);
    // The device by its id alone; the older app, not the newest.
    expect(loop.seen[0]!.args).toEqual(['any', '', DEVICE]);
    expect(loop.seen[1]!.args[0]).toBe(old.id);
  });

  it('a choice that cannot be kept is refused before anything starts', async () => {
    const w = await world({ inspect });
    await w.connect(AYSE);
    const post = (device: object) =>
      w.call('POST', '/api/conversations', web(AYSE), {
        text: 'Android uygulamasında ilan ara',
        clientRequestId: randomUUID(),
        agentId: 'mobile-test-expert',
        device,
      });
    const unknownApp = await post({
      computerId: 'aaaaaaaa-0001',
      appIds: ['11111111-2222-4333-8444-555555555555'],
    });
    expect(unknownApp.statusCode).toBe(400);
    expect(unknownApp.body).toContain('Seçilen test uygulaması bulunamadı');
    // Düzeltme 8: one app per platform; two Android builds are not a choice.
    const one = await uploaded(w, 'eski.apk');
    const two = await uploaded(w, 'yeni.apk');
    const twice = await post({ computerId: 'aaaaaaaa-0001', appIds: [one.id, two.id] });
    expect(twice.statusCode).toBe(400);
    expect(twice.body).toContain('Her platform için en çok bir uygulama seçilebilir');
    const badDevice = await post({ computerId: 'aaaaaaaa-0001', deviceId: '--flag; rm' });
    expect(badDevice.statusCode).toBe(400);
    // A computer that is not this person's: the run does not start, with the bridge's sentence.
    const { sent } = await w.ask(
      AYSE,
      'mobile-test-expert',
      'Android uygulamasında ilan ara',
      undefined,
      {
        device: { computerId: 'baskasinin-bilgisayari' },
      },
    );
    expect(sent.statusCode).toBe(409);
    expect(sent.json().error.details).toEqual([
      { path: 'deviceBridge', message: 'not_connected' },
      { path: 'deviceBridge.platform', message: 'android' },
      { path: 'deviceBridge.kind', message: 'any' },
    ]);

    const without = await world({ keysFile: false });
    const none = await without.call('POST', '/api/conversations', web(AYSE), {
      text: 'Android uygulamasında ilan ara',
      clientRequestId: randomUUID(),
      device: { computerId: 'aaaaaaaa-0001' },
    });
    expect(none.statusCode).toBe(409);
    expect(none.json().error.code).toBe('device_bridge_unavailable');
  });

  it('Düzeltme 8: asked about one computer, the view says where that one stands', async () => {
    const w = await world();
    await w.connect(AYSE);
    const view = async (query: string) =>
      DeviceBridgeView.parse((await w.call('GET', BRIDGE + query, web(AYSE))).json());
    expect((await view('')).code).toBe('ready');
    expect((await view('?computerId=aaaaaaaa-0001')).code).toBe('ready');
    // Not one of this person's: the sentence of "not connected", and the list is still theirs.
    const other = await view('?computerId=baskasinin-bilgisayari');
    expect(other).toMatchObject({
      code: 'not_connected',
      message: deviceBridgeText('not_connected'),
    });
    expect(other.computers.map((computer) => computer.computerId)).toEqual(['aaaaaaaa-0001']);
  });

  it('K-391 (bekleyen test): the view answers for the platform a waiting test asked for', async () => {
    const w = await world();
    const session = await w.connect(AYSE);
    const loop = w.bridgeLoop(session, () => ({ body: '{}' }));
    // READY: Android is ready, the iPhone side has no Xcode.
    const view = async (query: string) =>
      DeviceBridgeView.parse((await w.call('GET', BRIDGE + query, web(AYSE))).json());
    expect((await view('')).code).toBe('ready');
    expect((await view('?platform=android&kind=virtual')).code).toBe('ready');
    expect((await view('?platform=ios')).code).toBe('no_ios');
    expect((await w.call('GET', BRIDGE + '?platform=windows', web(AYSE))).statusCode).toBe(400);
    await loop.stop();
  });

  it('K-391 (bekleyen test): a refused request leaves nothing behind and starts when sent again', async () => {
    const w = await world();
    const body = {
      text: 'Android uygulamasında ilan ara',
      agentId: 'mobile-test-expert',
      clientRequestId: randomUUID(),
    };
    const refused = await w.call('POST', '/api/conversations', web(AYSE), body);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.details).toEqual([
      { path: 'deviceBridge', message: 'not_connected' },
      { path: 'deviceBridge.platform', message: 'android' },
      { path: 'deviceBridge.kind', message: 'any' },
    ]);
    // No conversation with a reply that never came.
    expect((await w.call('GET', '/api/conversations', web(AYSE))).json().items).toEqual([]);
    const session = await w.connect(AYSE);
    const loop = w.bridgeLoop(session, () => ({ body: '{}' }));
    // The same request, same id: it was never stored, so it starts now.
    const again = await w.call('POST', '/api/conversations', web(AYSE), body);
    expect(again.statusCode, again.body).toBe(202);
    await idle(w.app, again.json().conversation.id as string);
    await loop.stop();
    // The run had the computer (its model never called a mobile tool, so no device was asked for).
    expect(loop.seen.map((job) => job.kind)).toEqual(['release']);
    expect((await w.call('GET', '/api/conversations', web(AYSE))).json().items).toHaveLength(1);
  });

  it('K-391: a choice by hand is checked before anything is stored, too', async () => {
    const w = await world();
    await w.connect(AYSE);
    const refused = await w.call('POST', '/api/conversations', web(AYSE), {
      text: 'Android uygulamasında ilan ara',
      agentId: 'mobile-test-expert',
      clientRequestId: randomUUID(),
      device: { computerId: 'baskasinin-bilgisayari' },
    });
    expect(refused.statusCode).toBe(409);
    expect((await w.call('GET', '/api/conversations', web(AYSE))).json().items).toEqual([]);
    // A request that is not a mobile test is not asked anything about devices.
    const plain = await w.ask(AYSE, 'mobile-test-expert', 'Merhaba, ne yapabilirsin?');
    expect([202, 409]).toContain(plain.sent.statusCode);
  });

  it('K-391: a request for an emulator never runs on a phone, whatever the bridge answers', async () => {
    const w = await world();
    const session = await w.connect(AYSE);
    const PHONE = {
      id: 'R58M123456',
      platform: 'android',
      kind: 'phone',
      name: 'Galaxy S24',
      osVersion: '15',
      online: true,
    };
    const ready = (device: object) =>
      JSON.stringify({ status: 'ready', device, android: 'ready', ios: 'no_xcode' });
    const cases = [
      ['virtual', PHONE, /Android emülatörü yok/],
      ['real', { ...PHONE, id: DEVICE, kind: 'emulator', name: 'Pixel 8' }, /telefon yok/],
    ] as const;
    for (const [kind, device, sentence] of cases) {
      const runId = 'r-kind-' + kind;
      const bound = w.bridge.hub.bind({
        runId,
        userId: await w.userId(AYSE),
        platform: 'android',
        kind,
        allowedOrigins: () => [],
      });
      const pending = w.bridge.exec(bound.token, dev('io', 'tap', '1,1'));
      let job = await w.serve(session, () => ({ body: ready(device) }));
      if (job.kind === 'release') job = await w.serve(session, () => ({ body: ready(device) }));
      expect(job).toMatchObject({ kind: 'prepare', args: ['android', kind, ''] });
      const result = await pending;
      expect(result!.exit).not.toBe(0);
      expect(result!.stderr).toMatch(sentence);
      // The tap never reached the computer.
      w.bridge.hub.release(runId);
    }
  });
});

/**
 * K-431: a real iPhone cannot be driven yet, so an iPhone test runs on the simulator even when a
 * real device was asked for. The person is told; nobody is answered with Android's sentence.
 */
describe('K-431: a real iPhone was asked for', () => {
  const SIM = {
    id: 'A1B2C3D4-0000-4000-8000-000000000431',
    platform: 'ios',
    kind: 'simulator',
    name: 'iPhone 17',
    osVersion: '26.1',
    online: true,
  };
  const PHONE = {
    id: 'R5CX431',
    platform: 'android',
    kind: 'phone',
    name: 'Galaxy S24',
    osVersion: '15',
    online: true,
  };
  const EMULATOR = READY.devices[0]!;
  const MAC = { android: 'ready', ios: 'ready', starting: null, iphonePlugged: true, devices: [] };
  const got = (device: object, iphonePlugged = false) => ({
    status: 'ready',
    device,
    android: 'ready',
    ios: 'ready',
    iphonePlugged,
  });
  const none = (status: string, iphonePlugged = false) => ({
    status,
    device: null,
    failed: null,
    android: 'no_device',
    ios: 'ready',
    iphonePlugged,
  });
  /** The id of the run the next request starts (the hub is told it when the run is bound). */
  const boundRun = (w: Awaited<ReturnType<typeof world>>): (() => string) => {
    const hub = w.bridge.hub;
    const bind = hub.bind.bind(hub);
    let runId = '';
    hub.bind = (input) => {
      runId = input.runId;
      return bind(input);
    };
    return () => runId;
  };
  const NO_PHONE = /^Takılı ve izinli Android telefon yok/;
  const NO_IOS = /^Ayse MacBook üzerinde iPhone simülatörü yok\./;

  /** Platform x kind: what the bridge is asked, what is accepted, what the person is told. */
  const rows: {
    name: string;
    platform: 'ios' | 'android' | 'any';
    kind: 'real' | 'virtual' | '';
    answer: (args: string[]) => object;
    asked: string[][];
    device: string | null;
    note: string | RegExp | null;
  }[] = [
    {
      name: 'ios + real: the simulator is accepted, with the note',
      platform: 'ios',
      kind: 'real',
      answer: () => got(SIM),
      asked: [['ios', 'real', '']],
      device: SIM.id,
      note: DEVICE_BRIDGE_REAL_IPHONE_NOTE,
    },
    {
      name: 'ios + real, an iPhone plugged: the same note, not the "plugged" one',
      platform: 'ios',
      kind: 'real',
      answer: () => got(SIM, true),
      asked: [['ios', 'real', '']],
      device: SIM.id,
      note: DEVICE_BRIDGE_REAL_IPHONE_NOTE,
    },
    {
      name: 'ios + real, no simulator: the iPhone sentence',
      platform: 'ios',
      kind: 'real',
      answer: () => ({ ...none('no_simulator', true), ios: 'no_simulator' }),
      asked: [['ios', 'real', '']],
      device: null,
      note: NO_IOS,
    },
    {
      name: 'ios + real, a bridge that says "no phone": still the iPhone sentence',
      platform: 'ios',
      kind: 'real',
      answer: () => none('no_phone'),
      asked: [['ios', 'real', '']],
      device: null,
      note: NO_IOS,
    },
    {
      name: 'ios + real, an Android device came back: the iPhone sentence',
      platform: 'ios',
      kind: 'real',
      answer: () => got(PHONE),
      asked: [['ios', 'real', '']],
      device: null,
      note: NO_IOS,
    },
    {
      name: 'any + real, no Android phone, an iPhone plugged: the iPhone simulator, with the note',
      platform: 'any',
      kind: 'real',
      answer: (args) => (args[0] === 'ios' ? got(SIM, true) : none('no_phone', true)),
      asked: [
        ['any', 'real', ''],
        ['ios', 'real', ''],
      ],
      device: SIM.id,
      note: DEVICE_BRIDGE_REAL_IPHONE_NOTE,
    },
    {
      name: 'any + real, iPhone plugged but no simulator: the iPhone sentence',
      platform: 'any',
      kind: 'real',
      answer: (args) =>
        args[0] === 'ios' ? { ...none('no_xcode', true), ios: 'no_xcode' } : none('no_phone', true),
      asked: [
        ['any', 'real', ''],
        ['ios', 'real', ''],
      ],
      device: null,
      note: NO_IOS,
    },
    {
      name: 'any + real, an Android phone plugged (and an iPhone): the phone, as before',
      platform: 'any',
      kind: 'real',
      answer: () => got(PHONE, true),
      asked: [['any', 'real', '']],
      device: PHONE.id,
      note: null,
    },
    {
      name: 'any + real, no phone and no iPhone plugged: Android sentence, as before',
      platform: 'any',
      kind: 'real',
      answer: () => none('no_phone'),
      asked: [['any', 'real', '']],
      device: null,
      note: NO_PHONE,
    },
    {
      name: 'android + real, no phone, an iPhone plugged: Android sentence, no second question',
      platform: 'android',
      kind: 'real',
      answer: () => none('no_phone', true),
      asked: [['android', 'real', '']],
      device: null,
      note: NO_PHONE,
    },
    {
      name: 'android + real, an emulator came back: refused, as before',
      platform: 'android',
      kind: 'real',
      answer: () => got(EMULATOR),
      asked: [['android', 'real', '']],
      device: null,
      note: NO_PHONE,
    },
    {
      name: 'any + real, a simulator came back unasked: refused, as before',
      platform: 'any',
      kind: 'real',
      answer: () => got(SIM),
      asked: [['any', 'real', '']],
      device: null,
      note: NO_PHONE,
    },
    {
      name: 'ios + virtual: the simulator, no note',
      platform: 'ios',
      kind: 'virtual',
      answer: () => got(SIM),
      asked: [['ios', 'virtual', '']],
      device: SIM.id,
      note: null,
    },
    {
      name: 'ios, kind not said: the simulator; an iPhone plugged gets the old note',
      platform: 'ios',
      kind: '',
      answer: () => got(SIM, true),
      asked: [['ios', '', '']],
      device: SIM.id,
      note: DEVICE_BRIDGE_IPHONE_NOTE,
    },
    {
      name: 'any, kind not said, no Android device, an iPhone plugged: no second question',
      platform: 'any',
      kind: '',
      answer: () => none('no_device', true),
      asked: [['any', '', '']],
      device: null,
      note: /Android telefon ya da emülatör yok/,
    },
    {
      name: 'android + virtual, a phone came back: refused, as before',
      platform: 'android',
      kind: 'virtual',
      answer: () => got(PHONE),
      asked: [['android', 'virtual', '']],
      device: null,
      note: /Android emülatörü yok/,
    },
  ];

  it('platform x kind: what the bridge is asked, what is accepted, what the person reads', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    const session = await w.connect(AYSE, hello(), MAC);
    let answer: (args: string[]) => object = () => ({});
    const loop = w.bridgeLoop(
      session,
      () => ({ body: '{}' }),
      (args) => JSON.stringify(answer(args)),
    );
    for (const [index, row] of rows.entries()) {
      const runId = 'r-431-' + index;
      const from = loop.seen.length;
      answer = row.answer;
      w.bridge.hub.bind({
        runId,
        userId: ayse,
        platform: row.platform,
        kind: row.kind,
        allowedOrigins: () => [],
      });
      await w.bridge.hub.prepare(runId);
      const info = w.bridge.hub.runInfo(runId)!;
      expect(
        loop.seen
          .slice(from)
          .filter((job) => job.kind === 'prepare')
          .map((job) => job.args),
        row.name,
      ).toEqual(row.asked);
      expect(info.device?.id ?? null, row.name).toBe(row.device);
      expect(info.blocked === null, row.name).toBe(row.device !== null);
      const note = w.bridge.runNote(runId);
      if (row.note === null || typeof row.note === 'string') expect(note, row.name).toBe(row.note);
      else expect(note, row.name).toMatch(row.note);
      expect(info.realOnSimulator, row.name).toBe(note === DEVICE_BRIDGE_REAL_IPHONE_NOTE);
      if (row.platform === 'ios') expect(note ?? '', row.name).not.toContain('Android');
      w.bridge.hub.release(runId);
      // The bridge let the device go before the next row asks for one.
      while (!loop.seen.slice(from).some((job) => job.kind === 'release'))
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await loop.stop();
  });

  it('Windows: an iPhone request needs a Mac, whatever kind was asked for', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    const pc = { ...hello('cccccccc-0431', 'Ayse PC'), bridge: 'windows/3', os: 'windows' };
    const session = await w.connect(AYSE, pc, {
      android: 'ready',
      ios: 'needs_mac',
      starting: null,
      iphonePlugged: false,
      devices: [PHONE],
    });
    const bind = (runId: string, platform: 'ios' | 'android' | 'any') =>
      w.bridge.hub.bind({ runId, userId: ayse, platform, kind: 'real', allowedOrigins: () => [] });
    expect(() => bind('r-win-ios', 'ios')).toThrow(/^iPhone testi Mac ister\./);
    // During a run (device.use), a real device asked for: the same sentence, and the run keeps
    // the phone it had. Even a bridge that answered "no phone" is not passed on as Android's.
    for (const [index, status] of ['needs_mac', 'no_phone'].entries()) {
      const runId = 'r-win-' + index;
      bind(runId, 'android');
      const loop = w.bridgeLoop(
        session,
        () => ({ body: '{}' }),
        (args) =>
          JSON.stringify(
            args[0] === 'ios'
              ? { status, device: null, android: 'ready', ios: 'needs_mac', iphonePlugged: false }
              : { status: 'ready', device: PHONE, android: 'ready', ios: 'needs_mac' },
          ),
      );
      const moved = await w.bridge.hub.use(runId, 'ios');
      expect(moved).toMatchObject({ ok: false, code: 'needs_mac' });
      expect(moved.ok ? '' : moved.message).toMatch(/^iPhone testi Mac ister\./);
      expect(w.bridge.hub.runInfo(runId)).toMatchObject({
        device: { id: PHONE.id },
        blocked: null,
        realOnSimulator: false,
      });
      w.bridge.hub.release(runId);
      await loop.stop();
      expect(loop.seen.filter((job) => job.kind === 'prepare').map((job) => job.args)).toEqual([
        ['android', 'real', ''],
        ['ios', 'real', ''],
        ['android', '', PHONE.id],
      ]);
    }
  });

  it('the model is told at the start of the run: say it first, do not move to Android', async () => {
    const TEXT = "Mac'e takılı fiziksel iPhone ile ilan ara";
    expect(platformOf(TEXT)).toBe('ios');
    expect(deviceKindOf(TEXT)).toBe('real');
    expect(DEVICE_BRIDGE_REAL_IPHONE_NOTE).toBe(
      "Gerçek iPhone'da test henüz yapılamıyor; bunun yerine iPhone simülatörü kullanıldı.",
    );
    const w = await world();
    const session = await w.connect(AYSE, hello(), { ...MAC, iphonePlugged: false });
    const loop = w.bridgeLoop(
      session,
      () => ({ body: '{}' }),
      () => JSON.stringify(got(SIM)),
    );
    const runId = boundRun(w);
    let after = '';
    let note: string | null = null;
    const { sent } = await w.ask(AYSE, 'mobile-test-expert', TEXT, async (input) => {
      await input.profile!.externalMcp!.launch();
      after = input.profile!.externalMcp!.promptAfterLaunch?.() ?? '';
      note = w.bridge.runNote(runId());
    });
    expect(sent.statusCode, sent.body).toBe(202);
    expect(note).toBe(DEVICE_BRIDGE_REAL_IPHONE_NOTE);
    expect(after).toContain(
      '## Cihaz notu (cihaz köprüsü)\n- ' + DEVICE_BRIDGE_REAL_IPHONE_MODEL_NOTE,
    );
    expect(after).toContain('Android cihaza geçme');
    expect(after).toContain('İLK cümlesi aynen şu olsun: "' + DEVICE_BRIDGE_REAL_IPHONE_NOTE + '"');
    await loop.stop();
    expect(loop.seen.filter((job) => job.kind === 'prepare').map((job) => job.args)).toEqual([
      ['ios', 'real', ''],
    ]);
    // An iPhone test that named no kind: nothing is added to the prompt.
    const session2 = await w.connect(AYSE, hello(), { ...MAC, iphonePlugged: false });
    const loop2 = w.bridgeLoop(
      session2,
      () => ({ body: '{}' }),
      () => JSON.stringify(got(SIM)),
    );
    let plainAfter = 'x';
    await w.ask(AYSE, 'mobile-test-expert', 'iPhone uygulamasında ilan ara', async (input) => {
      await input.profile!.externalMcp!.launch();
      plainAfter = input.profile!.externalMcp!.promptAfterLaunch?.() ?? '';
    });
    expect(plainAfter).not.toContain('Cihaz notu');
    expect(plainAfter).not.toContain('Gerçek iPhone');
    await loop2.stop();
  });

  it('device.use, Android phone to iPhone with a real device asked for: the simulator, and the note in the answer', async () => {
    const TEXT = 'Hem Androidde hem iPhoneda gerçek cihazda ilan ara';
    expect(platformOf(TEXT)).toBe('android');
    expect(deviceKindOf(TEXT)).toBe('real');
    const w = await world();
    const session = await w.connect(AYSE, hello(), { ...MAC, devices: [PHONE] });
    const loop = w.bridgeLoop(
      session,
      () => ({ body: '{}' }),
      (args) => JSON.stringify(args[0] === 'ios' ? got(SIM) : got(PHONE)),
    );
    const said: { text: string; isError?: boolean }[] = [];
    const notes: (string | null)[] = [];
    const runId = boundRun(w);
    let before = 'x';
    const { sent } = await w.ask(AYSE, 'mobile-test-expert', TEXT, async (input) => {
      await input.profile!.externalMcp!.launch();
      before = input.profile!.externalMcp!.promptAfterLaunch?.() ?? '';
      const tool = input.profile!.tools.find((spec) => spec.id === 'device.use')!;
      const use = (platform: string) =>
        tool.run({ platform }) as Promise<{ text: string; isError?: boolean }>;
      notes.push(w.bridge.runNote(runId()));
      said.push(await use('ios'));
      notes.push(w.bridge.runNote(runId()));
      said.push(await use('android'));
      notes.push(w.bridge.runNote(runId()));
    });
    expect(sent.statusCode, sent.body).toBe(202);
    // On the Android phone nothing is said.
    expect(before).not.toContain('Gerçek iPhone');
    expect(said[0]!.isError).toBeUndefined();
    expect(said[0]!.text).toContain('Etkin cihaz: iPhone 17 (iOS 26.1, simülatör)');
    expect(said[0]!.text).toContain(DEVICE_BRIDGE_REAL_IPHONE_MODEL_NOTE);
    expect(said[0]!.text).toContain('Android cihaza geçme');
    expect(said[1]!.text).toContain('Etkin cihaz: Galaxy S24 (Android 15, telefon)');
    expect(said[1]!.text).not.toContain('Gerçek iPhone');
    expect(notes).toEqual([null, DEVICE_BRIDGE_REAL_IPHONE_NOTE, null]);
    await loop.stop();
    expect(loop.seen.filter((job) => job.kind === 'prepare').map((job) => job.args)).toEqual([
      ['android', 'real', ''],
      ['ios', 'real', ''],
      ['android', 'real', ''],
    ]);
  });
});
