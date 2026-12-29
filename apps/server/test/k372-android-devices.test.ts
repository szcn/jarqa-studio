/**
 * K-372: connecting an Android device over the network from Studio itself. On a shared
 * installation nobody has a shell beside the server, so "adb connect" is offered as a narrow
 * operation: list / connect / disconnect, an IPv4 address and a port only, inside the networks
 * the installation allows. The `adb` here is a stand-in (a function); no device, no real adb.
 */
import { existsSync, lstatSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { AndroidDevices, parseNets } from '../src/devices/android.ts';
import { startApp, tempDir } from './helpers.ts';

/** A stand-in adb: remembers what it was asked and answers from a table of devices. */
function fakeAdb(initial: Record<string, string> = {}) {
  const devices = new Map(Object.entries(initial));
  const calls: string[][] = [];
  const reachable = new Map<string, string>();
  const run = async (args: string[]): Promise<{ stdout: string; code: number }> => {
    calls.push(args);
    if (args[0] === 'devices') {
      const lines = [...devices].map(
        ([id, state]) =>
          id + '\t' + state + (state === 'device' ? ' product:x model:Pixel_7 device:y' : ''),
      );
      return { stdout: ['List of devices attached', ...lines, ''].join('\n'), code: 0 };
    }
    if (args[0] === 'connect') {
      const state = reachable.get(args[1] ?? '');
      if (state === undefined)
        return { stdout: 'failed to connect to ' + args[1] + ': Connection refused', code: 0 };
      devices.set(args[1] ?? '', state);
      return { stdout: 'connected to ' + args[1], code: 0 };
    }
    if (args[0] === 'disconnect') {
      devices.delete(args[1] ?? '');
      return { stdout: 'disconnected ' + args[1], code: 0 };
    }
    return { stdout: '', code: 1 };
  };
  return { run, calls, reachable, devices };
}

const NETS = ['10.20.0.0/16', '192.168.1.0/24'];

describe('K-372: AndroidDevices', () => {
  it('lists what adb lists; says which are network devices', async () => {
    const adb = fakeAdb({
      'emulator-5554': 'device',
      R58M123ABCD: 'unauthorized',
      '10.20.3.4:5555': 'offline',
    });
    const devices = new AndroidDevices({
      adb: '/x/adb',
      allowedNets: parseNets(NETS),
      run: adb.run,
    });
    expect(devices.available).toBe(true);
    expect(await devices.list()).toEqual([
      { id: 'emulator-5554', state: 'device', model: 'Pixel 7', network: false },
      { id: 'R58M123ABCD', state: 'unauthorized', model: null, network: false },
      { id: '10.20.3.4:5555', state: 'offline', model: null, network: true },
    ]);
  });

  it('connect: only an IPv4 address and a port, only inside the allowed networks', async () => {
    const adb = fakeAdb();
    const devices = new AndroidDevices({
      adb: '/x/adb',
      allowedNets: parseNets(NETS),
      run: adb.run,
    });
    for (const bad of [
      'telefon.local:5555',
      '10.20.3.4',
      '10.20.3.4:0',
      '10.20.3.4:70000',
      '10.20.3.4:5555 -s x',
      '10.20.3.4:5555;id',
      '-a',
      '010.20.3.4:5555',
      '10.20.3.256:5555',
      '[::1]:5555',
      '',
    ])
      await expect(devices.connect(bad), bad).rejects.toMatchObject({
        statusCode: 400,
        details: [{ path: 'body.address', message: 'format' }],
      });
    for (const outside of ['10.21.0.1:5555', '192.168.2.9:5555', '127.0.0.1:5555', '8.8.8.8:5555'])
      await expect(devices.connect(outside), outside).rejects.toMatchObject({
        statusCode: 400,
        details: [{ path: 'body.address', message: 'not_allowed' }],
      });
    // Nothing reached adb.
    expect(adb.calls).toEqual([]);
  });

  it('connect: connected, waiting for the approval on the phone, or failed', async () => {
    const adb = fakeAdb();
    const devices = new AndroidDevices({
      adb: '/x/adb',
      allowedNets: parseNets(NETS),
      run: adb.run,
    });
    adb.reachable.set('10.20.3.4:5555', 'device');
    adb.reachable.set('192.168.1.20:5555', 'unauthorized');
    expect(await devices.connect(' 10.20.3.4:5555 ')).toMatchObject({
      outcome: 'connected',
      devices: [{ id: '10.20.3.4:5555', state: 'device', network: true }],
    });
    expect(adb.calls[0]).toEqual(['connect', '10.20.3.4:5555']);
    expect((await devices.connect('192.168.1.20:5555')).outcome).toBe('unauthorized');
    const failed = await devices.connect('10.20.9.9:5555');
    expect(failed.outcome).toBe('failed');
    expect(failed.detail).toContain('Connection refused');
    // Disconnect: only a network device; a USB serial or an emulator is not ours to drop.
    await expect(devices.disconnect('emulator-5554')).rejects.toMatchObject({ statusCode: 400 });
    expect((await devices.disconnect('10.20.3.4:5555')).devices.map((d) => d.id)).toEqual([
      '192.168.1.20:5555',
    ]);
  });

  it('off without adb or without allowed networks; a slow or failing adb is an error, not a hang', async () => {
    const adb = fakeAdb();
    const none = new AndroidDevices({ adb: null, allowedNets: parseNets(NETS), run: adb.run });
    expect(none.available).toBe(false);
    await expect(none.connect('10.20.3.4:5555')).rejects.toMatchObject({ statusCode: 404 });
    const closed = new AndroidDevices({ adb: '/x/adb', allowedNets: [], run: adb.run });
    expect(closed.available).toBe(false);
    await expect(closed.list()).rejects.toMatchObject({ statusCode: 404 });
    const broken = new AndroidDevices({
      adb: '/x/adb',
      allowedNets: parseNets(NETS),
      run: async () => {
        throw new Error('spawn ENOENT /x/adb');
      },
    });
    await expect(broken.list()).rejects.toMatchObject({ statusCode: 502 });
  });

  it('pod: the adb key directory lives on the data disk', () => {
    const data = tempDir('k372-data-');
    const home = tempDir('k372-home-');
    new AndroidDevices({
      adb: '/x/adb',
      allowedNets: parseNets(NETS),
      run: fakeAdb().run,
      keyHome: { dataDir: data, home },
    });
    expect(existsSync(path.join(data, 'android'))).toBe(true);
    expect(lstatSync(path.join(home, '.android')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(path.join(home, '.android'))).toBe(path.join(data, 'android'));
    // Again: nothing to do, nothing breaks.
    new AndroidDevices({
      adb: '/x/adb',
      allowedNets: parseNets(NETS),
      run: fakeAdb().run,
      keyHome: { dataDir: data, home },
    });
  });

  it('remembers the network devices it connected and connects them again at start-up', async () => {
    const file = path.join(tempDir('k372-mem-'), 'android', 'devices.json');
    const adb = fakeAdb();
    adb.reachable.set('10.20.3.4:5555', 'device');
    adb.reachable.set('192.168.1.20:5555', 'device');
    const first = new AndroidDevices({
      adb: '/x/adb',
      allowedNets: parseNets(NETS),
      run: adb.run,
      rememberFile: file,
    });
    await first.connect('10.20.3.4:5555');
    await first.connect('192.168.1.20:5555');
    await first.connect('10.20.9.9:5555'); // failed: not remembered
    await first.disconnect('192.168.1.20:5555'); // dropped on purpose: forgotten
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(['10.20.3.4:5555']);
    // A restart: adb knows nothing, the file does. An address no longer allowed is skipped.
    const again = fakeAdb();
    again.reachable.set('10.20.3.4:5555', 'device');
    const second = new AndroidDevices({
      adb: '/x/adb',
      allowedNets: parseNets(['10.20.0.0/16']),
      run: again.run,
      rememberFile: file,
    });
    await second.restored;
    expect(again.calls.filter((c) => c[0] === 'connect')).toEqual([['connect', '10.20.3.4:5555']]);
    // A broken file is ignored.
    writeFileSync(file, '{ bozuk');
    const third = new AndroidDevices({
      adb: '/x/adb',
      allowedNets: parseNets(NETS),
      run: fakeAdb().run,
      rememberFile: file,
    });
    await third.restored;
  });

  it('networks: CIDR list; nonsense is refused at start-up', () => {
    expect(parseNets(['10.0.0.0/8', ' 192.168.1.20/32 ']).length).toBe(2);
    for (const bad of ['10.0.0.0', '10.0.0.0/33', '0.0.0.0/0', 'ofis', '10.0.0.0/7', '::/0'])
      expect(() => parseNets([bad]), bad).toThrow();
    expect(
      loadConfig({ STUDIO_ADB_ALLOWED_NETS: '10.20.0.0/16, 192.168.1.0/24' }).adbAllowedNets,
    ).toEqual(NETS);
    expect(loadConfig({}).adbAllowedNets).toBeUndefined();
    expect(() => loadConfig({ STUDIO_ADB_ALLOWED_NETS: 'her yer' })).toThrow();
  });
});

describe('K-372: routes', () => {
  async function world(pod: boolean) {
    const adb = fakeAdb({ 'emulator-5554': 'device' });
    adb.reachable.set('10.20.3.4:5555', 'device');
    const { app } = await startApp({
      config: {
        ...(pod ? { deployment: 'pod' as const, identityHeader: 'x-forwarded-email' } : {}),
        delegateSecret: 'kume-mcp-ortak-sirri-0123456789',
        adbAllowedNets: NETS,
      },
      androidDevices: new AndroidDevices({
        adb: '/x/adb',
        allowedNets: parseNets(NETS),
        run: adb.run,
      }),
    });
    return { app, adb };
  }
  const who = { 'x-forwarded-email': 'ayse@example.test' };

  it('a signed-in person lists, connects and disconnects', async () => {
    const { app, adb } = await world(true);
    const status = await app.inject({ method: 'GET', url: '/api/devices/android', headers: who });
    expect(status.json()).toEqual({
      available: true,
      allowedNets: NETS,
      devices: [{ id: 'emulator-5554', state: 'device', model: 'Pixel 7', network: false }],
    });
    const connected = await app.inject({
      method: 'POST',
      url: '/api/devices/android/connect',
      headers: who,
      payload: { address: '10.20.3.4:5555' },
    });
    expect(connected.statusCode, connected.body).toBe(200);
    expect(connected.json().outcome).toBe('connected');
    const refused = await app.inject({
      method: 'POST',
      url: '/api/devices/android/connect',
      headers: who,
      payload: { address: '8.8.8.8:5555' },
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.details[0]).toEqual({
      path: 'body.address',
      message: 'not_allowed',
    });
    const dropped = await app.inject({
      method: 'POST',
      url: '/api/devices/android/disconnect',
      headers: who,
      payload: { address: '10.20.3.4:5555' },
    });
    expect(dropped.json().devices).toHaveLength(1);
    expect(adb.calls.filter((c) => c[0] !== 'devices')).toEqual([
      ['connect', '10.20.3.4:5555'],
      ['disconnect', '10.20.3.4:5555'],
    ]);
  });

  it('closed to nobody-in-particular: no sign-in, an ordinary MCP user, the MCP server itself', async () => {
    const { app, adb } = await world(true);
    const post = (headers: Record<string, string>) =>
      app.inject({
        method: 'POST',
        url: '/api/devices/android/connect',
        headers,
        payload: { address: '10.20.3.4:5555' },
      });
    expect((await post({})).statusCode).toBe(401);
    const secret = 'kume-mcp-ortak-sirri-0123456789';
    expect(
      (
        await post({
          'x-studio-delegate-secret': secret,
          'x-studio-delegate-user': 'bora@example.test',
          'x-studio-delegate-role': 'user',
        })
      ).statusCode,
    ).toBe(403);
    expect((await post({ 'x-studio-delegate-service': secret })).statusCode).toBe(403);
    expect(adb.calls).toEqual([]);
  });

  it('without the setting the section does not exist', async () => {
    const { app } = await startApp({ config: {} });
    const status = await app.inject({ method: 'GET', url: '/api/devices/android' });
    expect(status.json()).toEqual({ available: false, allowedNets: [], devices: [] });
    const post = await app.inject({
      method: 'POST',
      url: '/api/devices/android/connect',
      payload: { address: '10.20.3.4:5555' },
    });
    expect(post.statusCode).toBe(404);
  });
});
