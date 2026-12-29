/**
 * K-372: Android devices beside the server, and connecting one over the network.
 *
 * On a shared installation nobody has a shell beside the server, and the agent is told not to
 * run "adb connect" itself. So Studio offers it as a narrow operation: list, connect, disconnect.
 * Nothing else of adb is reachable from here; the address is an IPv4 address and a port (no host
 * names, so nothing is resolved), inside the networks the installation allows
 * (STUDIO_ADB_ALLOWED_NETS). adb is run with an argument array, never through a shell.
 */
import { execFile } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { AndroidConnectResult, AndroidDevice, AndroidDeviceState } from '@studio/contracts';
import { AppError, NotFoundError, ValidationError } from '../errors.ts';
import { ipv4 } from './nets.ts';
import type { Net } from './nets.ts';

export { parseNets } from './nets.ts';
export type { Net } from './nets.ts';

type Run = (args: string[]) => Promise<{ stdout: string; code: number }>;

const ADDRESS = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{1,5})$/;
const TIMEOUT_MS = 12_000;

const refusal = (message: 'format' | 'not_allowed', text: string): ValidationError =>
  new ValidationError([{ path: 'body.address', message }], text);

function parseDevices(stdout: string): AndroidDevice[] {
  const devices: AndroidDevice[] = [];
  for (const line of stdout.split('\n').slice(1)) {
    const match = /^(\S+)\s+(\S+)(.*)$/.exec(line.trim());
    if (!match) continue;
    const [, id = '', rawState = '', rest = ''] = match;
    if (id.startsWith('*') || id.length > 100) continue;
    const state: AndroidDeviceState =
      rawState === 'device' || rawState === 'unauthorized' || rawState === 'offline'
        ? rawState
        : 'other';
    const model = /\bmodel:(\S+)/.exec(rest)?.[1]?.replace(/_/g, ' ').slice(0, 100) ?? null;
    devices.push({ id, state, model, network: ADDRESS.test(id) });
  }
  return devices;
}

export class AndroidDevices {
  readonly #adb: string | null;
  readonly #nets: Net[];
  readonly #run: Run;
  readonly #rememberFile: string | null;

  constructor(options: {
    /** The adb executable; null = none on this machine. */
    adb: string | null;
    allowedNets: Net[];
    /** Tests: a stand-in for running adb. */
    run?: Run;
    /**
     * Pod: adb keeps its key pair in "~/.android"; the home directory of a container is not
     * kept, so that directory is made a link to the data disk. Otherwise the phone would ask for
     * approval again after every restart.
     */
    keyHome?: { dataDir: string; home: string };
    /**
     * Where the addresses of connected network devices are kept, so that a restart (which
     * starts adb empty) connects them again without anyone pressing the button.
     */
    rememberFile?: string;
  }) {
    this.#adb = options.adb;
    this.#nets = options.allowedNets;
    const adb = options.adb;
    this.#run =
      options.run ??
      ((args) =>
        new Promise((resolve, reject) => {
          if (adb === null) return reject(new Error('adb yok'));
          execFile(
            adb,
            args,
            { timeout: TIMEOUT_MS, maxBuffer: 1_000_000, windowsHide: true },
            (error, stdout, stderr) => {
              if (error && typeof (error as { code?: unknown }).code !== 'number')
                return reject(error);
              resolve({
                stdout: String(stdout) + String(stderr),
                code: error ? Number((error as { code?: unknown }).code) : 0,
              });
            },
          );
        }));
    if (options.keyHome !== undefined && this.available) linkKeyHome(options.keyHome);
    this.#rememberFile = options.rememberFile ?? null;
    this.restored = this.available ? this.#restore() : Promise.resolve();
  }

  /** Settles when the remembered devices have been tried again (never rejects). */
  readonly restored: Promise<void>;

  #remembered(): string[] {
    if (this.#rememberFile === null) return [];
    try {
      const data: unknown = JSON.parse(readFileSync(this.#rememberFile, 'utf8'));
      return Array.isArray(data)
        ? data.filter((item): item is string => typeof item === 'string').slice(0, 50)
        : [];
    } catch {
      return [];
    }
  }

  #remember(address: string, keep: boolean): void {
    if (this.#rememberFile === null) return;
    const rest = this.#remembered().filter((item) => item !== address);
    try {
      mkdirSync(path.dirname(this.#rememberFile), { recursive: true, mode: 0o700 });
      const temporary = this.#rememberFile + '.' + String(process.pid) + '.tmp';
      writeFileSync(temporary, JSON.stringify(keep ? [...rest, address] : rest), { mode: 0o600 });
      renameSync(temporary, this.#rememberFile);
    } catch {
      // Not remembered: after a restart the person connects it again by hand.
    }
  }

  async #restore(): Promise<void> {
    for (const remembered of this.#remembered()) {
      try {
        await this.#run(['connect', this.#address(remembered)]);
      } catch {
        // No longer allowed, or adb did not answer: left for the person to connect again.
      }
    }
  }

  /** adb is here and at least one network is allowed. */
  get available(): boolean {
    return this.#adb !== null && this.#nets.length > 0;
  }

  get allowedNets(): string[] {
    return this.#nets.map((net) => net.cidr);
  }

  #open(): void {
    if (!this.available) throw new NotFoundError('Bu kurulumda ağ üzerinden cihaz bağlama kapalı');
  }

  async #adbText(args: string[]): Promise<string> {
    try {
      return (await this.#run(args)).stdout;
    } catch {
      throw new AppError('not_ready', 502, 'adb çalıştırılamadı ya da yanıt vermedi');
    }
  }

  /** The address as adb takes it, or the refusal. */
  #address(raw: string): string {
    const address = raw.trim();
    const match = ADDRESS.exec(address);
    const ip = match ? ipv4(match.slice(1, 5)) : null;
    const port = match ? Number(match[5]) : 0;
    if (ip === null || !/^[1-9]\d*$/.test(match?.[5] ?? '') || port > 65535)
      throw refusal('format', 'Adres IPv4:port biçiminde olmalı (örnek: 10.20.3.4:5555)');
    if (!this.#nets.some((net) => (ip & net.mask) >>> 0 === net.base))
      throw refusal('not_allowed', 'Bu adres izinli ağ aralıklarının dışında');
    return address;
  }

  async list(): Promise<AndroidDevice[]> {
    this.#open();
    return parseDevices(await this.#adbText(['devices', '-l']));
  }

  async connect(
    raw: string,
  ): Promise<Pick<AndroidConnectResult, 'outcome' | 'detail' | 'devices'>> {
    this.#open();
    const address = this.#address(raw);
    const said = await this.#adbText(['connect', address]);
    const devices = await this.list();
    const state = devices.find((device) => device.id === address)?.state;
    if (state === 'device' || state === 'unauthorized') this.#remember(address, true);
    if (state === 'device') return { outcome: 'connected', detail: null, devices };
    if (state === 'unauthorized') return { outcome: 'unauthorized', detail: null, devices };
    // adb's own words, one line, nothing but printable text.
    const detail = (said.split('\n').find((line) => line.trim() !== '') ?? '')
      .replace(/[^\x20-\x7e]/g, ' ')
      .trim()
      .slice(0, 300);
    return { outcome: 'failed', detail: detail === '' ? null : detail, devices };
  }

  /** Drops a NETWORK device; a USB device or an emulator is not this operation's to drop. */
  async disconnect(raw: string): Promise<{ devices: AndroidDevice[] }> {
    this.#open();
    const address = raw.trim();
    if (!ADDRESS.test(address) || address.length > 21)
      throw refusal('format', 'Yalnız ağ üzerinden bağlı cihaz (IPv4:port) ayrılabilir');
    await this.#adbText(['disconnect', address]);
    this.#remember(address, false);
    return { devices: await this.list() };
  }
}

/** "~/.android" → "<data>/android" (0700). Never replaces something that is already there. */
function linkKeyHome(keyHome: { dataDir: string; home: string }): void {
  const target = path.join(keyHome.dataDir, 'android');
  const link = path.join(keyHome.home, '.android');
  try {
    mkdirSync(target, { recursive: true, mode: 0o700 });
    let present = existsSync(link);
    if (!present) {
      try {
        present = lstatSync(link).isSymbolicLink();
      } catch {
        present = false;
      }
    }
    if (!present) symlinkSync(target, link, 'dir');
  } catch {
    // Without the link adb still works; the phone asks for approval again after a restart.
  }
}
