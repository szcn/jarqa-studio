/**
 * K-469 (final review, device line): a run that is over takes no part and no place in line; a
 * part left held by a run that no longer exists is let go; a computer that never says what it has
 * does not keep a test waiting without a word; the line keeps the order the tests came in; and a
 * move whose way back fails too says so. The bridges here are a few lines that answer jobs the
 * way the real one does. Synthetic data only.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { DeviceBridgeSessionRequest, DeviceBridgeState } from '@studio/contracts';
import { DEVICE_BRIDGE_ALIVE_MS, deviceQueueText } from '@studio/contracts';
import { DeviceBridge } from '../src/device-bridge/index.ts';
import { DeviceBridgeHub } from '../src/device-bridge/hub.ts';
import type { BridgeSession, HubOptions } from '../src/device-bridge/hub.ts';
import { deviceBridgeToolModule } from '../src/device-bridge/tools.ts';
import { onCleanup, waitFor } from './helpers.ts';

type Platform = 'android' | 'ios';
const id = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 32);
const EMULATOR = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel 8' };
const PHONE = { id: 'R58M1234', platform: 'android', kind: 'phone', name: 'Galaxy S23' };
const SIMULATOR = {
  id: '11111111-2222-3333-4444-555555555555',
  platform: 'ios',
  kind: 'simulator',
  name: 'iPhone 17',
};
type Device = Omit<DeviceBridgeState['devices'][number], 'osVersion' | 'online'>;
const device = (of: object): DeviceBridgeState['devices'][number] => ({
  ...(of as Device),
  osVersion: '15',
  online: true,
});
const state = (
  platform: Platform | null,
  given: Partial<Omit<DeviceBridgeState, 'devices'>> & { devices?: object[] } = {},
): DeviceBridgeState => {
  const devices = given.devices ?? [
    ...(platform === 'ios' ? [] : [EMULATOR]),
    ...(platform === 'android' ? [] : [SIMULATOR]),
  ];
  return {
    android: platform === 'ios' ? 'no_device' : 'ready',
    ios: platform === 'android' ? 'no_simulator' : 'ready',
    starting: null,
    iphonePlugged: false,
    ...given,
    devices: devices.map(device),
  };
};

type Answer = (kind: string, args: string[]) => Promise<object | null> | object | null;
const TIMEOUTS = {
  cli: 900,
  screenshot: 900,
  prepare: 5000,
  release: 200,
  app: 900,
  return: 120,
  returnTick: 15,
};

/** Bridges that answer a hub's jobs until the test ends. */
function bridgesOf(hub: DeviceBridgeHub) {
  const stop = new AbortController();
  onCleanup(() => {
    stop.abort();
    hub.close();
  });
  /** One session of a computer: the whole of it, or one part. */
  const connect = (
    person: string,
    machine: string,
    part: Platform | null,
    given: {
      os?: DeviceBridgeSessionRequest['os'];
      /** Null: it has said nothing yet. */
      state?: DeviceBridgeState | null;
      answer?: Answer;
      /**
       * It asks for no work until `start()`. The real bridge opens its session, looks for its
       * devices, says what it has, and only then asks for work the first time.
       */
      late?: boolean;
    } = {},
  ) => {
    const of = id(machine);
    const opened = hub.open({ userId: person, name: person }, 'k-' + person, {
      protocol: 1,
      bridge: 'mac/4',
      computerId: part === 'ios' ? id(machine + ' ios') : of,
      computer: machine,
      os: given.os ?? 'macos',
      ...(part === null ? {} : { part: { of, platform: part } }),
    });
    if (!opened.ok) throw new Error(opened.reason);
    const session = hub.bySession(opened.session) as BridgeSession;
    const jobs: string[] = [];
    const answer: Answer =
      given.answer ??
      ((kind, args) => {
        if (kind !== 'prepare') return {};
        const ios = part === 'ios' || (part === null && args[0] === 'ios');
        const own = ios ? SIMULATOR : args[1] === 'real' ? PHONE : EMULATOR;
        return { status: 'ready', device: device(own), android: 'ready', ios: 'ready' };
      });
    let away = false;
    const start = (): void =>
      void (async () => {
        while (!stop.signal.aborted && !away) {
          if (hub.bySession(opened.session) === null) return;
          const next = await hub.next(session, 'action', stop.signal);
          if (next === null) continue;
          const [job = '', kind = '', ...rest] = next.split(' ');
          const args = rest.map((word) => Buffer.from(word.slice(1), 'base64').toString('utf8'));
          jobs.push([kind, ...args].join(' ').trim());
          const said = await answer(kind, args);
          if (said === null || kind === 'close') continue;
          const { exit = 0, ...body } = said as { exit?: number };
          hub.result(session, job, {
            exit,
            stderr: '',
            body: Buffer.from(JSON.stringify(body), 'utf8'),
          });
        }
      })();
    if (given.late !== true) start();
    const say = (told: DeviceBridgeState): void => hub.setState(session, told);
    if (given.state !== null) say(given.state ?? state(part));
    return {
      jobs,
      say,
      session,
      start,
      /** One request of the bridge, as any of them: Studio sees that the computer is there. */
      seen: () => hub.bySession(opened.session),
      /** The bridge goes away by itself (the computer sleeps). */
      leave: () => {
        away = true;
        hub.leave(session);
      },
      prepares: () => jobs.filter((job) => job.startsWith('prepare')),
    };
  };
  return { connect };
}

/** The hub with short times. */
function rig({ timeouts, ...options }: Partial<HubOptions> = {}) {
  const events: string[] = [];
  const hub = new DeviceBridgeHub({
    keyAlive: () => true,
    pollMs: 40,
    timeouts: { ...TIMEOUTS, ...timeouts },
    onEvent: (event) => events.push(event.type),
    ...options,
  });
  const { connect } = bridgesOf(hub);
  const bind = (
    runId: string,
    person: string,
    platform: Platform | 'any',
    more: Partial<Parameters<DeviceBridgeHub['bind']>[0]> = {},
  ) =>
    hub.bind({
      runId,
      userId: person,
      conversationId: 'c-' + runId,
      platform,
      allowedOrigins: () => [],
      ...more,
    });
  const driven = async (runId: string): Promise<string | null> => {
    await hub.prepare(runId);
    return hub.runInfo(runId)?.device?.id ?? null;
  };
  const busy = (person: string) => hub.view(person).computers[0]!.busyPlatforms;
  /** How often a part was let go because the run that held it no longer exists. */
  const stale = () => events.filter((type) => type === 'stale').length;
  return { hub, events, connect, bind, driven, busy, stale };
}
const soon = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

/** An Android part with a plugged phone and no emulator; it answers once the gate is open. */
const slowNoEmulator = () => {
  const gate = Promise.withResolvers<void>();
  const answer: Answer = async (kind) => {
    if (kind !== 'prepare') return {};
    await gate.promise;
    return { status: 'no_emulator', device: null, android: 'ready', ios: 'no_simulator' };
  };
  return { open: gate.resolve, answer };
};

describe('K-469: a run that is over takes nothing', () => {
  it('stopped while its part looks for a device: the other part is not taken, and the next iPhone test starts', async () => {
    const r = rig();
    const { open, answer } = slowNoEmulator();
    const android = r.connect('ayse', 'Ayse Mac', 'android', {
      state: state('android', { devices: [PHONE] }),
      answer,
    });
    const ios = r.connect('ayse', 'Ayse Mac', 'ios', {
      state: state('ios', { ios: 'startable', devices: [] }),
    });
    r.bind('stopped', 'ayse', 'any', { kind: 'virtual' });
    const prepared = r.hub.prepare('stopped');
    await waitFor(() => android.jobs.length === 1);
    expect(android.jobs[0]).toBe('prepare android virtual');
    // The person stops the test; only then the bridge says that it has no emulator.
    r.hub.release('stopped');
    open();
    await prepared;
    await soon(60);
    expect(r.hub.bound('stopped')).toBe(false);
    expect(r.busy('ayse')).toEqual([]);
    expect(ios.prepares()).toEqual([]);
    r.bind('next', 'ayse', 'ios');
    expect(r.hub.waiting('next')).toBe(false);
    expect(await r.driven('next')).toBe(SIMULATOR.id);
    // Nothing was left to clean up afterwards: the run never took the part.
    expect(r.stale()).toBe(0);
  });

  it('the same while another test has the other part: it does not join the line', async () => {
    const r = rig();
    const { open, answer } = slowNoEmulator();
    const android = r.connect('ayse', 'Ayse Mac', 'android', {
      state: state('android', { devices: [PHONE] }),
      answer,
    });
    r.connect('ayse', 'Ayse Mac', 'ios', {
      state: state('ios', { ios: 'startable', devices: [] }),
    });
    r.bind('ios', 'ayse', 'ios');
    expect(await r.driven('ios')).toBe(SIMULATOR.id);
    r.bind('stopped', 'ayse', 'any', { kind: 'virtual' });
    const prepared = r.hub.prepare('stopped');
    await waitFor(() => android.jobs.length === 1);
    r.hub.release('stopped');
    open();
    await prepared;
    await soon(60);
    expect(r.hub.waitingConversations()).toEqual([]);
    // The one that really waits is the first in line, and gets the part when it comes free.
    r.bind('next', 'ayse', 'ios');
    expect(r.hub.lineOf('c-next')).toMatchObject({ ahead: 0, holder: { conversationId: 'c-ios' } });
    r.hub.release('ios');
    await waitFor(() => !r.hub.waiting('next'));
    expect(await r.driven('next')).toBe(SIMULATOR.id);
    expect(r.busy('ayse')).toEqual(['ios']);
    expect(r.stale()).toBe(0);
  });

  it('stopped while device.use is under way: the other part is not taken', async () => {
    const r = rig();
    r.connect('ayse', 'Ayse Mac', 'android');
    const ios = r.connect('ayse', 'Ayse Mac', 'ios');
    r.bind('r', 'ayse', 'android');
    expect(await r.driven('r')).toBe(EMULATOR.id);
    const moving = r.hub.use('r', 'ios');
    r.hub.release('r');
    expect(await moving).toMatchObject({ ok: false });
    await soon(60);
    expect(r.busy('ayse')).toEqual([]);
    expect(ios.prepares()).toEqual([]);
    r.bind('next', 'ayse', 'ios');
    expect(r.hub.waiting('next')).toBe(false);
    expect(r.stale()).toBe(0);
  });

  it('stopped on its way back from a move that came to nothing: both parts are free', async () => {
    const r = rig();
    const back = Promise.withResolvers<void>();
    const android = r.connect('ayse', 'Ayse Mac', 'android', {
      answer: async (kind, args) => {
        if (kind !== 'prepare') return {};
        // The way back asks for the device it had by its id.
        if (args[2] === EMULATOR.id) await back.promise;
        return { status: 'ready', device: device(EMULATOR), android: 'ready', ios: 'ready' };
      },
    });
    const ios = r.connect('ayse', 'Ayse Mac', 'ios', {
      answer: (kind) => {
        if (kind !== 'prepare') return {};
        // The second test that asks finds no simulator any more.
        return ios.prepares().length === 1
          ? { status: 'ready', device: device(SIMULATOR), android: 'ready', ios: 'ready' }
          : { status: 'no_simulator', device: null, android: 'no_device', ios: 'no_simulator' };
      },
    });
    r.bind('x', 'ayse', 'ios');
    expect(await r.driven('x')).toBe(SIMULATOR.id);
    r.bind('r', 'ayse', 'android');
    expect(await r.driven('r')).toBe(EMULATOR.id);
    const moving = r.hub.use('r', 'ios');
    await waitFor(() => r.hub.waiting('r'));
    r.hub.release('x');
    // No iPhone for it: it goes back, and is stopped while the Android part gets its device again.
    await waitFor(() => android.prepares().length === 2);
    r.hub.release('r');
    back.resolve();
    expect(await moving).toMatchObject({ ok: false });
    await soon(60);
    expect(r.busy('ayse')).toEqual([]);
    expect(r.hub.waitingConversations()).toEqual([]);
    r.bind('a', 'ayse', 'android');
    r.bind('i', 'ayse', 'ios');
    expect([r.hub.waiting('a'), r.hub.waiting('i')]).toEqual([false, false]);
    expect(r.stale()).toBe(0);
  });

  it('a part still held by a run that no longer exists is let go, and that is said once', async () => {
    const r = rig();
    r.connect('ayse', 'Ayse Mac', 'android');
    const ios = r.connect('ayse', 'Ayse Mac', 'ios');
    // A hold nobody gives back, by a way this test does not know: written straight into the part.
    (ios.session.computer as { runId: string | null }).runId = 'ghost';
    expect(r.busy('ayse')).toEqual(['ios']);
    r.bind('next', 'ayse', 'ios');
    expect(r.hub.waiting('next')).toBe(false);
    expect(await r.driven('next')).toBe(SIMULATOR.id);
    expect(r.busy('ayse')).toEqual(['ios']);
    await soon(80);
    expect(r.stale()).toBe(1);
    expect(r.hub.runInfo('next')!.blocked).toBeNull();
  });

  it('the same for a test that already waits: the line moves on at the next beat', async () => {
    const r = rig();
    const mac = r.connect('ayse', 'Ayse Mac', 'android');
    r.bind('first', 'ayse', 'android');
    expect(await r.driven('first')).toBe(EMULATOR.id);
    r.bind('next', 'ayse', 'android');
    expect(r.hub.waiting('next')).toBe(true);
    // The run that has the device vanishes without letting go of it.
    (mac.session.computer as { runId: string | null }).runId = 'ghost';
    await waitFor(() => !r.hub.waiting('next'));
    expect(await r.driven('next')).toBe(EMULATOR.id);
    expect(r.stale()).toBe(1);
  });
});

describe('K-469: a free computer that has not said what it has', () => {
  const silent = async () => {
    const r = rig();
    const mac = r.connect('ayse', 'Ayse Mac', null, { state: null });
    r.bind('first', 'ayse', 'android');
    expect(await r.driven('first')).toBe(EMULATOR.id);
    r.bind('second', 'ayse', 'android');
    expect(r.hub.waiting('second')).toBe(true);
    r.hub.release('first');
    return { r, mac };
  };

  it('the test in line is told why it waits, and one that comes now does not pass it', async () => {
    const { r, mac } = await silent();
    expect(r.hub.view('ayse').computers[0]).toMatchObject({ connected: true, busy: false });
    expect(r.hub.waiting('second')).toBe(true);
    expect(r.hub.lineOf('c-second')).toMatchObject({
      ahead: 0,
      silent: true,
      stopped: false,
      holder: { conversationId: null },
    });
    r.bind('third', 'ayse', 'android');
    expect([r.hub.waiting('second'), r.hub.waiting('third')]).toEqual([true, true]);
    expect(r.hub.lineOf('c-third')).toMatchObject({ ahead: 1, silent: true });
    // It says what it has: they start in the order they came.
    mac.say(state(null));
    expect([r.hub.waiting('second'), r.hub.waiting('third')]).toEqual([false, true]);
    expect(r.hub.lineOf('c-third')).toMatchObject({
      ahead: 0,
      holder: { conversationId: 'c-second' },
    });
    expect(r.hub.lineOf('c-third')).not.toHaveProperty('silent');
    r.hub.release('second');
    await waitFor(() => !r.hub.waiting('third'));
    expect(r.hub.runInfo('third')!.blocked).toBeNull();
  });

  it('does not wait for ever: after the time a lost computer gets it ends with the reason', async () => {
    const { r } = await silent();
    await waitFor(() => !r.hub.waiting('second'));
    const { blocked } = r.hub.runInfo('second')!;
    expect(blocked).toMatchObject({ code: 'disconnected' });
    expect(blocked!.message).toContain('Ayse Mac');
    expect(blocked!.message).toContain('cihazlarını bildirmedi');
    expect(r.hub.waitingConversations()).toEqual([]);
  });
});

describe('K-469: the line keeps the order the tests came in', () => {
  it('a stopped test’s device is ready: it goes to the test in line at once, not to one that comes now', async () => {
    // The beat of the line is long here: nothing below may depend on it.
    const r = rig({ timeouts: { returnTick: 400, release: 20 } });
    const gate = Promise.withResolvers<void>();
    const mac = r.connect('ayse', 'Ayse Mac', 'android', {
      answer: async (kind) => {
        if (kind !== 'prepare') return {};
        if (mac.prepares().length === 1) await gate.promise;
        return { status: 'ready', device: device(EMULATOR), android: 'ready', ios: 'ready' };
      },
    });
    r.bind('stopped', 'ayse', 'android');
    void r.hub.prepare('stopped');
    await waitFor(() => mac.jobs.length === 1);
    r.hub.release('stopped');
    r.bind('next', 'ayse', 'android');
    expect(r.hub.waiting('next')).toBe(true);
    expect(r.hub.lineOf('c-next')).toMatchObject({ stopped: true });
    gate.resolve();
    await waitFor(() => mac.jobs.includes('release'));
    r.bind('late', 'ayse', 'android');
    expect([r.hub.waiting('next'), r.hub.waiting('late')]).toEqual([false, true]);
    expect(r.hub.lineOf('c-late')).toMatchObject({
      ahead: 0,
      holder: { conversationId: 'c-next' },
    });
  });

  it('a run that moves to the other platform does not pass the test that waits for it', async () => {
    const r = rig();
    r.connect('ayse', 'Ayse Mac', 'android');
    // The iPhone part has not said yet what it has.
    const ios = r.connect('ayse', 'Ayse Mac', 'ios', { state: null });
    r.bind('i1', 'ayse', 'ios');
    expect(await r.driven('i1')).toBe(SIMULATOR.id);
    r.bind('i2', 'ayse', 'ios');
    r.bind('r', 'ayse', 'android');
    expect(await r.driven('r')).toBe(EMULATOR.id);
    r.hub.release('i1');
    expect(r.hub.waiting('i2')).toBe(true);
    const moving = r.hub.use('r', 'ios');
    await soon(20);
    ios.say(state('ios'));
    expect([r.hub.waiting('i2'), r.hub.waiting('r')]).toEqual([false, true]);
    expect(r.hub.lineOf('c-r')).toMatchObject({ moving: true, holder: { conversationId: 'c-i2' } });
    r.hub.release('i2');
    expect(await moving).toMatchObject({ ok: true, device: { id: SIMULATOR.id } });
  });
});

describe('K-469: device.use, when the app cannot be installed', () => {
  const NOTES = {
    id: 'app-notes-ios',
    platform: 'ios' as const,
    name: 'Notes',
    package: 'com.example.notes',
    version: '1.0',
    build: '1',
    sha256: 'a'.repeat(64),
    uploadedBy: null,
  };
  /** A run on the Android part whose iPhone gets an app that cannot be installed. */
  const world = async (returns: boolean) => {
    const bridge = new DeviceBridge({
      keys: { holds: () => true } as never,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined } as never,
      guards: () => 'off',
      origin: () => 'http://127.0.0.1:0',
      hub: { keyAlive: () => true, pollMs: 40, timeouts: TIMEOUTS },
      testApps: () => ({ get: () => NOTES, list: () => [NOTES] }),
    });
    const { connect } = bridgesOf(bridge.hub);
    const android = connect('ayse', 'Ayse Mac', 'android', {
      answer: (kind, args) => {
        if (kind !== 'prepare') return {};
        // The way back asks for the emulator by its id: it is gone by then.
        return args[2] === EMULATOR.id && !returns
          ? { status: 'start_failed', device: null, android: 'start_failed', ios: 'no_simulator' }
          : { status: 'ready', device: device(EMULATOR), android: 'ready', ios: 'ready' };
      },
    });
    const ios = connect('ayse', 'Ayse Mac', 'ios', {
      answer: (kind) =>
        kind === 'prepare'
          ? { status: 'ready', device: device(SIMULATOR), android: 'ready', ios: 'ready' }
          : kind === 'app'
            ? { status: 'failed', reason: 'space', detail: '' }
            : {},
    });
    const run = bridge.attach({
      runId: 'r',
      userId: 'ayse',
      conversationId: 'c-r',
      text: 'Android emülatöründe Notes uygulamasını test et',
      allowedOrigins: () => [],
    });
    await run.prepare(new AbortController().signal);
    expect(run.device()).toMatchObject({ id: EMULATOR.id });
    const tool = deviceBridgeToolModule(() => bridge).build({ runId: 'r' } as never)[
      'device.use'
    ]!()!;
    const said = (await tool.run({ platform: 'ios' })) as { text: string; isError?: boolean };
    return { bridge, run, said, android, ios };
  };

  it('and the way back fails too: the tool says what happened, and the run is blocked with it', async () => {
    const { bridge, run, said, ios } = await world(false);
    expect(ios.jobs.some((job) => job.startsWith('app '))).toBe(true);
    expect(said.isError).toBe(true);
    expect(said.text).not.toContain('önceki cihazla sürüyor');
    expect(said.text).toContain('yer kalmamış');
    expect(said.text).toContain('Önceki cihaza da dönülemedi');
    expect(run.blocked()).toContain('Önceki cihaza da dönülemedi');
    expect(bridge.hub.runInfo('r')!.blocked).toMatchObject({ code: 'app_failed' });
  });

  it('and the way back works: the run goes on with the device it had', async () => {
    const { run, said } = await world(true);
    expect(said.isError).toBe(true);
    expect(said.text).toContain('yer kalmamış');
    expect(said.text).toContain('koşu önceki cihazla sürüyor');
    expect(run.blocked()).toBeNull();
    expect(run.device()).toMatchObject({ id: EMULATOR.id });
  });

  it('the sentence of a test that waits for a computer that has not said what it has', async () => {
    const bridge = new DeviceBridge({
      keys: { holds: () => true } as never,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined } as never,
      guards: () => 'off',
      origin: () => 'http://127.0.0.1:0',
      hub: { keyAlive: () => true, pollMs: 40, timeouts: TIMEOUTS },
    });
    const { connect } = bridgesOf(bridge.hub);
    connect('ayse', 'Ayse Mac', null, { state: null });
    const bind = (runId: string) =>
      bridge.hub.bind({
        runId,
        userId: 'ayse',
        conversationId: 'c-' + runId,
        platform: 'android',
        allowedOrigins: () => [],
      });
    bind('first');
    await bridge.hub.prepare('first');
    bind('second');
    expect(bridge.queueOf('c-second')!.message).toContain('başka bir testin sürüyor');
    bridge.hub.release('first');
    const queue = bridge.queueOf('c-second')!;
    expect(queue).toMatchObject({ ahead: 0, reason: 'device', device: { holder: null } });
    expect(queue.message).toContain('cihazlarını henüz bildirmedi');
    expect(queue.message).not.toContain('başka bir testin sürüyor');
    // No name in the sentence: everybody who may read the line reads it.
    expect(queue.message).not.toContain('Ayse Mac');
  });
});

describe('K-469: a person with two computers, the line keeps its order', () => {
  it('one that has just connected and not said what it has is not taken by a test that comes now', async () => {
    const r = rig();
    r.connect('ayse', 'Ayse Mac', null);
    r.bind('h', 'ayse', 'android');
    expect(await r.driven('h')).toBe(EMULATOR.id);
    r.bind('l', 'ayse', 'android');
    expect(r.hub.waiting('l')).toBe(true);
    // The second computer as the real bridge connects: the session first, its devices a moment
    // later, and no request for work before that.
    const pc = r.connect('ayse', 'Ayse PC', null, { os: 'windows', state: null, late: true });
    r.bind('b', 'ayse', 'android');
    expect([r.hub.waiting('l'), r.hub.waiting('b')]).toEqual([true, true]);
    pc.say(state('android'));
    pc.start();
    expect([r.hub.waiting('l'), r.hub.waiting('b')]).toEqual([false, true]);
    expect(r.hub.runInfo('l')!.computer).toBe('Ayse PC');
    expect(await r.driven('l')).toBe(EMULATOR.id);
    r.hub.release('h');
    await waitFor(() => !r.hub.waiting('b'));
    expect(r.hub.runInfo('b')!.computer).toBe('Ayse Mac');
  });

  it('one that is heard again after a silence goes to the test in line, not to one that comes just then', async () => {
    let now = Date.parse('2027-01-01T08:00:00Z');
    const r = rig({ now: () => now });
    r.connect('ayse', 'Ayse Mac', null);
    // The second computer said what it has, and then was not heard for longer than a computer
    // counts as connected.
    const pc = r.connect('ayse', 'Ayse PC', null, { os: 'windows', late: true });
    now += DEVICE_BRIDGE_ALIVE_MS + 1000;
    r.bind('h', 'ayse', 'android');
    r.bind('l', 'ayse', 'android');
    expect(r.hub.runInfo('h')!.computer).toBe('Ayse Mac');
    expect(r.hub.waiting('l')).toBe(true);
    // Its next request, and in the same moment a new test.
    pc.seen();
    r.bind('b', 'ayse', 'android');
    expect([r.hub.waiting('l'), r.hub.waiting('b')]).toEqual([false, true]);
    expect(r.hub.runInfo('l')!.computer).toBe('Ayse PC');
  });
});

describe('K-469: the computer is free again without a beat of the line', () => {
  /** A test that was stopped while the bridge was busy with its device, and one in line behind it. */
  const stoppedAhead = async (
    first: (gate: Promise<void>) => Promise<object | null>,
    timeouts: Partial<Record<keyof typeof TIMEOUTS, number>> = {},
  ) => {
    // The beat is far away: whatever moves the line here is not the beat.
    const r = rig({ timeouts: { returnTick: 5000, release: 20, ...timeouts } });
    const gate = Promise.withResolvers<void>();
    const mac = r.connect('ayse', 'Ayse Mac', 'android', {
      answer: (kind) => {
        if (kind !== 'prepare') return {};
        return mac.prepares().length === 1
          ? first(gate.promise)
          : { status: 'ready', device: device(EMULATOR), android: 'ready', ios: 'ready' };
      },
    });
    r.bind('stopped', 'ayse', 'android');
    void r.hub.prepare('stopped');
    await waitFor(() => mac.jobs.length === 1);
    r.hub.release('stopped');
    r.bind('next', 'ayse', 'android');
    expect(r.hub.waiting('next')).toBe(true);
    expect(r.hub.lineOf('c-next')).toMatchObject({ stopped: true });
    return { r, open: gate.resolve };
  };

  it('the bridge answers the stopped test’s job: the test in line has the computer at once', async () => {
    const { r, open } = await stoppedAhead(async (gate) => {
      await gate;
      return { status: 'ready', device: device(EMULATOR), android: 'ready', ios: 'ready' };
    });
    open();
    await soon(60);
    expect(r.hub.waiting('next')).toBe(false);
    expect(await r.driven('next')).toBe(EMULATOR.id);
  });

  it('the stopped test’s job runs out of time at the bridge: the same', async () => {
    const { r } = await stoppedAhead(() => new Promise<null>(() => undefined), { prepare: 80 });
    await soon(200);
    expect(r.hub.waiting('next')).toBe(false);
  });

  it('the bridge asks for work again without an answer to that job: the same', async () => {
    const { r, open } = await stoppedAhead(async (gate) => {
      await gate;
      return null;
    });
    open();
    await soon(60);
    expect(r.hub.waiting('next')).toBe(false);
    expect(await r.driven('next')).toBe(EMULATOR.id);
  });
});

describe('K-469: stopped while a device is asked for', () => {
  it('on the part it moves to: what the next test has by then is not taken from it', async () => {
    const r = rig({ timeouts: { returnTick: 5000, release: 20 } });
    r.connect('ayse', 'Ayse Mac', 'android');
    const gate = Promise.withResolvers<void>();
    const ios = r.connect('ayse', 'Ayse Mac', 'ios', {
      answer: async (kind) => {
        if (kind !== 'prepare') return {};
        if (ios.prepares().length > 1)
          return { status: 'ready', device: device(SIMULATOR), android: 'ready', ios: 'ready' };
        await gate.promise;
        return { status: 'no_simulator', device: null, android: 'no_device', ios: 'no_simulator' };
      },
    });
    r.bind('r', 'ayse', 'android');
    expect(await r.driven('r')).toBe(EMULATOR.id);
    const moving = r.hub.use('r', 'ios');
    await waitFor(() => ios.prepares().length === 1);
    expect(r.busy('ayse')).toEqual(['android', 'ios']);
    r.hub.release('r');
    expect(r.busy('ayse')).toEqual([]);
    r.bind('next', 'ayse', 'ios');
    expect(r.hub.waiting('next')).toBe(true);
    // The bridge answers only now, and with "no such device here".
    gate.resolve();
    expect(await moving).toMatchObject({ ok: false });
    await soon(40);
    expect(r.hub.waiting('next')).toBe(false);
    expect(r.busy('ayse')).toEqual(['ios']);
    r.bind('third', 'ayse', 'ios');
    expect(r.hub.waiting('third')).toBe(true);
    expect(r.hub.lineOf('c-third')).toMatchObject({ holder: { conversationId: 'c-next' } });
    expect(r.stale()).toBe(0);
  });

  it('a second time, as the iPhone ("on my phone", only an iPhone is plugged): nothing is taken', async () => {
    const r = rig();
    const gate = Promise.withResolvers<void>();
    const mac = r.connect('ayse', 'Ayse Mac', null, {
      state: state(null, { iphonePlugged: true }),
      answer: async (kind, args) => {
        if (kind !== 'prepare') return {};
        if (args[0] !== 'ios')
          return {
            status: 'no_phone',
            device: null,
            android: 'ready',
            ios: 'ready',
            iphonePlugged: true,
          };
        await gate.promise;
        return { status: 'ready', device: device(SIMULATOR), android: 'ready', ios: 'ready' };
      },
    });
    r.bind('p', 'ayse', 'any', { kind: 'real' });
    const prepared = r.hub.prepare('p');
    await waitFor(() => mac.prepares().length === 2);
    expect(mac.prepares()).toEqual(['prepare any real', 'prepare ios real']);
    r.hub.release('p');
    gate.resolve();
    await prepared;
    await soon(40);
    expect(r.hub.bound('p')).toBe(false);
    expect(r.hub.view('ayse').computers[0]).toMatchObject({ busy: false });
    expect(r.hub.waitingConversations()).toEqual([]);
    r.bind('next', 'ayse', 'android');
    expect(r.hub.waiting('next')).toBe(false);
    expect(r.stale()).toBe(0);
  });
});

describe('K-469: a test that waits while its computer or device is away is told so', () => {
  const chat = () => {
    const bridge = new DeviceBridge({
      keys: { holds: () => true } as never,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined } as never,
      guards: () => 'off',
      origin: () => 'http://127.0.0.1:0',
      hub: { keyAlive: () => true, pollMs: 40, timeouts: { ...TIMEOUTS, return: 400 } },
    });
    const { connect } = bridgesOf(bridge.hub);
    const bind = (runId: string, platform: Platform) =>
      bridge.hub.bind({
        runId,
        userId: 'ayse',
        conversationId: 'c-' + runId,
        platform,
        allowedOrigins: () => [],
      });
    return { bridge, connect, bind };
  };
  // What the hub waits here (400 ms), said in whole seconds.
  const away = { seconds: 1 };

  it('the device of the computer it looks at is gone: the sentence, then the usual one, then the end', async () => {
    const { bridge, connect, bind } = chat();
    const mac = connect('ayse', 'Ayse Mac', null);
    bind('h', 'android');
    await bridge.hub.prepare('h');
    bind('l', 'android');
    const usual = deviceQueueText({ platform: 'android', ahead: 0 });
    expect(bridge.queueOf('c-l')!.message).toBe(usual);
    // The emulator was closed, and the bridge says that it has no Android device any more.
    mac.say(state(null, { android: 'no_device', devices: [SIMULATOR] }));
    const queue = bridge.queueOf('c-l')!;
    expect(queue).toMatchObject({ ahead: 0, reason: 'device', device: { holder: null } });
    expect(queue.message).toBe(deviceQueueText({ platform: 'android', ahead: 0, away }));
    expect(queue.message).toContain('bağlı değil ya da Android cihazı görünmüyor');
    expect(queue.message).not.toContain('Ayse Mac');
    // It is back in time: the usual sentence again.
    mac.say(state(null));
    expect(bridge.queueOf('c-l')!.message).toBe(usual);
    // It is gone for good: the wait ends with the reason, and nothing is in line.
    mac.say(state(null, { android: 'no_device', devices: [SIMULATOR] }));
    await waitFor(() => !bridge.hub.waiting('l'));
    expect(bridge.queueOf('c-l')).toBeNull();
    expect(bridge.hub.runInfo('l')!.blocked).toMatchObject({ code: 'no_android' });
  });

  it('the part of the other platform lost its connection while a run moves there: the sentence', async () => {
    const { bridge, connect, bind } = chat();
    connect('ayse', 'Ayse Mac', 'android');
    const ios = connect('ayse', 'Ayse Mac', 'ios');
    bind('both', 'android');
    await bridge.hub.prepare('both');
    ios.leave();
    const moving = bridge.hub.use('both', 'ios');
    await soon(40);
    expect(bridge.hub.waiting('both')).toBe(true);
    const queue = bridge.queueOf('c-both')!;
    expect(queue).toMatchObject({
      ahead: 0,
      reason: 'device',
      device: { platform: 'ios', holder: null },
    });
    expect(queue.message).toBe(deviceQueueText({ platform: 'ios', ahead: 0, moving: true, away }));
    expect(queue.message).toContain('Testin iPhone bölümü sırada');
    // It comes back: the run goes on there, and nothing waits.
    connect('ayse', 'Ayse Mac', 'ios');
    expect(await moving).toMatchObject({ ok: true, device: { id: SIMULATOR.id } });
    expect(bridge.queueOf('c-both')).toBeNull();
  });
});
