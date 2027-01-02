/**
 * K-419 (#651): how much of the container's memory is in use, and whether one more test run or
 * agent run fits. The numbers come from the container's own cgroup files; where there is none
 * (a Mac, a container without a memory limit) nothing is known and only the count settings
 * (`STUDIO_MAX_TEST_RUNS`, `STUDIO_MAX_AGENT_RUNS`) apply.
 *
 * Two numbers are read. The working set (`memory.current` minus `inactive_file`) is the value
 * the cluster shows, and it is reported. The gate decides on "in use": `memory.current` minus
 * the page cache nobody has mapped (`file` − `shmem` − `file_mapped`). Measured (31.12.2026):
 * after runs end the working set does not come back, because screenshots and downloads stay in
 * `active_file` until the kernel is short of memory; counted as in use they would make the gate
 * hold runs back for memory the kernel gives up at once. Mapped files (the browser's and the
 * model client's own code) and `/dev/shm` stay counted.
 */
import fs from 'node:fs';
import path from 'node:path';

export type CapacityKind = 'run' | 'agent';

export interface MemoryReading {
  limitBytes: number;
  currentBytes: number;
  inactiveFileBytes: number;
  /** tmpfs and shared memory (`/dev/shm`): part of the working set and of "in use". */
  shmemBytes: number;
  /** `memory.current` − `inactive_file`: what the cluster shows. */
  workingSetBytes: number;
  /** What the gate counts: everything but the page cache nobody has mapped. */
  inUseBytes: number;
}

export interface ProcessGroup {
  count: number;
  /** Proportional set size where the kernel gives it, else resident set size. */
  bytes: number;
}

export interface CapacitySnapshot {
  /** null: no memory limit is known here; the gate is open. */
  memory: MemoryReading | null;
  admitPercent: number;
  budgetBytes: number | null;
  /** Promised to runs and agents that have just started and have not grown into it yet. */
  reservedBytes: number;
  runEstimateBytes: number;
  agentEstimateBytes: number;
  /** `cpu.pressure` "some avg10" (percent of time something waited for a processor). */
  cpuPressureAvg10: number | null;
  cpuCount: number | null;
}

export interface CapacityGate {
  fits(kind: CapacityKind): boolean;
  /**
   * Sets the estimate aside for a start that has just been let in. Asked again for the same
   * `seat` its time begins again: a process may start later than it was let in.
   */
  reserve(kind: CapacityKind, seat?: object): void;
  /** Whether a memory limit is known (false: `fits` is always true). */
  limited(): boolean;
}

export interface CapacityOptions {
  /** Share of the limit new work may fill, 1–100; 0 switches the memory gate off. */
  admitPercent: number;
  runBytes: number;
  agentBytes: number;
  cgroupRoot?: string;
  procRoot?: string;
  /** How long a start's estimate stays set aside before its real use is trusted. */
  rampMs?: number;
  now?: () => number;
}

export const DEFAULT_ADMIT_PERCENT = 85;
export const DEFAULT_RUN_MEMORY_MB = 700;
/**
 * Measured 31.12.2026 in a container with the pod's limits (4 CPU, 8 GiB), 1 to 6 runs at once on
 * a picture-heavy page with a scripted model: a run (two model client processes, the browser
 * tool server, the browser) held 416–445 MB and peaked at 540 MB while the page loaded; with real
 * model traffic the two client processes were measured at 337 MB instead of 188 MB. 700 MB keeps
 * that margin. One model client process alone: 146 MB (about 170 MB with real traffic).
 */
export const DEFAULT_AGENT_MEMORY_MB = 200;
const DEFAULT_RAMP_MS = 60_000;
const READ_TTL_MS = 1000;
/** cgroup v1 writes "no limit" as a number near 2^63. */
const UNLIMITED_FROM = 2 ** 60;

const readText = (file: string): string | null => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};
const whole = (text: string | null): number | null => {
  if (text === null) return null;
  const n = Number(text.trim());
  return Number.isFinite(n) && n >= 0 ? n : null;
};
const statField = (stat: string | null, name: string): number => {
  if (stat === null) return 0;
  const line = stat.split('\n').find((l) => l.startsWith(name + ' '));
  return whole(line?.slice(name.length + 1) ?? null) ?? 0;
};

/** The container's memory from cgroup v2, else v1; null where neither gives a limit. */
export function readMemory(cgroupRoot: string): MemoryReading | null {
  let limit = whole(readText(path.join(cgroupRoot, 'memory.max')));
  let current = whole(readText(path.join(cgroupRoot, 'memory.current')));
  let stat = readText(path.join(cgroupRoot, 'memory.stat'));
  let inactive = statField(stat, 'inactive_file');
  let shmem = statField(stat, 'shmem');
  let file = statField(stat, 'file');
  let mapped = statField(stat, 'file_mapped');
  if (limit === null || current === null) {
    const v1 = path.join(cgroupRoot, 'memory');
    limit = whole(readText(path.join(v1, 'memory.limit_in_bytes')));
    current = whole(readText(path.join(v1, 'memory.usage_in_bytes')));
    stat = readText(path.join(v1, 'memory.stat'));
    inactive = statField(stat, 'total_inactive_file');
    shmem = statField(stat, 'total_shmem');
    file = statField(stat, 'total_cache');
    mapped = statField(stat, 'total_mapped_file');
  }
  if (limit === null || current === null || limit <= 0 || limit >= UNLIMITED_FROM) return null;
  return {
    limitBytes: limit,
    currentBytes: current,
    inactiveFileBytes: inactive,
    shmemBytes: shmem,
    workingSetBytes: Math.max(0, current - inactive),
    // Without a `file` line nothing is known about the cache: the working set stands in.
    inUseBytes:
      file > 0
        ? Math.max(0, current - Math.max(0, file - shmem - mapped))
        : Math.max(0, current - inactive),
  };
}

const GROUPS: [string, RegExp][] = [
  ['browser', /chrome|chromium|headless_shell/i],
  ['claude', /(^|\/)claude(\s|$)|claude-code|@anthropic-ai/i],
  ['studio', /src\/main\.ts/],
  ['node', /(^|\/)node(\s|$)/],
];

export class Capacity implements CapacityGate {
  readonly #o: CapacityOptions;
  readonly #cgroupRoot: string;
  readonly #procRoot: string;
  readonly #now: () => number;
  #reservations: { seat: object; bytes: number; until: number }[] = [];
  #read: { at: number; memory: MemoryReading | null } | null = null;

  constructor(options: CapacityOptions) {
    this.#o = options;
    this.#cgroupRoot = options.cgroupRoot ?? '/sys/fs/cgroup';
    this.#procRoot = options.procRoot ?? '/proc';
    this.#now = options.now ?? Date.now;
  }

  #memory(): MemoryReading | null {
    const now = this.#now();
    if (this.#read === null || now - this.#read.at >= READ_TTL_MS)
      this.#read = { at: now, memory: readMemory(this.#cgroupRoot) };
    return this.#read.memory;
  }

  #reserved(): number {
    const now = this.#now();
    this.#reservations = this.#reservations.filter((r) => r.until > now);
    return this.#reservations.reduce((sum, r) => sum + r.bytes, 0);
  }

  #estimate(kind: CapacityKind): number {
    return kind === 'run' ? this.#o.runBytes : this.#o.agentBytes;
  }

  limited(): boolean {
    return this.#o.admitPercent > 0 && this.#memory() !== null;
  }

  fits(kind: CapacityKind): boolean {
    if (this.#o.admitPercent <= 0) return true;
    const memory = this.#memory();
    if (memory === null) return true;
    const budget = (memory.limitBytes * this.#o.admitPercent) / 100;
    return memory.inUseBytes + this.#reserved() + this.#estimate(kind) <= budget;
  }

  reserve(kind: CapacityKind, seat: object = {}): void {
    if (!this.limited()) return;
    this.#reservations = this.#reservations.filter((r) => r.seat !== seat);
    this.#reservations.push({
      seat,
      bytes: this.#estimate(kind),
      until: this.#now() + (this.#o.rampMs ?? DEFAULT_RAMP_MS),
    });
  }

  snapshot(): CapacitySnapshot {
    const memory = this.#memory();
    const pressure = readText(path.join(this.#cgroupRoot, 'cpu.pressure'));
    const avg10 = pressure?.match(/^some .*?avg10=([0-9.]+)/m)?.[1];
    const cpuMax = readText(path.join(this.#cgroupRoot, 'cpu.max'))?.trim().split(/\s+/);
    const quota = cpuMax && cpuMax[0] !== 'max' ? Number(cpuMax[0]) / Number(cpuMax[1]) : null;
    return {
      memory,
      admitPercent: this.#o.admitPercent,
      budgetBytes:
        memory !== null && this.#o.admitPercent > 0
          ? Math.floor((memory.limitBytes * this.#o.admitPercent) / 100)
          : null,
      reservedBytes: this.#reserved(),
      runEstimateBytes: this.#o.runBytes,
      agentEstimateBytes: this.#o.agentBytes,
      cpuPressureAvg10: avg10 !== undefined ? Number(avg10) : null,
      cpuCount: quota !== null && Number.isFinite(quota) ? quota : null,
    };
  }

  /**
   * The container's processes by kind, with their memory. Only counts and bytes: no command
   * line, no argument, no environment leaves this function. null where there is no `/proc`.
   */
  async processes(): Promise<Record<string, ProcessGroup> | null> {
    let pids: string[];
    try {
      pids = (await fs.promises.readdir(this.#procRoot)).filter((name) => /^\d+$/.test(name));
    } catch {
      return null;
    }
    const groups: Record<string, ProcessGroup> = {};
    await Promise.all(
      pids.map(async (pid) => {
        const dir = path.join(this.#procRoot, pid);
        try {
          const cmd = (await fs.promises.readFile(path.join(dir, 'cmdline'), 'utf8'))
            .split('\0')
            .join(' ');
          if (cmd.trim() === '') return;
          let kb: number | null = null;
          try {
            const rollup = await fs.promises.readFile(path.join(dir, 'smaps_rollup'), 'utf8');
            kb = whole(rollup.match(/^Pss:\s+(\d+) kB/m)?.[1] ?? null);
          } catch {
            /* not readable: fall back to the resident size */
          }
          if (kb === null) {
            const status = await fs.promises.readFile(path.join(dir, 'status'), 'utf8');
            kb = whole(status.match(/^VmRSS:\s+(\d+) kB/m)?.[1] ?? null);
          }
          if (kb === null) return;
          const group = GROUPS.find(([, pattern]) => pattern.test(cmd))?.[0] ?? 'other';
          const into = (groups[group] ??= { count: 0, bytes: 0 });
          into.count += 1;
          into.bytes += kb * 1024;
        } catch {
          /* the process ended while it was being read */
        }
      }),
    );
    return groups;
  }
}
