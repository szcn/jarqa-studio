/**
 * K-355: the live view of a skill-mode run (web frames written by the browser's own process,
 * Android frames read from the device the run named last).
 */
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FRAME_FILE_ENV, FRAME_INIT_PAGE, SkillFrames } from '../src/agents/skill-frames.ts';
import { playwrightMcp } from '../src/agents/skill-workspace.ts';

const JPEG = (fill: number): Buffer => Buffer.from([0xff, 0xd8, 0xff, 0xe0, fill, fill, fill]);
const PNG = (fill: number): Buffer =>
  Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from([fill, fill])]);
const RUN = '11111111-1111-4111-8111-111111111111';
const EXPERT = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(extra: { captures?: (device: string) => Buffer | null } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'k355-'));
  dirs.push(dir);
  const clock = { now: 1_800_000_000_000 };
  const asked: string[] = [];
  const frames = new SkillFrames({
    dir: path.join(dir, 'frames'),
    adb: null,
    now: () => clock.now,
    capture: async (device) => {
      asked.push(device);
      return extra.captures?.(device) ?? null;
    },
    shrink: async (png) => ({ contentType: 'image/png', body: png }),
  });
  return { frames, clock, asked };
}

describe('K-355 skill-mode frames', () => {
  it('the plan is a 0600 script in a 0700 directory and a file per browser of the agent run', () => {
    const { frames } = setup();
    const desktop = frames.plan({ agentRunId: EXPERT, rootRunId: RUN, mobile: false })!;
    const mobile = frames.plan({ agentRunId: EXPERT, rootRunId: RUN, mobile: true })!;
    expect(desktop.file).not.toBe(mobile.file);
    expect(desktop.initPage).toBe(mobile.initPage);
    expect(statSync(desktop.initPage).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(desktop.file)).mode & 0o777).toBe(0o700);
    expect(FRAME_INIT_PAGE).toContain('process.env.' + FRAME_FILE_ENV);
    // A run id that could leave the directory is refused.
    expect(frames.plan({ agentRunId: '../x', rootRunId: RUN, mobile: false })).toBeNull();
  });

  it('Playwright MCP is started with the frame script next to the session script', () => {
    const plain = playwrightMcp({
      workspace: '/tmp/w',
      proxy: null,
      frames: { file: '/f/a.jpg', initPage: '/f/s.cjs' },
    });
    if (plain === null) return; // the package is not installed here
    expect(plain.args.join(' ')).toContain('--init-page /f/s.cjs');
    expect(plain.env).toEqual({ [FRAME_FILE_ENV]: '/f/a.jpg' });
    const both = playwrightMcp({
      workspace: '/tmp/w',
      proxy: null,
      session: { file: '/s/state.json', load: false, initPage: '/s/save.cjs' },
      frames: { file: '/f/a.jpg', initPage: '/f/s.cjs' },
    })!;
    const at = both.args.indexOf('--init-page');
    expect(both.args.slice(at, at + 3)).toEqual(['--init-page', '/s/save.cjs', '/f/s.cjs']);
    expect(both.args.filter((arg) => arg === '--init-page')).toHaveLength(1);
    expect(Object.keys(both.env ?? {}).sort()).toEqual(
      [FRAME_FILE_ENV, 'STUDIO_SKILL_SESSION_FILE'].sort(),
    );
  });

  it('web: the newest frame of the run, the sequence grows only when the picture changes', async () => {
    const { frames } = setup();
    const ask = () => frames.frame({ testRunId: 't1', agentRunIds: [RUN], live: true });
    expect(await ask()).toBeNull();
    // The expert under the top run owns the browser; the test run is known by the top run only.
    const desktop = frames.plan({ agentRunId: EXPERT, rootRunId: RUN, mobile: false })!;
    const mobile = frames.plan({ agentRunId: EXPERT, rootRunId: RUN, mobile: true })!;
    expect(await ask()).toBeNull();
    writeFileSync(desktop.file, JPEG(1));
    utimesSync(desktop.file, 1000, 1000);
    const first = (await ask())!;
    expect(first).toMatchObject({ sequence: 1, contentType: 'image/jpeg' });
    expect(first.body.equals(JPEG(1))).toBe(true);
    expect(first.capturedAt).toBe(new Date(1_000_000).toISOString());
    expect((await ask())!.sequence).toBe(1);
    writeFileSync(desktop.file, JPEG(2));
    utimesSync(desktop.file, 1002, 1002);
    expect((await ask())!.sequence).toBe(2);
    // The mobile-emulation browser moved last: its frame is the one shown.
    writeFileSync(mobile.file, JPEG(3));
    utimesSync(mobile.file, 1005, 1005);
    const third = (await ask())!;
    expect(third.sequence).toBe(3);
    expect(third.body.equals(JPEG(3))).toBe(true);
    // Not an image: the earlier frame stays.
    writeFileSync(mobile.file, 'not a jpeg');
    utimesSync(mobile.file, 1009, 1009);
    expect((await ask())!.sequence).toBe(3);
    // Another conversation's run never sees it.
    expect(await frames.frame({ testRunId: 't2', agentRunIds: [OTHER], live: true })).toBeNull();
    // After the run the last frame stays.
    expect(
      (await frames.frame({ testRunId: 't1', agentRunIds: [RUN], live: false }))!.sequence,
    ).toBe(3);
  });

  it('android: the device the run named last, one capture for many viewers, unchanged = same sequence', async () => {
    let screen = 1;
    const { frames, clock, asked } = setup({
      captures: (device) => (device === 'emulator-5554' ? PNG(screen) : null),
    });
    const ask = (live = true) => frames.frame({ testRunId: 't1', agentRunIds: [EXPERT], live });
    frames.note({
      agentRunId: EXPERT,
      rootRunId: RUN,
      tool: 'mobile:mobile_list_available_devices',
    });
    expect(await ask()).toBeNull(); // no device named yet
    expect(asked).toEqual([]);
    frames.note({
      agentRunId: EXPERT,
      rootRunId: RUN,
      tool: 'mobile:mobile_launch_app',
      device: 'x; rm -rf /',
    });
    expect(await ask()).toBeNull(); // not a device identifier
    frames.note({
      agentRunId: EXPERT,
      rootRunId: RUN,
      tool: 'mobile:mobile_launch_app',
      device: 'emulator-5554',
    });
    const [a, b] = await Promise.all([ask(), ask()]);
    expect(a).toMatchObject({ sequence: 1, contentType: 'image/png' });
    expect(b!.sequence).toBe(1);
    expect(asked).toEqual(['emulator-5554']);
    clock.now += 500;
    expect((await ask())!.sequence).toBe(1);
    expect(asked).toHaveLength(1); // inside the cache window
    clock.now += 600;
    expect((await ask())!.sequence).toBe(1); // read again, the same picture
    expect(asked).toHaveLength(2);
    screen = 2;
    clock.now += 1100;
    expect((await ask())!.sequence).toBe(2);
    // Another run on another device does not see this one's screen.
    frames.note({
      agentRunId: OTHER,
      rootRunId: OTHER,
      tool: 'mobile:mobile_launch_app',
      device: 'emulator-5556',
    });
    expect(await frames.frame({ testRunId: 't2', agentRunIds: [OTHER], live: true })).toBeNull();
    // A finished run: the device is not read again, the last frame stays.
    screen = 3;
    clock.now += 5000;
    const before = asked.length;
    expect((await ask(false))!.sequence).toBe(2);
    expect(asked).toHaveLength(before);
    // The run goes back to the browser: the web frame takes over once it is newer.
    const desktop = frames.plan({ agentRunId: EXPERT, rootRunId: RUN, mobile: false })!;
    frames.note({ agentRunId: EXPERT, rootRunId: RUN, tool: 'playwright:browser_navigate' });
    writeFileSync(desktop.file, JPEG(9));
    utimesSync(desktop.file, (clock.now + 1000) / 1000, (clock.now + 1000) / 1000);
    expect(await ask()).toMatchObject({ sequence: 3, contentType: 'image/jpeg' });
  });

  it('android: a real device is read like an emulator, by USB serial or by network address (K-365)', async () => {
    // A stand-in `adb`: lists four devices and answers `exec-out screencap` with a PNG per serial.
    const dir = mkdtempSync(path.join(tmpdir(), 'k365-'));
    dirs.push(dir);
    const adb = path.join(dir, 'adb');
    const log = path.join(dir, 'adb.log');
    writeFileSync(
      adb,
      [
        '#!/bin/sh',
        'echo "$*" >> "' + log + '"',
        'if [ "$1" = "devices" ]; then',
        '  printf "List of devices attached\\nemulator-5554\\tdevice\\nR58M123ABCD\\tdevice\\n192.168.1.20:5555\\tdevice\\nZY22UNAUTH\\tunauthorized\\n"',
        '  exit 0',
        'fi',
        'if [ "$1" = "-s" ] && [ "$3" = "exec-out" ]; then',
        '  printf \'\\211PNG\\r\\n\\032\\n%s\' "$2"',
        '  exit 0',
        'fi',
        'exit 1',
      ].join('\n'),
    );
    chmodSync(adb, 0o755);
    const clock = { now: 1_800_000_000_000 };
    const frames = new SkillFrames({
      dir: path.join(dir, 'frames'),
      adb,
      now: () => clock.now,
      shrink: async (png) => ({ contentType: 'image/png', body: png }),
    });
    const shown = async (device: string): Promise<string | null> => {
      frames.note({ agentRunId: EXPERT, rootRunId: RUN, tool: 'mobile:mobile_launch_app', device });
      clock.now += 2000;
      const frame = await frames.frame({ testRunId: 't1', agentRunIds: [EXPERT], live: true });
      return frame === null ? null : frame.body.subarray(8).toString('utf8');
    };
    // Each frame is the screen of the device that was named, whatever kind of name it is.
    expect(await shown('R58M123ABCD')).toBe('R58M123ABCD');
    expect(await shown('192.168.1.20:5555')).toBe('192.168.1.20:5555');
    expect(await shown('emulator-5554')).toBe('emulator-5554');
    const captures = readFileSync(log, 'utf8')
      .split('\n')
      .filter((line) => line.includes('exec-out'));
    expect(captures).toEqual([
      '-s R58M123ABCD exec-out screencap -p',
      '-s 192.168.1.20:5555 exec-out screencap -p',
      '-s emulator-5554 exec-out screencap -p',
    ]);
    // A device that has not authorised this computer, or is not attached, is never read.
    const before = readFileSync(log, 'utf8')
      .split('\n')
      .filter((l) => l.includes('exec-out')).length;
    frames.note({
      agentRunId: OTHER,
      rootRunId: OTHER,
      tool: 'mobile:mobile_launch_app',
      device: 'ZY22UNAUTH',
    });
    expect(await frames.frame({ testRunId: 't2', agentRunIds: [OTHER], live: true })).toBeNull();
    frames.note({
      agentRunId: OTHER,
      rootRunId: OTHER,
      tool: 'mobile:mobile_launch_app',
      device: '10.0.0.9:5555',
    });
    clock.now += 2000;
    expect(await frames.frame({ testRunId: 't2', agentRunIds: [OTHER], live: true })).toBeNull();
    expect(
      readFileSync(log, 'utf8')
        .split('\n')
        .filter((l) => l.includes('exec-out')),
    ).toHaveLength(before);
  });

  it('iOS simulator: a JPEG capture is a frame like any other device (K-355 ek)', async () => {
    const udid = '820282C6-E9ED-4470-8877-EA6A7E3ACF34';
    let screen = 1;
    const dir = mkdtempSync(path.join(tmpdir(), 'k355-ios-'));
    dirs.push(dir);
    const asked: string[] = [];
    const frames = new SkillFrames({
      dir,
      adb: null,
      androidTtlMs: 0,
      capture: async (device) => {
        asked.push(device);
        return JPEG(screen);
      },
      shrink: async (image) => ({ contentType: 'image/jpeg', body: image }),
    });
    frames.note({
      agentRunId: EXPERT,
      rootRunId: RUN,
      tool: 'mobile:mobile_launch_app',
      device: udid,
    });
    const ask = () => frames.frame({ testRunId: 't1', agentRunIds: [RUN], live: true });
    expect(await ask()).toMatchObject({ sequence: 1, contentType: 'image/jpeg' });
    expect((await ask())!.sequence).toBe(1);
    screen = 2;
    expect((await ask())!.sequence).toBe(2);
    expect(asked.every((device) => device === udid)).toBe(true);
  });
});
