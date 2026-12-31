/**
 * Mock `adb`: a real executable (so a test sees the real process, its arguments and its end) over
 * made-up devices kept in a JSON file. For isolated tests only; it never talks to a device or to
 * the real `adb`.
 *
 * It behaves like the real one where Studio depends on it:
 * - `adb shell a b c` joins its arguments with spaces and hands them to the device's shell. The
 *   mock understands plain words and 'single quoted' ones; anything else a shell would act on is
 *   refused and kept in `shellAttempts`.
 * - a failed install prints the local file's path; every call prints a logcat-like line to stderr.
 *   Neither may show up in anything Studio writes.
 */
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const MOCK_LOGCAT = 'D/OkHttp: Authorization uydurmalogcatsatiri0123';

export interface MockInstalled {
  sha256: string;
  versionCode: number;
  signer: string;
}

export interface MockDevice {
  /** The names `adb devices` lists it under; an emulator can have two at once. */
  serials: string[];
  /** Default `device`. */
  state?: string;
  /** The AVD's name; null: a real phone. */
  avd: string | null;
  /** Replaces single properties, e.g. an emulator that answers only one of the two. */
  props?: Record<string, string>;
  packages?: Record<string, MockInstalled>;
}

/** What the mock knows about a file it is given; without one it is not an APK. */
export interface MockApkFacts {
  packageName: string;
  /** Default 1. */
  versionCode?: number;
  /** Default `test`. */
  signer?: string;
}

/** Answers the calls whose arguments, joined with spaces, contain `match`. */
export interface MockAdbFault {
  match: string;
  /** Default: every matching call. */
  times?: number;
  stdout?: string;
  stderr?: string;
  /** Default 1. */
  code?: number;
  /** Never ends by itself. */
  hang?: boolean;
  /** With `hang`: does not end when it is asked to either, only when it is killed. */
  stubborn?: boolean;
  /** The call works as usual, but the device ends up with another file. */
  corrupt?: boolean;
}

interface State {
  devices: MockDevice[];
  apks: Record<string, MockApkFacts>;
  faults: MockAdbFault[];
  /** Grows with every install: the path on the device changes each time. */
  installs: number;
}

export interface AdbMock {
  /** The executable. */
  readonly path: string;
  /** The arguments of every call so far, in order. */
  calls(): string[][];
  /** Calls that contain all of these arguments. */
  callsWith(...args: string[]): string[][];
  /** Process ids of the calls so far. */
  pids(): number[];
  shellAttempts(): string[];
  setDevices(...devices: MockDevice[]): void;
  device(serial: string): MockDevice;
  addApk(sha256: string, facts: MockApkFacts): void;
  fail(...faults: MockAdbFault[]): void;
  clearFaults(): void;
}

/** Runs in its own process, once per `adb` call. Plain JavaScript on purpose. */
const SCRIPT = String.raw`
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const dir = __dirname;
const args = process.argv.slice(2);
const log = (name, value) => fs.appendFileSync(path.join(dir, name), JSON.stringify(value) + '\n');
const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
const write = (state) => {
  const file = path.join(dir, 'state.' + process.pid + '.tmp');
  fs.writeFileSync(file, JSON.stringify(state));
  fs.renameSync(file, path.join(dir, 'state.json'));
};
const end = (code, stdout, stderr) => {
  fs.writeSync(2, LOGCAT + '\n');
  if (stderr) fs.writeSync(2, stderr + '\n');
  if (stdout) fs.writeSync(1, stdout + '\n');
  process.exit(code);
};
/** The words the device's shell would make of the line; null: something it would act on. */
const shellWords = (line) => {
  const words = [];
  for (const part of line.match(/'[^']*'|[^\s]+/g) || []) {
    if (part.startsWith("'") && part.endsWith("'") && part.length > 1) words.push(part.slice(1, -1));
    else if (/^[A-Za-z0-9_@%+=:,.\/-]+$/.test(part)) words.push(part);
    else return null;
  }
  return words;
};
const main = () => {
  log('calls.jsonl', args);
  log('pids.jsonl', process.pid);
  const state = read();
  const line = args.join(' ');
  const fault = state.faults.find((f) => (f.times === undefined || f.times > 0) && line.includes(f.match));
  if (fault && fault.times !== undefined) {
    fault.times -= 1;
    write(state);
  }
  if (fault && fault.hang) {
    if (fault.stubborn) process.on('SIGTERM', () => {});
    return void setInterval(() => {}, 1000);
  }
  if (fault && !fault.corrupt)
    return end(fault.code === undefined ? 1 : fault.code, fault.stdout, fault.stderr);

  if (args[0] === 'devices') {
    const lines = state.devices.flatMap((d) => d.serials.map((s) => s + '\t' + (d.state || 'device')));
    return end(0, ['List of devices attached', ...lines, ''].join('\n'));
  }
  if (args[0] !== '-s') return end(1, '', 'adb: usage');
  const device = state.devices.find((d) => d.serials.includes(args[1]) && (d.state || 'device') === 'device');
  if (!device) return end(1, '', "adb: device '" + args[1] + "' not found");
  device.packages = device.packages || {};
  const [command, ...rest] = args.slice(2);

  if (command === 'install') {
    const file = rest[rest.length - 1];
    const refuse = (code) => end(1, 'Performing Streamed Install', 'adb: failed to install ' + file + ': Failure [' + code + ']');
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const apk = state.apks[sha256];
    if (!apk) return refuse('INSTALL_PARSE_FAILED_NOT_APK: Failed to parse ' + file);
    const known = device.packages[apk.packageName];
    const versionCode = apk.versionCode === undefined ? 1 : apk.versionCode;
    const signer = apk.signer || 'test';
    if (known && known.signer !== signer)
      return refuse('INSTALL_FAILED_UPDATE_INCOMPATIBLE: Package ' + apk.packageName + ' signatures do not match previously installed version; ignoring!');
    if (known && known.versionCode > versionCode)
      return refuse('INSTALL_FAILED_VERSION_DOWNGRADE: Downgrade detected: Update version code ' + versionCode + ' is older than current ' + known.versionCode);
    device.packages[apk.packageName] = {
      sha256: fault && fault.corrupt ? 'f'.repeat(64) : sha256,
      versionCode,
      signer,
    };
    state.installs += 1;
    write(state);
    return end(0, 'Performing Streamed Install\nSuccess');
  }
  if (command === 'uninstall') {
    if (!device.packages[rest[0]]) return end(1, 'Failure [DELETE_FAILED_INTERNAL_ERROR]');
    delete device.packages[rest[0]];
    write(state);
    return end(0, 'Success');
  }
  if (command !== 'shell') return end(1, '', 'adb: unknown command ' + command);

  const words = shellWords(rest.join(' '));
  if (words === null) {
    log('shell.jsonl', rest.join(' '));
    return end(0, '');
  }
  const pathOf = (name) => '/data/app/~~Uy' + state.installs + 'durma==/' + name + '-Ab_c-' + state.installs + '==/base.apk';
  if (words[0] === 'getprop') {
    const props = {
      ...(device.avd === null
        ? {}
        : { 'ro.kernel.qemu': '1', 'ro.boot.qemu': '1', 'ro.boot.qemu.avd_name': device.avd }),
      ...device.props,
    };
    return end(0, props[words[1]] === undefined ? '' : props[words[1]]);
  }
  if (words[0] === 'pm' && words[1] === 'path')
    return device.packages[words[2]] ? end(0, 'package:' + pathOf(words[2])) : end(1, '');
  if (words[0] === 'pm' && words[1] === 'clear')
    return device.packages[words[2]] ? end(0, 'Success') : end(0, 'Failed');
  if (words[0] === 'sha256sum') {
    const found = Object.entries(device.packages).find(([name]) => pathOf(name) === words[1]);
    return found
      ? end(0, found[1].sha256 + '  ' + words[1])
      : end(1, '', 'sha256sum: ' + words[1] + ': No such file or directory');
  }
  return end(127, '', '/system/bin/sh: ' + words[0] + ': inaccessible or not found');
};
main();
`;

/** Writes the executable and its state into `dir`, which must exist and be the mock's own. */
export function createAdbMock(dir: string): AdbMock {
  const stateFile = path.join(dir, 'state.json');
  const executable = path.join(dir, 'adb');
  const read = (): State => JSON.parse(readFileSync(stateFile, 'utf8')) as State;
  const change = (edit: (state: State) => void): void => {
    const state = read();
    edit(state);
    writeFileSync(`${stateFile}.test`, JSON.stringify(state));
    renameSync(`${stateFile}.test`, stateFile);
  };
  const lines = <T>(name: string): T[] => {
    const file = path.join(dir, name);
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as T);
  };
  writeFileSync(
    stateFile,
    JSON.stringify({ devices: [], apks: {}, faults: [], installs: 0 } satisfies State),
  );
  writeFileSync(
    executable,
    `#!${process.execPath}\nconst LOGCAT = ${JSON.stringify(MOCK_LOGCAT)};${SCRIPT}`,
  );
  chmodSync(executable, 0o700);
  const calls = (): string[][] => lines<string[]>('calls.jsonl');
  return {
    path: executable,
    calls,
    callsWith: (...args) => calls().filter((call) => args.every((arg) => call.includes(arg))),
    pids: () => lines<number>('pids.jsonl'),
    shellAttempts: () => lines<string>('shell.jsonl'),
    setDevices: (...devices) => change((state) => void (state.devices = devices)),
    device: (serial) => {
      const found = read().devices.find((device) => device.serials.includes(serial));
      if (!found) throw new Error(`sahte cihaz yok: ${serial}`);
      return found;
    },
    addApk: (sha256, facts) => change((state) => void (state.apks[sha256] = facts)),
    fail: (...faults) => change((state) => void state.faults.push(...faults)),
    clearFaults: () => change((state) => void (state.faults = [])),
  };
}
