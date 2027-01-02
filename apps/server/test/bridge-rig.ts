/**
 * The device bridge's rig: a shared installation (`deployment: 'pod'`) with the mobile agents, people who
 * connect a "bridge" over HTTP (a few lines that answer jobs the way the real one does), and a
 * scripted provider. Synthetic data only.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { expect } from 'vitest';
import type { Logger } from '../src/logger.ts';
import type { RuntimeEvent, TurnInput } from '../src/providers/types.ts';
import type { InspectResult } from '../src/test-apps/inspect.ts';
import { agentChat, agentMd, FIXTURE_SKILLS, writeLibrary } from './agent-helpers.ts';
import { idle } from './chat-helpers.ts';
import type { StartOptions } from './chat-helpers.ts';
import { FakeBrowser, FakeHttp } from './execution-fakes.ts';
import { tempDir } from './helpers.ts';

export const AYSE = 'ayse@example.test';
export const BORA = 'bora@example.test';
export const DEVICE = 'emulator-5554';
export const dev = (...args: string[]) => [...args, '--device', DEVICE];
export const web = (who: string) => ({ 'x-forwarded-email': who });
export const bearer = (token: string) => ({ authorization: 'Bearer ' + token });
export const BRIDGE = '/api/device-bridge';

export const hello = (computerId = 'aaaaaaaa-0001', computer = 'Ayse MacBook') => ({
  protocol: 1,
  bridge: 'mac/2',
  computerId,
  computer,
  os: 'macos',
  osVersion: '27.0',
  mobilecli: '1.0.32',
});
export const READY = {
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

export const MOBILE_AGENTS = {
  'mobile-test-expert': agentMd('mobile-test-expert', {
    tools: ['skill.read', 'run.start', 'run.case', 'run.finish'],
    capabilities: ['mobile_testing'],
    skills: ['test-design'],
  }),
  'ui-test-expert': agentMd('ui-test-expert', { tools: ['skill.read'], skills: ['test-design'] }),
  // Düzeltme 8: the agent people talk to by default; it hands the work out and drives no device.
  'qa-orchestrator': agentMd('qa-orchestrator', { tools: ['agent.run'] }),
};

/** What a bridge answers a job with. */
type Reply = { exit?: number; body?: string | Buffer; stderr?: string };

export async function world(
  options: {
    keysFile?: boolean;
    guards?: 'on' | 'off';
    logger?: Logger;
    onEvent?: (event: { type: string; detail?: string }) => void;
    now?: () => number;
    /** K-391: the hub's own time limits (ms), on top of the short ones below. */
    timeouts?: Record<string, number>;
    /** K-466: more of the configuration (the cap on agent runs, the memory). */
    config?: StartOptions['config'];
    /** How long an answer may be silent (ms). */
    engineTimeouts?: StartOptions['engineTimeouts'];
    /** K-391: what the uploaded file "is" (the real reader has its own test). */
    inspect?: (filePath: string, fileName: string) => Promise<InspectResult>;
  } = {},
) {
  const dataDir = tempDir();
  const keysFile = path.join(dataDir, 'mcp-keys.json');
  const { app, provider, events } = await agentChat({
    dataDir,
    libraryDir: writeLibrary(MOBILE_AGENTS, FIXTURE_SKILLS),
    skillModePlaywright: () => null,
    // A run that is started here finds its environment; nothing leaves this machine.
    execution: {
      browser: new FakeBrowser(),
      http: new FakeHttp(),
      probe: () => Promise.resolve(true),
    },
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    ...(options.engineTimeouts !== undefined ? { engineTimeouts: options.engineTimeouts } : {}),
    config: {
      deployment: 'pod',
      identityHeader: 'x-forwarded-email',
      delegateSecret: 'kume-mcp-ortak-sirri-0123456789',
      mcpPublicUrl: 'https://studio.example.test/mcp',
      guards: options.guards ?? 'off',
      ...(options.keysFile === false ? {} : { mcpKeysFile: keysFile }),
      ...options.config,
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
    answer: (kind: string, args: string[]) => Reply | null | Promise<Reply | null>,
    lane = 'action',
  ) => {
    const next = await call('GET', BRIDGE + '/next?lane=' + lane, bearer(session));
    if (next.statusCode !== 200)
      return { status: next.statusCode, kind: null, args: [] as string[] };
    const [id = '', kind = '', ...rest] = next.body.split(' ');
    const args = rest.map((word) => Buffer.from(word.slice(1), 'base64').toString('utf8'));
    const reply = await answer(kind, args);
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
    prepare?: (args: string[]) => string | Promise<string>,
  ) => {
    const seen: { kind: string; args: string[] }[] = [];
    let stop = false;
    const done = (async () => {
      while (!stop) {
        const got = await serve(session, async (kind, args) => {
          seen.push({ kind, args });
          if (kind === 'prepare') return { body: (await prepare?.(args)) ?? prepared };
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
    provider,
    events,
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
