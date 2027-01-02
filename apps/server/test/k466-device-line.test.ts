/**
 * K-466: an iPhone and an Android test of one person run at the same time on one Mac (the bridge
 * connects it as two parts), everybody's tests run on their own computer, and a second test of the
 * same platform waits in line instead of being refused. The bridges here are a few lines that
 * answer jobs the way the real one does. Synthetic data only.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { DeviceBridgeSessionRequest, DeviceBridgeState } from '@studio/contracts';
import { DEVICE_BRIDGE_PARALLEL_NOTE, deviceBridgeText } from '@studio/contracts';
import { DeviceBridgeHub } from '../src/device-bridge/hub.ts';
import type { BridgeSession, HubOptions } from '../src/device-bridge/hub.ts';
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

/** The hub with short times, and bridges that answer until the test ends. */
function rig({ timeouts, ...options }: Partial<HubOptions> = {}) {
  const stop = new AbortController();
  const events: string[] = [];
  const hub = new DeviceBridgeHub({
    keyAlive: () => true,
    pollMs: 40,
    timeouts: {
      cli: 900,
      screenshot: 900,
      prepare: 900,
      release: 200,
      app: 900,
      return: 120,
      returnTick: 15,
      ...timeouts,
    },
    onEvent: (event) => events.push(event.type),
    ...options,
  });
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
      bridge?: string;
      os?: DeviceBridgeSessionRequest['os'];
      /** Null: it has said nothing yet. */
      state?: DeviceBridgeState | null;
      answer?: Answer;
      computerId?: string;
    } = {},
  ) => {
    const of = id(machine);
    const opened = hub.open({ userId: person, name: person }, 'k-' + person, {
      protocol: 1,
      bridge: given.bridge ?? 'mac/4',
      computerId: given.computerId ?? (part === 'ios' ? id(machine + ' ios') : of),
      computer: machine,
      os: given.os ?? 'macos',
      ...(part === null ? {} : { part: { of, platform: part } }),
    });
    if (!opened.ok) throw new Error(opened.reason);
    const session = hub.bySession(opened.session) as BridgeSession;
    const jobs: string[] = [];
    let away = false;
    let asks = 0;
    const answer: Answer =
      given.answer ??
      ((kind, args) => {
        if (kind !== 'prepare') return {};
        const ios = part === 'ios' || (part === null && args[0] === 'ios');
        const own = ios ? SIMULATOR : args[1] === 'real' ? PHONE : EMULATOR;
        return { status: 'ready', device: device(own), android: 'ready', ios: 'ready' };
      });
    void (async () => {
      while (!stop.signal.aborted && !away) {
        if (hub.bySession(opened.session) === null) return;
        asks += 1;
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
    const say = (told: DeviceBridgeState): void => hub.setState(session, told);
    if (given.state !== null) say(given.state ?? state(part));
    return {
      jobs,
      say,
      /** How often it has asked for work: with every ask the hub sees that it is there. */
      asks: () => asks,
      /** The bridge stops asking (the computer sleeps). */
      leave: () => {
        away = true;
        hub.leave(session);
      },
    };
  };
  const mac = (person: string, machine: string) => ({
    android: connect(person, machine, 'android'),
    ios: connect(person, machine, 'ios'),
  });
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
  return { hub, events, connect, mac, bind, driven };
}
/** A clock that moves on at every look: two moments are never the same. */
const clock = () => {
  let now = Date.parse('2027-01-01T08:00:00Z');
  return () => (now += 5);
};
const tap = (on: { id: string }) => ['io', 'tap', '10,20', '--device', on.id];
const soon = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

describe('K-466: an iPhone and an Android test at the same time', () => {
  it('each runs on its own part of the same Mac, and neither ends the other', async () => {
    const r = rig();
    const mac = r.mac('ayse', 'Ayse Mac');
    const android = r.bind('a', 'ayse', 'android');
    const ios = r.bind('i', 'ayse', 'ios');
    expect([android.computer, ios.computer]).toEqual(['Ayse Mac', 'Ayse Mac']);
    expect([r.hub.waiting('a'), r.hub.waiting('i')]).toEqual([false, false]);
    expect(await Promise.all([r.driven('a'), r.driven('i')])).toEqual([EMULATOR.id, SIMULATOR.id]);
    const done = await Promise.all([
      r.hub.exec(android.token, tap(EMULATOR)),
      r.hub.exec(ios.token, tap(SIMULATOR)),
    ]);
    expect(done.map((one) => one?.exit)).toEqual([0, 0]);
    // A run reaches its own device only.
    expect((await r.hub.exec(android.token, tap(SIMULATOR)))?.exit).toBe(126);
    expect(mac.android.jobs).toEqual(['prepare android', 'cli ' + tap(EMULATOR).join(' ')]);
    expect(mac.ios.jobs).toEqual(['prepare ios', 'cli ' + tap(SIMULATOR).join(' ')]);

    // One computer on the screen, with both platforms at work.
    const view = r.hub.view('ayse');
    expect(view.computers).toHaveLength(1);
    expect(view.computers[0]).toMatchObject({
      computerId: id('Ayse Mac'),
      computer: 'Ayse Mac',
      connected: true,
      busy: true,
      busyPlatforms: ['android', 'ios'],
      android: 'ready',
      ios: 'ready',
      parallel: true,
    });
    expect(view.computers[0]!.devices.map((one) => one.id)).toEqual([EMULATOR.id, SIMULATOR.id]);
    expect(view.computers[0]!.parallelAfterUpdate).toBeUndefined();
    expect(r.hub.connectedCount()).toBe(1);

    r.hub.release('a');
    await soon();
    expect(mac.android.jobs.at(-1)).toBe('release');
    expect(mac.ios.jobs).not.toContain('release');
    expect((await r.hub.exec(ios.token, tap(SIMULATOR)))?.exit).toBe(0);
    expect(r.hub.view('ayse').computers[0]!.busyPlatforms).toEqual(['ios']);
  });

  it("everybody's tests run on their own computer, whoever else is at work", async () => {
    const r = rig();
    r.mac('ayse', 'Ayse Mac');
    r.mac('bora', 'Bora Mac');
    const bound = (['ayse', 'bora'] as const).flatMap((person) =>
      (['android', 'ios'] as const).map((platform) => r.bind(person + platform, person, platform)),
    );
    expect(bound.map((one) => one.computer)).toEqual([
      'Ayse Mac',
      'Ayse Mac',
      'Bora Mac',
      'Bora Mac',
    ]);
    for (const run of ['ayseandroid', 'ayseios', 'boraandroid', 'boraios'])
      expect(r.hub.waiting(run), run).toBe(false);
    // The third of one person waits for that person's own, and is told only about it.
    r.bind('third', 'bora', 'android');
    expect(r.hub.lineOf('c-third')).toMatchObject({
      ahead: 0,
      computer: 'Bora Mac',
      holder: { conversationId: 'c-boraandroid', platform: 'android' },
    });
    expect(r.hub.view('ayse').computers.map((one) => one.computer)).toEqual(['Ayse Mac']);
  });

  it('a request that names no platform gets the one it would get if nothing else ran', async () => {
    const r = rig();
    const mac = r.mac('ayse', 'Ayse Mac');
    r.bind('first', 'ayse', 'any');
    // Nothing between the two: Android, as the bridge itself would choose.
    expect(await r.driven('first')).toBe(EMULATOR.id);
    // The iPhone is free, but the same request does not change its platform for that.
    r.bind('second', 'ayse', 'any');
    expect(r.hub.lineOf('c-second')).toMatchObject({ platform: 'android', moving: false });
    r.hub.release('first');
    expect(await r.driven('second')).toBe(EMULATOR.id);
    // With another computer of theirs free for that platform it does not wait.
    r.connect('ayse', 'Ayse PC', null, {
      bridge: 'windows/3',
      os: 'windows',
      state: state('android', { ios: 'needs_mac', android: 'startable', devices: [] }),
    });
    expect(r.bind('third', 'ayse', 'any').computer).toBe('Ayse PC');
    expect(r.hub.waiting('third')).toBe(false);
    r.bind('fourth', 'ayse', 'any');
    expect(r.hub.waiting('fourth')).toBe(true);
    // The Mac has no Android device any more: now the iPhone is what it would get, and it is free.
    mac.android.say(state('android', { android: 'no_device', devices: [] }));
    expect(r.hub.waiting('fourth')).toBe(false);
    expect(await r.driven('fourth')).toBe(SIMULATOR.id);
  });

  it('what is ready goes before what has to be started; a plugged phone before both', async () => {
    const r = rig();
    const mac = r.mac('ayse', 'Ayse Mac');
    mac.android.say(state('android', { android: 'startable', devices: [] }));
    r.bind('ready', 'ayse', 'any');
    expect(await r.driven('ready')).toBe(SIMULATOR.id);
    // Waits for the iPhone: the emulator would have to be started first.
    r.bind('next', 'ayse', 'any');
    expect(r.hub.lineOf('c-next')).toMatchObject({ platform: 'ios' });
    r.hub.release('next');
    r.hub.release('ready');
    mac.android.say(state('android', { devices: [PHONE] }));
    r.bind('phone', 'ayse', 'any');
    await r.driven('phone');
    expect(mac.android.jobs.at(-1)).toBe('prepare android');
  });

  it('a plugged phone is used whichever of their computers it is plugged into', async () => {
    const r = rig({ now: clock() });
    const desk = r.mac('ayse', 'Masa');
    const pc = r.connect('ayse', 'Ayse PC', null, {
      bridge: 'windows/3',
      os: 'windows',
      state: state('android', { ios: 'needs_mac' }),
    });
    /** The computer a request gets when the other one was used last. */
    const gets = (last: string, ...want: [Platform | 'any', { kind?: 'real' | 'virtual' }?]) => {
      r.bind('last', 'ayse', 'android', { computerId: id(last) });
      r.hub.release('last');
      const { computer } = r.bind('run', 'ayse', ...want);
      r.hub.release('run');
      return computer;
    };
    // No phone anywhere: the one used last.
    expect(gets('Masa', 'any')).toBe('Masa');
    expect(gets('Ayse PC', 'any')).toBe('Ayse PC');
    pc.say(state('android', { ios: 'needs_mac', devices: [PHONE] }));
    for (const platform of ['any', 'android'] as const) {
      expect(gets('Masa', platform)).toBe('Ayse PC');
      expect(gets('Masa', platform, { kind: 'real' })).toBe('Ayse PC');
      // An emulator is asked for: the computer that has one running.
      expect(gets('Ayse PC', platform, { kind: 'virtual' })).toBe('Masa');
    }
    expect(gets('Ayse PC', 'ios')).toBe('Masa');
    desk.android.say(state('android', { devices: [PHONE] }));
    pc.say(state('android', { ios: 'needs_mac' }));
    expect(gets('Ayse PC', 'any')).toBe('Masa');
    expect(gets('Ayse PC', 'android')).toBe('Masa');
    // It is at work there: a free emulator of theirs does not wait for it.
    r.bind('phone', 'ayse', 'android', { kind: 'real' });
    expect(r.bind('other', 'ayse', 'any').computer).toBe('Ayse PC');
  });

  it('two old computers: the platform that is meant is waited for there too', async () => {
    const r = rig();
    r.connect('ayse', 'Ayse PC', null, {
      bridge: 'windows/3',
      os: 'windows',
      state: state('android', { ios: 'needs_mac' }),
    });
    r.connect('ayse', 'Eski Mac', null, {
      bridge: 'mac/3',
      state: state(null, { android: 'no_device', devices: [SIMULATOR] }),
    });
    r.bind('ios', 'ayse', 'ios');
    expect(r.hub.runInfo('ios')!.computer).toBe('Eski Mac');
    r.hub.release('ios');
    expect(r.bind('first', 'ayse', 'any').computer).toBe('Eski Mac');
    r.bind('second', 'ayse', 'any');
    expect(r.hub.lineOf('c-second')).toMatchObject({ computer: 'Eski Mac' });
    expect(r.bind('android', 'ayse', 'android').computer).toBe('Ayse PC');
  });

  it('"on my phone" means the plugged iPhone when there is no Android phone, also when it waits', async () => {
    const r = rig();
    const mac = r.mac('ayse', 'Ayse Mac');
    // Neither is plugged: the Android part is asked, and its bridge says what is missing.
    r.bind('none', 'ayse', 'any', { kind: 'real' });
    await r.driven('none');
    expect(mac.android.jobs.splice(0)).toEqual(['prepare android real']);
    r.hub.release('none');
    await soon();
    expect(mac.android.jobs.splice(0)).toEqual(['release']);
    mac.ios.say(state('ios', { iphonePlugged: true }));
    r.bind('first', 'ayse', 'any', { kind: 'real' });
    expect(await r.driven('first')).toBe(SIMULATOR.id);
    expect(r.hub.runInfo('first')).toMatchObject({ realOnSimulator: true });
    expect(mac.ios.jobs.at(-1)).toBe('prepare ios real');
    // The Android part is free, but it has no phone: this one waits for the iPhone's turn.
    r.bind('second', 'ayse', 'any', { kind: 'real' });
    expect(r.hub.waiting('second')).toBe(true);
    expect(mac.android.jobs).toEqual([]);
    r.hub.release('first');
    expect(await r.driven('second')).toBe(SIMULATOR.id);
    r.hub.release('second');

    // With a phone on the cable Android is meant, and nothing waits.
    mac.android.say(state('android', { devices: [EMULATOR, PHONE] }));
    r.bind('third', 'ayse', 'any', { kind: 'real' });
    expect(await r.driven('third')).toBe(PHONE.id);
    expect(mac.android.jobs).toEqual(['prepare android real']);
  });

  it('a device nobody named is looked for on the other part too, when this one has none', async () => {
    const r = rig();
    // A phone is plugged, so Android says "ready"; whether there is an emulator only the bridge knows.
    const android = r.connect('ayse', 'Ayse Mac', 'android', {
      state: state('android', { devices: [PHONE] }),
      answer: (kind) =>
        kind === 'prepare'
          ? { status: 'no_emulator', device: null, android: 'ready', ios: 'no_simulator' }
          : {},
    });
    const ios = r.connect('ayse', 'Ayse Mac', 'ios', {
      state: state('ios', { ios: 'startable', devices: [] }),
    });
    r.bind('run', 'ayse', 'any', { kind: 'virtual' });
    expect(await r.driven('run')).toBe(SIMULATOR.id);
    expect(r.hub.runInfo('run')!.blocked).toBeNull();
    expect([android.jobs[0], ios.jobs[0]]).toEqual([
      'prepare android virtual',
      'prepare ios virtual',
    ]);
    // The Android part is free again.
    expect(r.hub.view('ayse').computers[0]!.busyPlatforms).toEqual(['ios']);
    // Named: the sentence says what is missing, and nothing else is tried.
    r.bind('named', 'ayse', 'android', { kind: 'virtual' });
    await r.hub.prepare('named');
    expect(r.hub.runInfo('named')!.blocked!.code).toBe('no_emulator');
  });

  it('when another test has that part it waits there as a test that has not begun: with no limit', async () => {
    const r = rig({ timeouts: { move: 40 } });
    const android = r.connect('ayse', 'Ayse Mac', 'android', {
      state: state('android', { devices: [PHONE] }),
      answer: (kind) =>
        kind === 'prepare'
          ? { status: 'no_emulator', device: null, android: 'ready', ios: 'no_simulator' }
          : {},
    });
    // Neither has one that is on: Android is asked first, and only then is it known to have none.
    const ios = r.connect('ayse', 'Ayse Mac', 'ios', {
      state: state('ios', { ios: 'startable', devices: [] }),
    });
    r.bind('ios', 'ayse', 'ios');
    await r.driven('ios');
    expect(r.hub.runInfo('ios')!.waited).toBe(false);
    r.bind('run', 'ayse', 'any', { kind: 'virtual' });
    expect(r.hub.waiting('run')).toBe(false);
    const device = r.driven('run');
    await soon(120);
    expect(android.jobs[0]).toBe('prepare android virtual');
    // Longer than a run that has begun may wait. Its sentence says "başlar", not "sürer".
    expect(r.hub.lineOf('c-run')).toMatchObject({
      platform: 'ios',
      moving: false,
      holder: { conversationId: 'c-ios' },
    });
    expect(r.hub.view('ayse').computers[0]!.busyPlatforms).toEqual(['ios']);
    r.hub.release('ios');
    expect(await device).toBe(SIMULATOR.id);
    expect(r.hub.runInfo('run')).toMatchObject({ blocked: null, waited: true });
    r.hub.release('run');

    // The wait comes to nothing: what is said is why it did, not what the first part had missed.
    r.bind('ios', 'ayse', 'ios');
    await r.driven('ios');
    r.bind('again', 'ayse', 'any', { kind: 'virtual' });
    expect(r.hub.waiting('again')).toBe(false);
    const none = r.driven('again');
    await soon();
    expect(r.hub.waiting('again')).toBe(true);
    android.leave();
    ios.leave();
    expect(await none).toBeNull();
    expect(r.hub.runInfo('again')!.blocked!.code).toBe('disconnected');
  });

  it('a computer that has not said yet what it has is not taken for one that has the platform meant', () => {
    const r = rig({ now: clock() });
    r.mac('ayse', 'Ayse Mac');
    const pc = r.connect('ayse', 'Yeni Mac', null, { bridge: 'mac/3', state: null });
    expect(r.bind('first', 'ayse', 'any').computer).toBe('Ayse Mac');
    // Android is meant; whether the new computer would give that is not known yet.
    r.bind('second', 'ayse', 'any');
    expect(r.hub.lineOf('c-second')).toMatchObject({ computer: 'Ayse Mac', platform: 'android' });
    // It connected later, but the other one is in use: that is the one used last, so Android.
    pc.say(state(null, { android: 'no_device', devices: [SIMULATOR] }));
    expect(r.hub.waiting('second')).toBe(true);
    pc.say(state(null));
    expect(r.hub.waiting('second')).toBe(false);
    expect(r.hub.runInfo('second')!.computer).toBe('Yeni Mac');
    // Nothing else is connected: then it is asked, as before.
    r.connect('bora', 'Bora Mac', null, { bridge: 'mac/3', state: null });
    expect(r.bind('only', 'bora', 'any').computer).toBe('Bora Mac');
  });

  it('a device chosen by hand is looked for on the part that has it', async () => {
    const r = rig();
    const mac = r.mac('ayse', 'Ayse Mac');
    const machineId = id('Ayse Mac');
    r.bind('sim', 'ayse', 'any', { computerId: machineId, deviceId: SIMULATOR.id });
    expect(await r.driven('sim')).toBe(SIMULATOR.id);
    expect(mac.ios.jobs).toEqual(['prepare any  ' + SIMULATOR.id]);
    r.bind('emu', 'ayse', 'any', { computerId: machineId, deviceId: EMULATOR.id });
    expect(r.hub.waiting('emu')).toBe(false);
    // The same device again: it waits for that device, whatever else is free.
    r.hub.release('emu');
    r.bind('again', 'ayse', 'any', { computerId: machineId, deviceId: SIMULATOR.id });
    expect(r.hub.waiting('again')).toBe(true);
    expect(r.hub.lineOf('c-again')).toMatchObject({ platform: 'ios' });
    // What a part lists counts before what its name looks like.
    const iphone = { ...SIMULATOR, id: '00008120-000A1D2E3F40', kind: 'phone', name: 'iPhone 16' };
    mac.ios.say(state('ios', { devices: [SIMULATOR, iphone] }));
    r.hub.release('again');
    r.hub.release('sim');
    r.bind('listed', 'ayse', 'any', { computerId: machineId, deviceId: iphone.id });
    await r.hub.prepare('listed');
    expect(mac.ios.jobs.at(-1)).toBe('prepare any  ' + iphone.id);
  });
});

describe('K-466: the line', () => {
  it('a second test of the same platform waits, and starts by itself in the order they came', async () => {
    let now = Date.parse('2027-01-01T08:00:00Z');
    const r = rig({ now: () => now });
    const mac = r.mac('ayse', 'Ayse Mac');
    r.bind('one', 'ayse', 'android');
    await r.driven('one');
    const two = r.bind('two', 'ayse', 'android');
    now += 1000;
    r.bind('three', 'ayse', 'android');
    expect(r.hub.waitingConversations()).toEqual(['c-two', 'c-three']);
    expect(r.hub.lineOf('c-one')).toBeNull();
    expect(r.hub.lineOf('c-two')).toEqual({
      ahead: 0,
      since: '2027-01-01T08:00:00.000Z',
      platform: 'android',
      computer: 'Ayse Mac',
      holder: { conversationId: 'c-one', platform: 'android' },
      stopped: false,
      afterUpdate: false,
      moving: false,
    });
    expect(r.hub.lineOf('c-three')).toMatchObject({ ahead: 1 });
    // Nothing of a run that waits reaches the device the other one drives.
    const command = r.hub.exec(two.token, tap(EMULATOR));
    await soon();
    expect(mac.android.jobs).toEqual(['prepare android']);

    const turn = r.hub.turn('two');
    r.hub.release('one');
    await turn;
    expect(r.hub.waiting('two')).toBe(false);
    expect((await command)?.exit).toBe(0);
    expect(mac.android.jobs).toEqual([
      'prepare android',
      'release',
      'prepare android',
      'cli ' + tap(EMULATOR).join(' '),
    ]);
    expect(r.hub.lineOf('c-three')).toMatchObject({
      ahead: 0,
      holder: { conversationId: 'c-two' },
    });
    r.hub.release('two');
    expect(r.hub.waiting('three')).toBe(false);
    expect(r.hub.waitingConversations()).toEqual([]);
  });

  it('the place counts only the tests that wait for the same device', () => {
    const r = rig();
    r.mac('ayse', 'Ayse Mac');
    r.mac('bora', 'Bora Mac');
    const all = [
      ['ayse', 'android'],
      ['ayse', 'ios'],
      ['bora', 'android'],
    ] as const;
    for (const turn of [1, 2, 3])
      for (const [person, platform] of all) r.bind(person + platform + turn, person, platform);
    expect(all.map(([who, on]) => r.hub.lineOf('c-' + who + on + '2')?.ahead)).toEqual([0, 0, 0]);
    expect(all.map(([who, on]) => r.hub.lineOf('c-' + who + on + '3')?.ahead)).toEqual([1, 1, 1]);
  });

  it('a test that is stopped while it waits leaves the line and touches nothing', async () => {
    const r = rig();
    const mac = r.mac('ayse', 'Ayse Mac');
    r.bind('one', 'ayse', 'ios');
    await r.driven('one');
    r.bind('two', 'ayse', 'ios');
    r.bind('three', 'ayse', 'ios');
    const turn = r.hub.turn('two');
    r.hub.release('two');
    await turn;
    expect(r.hub.bound('two')).toBe(false);
    expect(r.hub.lineOf('c-three')).toMatchObject({ ahead: 0 });
    await soon();
    expect(mac.ios.jobs).toEqual(['prepare ios']);
    // Stopped before it even asked for its turn.
    r.hub.release('three');
    await r.hub.turn('three');
    expect(r.hub.waitingConversations()).toEqual([]);
    r.hub.release('one');
    expect(r.hub.view('ayse').computers[0]!.busy).toBe(false);
  });

  it('is told about only when it changed, and the last word is that nobody waits', async () => {
    let told = 0;
    const r = rig({ onLine: () => (told += 1) });
    r.mac('ayse', 'Ayse Mac');
    r.bind('one', 'ayse', 'android');
    expect(told).toBe(0);
    r.bind('two', 'ayse', 'android');
    expect(told).toBeGreaterThan(0);
    r.hub.release('one');
    const after = told;
    await soon(60);
    // Nobody waits: nothing looks at the line every second any more.
    expect(told).toBe(after);
  });

  it('an old bridge still runs one test at a time: the other platform waits and is told what helps', () => {
    const r = rig();
    r.connect('ayse', 'Ayse Mac', null, { bridge: 'mac/3' });
    r.bind('one', 'ayse', 'android');
    r.bind('two', 'ayse', 'ios');
    expect(r.hub.lineOf('c-two')).toMatchObject({
      platform: 'ios',
      holder: { platform: 'android' },
      afterUpdate: true,
    });
    // The same platform waits with a new bridge too: nothing to paste.
    r.bind('three', 'ayse', 'android');
    expect(r.hub.lineOf('c-three')).toMatchObject({ ahead: 1, afterUpdate: false });
    expect(r.hub.view('ayse').computers[0]).toMatchObject({
      parallel: false,
      parallelAfterUpdate: true,
      busyPlatforms: ['android'],
    });
    // A Mac whose memory holds one device, and Windows, have nothing to update.
    r.connect('bora', 'Bora Mac', null);
    r.connect('bora', 'Bora PC', null, { bridge: 'windows/3', os: 'windows' });
    for (const computer of r.hub.view('bora').computers)
      expect(computer.parallelAfterUpdate, computer.computer).toBeUndefined();
  });

  it('with two computers the free one is used; an iPhone test waits for the Mac', async () => {
    const r = rig();
    r.mac('ayse', 'Ayse Mac');
    r.connect('ayse', 'Ayse PC', null, {
      bridge: 'windows/3',
      os: 'windows',
      state: state('android', { ios: 'needs_mac' }),
    });
    r.bind('ios', 'ayse', 'ios');
    const first = r.bind('first', 'ayse', 'android');
    const second = r.bind('second', 'ayse', 'android');
    expect([first.computer, second.computer].sort()).toEqual(['Ayse Mac', 'Ayse PC']);
    // Before, a busy Mac and a free Windows computer answered "iPhone tests need a Mac".
    expect(r.hub.refusal('ayse', { platform: 'ios' })).toBeNull();
    r.bind('ios2', 'ayse', 'ios');
    expect(r.hub.lineOf('c-ios2')).toMatchObject({ computer: 'Ayse Mac', platform: 'ios' });
    // Whichever comes free first takes the one that waits.
    r.bind('third', 'ayse', 'android');
    expect(r.hub.waiting('third')).toBe(true);
    const pc = first.computer === 'Ayse PC' ? 'first' : 'second';
    r.hub.release(pc);
    expect(r.hub.waiting('third')).toBe(false);
    expect(r.hub.runInfo('third')!.computer).toBe('Ayse PC');
    expect(r.hub.waiting('ios2')).toBe(true);
  });

  it('a computer that connects meanwhile takes the test once it has said what it has', async () => {
    const r = rig();
    r.connect('ayse', 'Ayse Mac', null, { bridge: 'mac/3' });
    r.bind('one', 'ayse', 'ios');
    r.bind('two', 'ayse', 'ios');
    const pc = r.connect('ayse', 'Ayse PC', null, {
      bridge: 'windows/3',
      os: 'windows',
      state: null,
    });
    await soon();
    expect(r.hub.waiting('two')).toBe(true);
    pc.say(state('android', { ios: 'needs_mac' }));
    expect(r.hub.waiting('two')).toBe(true);
    const second = r.connect('ayse', 'Ikinci Mac', 'ios', { state: null });
    expect(r.hub.waiting('two')).toBe(true);
    second.say(state('ios'));
    expect(r.hub.waiting('two')).toBe(false);
    expect(r.hub.runInfo('two')!.computer).toBe('Ikinci Mac');
  });

  it('when the computer goes away the wait ends with the sentence, after the time a test gets', async () => {
    const r = rig();
    const mac = r.connect('ayse', 'Ayse Mac', null, { bridge: 'mac/3' });
    r.bind('one', 'ayse', 'android');
    r.bind('two', 'ayse', 'android');
    const turn = r.hub.turn('two');
    mac.leave();
    await soon(40);
    expect(r.hub.waiting('two')).toBe(true);
    await turn;
    expect(r.hub.runInfo('two')!.blocked).toEqual({
      code: 'disconnected',
      message: deviceBridgeText('disconnected', { computer: 'Ayse Mac' }),
    });
    expect(r.hub.waitingConversations()).toEqual([]);
    // Nothing is asked of a device for it any more.
    await r.hub.prepare('two');
    expect(r.hub.runInfo('two')!.device).toBeNull();
  });

  it('a request nobody could ever take is still refused at once', () => {
    const r = rig();
    r.connect('ayse', 'Ayse PC', null, {
      bridge: 'windows/3',
      os: 'windows',
      state: state('android', { ios: 'needs_mac' }),
    });
    r.bind('one', 'ayse', 'android');
    expect(() => r.bind('two', 'ayse', 'ios')).toThrow(/^iPhone testi Mac ister\./);
    // The same before the computer has said anything.
    r.connect('bora', 'Bora PC', null, { bridge: 'windows/3', os: 'windows', state: null });
    expect(() => r.bind('three', 'bora', 'ios')).toThrow(/^iPhone testi Mac ister\./);
    expect(r.hub.refusal('ceren', { platform: 'any' })!.code).toBe('not_connected');
  });

  it('shutting down ends every wait', async () => {
    const r = rig();
    r.mac('ayse', 'Ayse Mac');
    r.bind('one', 'ayse', 'android');
    r.bind('two', 'ayse', 'android');
    const turn = r.hub.turn('two');
    r.hub.close();
    await turn;
    expect(r.hub.runInfo('two')).toBeNull();
  });
});

describe('K-466: a test that was stopped while its device was being started', () => {
  /** A bridge that is at the device until `ready`: it takes no other job meanwhile. */
  const starting = () => {
    const ready = Promise.withResolvers<void>();
    const answer: Answer = async (kind, args) => {
      if (kind !== 'prepare') return {};
      await ready.promise;
      const own = args[0] === 'ios' ? SIMULATOR : EMULATOR;
      return { status: 'ready', device: device(own), android: 'ready', ios: 'ready' };
    };
    return { ready: ready.resolve, answer };
  };
  /** A run that is stopped once the bridge has begun to start its device. */
  const stopped = async (
    r: ReturnType<typeof rig>,
    on: { jobs: string[] },
    platform: Platform | 'any' = 'android',
  ) => {
    r.bind('stopped', 'ayse', platform);
    void r.hub.prepare('stopped');
    await waitFor(() => on.jobs.length === 1);
    r.hub.release('stopped');
  };

  it('the next ones wait in line, are told why, and the computer hears that it is over', async () => {
    const r = rig({ timeouts: { prepare: 5000, release: 20 } });
    const { ready, answer } = starting();
    const mac = r.connect('ayse', 'Ayse Mac', 'android', { answer });
    await stopped(r, mac);
    r.bind('next', 'ayse', 'android');
    r.bind('third', 'ayse', 'android');
    const line = { platform: 'android', computer: 'Ayse Mac', stopped: true, moving: false };
    const holder = { conversationId: null, platform: 'android' };
    expect(r.hub.lineOf('c-next')).toMatchObject({ ...line, holder, ahead: 0 });
    expect(r.hub.lineOf('c-third')).toMatchObject({ ...line, holder, ahead: 1 });
    // Longer than a goodbye may take once the bridge has it.
    await soon(80);
    expect(r.hub.waiting('next')).toBe(true);
    ready();
    expect(await r.driven('next')).toBe(EMULATOR.id);
    expect(mac.jobs).toEqual(['prepare android', 'release', 'prepare android']);
    expect(r.hub.lineOf('c-third')).toMatchObject({
      ahead: 0,
      stopped: false,
      holder: { conversationId: 'c-next' },
    });
  });

  it('another computer of theirs that is free is used at once', async () => {
    const r = rig({ timeouts: { prepare: 5000 }, now: clock() });
    const { answer } = starting();
    const desk = r.connect('ayse', 'Masa', 'android', { answer });
    r.connect('ayse', 'Ayse PC', null, {
      bridge: 'windows/3',
      os: 'windows',
      state: state('android', { ios: 'needs_mac' }),
    });
    r.bind('last', 'ayse', 'android', { computerId: id('Masa') });
    r.hub.release('last');
    await waitFor(() => desk.jobs.length === 1);
    desk.jobs.length = 0;
    await stopped(r, desk);
    expect(r.bind('next', 'ayse', 'android').computer).toBe('Ayse PC');
    expect(r.hub.waiting('next')).toBe(false);
  });

  it('a test that goes on with that platform waits for it in line too', async () => {
    const r = rig({ timeouts: { prepare: 5000 } });
    const { ready, answer } = starting();
    const android = r.connect('ayse', 'Ayse Mac', 'android', { answer });
    r.connect('ayse', 'Ayse Mac', 'ios');
    await stopped(r, android);
    r.bind('both', 'ayse', 'ios');
    expect(await r.driven('both')).toBe(SIMULATOR.id);
    const use = r.hub.use('both', 'android');
    await waitFor(() => r.hub.waiting('both'));
    expect(r.hub.lineOf('c-both')).toMatchObject({
      platform: 'android',
      holder: { conversationId: null, platform: 'android' },
      stopped: true,
      moving: true,
    });
    ready();
    expect(await use).toMatchObject({ ok: true, device: { id: EMULATOR.id } });
  });

  it('the same while an app is being put on its device, for as long as a lost computer gets', async () => {
    const r = rig();
    const mac = r.connect('ayse', 'Ayse Mac', 'android', {
      answer: (kind) =>
        kind === 'app'
          ? new Promise(() => undefined)
          : { status: 'ready', device: device(EMULATOR), android: 'ready', ios: 'ready' },
    });
    r.bind('stopped', 'ayse', 'android');
    await r.driven('stopped');
    const app = { id: 'app_1', sha256: 'a'.repeat(64), package: 'com.example.notes' };
    void r.hub.installApp('stopped', { ...app, platform: 'android' });
    await waitFor(() => mac.jobs.length === 2);
    r.hub.release('stopped');
    r.bind('next', 'ayse', 'android');
    expect(r.hub.lineOf('c-next')).toMatchObject({
      holder: { conversationId: null, platform: 'android' },
      stopped: true,
    });
    await waitFor(() => !r.hub.waiting('next'));
  });

  it('on a computer with an old bridge: what it starts is named only when it is known', async () => {
    for (const [asked, platform] of [
      ['ios', 'ios'],
      ['any', null],
    ] as const) {
      const r = rig({ timeouts: { prepare: 5000 } });
      const old = r.connect('ayse', 'Ayse Mac', null, {
        bridge: 'mac/3',
        answer: starting().answer,
      });
      await stopped(r, old, asked);
      r.bind('next', 'ayse', 'android');
      expect(r.hub.lineOf('c-next')).toMatchObject({
        platform: 'android',
        holder: { conversationId: null, platform },
        stopped: true,
        afterUpdate: platform === 'ios',
      });
    }
  });
});

describe('K-466: one run that needs both platforms', () => {
  it('moves to the other part, and what it leaves goes to the one that waits', async () => {
    const r = rig();
    const mac = r.mac('ayse', 'Ayse Mac');
    const both = r.bind('both', 'ayse', 'android');
    await r.driven('both');
    r.bind('next', 'ayse', 'android');
    expect(r.hub.waiting('next')).toBe(true);
    const moved = await r.hub.use('both', 'ios');
    expect(moved).toMatchObject({ ok: true, device: { id: SIMULATOR.id } });
    // Not before it is known that the run stays there.
    expect(r.hub.waiting('next')).toBe(true);
    r.hub.settle('both');
    expect(r.hub.waiting('next')).toBe(false);
    expect(await r.driven('next')).toBe(EMULATOR.id);
    // Its commands go to the new device from now on, and only there.
    expect((await r.hub.exec(both.token, tap(SIMULATOR)))?.exit).toBe(0);
    expect((await r.hub.exec(both.token, tap(EMULATOR)))?.exit).toBe(126);
    expect(mac.android.jobs).toEqual(['prepare android', 'release', 'prepare android']);
    r.hub.release('both');
    r.hub.release('next');
    expect(r.hub.view('ayse').computers[0]!.busy).toBe(false);
  });

  it('goes back to the device it had although somebody waits for it', async () => {
    const r = rig();
    const mac = r.mac('ayse', 'Ayse Mac');
    const both = r.bind('both', 'ayse', 'android');
    await r.driven('both');
    r.bind('next', 'ayse', 'android');
    await r.hub.use('both', 'ios');
    const back = await r.hub.use('both', 'android', EMULATOR.id);
    expect(back).toMatchObject({ ok: true, device: { id: EMULATOR.id } });
    r.hub.settle('both');
    expect(r.hub.waiting('next')).toBe(true);
    expect((await r.hub.exec(both.token, tap(EMULATOR)))?.exit).toBe(0);
    await soon();
    expect(mac.ios.jobs).toEqual(['prepare ios', 'release']);
    expect(r.hub.view('ayse').computers[0]!.busyPlatforms).toEqual(['android']);
    r.hub.settle('nobody');
  });

  it('waits for the other platform while another test has it, and holds nothing meanwhile', async () => {
    const r = rig();
    const mac = r.mac('ayse', 'Ayse Mac');
    const both = r.bind('both', 'ayse', 'android');
    await r.driven('both');
    r.bind('ios', 'ayse', 'ios');
    await r.driven('ios');
    const moving = r.hub.use('both', 'ios');
    await soon();
    expect(r.hub.lineOf('c-both')).toMatchObject({
      ahead: 0,
      platform: 'ios',
      computer: 'Ayse Mac',
      holder: { conversationId: 'c-ios', platform: 'ios' },
      moving: true,
    });
    // The Android device is somebody else's now: no frame and no command of this run goes there.
    expect(r.hub.view('ayse').computers[0]!.busyPlatforms).toEqual(['ios']);
    r.bind('next', 'ayse', 'android');
    expect(await r.driven('next')).toBe(EMULATOR.id);
    expect(await r.hub.frame('both')).toBeNull();
    const command = r.hub.exec(both.token, tap(SIMULATOR));
    await soon();
    expect(mac.ios.jobs).toEqual(['prepare ios']);

    r.hub.release('ios');
    expect(await moving).toMatchObject({ ok: true, device: { id: SIMULATOR.id } });
    expect((await command)?.exit).toBe(0);
    expect(r.hub.lineOf('c-both')).toBeNull();
    expect((await r.hub.exec(both.token, tap(EMULATOR)))?.exit).toBe(126);
    expect(mac.ios.jobs).toEqual([
      'prepare ios',
      'release',
      'prepare ios',
      'cli ' + tap(SIMULATOR).join(' '),
    ]);
    expect(r.hub.view('ayse').computers[0]!.busyPlatforms).toEqual(['android', 'ios']);
  });

  it('two runs that want each other’s platform both get it', async () => {
    const r = rig();
    r.mac('ayse', 'Ayse Mac');
    r.bind('a', 'ayse', 'android');
    r.bind('i', 'ayse', 'ios');
    await Promise.all([r.driven('a'), r.driven('i')]);
    const move = async (run: string, platform: Platform) => {
      const got = await r.hub.use(run, platform);
      r.hub.settle(run);
      return got.ok && got.device.id;
    };
    expect(await Promise.all([move('a', 'ios'), move('i', 'android')])).toEqual([
      SIMULATOR.id,
      EMULATOR.id,
    ]);
    expect(r.hub.waitingConversations()).toEqual([]);
  });

  it('when its turn brings no device, it waits for the one it had and goes on with that', async () => {
    const r = rig();
    const android = r.connect('ayse', 'Ayse Mac', 'android');
    let starts = 0;
    const ios = r.connect('ayse', 'Ayse Mac', 'ios', {
      answer: (kind) =>
        kind !== 'prepare'
          ? {}
          : (starts += 1) === 1
            ? { status: 'ready', device: device(SIMULATOR), android: 'no_device', ios: 'ready' }
            : { status: 'start_failed', device: null, android: 'no_device', ios: 'startable' },
    });
    const both = r.bind('both', 'ayse', 'android');
    await r.driven('both');
    r.bind('ios', 'ayse', 'ios');
    await r.driven('ios');
    const moving = r.hub.use('both', 'ios');
    await soon();
    r.bind('next', 'ayse', 'android');
    await r.driven('next');
    r.hub.release('ios');
    await soon();
    // The iPhone did not start; Android has another test now.
    expect(r.hub.lineOf('c-both')).toMatchObject({ platform: 'android', moving: true });
    expect(r.hub.view('ayse').computers[0]!.busyPlatforms).toEqual(['android']);
    r.hub.release('next');
    expect(await moving).toMatchObject({ ok: false, code: 'start_failed' });
    expect(r.hub.runInfo('both')!.blocked).toBeNull();
    expect((await r.hub.exec(both.token, tap(EMULATOR)))?.exit).toBe(0);
    expect(android.jobs.slice(-2)).toEqual([
      'prepare android  ' + EMULATOR.id,
      'cli ' + tap(EMULATOR).join(' '),
    ]);
    expect(ios.jobs.filter((job) => job.startsWith('prepare'))).toHaveLength(2);
  });

  it('does not wait for ever: after the limit it goes on with what it had', async () => {
    const r = rig({ timeouts: { move: 60 } });
    r.mac('ayse', 'Ayse Mac');
    const both = r.bind('both', 'ayse', 'android');
    await r.driven('both');
    r.bind('ios', 'ayse', 'ios');
    await r.driven('ios');
    // A test that waits to start has no limit.
    r.bind('start', 'ayse', 'ios');
    const moved = await r.hub.use('both', 'ios');
    expect(moved).toEqual({
      ok: false,
      code: 'device_busy',
      message: deviceBridgeText('device_busy'),
    });
    expect((await r.hub.exec(both.token, tap(EMULATOR)))?.exit).toBe(0);
    await soon(80);
    expect(r.hub.waiting('start')).toBe(true);
    expect(r.hub.runInfo('start')!.blocked).toBeNull();
  });

  it('a move waits an hour in all: the way there, the way back and a second try share it', async () => {
    let now = Date.parse('2027-01-01T08:00:00Z');
    const r = rig({ now: () => now });
    const { android, ios } = r.mac('ayse', 'Ayse Mac');
    /** Time passes, and the computer, which was there all the while, asks again. */
    const passes = async (minutes: number) => {
      const before = [android.asks(), ios.asks()] as const;
      now += minutes * 60_000;
      await waitFor(() => android.asks() > before[0] && ios.asks() > before[1]);
    };
    r.bind('both', 'ayse', 'android');
    await r.driven('both');
    r.bind('ios', 'ayse', 'ios');
    await r.driven('ios');
    const moving = r.hub.use('both', 'ios');
    await soon();
    r.bind('next', 'ayse', 'android');
    await r.driven('next');
    await passes(59);
    expect(r.hub.lineOf('c-both')).toMatchObject({ platform: 'ios', moving: true });
    await passes(2);
    // Both platforms have another test: it does not wait a second hour for the one it came from.
    expect(await moving).toMatchObject({ ok: false, code: 'device_busy' });
    const why = { code: 'device_busy', message: deviceBridgeText('device_busy') };
    expect(r.hub.runInfo('both')!.blocked).toEqual(why);
    expect(r.hub.waitingConversations()).toEqual([]);
    r.hub.release('both');
    r.hub.release('next');

    // A move that is over does not count: the next one has an hour of its own.
    r.bind('again', 'ayse', 'android');
    await r.driven('again');
    const there = r.hub.use('again', 'ios');
    await soon();
    r.bind('other', 'ayse', 'android');
    await r.driven('other');
    await passes(59);
    r.hub.release('ios');
    expect(await there).toMatchObject({ ok: true });
    r.hub.settle('again');
    const back = r.hub.use('again', 'android');
    await soon();
    await passes(59);
    expect(r.hub.lineOf('c-again')).toMatchObject({ platform: 'android', moving: true });
    r.hub.release('other');
    expect(await back).toMatchObject({ ok: true, device: { id: EMULATOR.id } });
  });

  it('stopped while it waits for the other platform, it leaves nothing behind', async () => {
    const r = rig();
    const mac = r.mac('ayse', 'Ayse Mac');
    r.bind('both', 'ayse', 'android');
    await r.driven('both');
    r.bind('ios', 'ayse', 'ios');
    await r.driven('ios');
    const moving = r.hub.use('both', 'ios');
    await soon();
    r.hub.release('both');
    expect(await moving).toMatchObject({ ok: false });
    expect(r.hub.waitingConversations()).toEqual([]);
    await soon();
    expect(mac.android.jobs).toEqual(['prepare android', 'release']);
    expect(mac.ios.jobs).toEqual(['prepare ios']);
    expect(r.hub.view('ayse').computers[0]!.busyPlatforms).toEqual(['ios']);
  });

  it('the other part is away for a moment: the run gives it the time a lost computer gets', async () => {
    const r = rig();
    const mac = r.mac('ayse', 'Ayse Mac');
    const both = r.bind('both', 'ayse', 'android');
    await r.driven('both');
    mac.ios.leave();
    const moving = r.hub.use('both', 'ios');
    await soon(40);
    // It waits for no other test, so the line has nothing to say of one. K-469: that the part is
    // away, and for how long it is waited for, is said all the same (`absenceOf`).
    expect(r.hub.lineOf('c-both')).toBeNull();
    expect(r.hub.absenceOf('c-both')).toMatchObject({ platform: 'ios', moving: true });
    r.bind('next', 'ayse', 'android');
    await r.driven('next');
    expect(r.hub.lineOf('c-both')).toBeNull();
    r.connect('ayse', 'Ayse Mac', 'ios');
    expect(await moving).toMatchObject({ ok: true, device: { id: SIMULATOR.id } });
    expect((await r.hub.exec(both.token, tap(SIMULATOR)))?.exit).toBe(0);
    r.hub.release('both');
    r.hub.release('next');

    // It does not come back: the sentence, and the device it had.
    const again = r.bind('again', 'ayse', 'ios');
    await r.driven('again');
    mac.android.leave();
    expect(await r.hub.use('again', 'android')).toEqual({
      ok: false,
      code: 'disconnected',
      message: deviceBridgeText('disconnected', { computer: 'Ayse Mac' }),
    });
    expect(r.hub.runInfo('again')!.blocked).toBeNull();
    expect((await r.hub.exec(again.token, tap(SIMULATOR)))?.exit).toBe(0);
  });

  it('the computer goes away while it waits: it is told, and cannot go on without a device', async () => {
    const r = rig();
    const mac = r.mac('ayse', 'Ayse Mac');
    r.bind('both', 'ayse', 'android');
    await r.driven('both');
    r.bind('ios', 'ayse', 'ios');
    const moving = r.hub.use('both', 'ios');
    await soon();
    mac.android.leave();
    mac.ios.leave();
    expect(await moving).toMatchObject({ ok: false, code: 'disconnected' });
    expect(r.hub.runInfo('both')!.blocked).toMatchObject({ code: 'disconnected' });
  });

  it('keeps its device when the other part has none, and holds nothing there', async () => {
    const r = rig();
    const android = r.connect('ayse', 'Ayse Mac', 'android');
    const ios = r.connect('ayse', 'Ayse Mac', 'ios', {
      answer: (kind) =>
        kind === 'prepare'
          ? { status: 'start_failed', device: null, android: 'no_device', ios: 'startable' }
          : {},
    });
    const both = r.bind('both', 'ayse', 'android');
    await r.driven('both');
    expect(await r.hub.use('both', 'ios')).toMatchObject({ ok: false, code: 'start_failed' });
    expect((await r.hub.exec(both.token, tap(EMULATOR)))?.exit).toBe(0);
    await soon();
    // The Android device was never let go, so it is not asked for again.
    expect(android.jobs.filter((job) => job.startsWith('prepare'))).toHaveLength(1);
    expect(ios.jobs).toEqual(['prepare ios', 'release']);
    expect(r.hub.view('ayse').computers[0]!.busyPlatforms).toEqual(['android']);
  });

  it('stopped while it moves, it leaves both parts free', async () => {
    const r = rig();
    r.connect('ayse', 'Ayse Mac', 'android');
    const starting = Promise.withResolvers<object>();
    r.connect('ayse', 'Ayse Mac', 'ios', {
      answer: (kind) => (kind === 'prepare' ? starting.promise : {}),
    });
    r.bind('both', 'ayse', 'android');
    await r.driven('both');
    const moving = r.hub.use('both', 'ios');
    await soon();
    expect(r.hub.view('ayse').computers[0]!.busyPlatforms).toEqual(['android', 'ios']);
    r.bind('a', 'ayse', 'android');
    r.bind('i', 'ayse', 'ios');
    r.hub.release('both');
    // The simulator is still being started for the run that is over.
    expect([r.hub.waiting('a'), r.hub.waiting('i')]).toEqual([false, true]);
    starting.resolve({
      status: 'ready',
      device: device(SIMULATOR),
      android: 'no_device',
      ios: 'ready',
    });
    await moving;
    await waitFor(() => !r.hub.waiting('i'));
    // The ones that came after it keep what they were given.
    expect(r.hub.view('ayse').computers[0]!.busyPlatforms).toEqual(['android', 'ios']);
    expect(await r.driven('a')).toBe(EMULATOR.id);
    expect(await r.driven('i')).toBe(SIMULATOR.id);
  });
});

describe('K-466: the parts of a computer', () => {
  it('one part that connects again asks for its own device again and leaves the other alone', async () => {
    const r = rig();
    const mac = r.mac('ayse', 'Ayse Mac');
    const android = r.bind('a', 'ayse', 'android');
    const ios = r.bind('i', 'ayse', 'ios');
    await Promise.all([r.driven('a'), r.driven('i')]);
    const back = r.connect('ayse', 'Ayse Mac', 'android');
    expect((await r.hub.exec(android.token, tap(EMULATOR)))?.exit).toBe(0);
    expect((await r.hub.exec(ios.token, tap(SIMULATOR)))?.exit).toBe(0);
    expect(back.jobs).toEqual(['prepare any  ' + EMULATOR.id, 'cli ' + tap(EMULATOR).join(' ')]);
    expect(mac.ios.jobs).toEqual(['prepare ios', 'cli ' + tap(SIMULATOR).join(' ')]);
    expect(r.hub.view('ayse').computers).toHaveLength(1);
  });

  it('a bridge that is updated stays one computer, and so does one that goes back', () => {
    const r = rig();
    r.connect('ayse', 'Ayse Mac', null, { bridge: 'mac/3' });
    r.mac('ayse', 'Ayse Mac');
    expect(r.hub.view('ayse').computers).toHaveLength(1);
    expect(r.hub.view('ayse').computers[0]).toMatchObject({ parallel: true });
    r.connect('ayse', 'Ayse Mac', null, { bridge: 'mac/3' });
    const [computer, ...others] = r.hub.view('ayse').computers;
    expect(others).toEqual([]);
    expect(computer).toMatchObject({ parallel: false, parallelAfterUpdate: true, ios: 'ready' });
    r.bind('ios', 'ayse', 'ios');
    r.bind('android', 'ayse', 'android');
    expect(r.hub.waiting('android')).toBe(true);
  });

  it('half a computer does what it can: the other platform says why not', () => {
    const r = rig();
    r.connect('ayse', 'Ayse Mac', 'android');
    expect(r.hub.view('ayse').computers[0]).toMatchObject({ android: 'ready', ios: null });
    expect(() => r.bind('ios', 'ayse', 'ios')).toThrow(/Ayse Mac/);
    expect(r.hub.refusal('ayse', { platform: 'ios' })!.code).toBe('disconnected');
  });

  it('five computers are five machines, and disconnecting one ends both of its parts', async () => {
    const r = rig();
    const macs = ['A', 'B', 'C', 'D', 'E'].map((name) => r.mac('ayse', name));
    expect(r.hub.view('ayse').computers).toHaveLength(5);
    expect(r.hub.connectedCount()).toBe(5);
    expect(() => r.mac('ayse', 'F')).toThrow('too_many');
    expect(r.hub.disconnect('bora', id('A'))).toBe(false);
    expect(r.hub.disconnect('ayse', id('A'))).toBe(true);
    await soon();
    expect([macs[0]!.android.jobs, macs[0]!.ios.jobs]).toEqual([
      ['close stopped'],
      ['close stopped'],
    ]);
    expect(macs[1]!.android.jobs).toEqual([]);
    expect(r.hub.connectedCount()).toBe(4);
    r.mac('ayse', 'F');
    expect(
      r.hub
        .view('ayse')
        .computers.map((one) => one.computer)
        .sort(),
    ).toEqual(['B', 'C', 'D', 'E', 'F']);
  });

  it('the key that is taken away ends both parts', async () => {
    let alive = true;
    const r = rig({ keyAlive: () => alive });
    const mac = r.mac('ayse', 'Ayse Mac');
    alive = false;
    r.hub.keyChanged('ayse');
    await soon();
    expect([mac.android.jobs, mac.ios.jobs]).toEqual([
      ['close key_revoked'],
      ['close key_revoked'],
    ]);
  });
});

it('K-466: the note an old bridge gets names the screen with the command', () => {
  expect(DEVICE_BRIDGE_PARALLEL_NOTE).toContain('"MCP anahtarım"');
});
