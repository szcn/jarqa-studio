/**
 * K-464: who holds a vault pipe (`secretsPipe`), told by what the reading process IS.
 *
 * #509 accepted any process whose command line contained `--secrets <pipe>`: text an agent's
 * shell can write. Here the one reader must be the server Studio configured for this run:
 *  - the file the kernel runs for it is the configured program (not its `argv[0]`);
 *  - its arguments are exactly the configured ones (so the script is the installed one and no
 *    `-e`, `-r`, `--import` or loader comes before it);
 *  - no variable that loads code into it (`NODE_OPTIONS`, `LD_PRELOAD` …) differs from Studio's;
 *  - it descends from a process this server started with the run's mark in its environment.
 * Linux reads `/proc` (no package needed, the deployment image has no `lsof`); macOS asks
 * `lsof` and `ps`. A system where neither works answers `unknown`, and the pipe hands nothing over.
 *
 * What this does not stop is written in docs/DECISIONS.md (K-464): the checks read what a process
 * of the same user can arrange, and the real server can be driven by whoever started it.
 */
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { readdir, readFile, readlink, stat } from 'node:fs/promises';

/**
 * #509: who has a pipe open right now, besides this process. `ok`: the one reader is the program
 * the pipe was made for; `refused`: some other process opened it (or a second one); `gone`:
 * nobody was seen (the reader left, its open has not returned yet, or K-461 the listing was cut
 * short: not an answer, the caller may look again); `unknown`: this system cannot tell. K-464:
 * `unknown` hands nothing over.
 */
export type PipeReaderCheck = (file: string) => Promise<'ok' | 'refused' | 'gone' | 'unknown'>;

/** The variable a run's agent process is started with; its value is the run's mark. */
export const RUN_MARK_ENV = 'STUDIO_RUN_MARK';

/** Variables that load code into a program before its own script runs. */
const LOADER_VARIABLES = [
  'NODE_OPTIONS',
  'NODE_PATH',
  'LD_PRELOAD',
  'LD_AUDIT',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'DYLD_FALLBACK_LIBRARY_PATH',
];

/** One process that holds the pipe, as the system describes it. */
export interface ReaderProcess {
  pid: number;
  /** The file the kernel runs for it. */
  exe: string;
  /** Its arguments after `argv[0]`, exactly (Linux); null where only `line` is known. */
  args: string[] | null;
  /** macOS: the whole command line joined by spaces (`ps` does not say where an argument ends). */
  line: string | null;
  /**
   * Names of the loader variables it was started with that differ from this server's own. Null:
   * its environment is not shown (macOS hides that of the system's own programs, such as `cat`).
   */
  loaders: string[] | null;
  /** It descends from a child of this server that was started with the run's mark. Null: as above. */
  ofRun: boolean | null;
}

/** `again`: no answer this time (a process left meanwhile, a listing was cut short). */
export interface ProcessSource {
  /** The processes, other than this one, that have the file open. */
  holders(file: string): Promise<number[] | 'again' | 'unknown'>;
  describe(pid: number, mark: string): Promise<ReaderProcess | 'again' | 'unknown'>;
}

/** The command Studio configured for the server of a pipe. */
export interface ExpectedServer {
  command: string;
  args: readonly string[];
}

export type RefusalReason = 'second_reader' | 'not_the_server' | 'loader_variable' | 'other_run';

function real(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

/**
 * Why this reader is not the configured server; null when it is. `unknown`: it runs the right
 * program with the right arguments, but the rest cannot be told.
 */
export function readerMismatch(
  reader: ReaderProcess,
  server: ExpectedServer,
): RefusalReason | 'unknown' | null {
  if (real(reader.exe) !== real(server.command)) return 'not_the_server';
  if (reader.args !== null) {
    if (
      reader.args.length !== server.args.length ||
      reader.args.some((arg, index) => arg !== server.args[index])
    )
      return 'not_the_server';
  } else {
    const tail = server.args.length > 0 ? ` ${server.args.join(' ')}` : '';
    const lines = [server.command, real(server.command), reader.exe].map((first) => first + tail);
    if (reader.line === null || !lines.includes(reader.line)) return 'not_the_server';
  }
  if (reader.loaders === null || reader.ofRun === null) return 'unknown';
  if (reader.loaders.length > 0) return 'loader_variable';
  return reader.ofRun ? null : 'other_run';
}

/**
 * The check of a vault pipe: its ONE reader is the configured server of this run. Every answer
 * comes from two listings of the holders with the look at the reader between them (K3): a second
 * reader that is there at either listing stops the hand-over.
 */
export function serverPipeReaders(input: {
  /** Read at each check: the pipe exists before its server's command does. */
  server: () => ExpectedServer | null;
  mark: string;
  /** Told why a reader was refused (a word, no value). */
  onRefusal?: ((reason: RefusalReason) => void) | undefined;
  source?: ProcessSource | undefined;
}): PipeReaderCheck {
  const refuse = (reason: RefusalReason): 'refused' => {
    input.onRefusal?.(reason);
    return 'refused';
  };
  return async (file) => {
    const source = input.source ?? systemSource();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const first = await source.holders(file);
      if (first === 'unknown') return 'unknown';
      if (first === 'again') return 'gone';
      if (first.length === 0) {
        // The reader's open returns a moment after ours: look again before giving up.
        await new Promise((resolve) => setTimeout(resolve, 50));
        continue;
      }
      if (first.length > 1) return refuse('second_reader');
      const server = input.server();
      if (server === null) return 'unknown';
      const reader = await source.describe(first[0]!, input.mark);
      if (reader === 'unknown') return 'unknown';
      if (reader === 'again') return 'gone';
      const reason = readerMismatch(reader, server);
      if (reason === 'unknown') return 'unknown';
      if (reason !== null) return refuse(reason);
      const second = await source.holders(file);
      if (second === 'unknown') return 'unknown';
      if (second === 'again') return 'gone';
      if (second.length > 1) return refuse('second_reader');
      // Another process under the same number, or the reader left: not the one that was looked at.
      return second.length === 1 && second[0] === first[0] ? 'ok' : 'gone';
    }
    return 'gone';
  };
}

let defaultSource: ProcessSource | undefined;

/** `/proc` on Linux, `lsof` and `ps` elsewhere. */
export function systemSource(): ProcessSource {
  defaultSource ??= process.platform === 'linux' ? procSource() : lsofSource();
  return defaultSource;
}

/* ---------------- Linux: /proc ---------------- */

/** `/proc/<pid>/stat`: the parent and the start time (which tells a reused number apart). */
async function procStat(dir: string): Promise<{ parent: number; started: string }> {
  const text = await readFile(`${dir}/stat`, 'utf8');
  // The name (second field) may hold spaces and brackets: the fields after its last bracket.
  const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
  return { parent: Number(fields[1]), started: fields[19] ?? '' };
}

async function procEnvironment(dir: string): Promise<string[]> {
  return (await readFile(`${dir}/environ`, 'utf8')).split('\0');
}

function denied(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'EACCES' || code === 'EPERM';
}

/**
 * Linux: the holders are the processes with a descriptor on the pipe's inode (`/proc/<pid>/fd`),
 * a reader is described by `exe`, `cmdline`, `environ` and `stat`. Processes of other users cannot
 * be read and cannot open a 0600 pipe either. `root` and `self` are given by tests.
 */
export function procSource(root = '/proc', self = process.pid): ProcessSource {
  const own = (name: string): boolean => process.env[name] !== undefined;
  return {
    async holders(file) {
      let entries: string[];
      try {
        entries = (await readdir(root)).filter((name) => /^\d+$/.test(name));
      } catch {
        return 'unknown';
      }
      if (entries.length === 0) return 'unknown';
      let target: { dev: number; ino: number };
      try {
        target = await stat(file);
      } catch {
        return []; // removed meanwhile: nobody can hold it
      }
      const found: number[] = [];
      const holds = async (pid: string): Promise<void> => {
        let descriptors: string[];
        try {
          descriptors = await readdir(`${root}/${pid}/fd`);
        } catch {
          return; // it left, or it is another user's
        }
        for (const fd of descriptors) {
          try {
            const open = await stat(`${root}/${pid}/fd/${fd}`);
            if (open.ino === target.ino && open.dev === target.dev) {
              found.push(Number(pid));
              return;
            }
          } catch {
            // closed meanwhile
          }
        }
      };
      const others = entries.filter((pid) => Number(pid) !== self);
      // A few at a time: the look is off the event loop and does not flood the thread pool.
      for (let at = 0; at < others.length; at += 16)
        await Promise.all(others.slice(at, at + 16).map(holds));
      return found.sort((a, b) => a - b);
    },
    async describe(pid, mark) {
      const dir = `${root}/${pid}`;
      try {
        const before = await procStat(dir);
        const exe = await readlink(`${dir}/exe`);
        const argv = (await readFile(`${dir}/cmdline`, 'utf8')).split('\0');
        if (argv.at(-1) === '') argv.pop();
        let environment: string[];
        try {
          environment = await procEnvironment(dir);
        } catch (err) {
          if (!denied(err)) throw err;
          // The program and its arguments are known; the rest cannot be told.
          return { pid, exe, args: argv.slice(1), line: null, loaders: null, ofRun: null };
        }
        // The same process all along: a number given to another process has another start time.
        if ((await procStat(dir)).started !== before.started) return 'again';
        const loaders = LOADER_VARIABLES.filter((name) => {
          const entry = environment.find((item) => item.startsWith(`${name}=`));
          if (entry === undefined) return false;
          return !own(name) || entry.slice(name.length + 1) !== process.env[name];
        });
        // Up to the child of this server it descends from; that child carries the run's mark.
        let top: number | null = null;
        let current = pid;
        let parent = before.parent;
        for (let depth = 0; depth < 64; depth += 1) {
          if (parent === self) {
            top = current;
            break;
          }
          if (!(parent > 1)) break;
          current = parent;
          parent = (await procStat(`${root}/${current}`)).parent;
        }
        const ofRun =
          top !== null &&
          (top === pid ? environment : await procEnvironment(`${root}/${top}`)).includes(
            `${RUN_MARK_ENV}=${mark}`,
          );
        return { pid, exe, args: argv.slice(1), line: null, loaders, ofRun };
      } catch (err) {
        // Not readable at all is "cannot tell"; anything else is a process that left.
        return denied(err) ? 'unknown' : 'again';
      }
    },
  };
}

/* ---------------- macOS: lsof and ps ---------------- */

/**
 * What a command printed. `cut`: it did not run to its end (killed at the timeout, or it printed
 * more than the limit), so `out` is only the start of its answer. Null: no such command.
 */
export interface PipeListing {
  out: string;
  cut: boolean;
}

export type PipeCommand = (command: string, args: string[]) => Promise<PipeListing | null>;

const run: PipeCommand = (command, args) =>
  new Promise((resolve) => {
    execFile(
      command,
      args,
      { encoding: 'utf8', timeout: 10_000, maxBuffer: 256 * 1024 * 1024 },
      (err, stdout) => {
        const code = err === null ? 0 : (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') resolve(null);
        // `lsof` exits 1 when one of its selections matched nothing; its output still counts.
        // An exit code is a number; a kill (timeout) has none and the output limit has a name.
        else
          resolve({ out: typeof stdout === 'string' ? stdout : '', cut: typeof code !== 'number' });
      },
    );
  });

/**
 * macOS (and any system without `/proc`): `lsof` lists the processes of this user that hold the
 * pipe (by path; `lsof <fifo>` does not match FIFOs) and the program each one runs (its first
 * `txt` file), `ps` gives the command line, the environment (`-E`) and the parents. K-461: a
 * listing that was cut short is no answer (`again`); a missing command is `unknown`.
 */
export function lsofSource(exec: PipeCommand = run, self = process.pid): ProcessSource {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  /** One command's whole answer, or why there is none. */
  const ask = async (command: string, args: string[]): Promise<string | 'again' | 'unknown'> => {
    const listed = await exec(command, args);
    if (listed === null) return 'unknown';
    return listed.cut ? 'again' : listed.out;
  };
  const environmentOf = (pid: number) =>
    ask('ps', ['-E', '-ww', '-o', 'command=', '-p', String(pid)]);
  /** Whether ` NAME=value` stands in an environment as `ps -E` prints it. */
  const carries = (environment: string, entry: string): boolean =>
    `${environment} `.includes(` ${entry} `);
  /**
   * K-469: whether `name` has exactly `value` in an environment as `ps -E` prints it. A value
   * may hold spaces and `ps` does not say where it ends, so "the text is in there" would also
   * accept the server's own value with more behind it (`… --require /tmp/x.js`). Equal means:
   * the name stands once, and right after the value comes the end of the line or the next
   * `NAME=`. Anything else, also a line where this cannot be told, is "not the same".
   */
  const sameValue = (environment: string, name: string, value: string): boolean => {
    const at = environment.indexOf(` ${name}=`);
    if (at < 0 || environment.indexOf(` ${name}=`, at + 1) >= 0) return false;
    const rest = environment.slice(at + name.length + 2);
    if (!rest.startsWith(value)) return false;
    return /^( +[A-Za-z_][A-Za-z0-9_]*=|\s*$)/.test(rest.slice(value.length));
  };
  return {
    async holders(file) {
      const names = new Set([file, real(file)]);
      const listed = await ask('lsof', [
        '-n',
        '-P',
        '-w',
        '-F',
        'pn',
        ...(uid !== null ? ['-u', String(uid)] : []),
      ]);
      if (listed === 'unknown' || listed === 'again') return listed;
      const pids = new Set<number>();
      let pid = 0;
      for (const line of listed.split('\n')) {
        if (line.startsWith('p')) pid = Number(line.slice(1));
        else if (line.startsWith('n') && names.has(line.slice(1)) && pid !== self) pids.add(pid);
      }
      return [...pids].sort((a, b) => a - b);
    },
    async describe(pid, mark) {
      const files = await ask('lsof', [
        '-n',
        '-P',
        '-w',
        '-a',
        '-p',
        String(pid),
        '-d',
        'txt',
        '-F',
        'fn',
      ]);
      if (files === 'unknown' || files === 'again') return files;
      const exe = files
        .split('\n')
        .find((line) => line.startsWith('n'))
        ?.slice(1);
      if (exe === undefined) return 'again';
      const listed = await ask('ps', ['-ww', '-o', 'ppid=,command=', '-p', String(pid)]);
      if (listed === 'unknown' || listed === 'again') return listed;
      const own = /^\s*(\d+) (.*)$/.exec(listed.split('\n')[0] ?? '');
      if (own === null) return 'again';
      const line = own[2]!;
      const printed = await environmentOf(pid);
      if (printed === 'unknown' || printed === 'again') return printed;
      const whole = printed.split('\n')[0] ?? '';
      if (!whole.startsWith(line)) return 'again';
      const environment = whole.slice(line.length);
      // No environment printed at all: it is not shown for this program. What it runs is known.
      if (!/(^| )[A-Za-z_][A-Za-z0-9_]*=/.test(environment))
        return { pid, exe, args: null, line, loaders: null, ofRun: null };
      const loaders = LOADER_VARIABLES.filter((name) => {
        if (!environment.includes(` ${name}=`)) return false;
        const mine = process.env[name];
        return mine === undefined || !sameValue(environment, name, mine);
      });
      const table = await ask('ps', ['-ax', '-o', 'pid=,ppid=']);
      if (table === 'unknown' || table === 'again') return table;
      const parents = new Map<number, number>();
      for (const row of table.split('\n')) {
        const pair = /^\s*(\d+)\s+(\d+)\s*$/.exec(row);
        if (pair !== null) parents.set(Number(pair[1]), Number(pair[2]));
      }
      // Up to the child of this server it descends from; that child carries the run's mark.
      let top: number | null = null;
      let current = pid;
      for (let depth = 0; depth < 64; depth += 1) {
        const parent = parents.get(current);
        if (parent === undefined) return 'again';
        if (parent === self) {
          top = current;
          break;
        }
        if (!(parent > 1)) break;
        current = parent;
      }
      let ofRun = false;
      if (top !== null) {
        const above = top === pid ? environment : await environmentOf(top);
        if (above === 'unknown' || above === 'again') return above;
        ofRun = carries(above.split('\n')[0] ?? '', `${RUN_MARK_ENV}=${mark}`);
      }
      return { pid, exe, args: null, line, loaders, ofRun };
    },
  };
}
