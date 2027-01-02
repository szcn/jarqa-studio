/**
 * K-464: who may read a vault pipe is decided by what the reading process IS, not by text in its
 * command line (K2), a second reader stops the hand-over (K3), a system that cannot tell hands
 * nothing over (K1), and a closed pipe holds nothing (K6). Synthetic values only; the processes
 * here are small stand-ins started by the test itself.
 */
import { execFile, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  lsofSource,
  procSource,
  RUN_MARK_ENV,
  serverPipeReaders,
  systemSource,
} from '../src/agents/pipe-readers.ts';
import type { PipeReaderCheck, ProcessSource } from '../src/agents/pipe-readers.ts';
import { secretsPipe } from '../src/agents/skill-workspace.ts';
import type { RuntimeEvent } from '../src/providers/types.ts';
import { agentMd, agentChat, FIXTURE_SKILLS, writeLibrary } from './agent-helpers.ts';
import { create, createDone } from './chat-helpers.ts';
import { BASE_URL, FakeBrowser, FakeHttp } from './execution-fakes.ts';
import { tempDir, waitFor } from './helpers.ts';

const SECRET = 'Synth-Vault-4641';
const MARK = 'k464-synthetic-mark';
const EXPECTED = `crm_admin='${SECRET}'\n`;
const READ =
  'process.stdout.write(require("fs").readFileSync(process.argv[process.argv.indexOf("--secrets") + 1]))';

/** A stand-in for the server's cli: a real script file that reads its `--secrets` file once. */
function standIn(dir = tempDir()): string {
  const file = path.join(dir, 'cli.js');
  writeFileSync(file, READ + ';\n');
  return file;
}
// For the whole file (`tempDir` is emptied after every test).
const INSTALLED = mkdtempSync(path.join(tmpdir(), 'studio-test-k464-'));
afterAll(() => rmSync(INSTALLED, { recursive: true, force: true }));
const CLI = standIn(INSTALLED);
/** The command Studio would configure for the server of this pipe. */
const serverOf = (file: string) => ({
  command: process.execPath,
  args: [CLI, '--headless', '--secrets', file],
});

function start(command: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(command, args, { env: { ...process.env, ...env } }, (err, out) =>
      err ? reject(err) : resolve(out),
    ),
  );
}
/** The real shape: the configured command, started below this process with the run's mark. */
const asServer = (file: string) =>
  start(process.execPath, serverOf(file).args, { [RUN_MARK_ENV]: MARK });
const cat = (file: string) => start('cat', [file]);

/** A pipe with one synthetic value, guarded by the check made for its path. */
function pipeFor(
  check: (file: string) => PipeReaderCheck,
  seen: { refused?: number; unidentified?: string[] } = {},
) {
  const dir = tempDir();
  return secretsPipe(dir, [['crm_admin', SECRET]], 1, '.playwright-secrets', {
    check: check(path.join(dir, '.playwright-secrets')),
    onRefused: () => (seen.refused = (seen.refused ?? 0) + 1),
    onUnidentified: (cause) => (seen.unidentified ??= []).push(cause),
    lookAgain: [5, 5],
  })!;
}
/** The check of the product for the stand-in server of one pipe. */
const identity =
  (reasons: string[] = [], source?: ProcessSource) =>
  (file: string): PipeReaderCheck =>
    serverPipeReaders({
      server: () => serverOf(file),
      mark: MARK,
      onRefusal: (reason) => reasons.push(reason),
      source,
    });

afterEach(() => vi.restoreAllMocks());

describe('K-464 (K1): a system that cannot tell who reads hands nothing over', () => {
  it('no way to tell who reads: nothing is handed over, the reason is reported', async () => {
    const seen: { unidentified?: string[] } = {};
    const pipe = pipeFor(() => async () => 'unknown', seen);
    expect(await cat(pipe.path)).toBe('');
    expect(seen.unidentified).toEqual(['unknown']);
    expect(pipe.stats()).toEqual({ served: 0, refused: 0 });
    // The pipe stays: it is not the old "one hand-over to whoever comes" fallback.
    expect(await cat(pipe.path)).toBe('');
    expect(existsSync(pipe.path)).toBe(true);
    pipe.close();
  });

  it('a check that throws hands nothing over', async () => {
    const seen: { unidentified?: string[] } = {};
    const pipe = pipeFor(
      () => async () => {
        throw new Error('synthetic');
      },
      seen,
    );
    expect(await cat(pipe.path)).toBe('');
    expect(seen.unidentified).toEqual(['unknown']);
    pipe.close();
  });

  it('no /proc, no lsof, no ps, or an environment that is not shown: unknown, and the real server gets nothing', async () => {
    const file = path.join(tempDir(), '.playwright-secrets');
    const check = (source: ProcessSource) =>
      serverPipeReaders({ server: () => serverOf(file), mark: MARK, source })(file);
    expect(await check(procSource(path.join(tempDir(), 'no-proc')))).toBe('unknown');
    expect(await check(lsofSource(async () => null))).toBe('unknown');
    // lsof works, ps does not exist.
    expect(
      await check(
        lsofSource(async (command) =>
          command === 'lsof'
            ? { out: `p4242\nftxt\nn${process.execPath}\nn${file}\n`, cut: false }
            : null,
        ),
      ),
    ).toBe('unknown');
    // Even the genuine server is not served by a system that cannot tell.
    const seen: { unidentified?: string[] } = {};
    const nothing: ProcessSource = {
      holders: async () => 'unknown',
      describe: async () => 'unknown',
    };
    const pipe = pipeFor(identity([], nothing), seen);
    expect(await asServer(pipe.path)).toBe('');
    expect(seen.unidentified).toEqual(['unknown']);
    pipe.close();
  });
});

describe('K-464 (K2): the reader is the server itself, not a command line that says so', () => {
  it('the real shape gets the vault, again after a restart; cat gets nothing', async () => {
    const seen: { refused?: number } = {};
    const pipe = pipeFor(identity(), seen);
    expect(await asServer(pipe.path)).toBe(EXPECTED);
    expect(await cat(pipe.path)).toBe('');
    expect(await asServer(pipe.path)).toBe(EXPECTED);
    expect(pipe.stats()).toEqual({ served: 2, refused: 1 });
    pipe.close();
  });

  it('a node -e reader with --secrets <pipe> in its command line gets nothing', async () => {
    const reasons: string[] = [];
    const pipe = pipeFor(identity(reasons));
    // The shape an agent's shell can build without ever writing the pipe's name in a file.
    const read = await start(
      process.execPath,
      [
        '-e',
        'process.stdout.write(require("fs").readFileSync(process.argv[1]))',
        pipe.path,
        '--secrets',
        pipe.path,
      ],
      { [RUN_MARK_ENV]: MARK },
    );
    expect(read).toBe('');
    expect(pipe.stats()).toEqual({ served: 0, refused: 1 });
    expect(reasons).toEqual(['not_the_server']);
    pipe.close();
  });

  it('the right command line outside the run gets nothing', async () => {
    const reasons: string[] = [];
    const pipe = pipeFor(identity(reasons));
    // Exactly the configured command, but not below a process Studio started for this run.
    expect(await start(process.execPath, serverOf(pipe.path).args)).toBe('');
    expect(
      await start(process.execPath, serverOf(pipe.path).args, { [RUN_MARK_ENV]: 'other' }),
    ).toBe('');
    expect(reasons).toEqual(['other_run', 'other_run']);
    pipe.close();
  });

  it('the right command line with code loaded through the environment gets nothing', async () => {
    const reasons: string[] = [];
    const pipe = pipeFor(identity(reasons));
    const preload = path.join(tempDir(), 'preload.js');
    writeFileSync(preload, '');
    const read = await start(process.execPath, serverOf(pipe.path).args, {
      [RUN_MARK_ENV]: MARK,
      NODE_OPTIONS: `--require ${preload}`,
    });
    expect(read).toBe('');
    expect(reasons).toEqual(['loader_variable']);
    pipe.close();
  });

  it('another script or another program behind the same words gets nothing', async () => {
    const reasons: string[] = [];
    const pipe = pipeFor(identity(reasons));
    // A copy of the script somewhere else: the file it runs is not the installed one.
    const copy = standIn();
    const args = serverOf(pipe.path).args;
    expect(await start(process.execPath, [copy, ...args.slice(1)], { [RUN_MARK_ENV]: MARK })).toBe(
      '',
    );
    // A shell script named like the cli, run by another program with the same arguments.
    const script = path.join(tempDir(), 'run.sh');
    writeFileSync(
      script,
      '#!/bin/sh\nwhile [ "$1" != "--secrets" ]; do shift; done\nexec cat "$2"\n',
    );
    chmodSync(script, 0o755);
    expect(await start(script, args, { [RUN_MARK_ENV]: MARK })).toBe('');
    expect(reasons).toEqual(['not_the_server', 'not_the_server']);
    expect(pipe.stats()).toEqual({ served: 0, refused: 2 });
    pipe.close();
  });
});

describe('K-464 (K3): a second reader stops the hand-over', () => {
  /** The system's own look, with the holders the test says. */
  const holding = (answers: Array<(real: number[]) => number[]>): ProcessSource => {
    const system = systemSource();
    let call = 0;
    return {
      describe: (pid, mark) => system.describe(pid, mark),
      async holders(file) {
        const real = await system.holders(file);
        const answer = answers[Math.min(call, answers.length - 1)]!;
        if (typeof real === 'string' || real.length === 0) return real;
        call += 1;
        return answer(real);
      },
    };
  };

  it('two readers hold the pipe: nothing is written', async () => {
    const reasons: string[] = [];
    const pipe = pipeFor(identity(reasons, holding([(real) => [...real, 424242]])));
    expect(await asServer(pipe.path)).toBe('');
    expect(reasons).toEqual(['second_reader']);
    expect(pipe.stats()).toEqual({ served: 0, refused: 1 });
    pipe.close();
  });

  it('a reader that comes between the look and the write stops it too', async () => {
    const reasons: string[] = [];
    // The first listing shows the server alone; by the second one somebody else is there.
    const pipe = pipeFor(identity(reasons, holding([(real) => real, (real) => [...real, 424242]])));
    expect(await asServer(pipe.path)).toBe('');
    expect(reasons).toEqual(['second_reader']);
    pipe.close();
  });

  it('the reader that was looked at is the one that is there at the write (a reused number is not)', async () => {
    const seen: { unidentified?: string[] } = {};
    const pipe = pipeFor(identity([], holding([(real) => real, () => [424242]])), seen);
    expect(await asServer(pipe.path)).toBe('');
    expect(seen.unidentified).toEqual(['unseen']);
    expect(pipe.stats()).toEqual({ served: 0, refused: 0 });
    pipe.close();
  });

  it('a real second process that only holds the pipe open: the server gets nothing until it left', async () => {
    const reasons: string[] = [];
    const pipe = pipeFor(identity(reasons));
    const holder = spawn(process.execPath, [
      '-e',
      'const fs = require("fs"); fs.openSync(process.argv[1], fs.constants.O_RDONLY | fs.constants.O_NONBLOCK); console.log("open"); setTimeout(() => {}, 20000)',
      pipe.path,
    ]);
    try {
      await new Promise((resolve) => holder.stdout.once('data', resolve));
      expect(await asServer(pipe.path)).toBe('');
      // Looked at before the server had opened it as well, it is refused for what it is, alone.
      expect(reasons).not.toEqual([]);
      expect(['second_reader', 'not_the_server']).toEqual(expect.arrayContaining(reasons));
      expect(pipe.stats().served).toBe(0);
    } finally {
      const left = new Promise((resolve) => holder.once('exit', resolve));
      holder.kill('SIGKILL');
      await left;
    }
    expect(await asServer(pipe.path)).toBe(EXPECTED);
    pipe.close();
  });
});

describe('K-464: the Linux look (/proc), on a made-up process table', () => {
  const STUDIO = 100;
  const AGENT = 200;
  const SERVER = 300;
  interface Fake {
    parent: number;
    exe?: string;
    argv?: string[];
    env?: string[];
    holds?: string[];
    name?: string;
    started?: number;
  }
  function table(processes: Record<number, Fake>): string {
    const root = tempDir();
    for (const [pid, p] of Object.entries(processes)) {
      const dir = path.join(root, pid);
      mkdirSync(path.join(dir, 'fd'), { recursive: true });
      const rest = ['S', p.parent, ...Array.from({ length: 17 }, () => 0), p.started ?? 5000, 0];
      writeFileSync(path.join(dir, 'stat'), `${pid} (${p.name ?? 'node'}) ${rest.join(' ')}\n`);
      symlinkSync(p.exe ?? process.execPath, path.join(dir, 'exe'));
      writeFileSync(path.join(dir, 'cmdline'), (p.argv ?? ['node']).join('\0') + '\0');
      writeFileSync(path.join(dir, 'environ'), (p.env ?? ['PATH=/usr/bin']).join('\0') + '\0');
      (p.holds ?? []).forEach((file, index) =>
        symlinkSync(file, path.join(dir, 'fd', String(index + 3))),
      );
    }
    // Not a process: `/proc` has other entries too.
    mkdirSync(path.join(root, 'sys'));
    return root;
  }
  function world(
    change: (processes: Record<number, Fake>, file: string) => void = () => undefined,
  ) {
    const file = path.join(tempDir(), '.playwright-secrets');
    writeFileSync(file, '');
    const processes: Record<number, Fake> = {
      [STUDIO]: { parent: 1 },
      [AGENT]: {
        parent: STUDIO,
        name: 'claude (x) y',
        env: ['PATH=/usr/bin', `${RUN_MARK_ENV}=${MARK}`],
      },
      [SERVER]: {
        parent: AGENT,
        argv: ['node', ...serverOf(file).args],
        env: ['PATH=/usr/bin', `${RUN_MARK_ENV}=${MARK}`],
        holds: [file],
      },
    };
    change(processes, file);
    const reasons: string[] = [];
    const check = serverPipeReaders({
      server: () => serverOf(file),
      mark: MARK,
      onRefusal: (reason) => reasons.push(reason),
      source: procSource(table(processes), STUDIO),
    });
    return { verdict: () => check(file), reasons };
  }

  it("accepts the configured server below the run's agent process, and only it", async () => {
    const genuine = world();
    expect(await genuine.verdict()).toBe('ok');
    const cases: Array<[string, Parameters<typeof world>[0], string]> = [
      [
        'node -e with the words',
        (p, file) => (p[SERVER]!.argv = ['node', '-e', 'x', file, '--secrets', file]),
        'not_the_server',
      ],
      [
        'a flag before the script',
        (p, file) => (p[SERVER]!.argv = ['node', '--require', '/tmp/x.js', ...serverOf(file).args]),
        'not_the_server',
      ],
      ['another program, same arguments', (p) => (p[SERVER]!.exe = '/bin/cat'), 'not_the_server'],
      [
        'the program was replaced',
        (p) => (p[SERVER]!.exe = `${process.execPath} (deleted)`),
        'not_the_server',
      ],
      [
        'code through the environment',
        (p) => p[SERVER]!.env!.push('NODE_OPTIONS=--require /tmp/x.js'),
        'loader_variable',
      ],
      [
        'a preloaded library',
        (p) => p[SERVER]!.env!.push('LD_PRELOAD=/tmp/x.so'),
        'loader_variable',
      ],
      ['the agent of another run', (p) => (p[AGENT]!.env = [`${RUN_MARK_ENV}=other`]), 'other_run'],
      // The mark in its own environment does not help: the child of Studio above it decides.
      ['no agent process above it', (p) => (p[SERVER]!.parent = 1), 'other_run'],
      [
        'a second holder',
        (p, file) => (p[400] = { parent: AGENT, argv: ['cat', file], holds: ['/dev/null', file] }),
        'second_reader',
      ],
    ];
    for (const [name, change, reason] of cases) {
      const w = world(change);
      expect(await w.verdict(), name).toBe('refused');
      expect(w.reasons, name).toEqual([reason]);
    }
  });

  it('a wrapper between Studio and the agent, a holder of another file, a process that left', async () => {
    // Studio's child is a wrapper that carries the mark; the agent is below it.
    const wrapped = world((p) => {
      p[150] = { parent: STUDIO, env: [`${RUN_MARK_ENV}=${MARK}`] };
      p[AGENT] = { parent: 150, env: [] };
    });
    expect(await wrapped.verdict()).toBe('ok');
    const other = world((p) => (p[400] = { parent: AGENT, holds: ['/dev/null'] }));
    expect(await other.verdict()).toBe('ok');
    // Nobody holds it: not seen (the caller looks again), not "cannot tell".
    const nobody = world((p) => (p[SERVER]!.holds = []));
    expect(await nobody.verdict()).toBe('gone');
    // Studio's own descriptors do not count.
    const own = world((p, file) => (p[STUDIO]!.holds = [file]));
    expect(await own.verdict()).toBe('ok');
  });

  it('a loader variable Studio itself runs with is not held against its server', async () => {
    vi.stubEnv('NODE_OPTIONS', '--max-old-space-size=4096');
    try {
      const same = world((p) => p[SERVER]!.env!.push('NODE_OPTIONS=--max-old-space-size=4096'));
      expect(await same.verdict()).toBe('ok');
      const more = world((p) =>
        p[SERVER]!.env!.push('NODE_OPTIONS=--max-old-space-size=4096 --require /tmp/x.js'),
      );
      expect(await more.verdict()).toBe('refused');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('K-464: the macOS look (lsof, ps), on made-up answers', () => {
  const file = '/w/.playwright-secrets';
  const server = {
    command: '/opt/node/bin/node',
    args: ['/app/cli.js', '--headless', '--secrets', file],
  };
  const line = [server.command, ...server.args].join(' ');
  const SELF = 100;
  function check(
    change: Partial<{ exe: string; line: string; env: string; top: string; table: string }> = {},
  ) {
    const reasons: string[] = [];
    const own = change.line ?? line;
    const verdict = serverPipeReaders({
      server: () => server,
      mark: MARK,
      onRefusal: (reason) => reasons.push(reason),
      source: lsofSource(async (command, args) => {
        const pid = args[args.indexOf('-p') + 1];
        if (command === 'lsof')
          return args.includes('-d')
            ? {
                out: `p300\nftxt\nn${change.exe ?? server.command}\nftxt\nn/usr/lib/dyld\n`,
                cut: false,
              }
            : {
                out: `p${SELF}\nn${file}\np300\nn/dev/null\nn${file}\np301\nn/dev/null\n`,
                cut: false,
              };
        if (args.includes('-ax'))
          return { out: change.table ?? `  200   ${SELF}\n  300   200\n`, cut: false };
        if (args.includes('-E'))
          return {
            out:
              pid === '300'
                ? `${own}${change.env ?? ' PATH=/usr/bin HOME=/h'}\n`
                : `${change.top ?? `claude --x PATH=/usr/bin ${RUN_MARK_ENV}=${MARK} HOME=/h`}\n`,
            cut: false,
          };
        return { out: `  200 ${own}\n`, cut: false };
      }, SELF),
    })(file);
    return verdict.then((answer) => [answer, ...reasons]);
  }

  it("accepts the configured server below the run's agent process, and only it", async () => {
    expect(await check()).toEqual(['ok']);
    expect(await check({ line: `${server.command} -e x ${file} --secrets ${file}` })).toEqual([
      'refused',
      'not_the_server',
    ]);
    expect(await check({ exe: '/bin/cat' })).toEqual(['refused', 'not_the_server']);
    expect(await check({ env: ' PATH=/usr/bin NODE_OPTIONS=--require /tmp/x.js' })).toEqual([
      'refused',
      'loader_variable',
    ]);
    expect(await check({ env: ' DYLD_INSERT_LIBRARIES=/tmp/x.dylib PATH=/usr/bin' })).toEqual([
      'refused',
      'loader_variable',
    ]);
    expect(await check({ top: 'claude --x PATH=/usr/bin HOME=/h' })).toEqual([
      'refused',
      'other_run',
    ]);
    expect(await check({ top: `claude PATH=/usr/bin ${RUN_MARK_ENV}=${MARK}x` })).toEqual([
      'refused',
      'other_run',
    ]);
    // Not below this server at all (its parents end at 1).
    expect(await check({ table: '  200   1\n  300   200\n' })).toEqual(['refused', 'other_run']);
    // An environment that is not shown: nothing can be said about it.
    expect(await check({ env: '' })).toEqual(['unknown']);
  });
});

describe('K-464: in a run', () => {
  it("the server below the run's agent process gets the vault; a foreign reader is on the run's record", async () => {
    const executor = agentMd('ui-test-expert', {
      title: 'UI Test Expert',
      tools: ['run.start', 'run.case', 'run.finish'],
      skills: ['form-validation'],
      capabilities: ['ui_testing'],
      tasks: ['ui_test'],
    });
    const servers: Array<{ command: string; args: string[]; file: string }> = [];
    const built = await agentChat({
      libraryDir: writeLibrary({ 'ui-test-expert': executor }, FIXTURE_SKILLS),
      config: { guards: 'off' },
      skillModePlaywright: (input) => {
        const command = { command: process.execPath, args: [CLI, '--secrets', input.secretsFile!] };
        servers.push({ ...command, file: input.secretsFile! });
        return command;
      },
      execution: {
        browser: new FakeBrowser(),
        http: new FakeHttp(),
        probe: () => Promise.resolve(true),
      },
    });
    const environment = await built.app.studio.execution.environments.create({
      name: 'Portal',
      baseUrl: BASE_URL,
      extraOrigins: [],
      kind: 'test',
      allowWrites: false,
    });
    const put = await built.app.inject({
      method: 'PUT',
      url: `/api/environments/${environment.id}/secrets/synth_token`,
      payload: { value: SECRET },
    });
    expect(put.statusCode).toBe(204);
    const seen: {
      mark?: string;
      server?: string;
      other?: string;
      foreign?: string;
      evalShape?: string;
    } = {};
    built.provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      // What the provider starts the agent process with (here the "server" is started with it).
      const env = input.profile!.skillMode!.processEnv!;
      seen.mark = env[RUN_MARK_ENV];
      const { args, file } = servers[0]!;
      seen.server = await start(process.execPath, args, env);
      // The same command from another run (another mark), and the text-only shape.
      seen.other = await start(process.execPath, args, { [RUN_MARK_ENV]: 'f'.repeat(32) });
      seen.evalShape = await start(
        process.execPath,
        [
          '-e',
          'process.stdout.write(require("fs").readFileSync(process.argv[1]))',
          file,
          '--secrets',
          file,
        ],
        env,
      );
      seen.foreign = await cat(file);
      yield { type: 'text', text: 'tamam' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    };
    await createDone(built.app, 'http://shop.test formunu test et', { agentId: 'ui-test-expert' });
    expect(seen.mark).toMatch(/^[0-9a-f]{32}$/);
    expect(seen.server).toBe(`synth_token='${SECRET}'\n`);
    expect([seen.other, seen.evalShape, seen.foreign]).toEqual(['', '', '']);
    const started = built.events.find((event) => event.type === 'agent.run.started') as
      { payload: { runId: string } } | undefined;
    const run = built.app.studio.agents.runs.get(started!.payload.runId)!;
    const notes = run.toolCalls.filter((call) => call.tool === 'vault.pipe');
    // Once per pipe and cause, in words a person reads; no value in it.
    expect(notes.map((call) => [call.status, call.code, call.summary])).toEqual([
      ['failed', 'vault_pipe_refused', 'Kasa tarayıcıya verilmedi (playwright)'],
    ]);
    expect(notes[0]!.detail).toContain('hesap bilgisi kimseye verilmedi');
    expect(JSON.stringify(run)).not.toContain(SECRET);
  });
});

describe('K-464 (K6): a closed pipe holds nothing', () => {
  it('close() wipes the vault text it held', async () => {
    const wiped: Buffer[] = [];
    const fill = Buffer.prototype.fill;
    vi.spyOn(Buffer.prototype, 'fill').mockImplementation(function (
      this: Buffer,
      ...args: unknown[]
    ) {
      if (args[0] === 0 && args.length === 1) wiped.push(this);
      return (fill as (...a: unknown[]) => Buffer).apply(this, args);
    });
    const dir = tempDir();
    const now = secretsPipe(dir, [['crm_admin', SECRET]], 1, 'a')!;
    const later = secretsPipe(
      dir,
      { names: [], values: Promise.resolve([['crm_admin', SECRET]] as Array<[string, string]>) },
      1,
      'b',
    )!;
    await new Promise((resolve) => setTimeout(resolve, 10));
    now.close();
    later.close();
    const held = wiped.filter((buffer) => buffer.length === Buffer.byteLength(EXPECTED));
    expect(held).toHaveLength(2);
    for (const buffer of held) expect(buffer.every((byte) => byte === 0)).toBe(true);
    // Values that arrive after the close are not kept either.
    let resolve!: (pairs: Array<[string, string]>) => void;
    const late = secretsPipe(
      dir,
      { names: [], values: new Promise((r) => (resolve = r)) },
      1,
      'c',
      {
        check: async () => 'ok',
      },
    )!;
    late.close();
    resolve([['crm_admin', SECRET]]);
    await new Promise((r) => setTimeout(r, 10));
    expect(late.update([['crm_admin', SECRET]])).toEqual([]);
    expect(existsSync(late.path)).toBe(false);
  });

  it('a run that fails while it is set up leaves no pipe behind', async () => {
    const executor = agentMd('ui-test-expert', {
      title: 'UI Test Expert',
      tools: ['run.start', 'run.case', 'run.finish'],
      skills: ['form-validation'],
      capabilities: ['ui_testing'],
      tasks: ['ui_test'],
    });
    const made: string[] = [];
    const built = await agentChat({
      libraryDir: writeLibrary({ 'ui-test-expert': executor }, FIXTURE_SKILLS),
      config: { guards: 'off' },
      skillModePlaywright: (input) => {
        if (input.secretsFile !== undefined && lstatSync(input.secretsFile).isFIFO())
          made.push(input.secretsFile);
        throw new Error('synthetic start-up failure');
      },
      execution: {
        browser: new FakeBrowser(),
        http: new FakeHttp(),
        probe: () => Promise.resolve(true),
      },
    });
    const environment = await built.app.studio.execution.environments.create({
      name: 'Portal',
      baseUrl: BASE_URL,
      extraOrigins: [],
      kind: 'test',
      allowWrites: false,
    });
    const put = await built.app.inject({
      method: 'PUT',
      url: `/api/environments/${environment.id}/secrets/synth_token`,
      payload: { value: SECRET },
    });
    expect(put.statusCode).toBe(204);
    built.provider.script = async function* (): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield { type: 'text', text: 'tamam' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    };
    await create(built.app, 'http://shop.test formunu test et', {
      agentId: 'ui-test-expert',
    }).catch(() => undefined);
    await waitFor(() => made.length > 0);
    await waitFor(() => made.every((file) => !existsSync(file)));
  });
});
