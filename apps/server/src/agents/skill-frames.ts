/**
 * K-355: the live view of a skill-mode run.
 *
 * In skill mode the browser is Playwright MCP's (a child of the agent run), not the engine's, so
 * `GET /api/test-runs/:id/frame` had nothing to show. Two sources, neither in the agent's turns:
 *
 * - Web: a second `--init-page` script (it runs inside the MCP server's own process, like K-351's)
 *   writes the active tab as a JPEG about once a second, only when the picture changed.
 * - Android / iOS simulator: the device the run's own `mobile` calls named last, read with `adb
 *   exec-out screencap` (Android) or `xcrun simctl io <udid> screenshot` (a simulator's UDID) when
 *   a frame is asked for (cached, so many viewers cost one capture).
 *
 * By the owner's decision (26.12.2026) these frames are not hidden while a secret is typed: the
 * view is for test environments. The files are 0600 in a 0700 directory and never leave through
 * anything but the frame route.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RunDevice } from '@studio/contracts';
import { devicePlatform } from '../execution/surfaces.ts';

export const FRAME_FILE_ENV = 'STUDIO_SKILL_FRAME_FILE';

/** Evaluated by Playwright MCP on the page of every new tab; writes nothing but the frame file. */
export const FRAME_INIT_PAGE = [
  "'use strict';",
  "// JARQA Studio (K-355): writes the active tab's latest frame for the live view.",
  "const fs = require('node:fs');",
  'const target = process.env.' + FRAME_FILE_ENV + ';',
  'const every = Math.max(250, Number(process.env.STUDIO_SKILL_FRAME_MS) || 1000);',
  'const seen = new WeakSet();',
  'module.exports.default = async ({ page }) => {',
  '  if (!target) return;',
  '  const context = page.context();',
  '  let state = context.__studioFrames;',
  '  if (!state) {',
  '    state = context.__studioFrames = { active: page, busy: false, last: null };',
  '    const shoot = async () => {',
  '      if (state.busy) return;',
  '      const open = context.pages().filter((p) => !p.isClosed());',
  '      const current = state.active && !state.active.isClosed() ? state.active : open[open.length - 1];',
  '      if (!current) return;',
  '      state.busy = true;',
  '      try {',
  "        const jpeg = await current.screenshot({ type: 'jpeg', quality: 60, timeout: 3000, animations: 'allow', caret: 'initial' });",
  '        if (state.last !== null && state.last.equals(jpeg)) return;',
  "        const tmp = target + '.' + process.pid + '.tmp';",
  '        fs.writeFileSync(tmp, jpeg, { mode: 0o600 });',
  '        fs.renameSync(tmp, target);',
  '        state.last = jpeg;',
  '      } catch {',
  '        // The page is navigating or closing: the earlier frame stays.',
  '      } finally {',
  '        state.busy = false;',
  '      }',
  '    };',
  '    const timer = setInterval(() => void shoot(), every);',
  "    if (typeof timer.unref === 'function') timer.unref();",
  "    context.on('close', () => clearInterval(timer));",
  '  }',
  '  if (seen.has(page)) return;',
  '  seen.add(page);',
  '  state.active = page;',
  "  page.on('framenavigated', (frame) => {",
  '    if (frame === page.mainFrame()) state.active = page;',
  '  });',
  '};',
  '',
].join('\n');

export interface SkillFrame {
  /** Grows by one each time the picture changes (not on every request). */
  sequence: number;
  capturedAt: string;
  contentType: 'image/jpeg' | 'image/png';
  body: Buffer;
  /** Which kind of device this is a picture of; null for a browser's. */
  platform: RunDevice['platform'] | null;
}

/** A capture taken beside the device itself (the device bridge). */
export interface RemoteFrame {
  body: Buffer;
  platform: RunDevice['platform'];
}

export interface SkillFramePlan {
  file: string;
  initPage: string;
}

export interface SkillFramesOptions {
  dir: string;
  /** The `adb` executable; null = Android frames are off. Default: looked up (`findAdb`). */
  adb?: string | null;
  /** One capture of a device's screen (tests); default `adb -s <device> exec-out screencap -p`. */
  capture?: (device: string) => Promise<Buffer | null>;
  /**
   * K-379: a run whose device is not beside the server (the device bridge). Undefined = this run
   * has none and the device is read here; a promise = the capture comes from there and the
   * device beside the server is never read for it (the same serial may be somebody else's).
   */
  remote?: (agentRunId: string) => Promise<RemoteFrame | null> | undefined;
  /** Makes a capture smaller (tests); default `sips` where it exists, else the PNG as it is. */
  shrink?: (png: Buffer) => Promise<{ contentType: 'image/jpeg' | 'image/png'; body: Buffer }>;
  /** How long one Android capture serves every viewer. */
  androidTtlMs?: number;
  now?: () => number;
}

/** A device identifier as `adb -s` takes it (a serial, `emulator-5554`, `host:port`). */
const DEVICE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
/** An iOS simulator's UDID. */
const SIMULATOR = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
const RUN_ID = /^[A-Za-z0-9-]{1,80}$/;
const MAX_FRAME_BYTES = 8_000_000;
const KEEP_MS = 24 * 60 * 60 * 1000;
const MAX_TRACKED = 500;

export function findAdb(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates = [
    env.STUDIO_ADB_PATH,
    ...(env.ANDROID_HOME ? [path.join(env.ANDROID_HOME, 'platform-tools', 'adb')] : []),
    ...(env.ANDROID_SDK_ROOT ? [path.join(env.ANDROID_SDK_ROOT, 'platform-tools', 'adb')] : []),
    path.join(os.homedir(), 'Library', 'Android', 'sdk', 'platform-tools', 'adb'),
    path.join(os.homedir(), 'Android', 'Sdk', 'platform-tools', 'adb'),
    ...(env.PATH ?? '').split(path.delimiter).map((dir) => (dir ? path.join(dir, 'adb') : '')),
  ];
  for (const candidate of candidates)
    if (candidate && path.isAbsolute(candidate) && existsSync(candidate)) return candidate;
  return null;
}

const isPng = (body: Buffer): boolean =>
  body.length > 8 && body.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
const isJpeg = (body: Buffer): boolean =>
  body.length > 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff;

interface Tracked {
  /** The top run of the conversation turn this agent run belongs to. */
  rootRunId: string;
  device: string | null;
  /** What the run's latest screen tool drove. */
  last: 'web' | 'android' | null;
}

interface Shown {
  key: string;
  frame: SkillFrame;
  androidAt: number;
}

export class SkillFrames {
  readonly #dir: string;
  readonly #adb: string | null;
  readonly #capture: (device: string) => Promise<Buffer | null>;
  readonly #remote: SkillFramesOptions['remote'];
  readonly #shrink: NonNullable<SkillFramesOptions['shrink']>;
  readonly #ttl: number;
  readonly #now: () => number;
  readonly #runs = new Map<string, Tracked>();
  readonly #shown = new Map<string, Shown>();
  readonly #pending = new Map<string, Promise<SkillFrame | null>>();
  /** Device name → `adb` serial, looked up again after half a minute. */
  readonly #serials = new Map<string, { serial: string | null; at: number }>();

  constructor(options: SkillFramesOptions) {
    this.#dir = options.dir;
    this.#adb = options.adb === undefined ? findAdb() : options.adb;
    this.#capture =
      options.capture ??
      ((device) => (SIMULATOR.test(device) ? this.#simctl(device) : this.#screencap(device)));
    this.#remote = options.remote;
    this.#shrink = options.shrink ?? ((png) => this.#sips(png));
    this.#ttl = options.androidTtlMs ?? 1000;
    this.#now = options.now ?? Date.now;
  }

  #ensure(): void {
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    chmodSync(this.#dir, 0o700);
  }

  #file(agentRunId: string, mobile: boolean): string {
    return path.join(this.#dir, agentRunId + (mobile ? '-mobil' : '') + '.jpg');
  }

  #track(agentRunId: string, rootRunId: string): Tracked {
    let tracked = this.#runs.get(agentRunId);
    if (tracked === undefined) {
      tracked = { rootRunId, device: null, last: null };
      this.#runs.set(agentRunId, tracked);
      while (this.#runs.size > MAX_TRACKED) this.#runs.delete(this.#runs.keys().next().value!);
    }
    return tracked;
  }

  /** Where the browser of one agent run writes its frames; null for an id that is not one. */
  plan(input: { agentRunId: string; rootRunId: string; mobile: boolean }): SkillFramePlan | null {
    if (!RUN_ID.test(input.agentRunId)) return null;
    try {
      this.#ensure();
      this.#prune();
      const initPage = path.join(this.#dir, 'save-frame.cjs');
      const current = existsSync(initPage) ? readFileSync(initPage, 'utf8') : null;
      if (current !== FRAME_INIT_PAGE) writeFileSync(initPage, FRAME_INIT_PAGE, { mode: 0o600 });
      chmodSync(initPage, 0o600);
      this.#track(input.agentRunId, input.rootRunId);
      return { file: this.#file(input.agentRunId, input.mobile), initPage };
    } catch {
      return null;
    }
  }

  /** Frames of runs that ended long ago are removed (the last frame is kept for a day). */
  #prune(): void {
    const cutoff = this.#now() - KEEP_MS;
    for (const name of readdirSync(this.#dir)) {
      if (!name.endsWith('.jpg') && !name.endsWith('.tmp')) continue;
      const file = path.join(this.#dir, name);
      try {
        if (statSync(file).mtimeMs < cutoff) rmSync(file, { force: true });
      } catch {
        // Gone meanwhile.
      }
    }
  }

  /**
   * One tool call of an agent run outside Studio's own tools: which screen it drove. `device` is
   * the `device` input of a mobile tool (nothing else of the input is looked at).
   */
  note(input: {
    agentRunId: string;
    rootRunId: string;
    tool: string;
    device?: string | undefined;
  }): void {
    const web = /^playwright(-mobil)?:/.test(input.tool);
    const device = input.device !== undefined && DEVICE.test(input.device) ? input.device : null;
    if (!web && device === null) return;
    const tracked = this.#track(input.agentRunId, input.rootRunId);
    if (web) tracked.last = 'web';
    else {
      tracked.device = device;
      tracked.last = 'android';
    }
  }

  /**
   * The latest frame of a test run: `agentRunIds` are the agent runs it belongs to (its owner and
   * the run that opened it); every agent run under the same top run counts. `live` = the test run
   * is still going (a finished run's device is not read again: it may be another run's by now).
   */
  async frame(input: {
    testRunId: string;
    agentRunIds: readonly string[];
    live: boolean;
  }): Promise<SkillFrame | null> {
    const shown = this.#shown.get(input.testRunId) ?? null;
    const wanted = new Set(input.agentRunIds);
    const mine = [...this.#runs.entries()].filter(
      ([id, tracked]) => wanted.has(id) || wanted.has(tracked.rootRunId),
    );
    const android = mine.find(
      ([, tracked]) => tracked.last === 'android' && tracked.device !== null,
    );
    if (android !== undefined && input.live) {
      if (
        shown !== null &&
        shown.key.startsWith('android:') &&
        this.#now() - shown.androidAt < this.#ttl
      )
        return shown.frame;
      // One capture serves everyone who asks while it is being taken.
      let pending = this.#pending.get(input.testRunId);
      if (pending === undefined) {
        pending = this.#android(input.testRunId, android[1].device!, android[0]).finally(() =>
          this.#pending.delete(input.testRunId),
        );
        this.#pending.set(input.testRunId, pending);
      }
      const frame = await pending;
      if (frame !== null) return frame;
    }
    // Web: the newest frame file of the test run's agent runs (desktop or mobile emulation).
    const ids = new Set([...input.agentRunIds, ...mine.map(([id]) => id)]);
    let newest: { file: string; mtimeMs: number; size: number } | null = null;
    for (const id of ids) {
      if (!RUN_ID.test(id)) continue;
      for (const mobile of [false, true]) {
        const file = this.#file(id, mobile);
        try {
          const stat = statSync(file);
          if (!stat.isFile() || stat.size === 0 || stat.size > MAX_FRAME_BYTES) continue;
          if (newest === null || stat.mtimeMs > newest.mtimeMs)
            newest = { file, mtimeMs: stat.mtimeMs, size: stat.size };
        } catch {
          // No frame from this browser yet.
        }
      }
    }
    const latest = this.#shown.get(input.testRunId) ?? null;
    if (newest === null) return latest?.frame ?? null;
    // An Android frame taken after the newest web frame stays (the run moved on to the device).
    // Unless its latest screen tool was the browser's (an unchanged page writes no new frame).
    const backOnWeb = mine.some(([, tracked]) => tracked.last === 'web');
    if (
      latest !== null &&
      latest.key.startsWith('android:') &&
      latest.androidAt > newest.mtimeMs &&
      !backOnWeb
    )
      return latest.frame;
    const key = 'web:' + newest.file + ':' + String(newest.mtimeMs) + ':' + String(newest.size);
    if (latest !== null && latest.key === key) return latest.frame;
    let body: Buffer;
    try {
      body = readFileSync(newest.file);
    } catch {
      return latest?.frame ?? null;
    }
    if (!isJpeg(body)) return latest?.frame ?? null;
    return this.#show(input.testRunId, key, {
      capturedAt: new Date(newest.mtimeMs).toISOString(),
      contentType: 'image/jpeg',
      body,
      platform: null,
    });
  }

  #show(
    testRunId: string,
    key: string,
    frame: Omit<SkillFrame, 'sequence'>,
    androidAt = 0,
  ): SkillFrame {
    const before = this.#shown.get(testRunId);
    const next: SkillFrame = { ...frame, sequence: (before?.frame.sequence ?? 0) + 1 };
    this.#shown.delete(testRunId);
    this.#shown.set(testRunId, { key, frame: next, androidAt });
    while (this.#shown.size > MAX_TRACKED) this.#shown.delete(this.#shown.keys().next().value!);
    return next;
  }

  async #android(
    testRunId: string,
    device: string,
    agentRunId: string,
  ): Promise<SkillFrame | null> {
    let png: Buffer | null;
    // The run may be on its way to another device: a bridged capture says itself what it is of.
    let platform: RunDevice['platform'] = devicePlatform(device);
    try {
      const far = this.#remote?.(agentRunId);
      if (far === undefined) png = await this.#capture(device);
      else {
        const taken = await far;
        png = taken?.body ?? null;
        platform = taken?.platform ?? platform;
      }
    } catch {
      png = null;
    }
    if (png === null || !(isPng(png) || isJpeg(png)) || png.length > 4 * MAX_FRAME_BYTES)
      return null;
    const at = this.#now();
    const key = 'android:' + device + ':' + createHash('sha1').update(png).digest('hex');
    const shown = this.#shown.get(testRunId);
    if (shown !== undefined && shown.key === key) {
      shown.androidAt = at;
      return shown.frame;
    }
    let small: { contentType: 'image/jpeg' | 'image/png'; body: Buffer };
    try {
      small = await this.#shrink(png);
    } catch {
      small = { contentType: isJpeg(png) ? 'image/jpeg' : 'image/png', body: png };
    }
    return this.#show(
      testRunId,
      key,
      { capturedAt: new Date(at).toISOString(), platform, ...small },
      at,
    );
  }

  #adbText(args: string[]): Promise<string | null> {
    const adb = this.#adb;
    if (adb === null) return Promise.resolve(null);
    return new Promise((resolve) => {
      execFile(
        adb,
        args,
        { encoding: 'utf8', timeout: 4000, maxBuffer: 200_000 },
        (error, stdout) => resolve(error ? null : stdout),
      );
    });
  }

  /** K-385: `#serial` for the app version reader; null when the device is not connected. */
  serialOf(device: string): Promise<string | null> {
    return DEVICE.test(device) ? this.#serial(device) : Promise.resolve(null);
  }

  /**
   * The `adb` serial of a device as the run's mobile tools name it: the serial itself, or (the
   * `mobile` connection names an emulator by its AVD) the running emulator with that AVD name.
   */
  async #serial(device: string): Promise<string | null> {
    const known = this.#serials.get(device);
    if (known !== undefined && this.#now() - known.at < 30_000) return known.serial;
    const listed = await this.#adbText(['devices']);
    if (listed === null) return null;
    const serials = listed
      .split('\n')
      .slice(1)
      .map((line) => line.trim().split(/\s+/))
      .filter((parts) => parts[1] === 'device' && DEVICE.test(parts[0] ?? ''))
      .map((parts) => parts[0]!);
    let serial: string | null = serials.includes(device) ? device : null;
    const plain = (name: string): string => name.trim().replace(/[ _]/g, '_').toLowerCase();
    if (serial === null)
      for (const candidate of serials.filter((id) => id.startsWith('emulator-'))) {
        const avd = await this.#adbText([
          '-s',
          candidate,
          'shell',
          'getprop',
          'ro.boot.qemu.avd_name',
        ]);
        if (avd !== null && plain(avd) !== '' && plain(avd) === plain(device)) {
          serial = candidate;
          break;
        }
      }
    this.#serials.set(device, { serial, at: this.#now() });
    while (this.#serials.size > MAX_TRACKED)
      this.#serials.delete(this.#serials.keys().next().value!);
    return serial;
  }

  /**
   * An iOS simulator (the `mobile` connection names it by its UDID): its screen as a JPEG, read
   * with `xcrun simctl io`. macOS with Xcode only; nothing is written to the simulator.
   */
  #simctl(udid: string): Promise<Buffer | null> {
    const xcrun = '/usr/bin/xcrun';
    if (process.platform !== 'darwin' || !SIMULATOR.test(udid) || !existsSync(xcrun))
      return Promise.resolve(null);
    // `simctl` writes to a file only (`-` is not standard output here).
    this.#ensure();
    const target = path.join(
      this.#dir,
      'ios-' +
        String(process.pid) +
        '-' +
        String(this.#now()) +
        '-' +
        udid.slice(0, 8) +
        '.jpg.tmp',
    );
    return new Promise((resolve) => {
      execFile(
        xcrun,
        ['simctl', 'io', udid, 'screenshot', '--type=jpeg', target],
        { timeout: 5000 },
        (error) => {
          let body: Buffer | null = null;
          try {
            if (!error) body = readFileSync(target);
          } catch {
            body = null;
          }
          rmSync(target, { force: true });
          resolve(body);
        },
      );
    });
  }

  async #screencap(device: string): Promise<Buffer | null> {
    const adb = this.#adb;
    if (adb === null || !DEVICE.test(device)) return null;
    const serial = await this.#serial(device);
    if (serial === null) return null;
    return new Promise((resolve) => {
      execFile(
        adb,
        ['-s', serial, 'exec-out', 'screencap', '-p'],
        { encoding: 'buffer', timeout: 5000, maxBuffer: 4 * MAX_FRAME_BYTES },
        (error, stdout) => resolve(error ? null : stdout),
      );
    });
  }

  /** macOS: a JPEG at most 960 px on its long side (no new dependency); elsewhere the PNG. */
  #sips(png: Buffer): Promise<{ contentType: 'image/jpeg' | 'image/png'; body: Buffer }> {
    const asIs: { contentType: 'image/jpeg' | 'image/png'; body: Buffer } = {
      contentType: isJpeg(png) ? 'image/jpeg' : 'image/png',
      body: png,
    };
    const sips = '/usr/bin/sips';
    if (process.platform !== 'darwin' || !existsSync(sips)) return Promise.resolve(asIs);
    this.#ensure();
    const stem = path.join(this.#dir, 'android-' + process.pid + '-' + String(this.#now()));
    const source = stem + (isJpeg(png) ? '.jpg.src' : '.png');
    const target = stem + '.out.jpg.tmp';
    writeFileSync(source, png, { mode: 0o600 });
    return new Promise((resolve) => {
      execFile(
        sips,
        ['-s', 'format', 'jpeg', '-s', 'formatOptions', '60', '-Z', '960', source, '--out', target],
        { timeout: 5000 },
        (error) => {
          let out = asIs;
          try {
            if (!error) {
              const body = readFileSync(target);
              if (isJpeg(body)) out = { contentType: 'image/jpeg', body };
            }
          } catch {
            // The PNG is served as it is.
          }
          rmSync(source, { force: true });
          rmSync(target, { force: true });
          resolve(out);
        },
      );
    });
  }
}
