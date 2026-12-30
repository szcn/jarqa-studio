/**
 * K-385: the version of the tested app, read from the device a mobile tool opened it on: Android
 * from the package manager ("dumpsys package"), an iOS simulator from the installed bundle's
 * Info.plist. Only reads. Null whenever it cannot be told: no adb or Xcode beside the server, a
 * real iPhone, an app that is not installed, or an app of the system (a browser, the settings).
 */
import { execFile } from 'node:child_process';
import path from 'node:path';

type Run = (file: string, args: string[]) => Promise<string | null>;

/** Also what makes the name safe as an argument of the device's shell. */
const APP = /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)+$/;
const SYSTEM_APP = /^com\.(?:android|google\.android|apple|samsung|sec\.android|miui)\./;
const SIMULATOR = /^[0-9A-F]{8}-(?:[0-9A-F]{4}-){3}[0-9A-F]{12}$/i;

const execText: Run = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: 5000, maxBuffer: 4_000_000 }, (error, stdout) =>
      resolve(error ? null : stdout),
    );
  });

const versionText = (name: string | undefined, build: string | undefined): string | null =>
  !name || name === 'null' ? null : build && build !== name ? `${name} (${build})` : name;

export function createAppVersionReader(options: {
  /** The adb executable; null = none on this machine. */
  adb: string | null;
  /** The adb serial of a device as the mobile tools name it; null = not connected. */
  serialOf(device: string): Promise<string | null>;
  /** Tests: a stand-in for running a command. */
  run?: Run;
  platform?: NodeJS.Platform;
}): (target: { device: string; app: string }) => Promise<string | null> {
  const run = options.run ?? execText;
  const platform = options.platform ?? process.platform;

  const simulator = async (udid: string, app: string): Promise<string | null> => {
    if (platform !== 'darwin') return null;
    const bundle = (
      await run('/usr/bin/xcrun', ['simctl', 'get_app_container', udid, app, 'app'])
    )?.trim();
    if (!bundle || !path.isAbsolute(bundle)) return null;
    const read = async (key: string): Promise<string | undefined> =>
      (
        await run('/usr/bin/plutil', [
          '-extract',
          key,
          'raw',
          '-o',
          '-',
          path.join(bundle, 'Info.plist'),
        ])
      )?.trim();
    return versionText(await read('CFBundleShortVersionString'), await read('CFBundleVersion'));
  };

  const android = async (device: string, app: string): Promise<string | null> => {
    const serial = options.adb === null ? null : await options.serialOf(device);
    if (options.adb === null || serial === null) return null;
    const info = await run(options.adb, ['-s', serial, 'shell', 'dumpsys', 'package', app]);
    // The first entry is the installed package; a replaced system version may follow it.
    return versionText(
      /\bversionName=(\S+)/.exec(info ?? '')?.[1],
      /\bversionCode=(\d+)/.exec(info ?? '')?.[1],
    );
  };

  return async ({ device, app }) => {
    if (!APP.test(app) || app.length > 200 || SYSTEM_APP.test(app)) return null;
    return SIMULATOR.test(device) ? simulator(device, app) : android(device, app);
  };
}
