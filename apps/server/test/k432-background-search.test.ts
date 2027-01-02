/**
 * K-432: the skill-mode agent's knowledge search runs in the background while it opens its first
 * test. `bin/hindsight-ara --arka` starts a detached search and returns at once;
 * `--sonuc` never waits and prints what arrived since it was last asked. The helper is run as a
 * real node process in a real workspace against a stand-in knowledge service that takes two
 * seconds per bank (ephemeral ports). No keychain is read: the local variant finds a stand-in
 * `security` on its PATH; the other variant asks Studio's route with the run's token (K-342).
 */
import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BACKGROUND_SEARCH_DIR,
  prepareSkillWorkspace,
  removeSkillWorkspace,
  stopBackgroundSearches,
} from '../src/agents/skill-workspace.ts';
import type { SkillWorkspace } from '../src/agents/skill-workspace.ts';
import { errorHandler } from '../src/errors.ts';
import { credentialDenial } from '../src/providers/credential-guard.ts';
import { registerSkillKnowledgeRoutes } from '../src/routes/skill-knowledge.ts';

const KEY = 'synthetic-knowledge-key';
const TOKEN = 'run-token-k432';
const BANK_MS = 2000;
const EKSIK = (banks: string) =>
  `EKSİK: yanıt alınamayan banka: ${banks}. Bu "bilgi yok" demek değildir; gerekiyorsa tek tek sor: hindsight-ara --bank <id> "<soru>"`;

const root = mkdtempSync(path.join(tmpdir(), 'studio-k432-'));
const closers: Array<() => Promise<unknown>> = [];
const children: number[] = [];

/** A stand-in for the keychain's command line: the local helper reads its key through PATH. */
const fakeBin = path.join(root, 'fake-bin');
mkdirSync(fakeBin);
writeFileSync(path.join(fakeBin, 'security'), `#!/bin/sh\necho ${KEY}\n`, { mode: 0o700 });
const LOCAL_ENV = { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}` };

afterAll(async () => {
  for (const pid of children) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  for (const close of closers) await close();
  rmSync(root, { recursive: true, force: true });
});

interface Seen {
  bank: string;
  query: string;
  auth: string | undefined;
}

/** The knowledge service: lists the banks, answers a recall after `delayMs` (or with a 500). */
async function knowledge(input: {
  banks: string[];
  delayMs: number;
  failing?: string[];
}): Promise<{ origin: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET')
        return res.end(JSON.stringify({ banks: input.banks.map((bank_id) => ({ bank_id })) }));
      const bank = decodeURIComponent(/banks\/([^/]+)\/memories/.exec(req.url ?? '')?.[1] ?? '');
      const query = (JSON.parse(body) as { query: string }).query;
      seen.push({ bank, query, auth: req.headers.authorization });
      if (input.failing?.includes(bank)) return res.writeHead(500).end('{}');
      setTimeout(
        () => res.end(JSON.stringify({ results: [{ text: `${bank} yanıtı: ${query}` }] })),
        input.delayMs,
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { origin: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, seen };
}

let runs = 0;
function workspace(input: {
  knowledgeUrl: string;
  anchor?: string[];
  proxy?: { url: string; token: string };
}): SkillWorkspace {
  runs += 1;
  return prepareSkillWorkspace({
    root: path.join(root, 'runs'),
    runId: `run-${String(runs)}`,
    skills: [],
    knowledgeUrl: input.knowledgeUrl,
    knowledgeBankPrefix: 'portal',
    knowledgeAnchor: input.anchor ?? [],
    knowledgeProxy: input.proxy ?? null,
  });
}

interface Result {
  code: number;
  out: string;
  err: string;
  ms: number;
}

/** Runs the helper the way the agent's shell does: from the workspace, as `bin/hindsight-ara`. */
function ask(
  ws: SkillWorkspace,
  args: string[],
  env: NodeJS.ProcessEnv = LOCAL_ENV,
): Promise<Result> {
  const began = Date.now();
  return new Promise((resolve) =>
    execFile(
      process.execPath,
      [path.join('bin', 'hindsight-ara'), ...args],
      { cwd: ws.dir, env },
      (error, out, err) =>
        resolve({
          code: error === null ? 0 : typeof error.code === 'number' ? error.code : 1,
          out,
          err,
          ms: Date.now() - began,
        }),
    ),
  );
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const stateDir = (ws: SkillWorkspace): string => path.join(ws.dir, BACKGROUND_SEARCH_DIR);

/** Every byte the searches wrote under the workspace's state directory. */
function stateText(ws: SkillWorkspace): string {
  const parts: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name);
      if (statSync(file).isDirectory()) walk(file);
      else parts.push(`${name}\n${readFileSync(file, 'utf8')}`);
    }
  };
  walk(stateDir(ws));
  return parts.join('\n');
}

function childPid(ws: SkillWorkspace, search = 1): number {
  const pid = Number(readFileSync(path.join(stateDir(ws), String(search), 'pid'), 'utf8'));
  children.push(pid);
  return pid;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check: () => boolean, limitMs: number): Promise<number> {
  const began = Date.now();
  while (!check()) {
    if (Date.now() - began > limitMs) throw new Error('beklenen durum oluşmadı');
    await sleep(50);
  }
  return Date.now() - began;
}

/** Calls `--sonuc` every half second until every search says "bitti"; all the answers. */
async function readUntilDone(ws: SkillWorkspace, env?: NodeJS.ProcessEnv): Promise<Result[]> {
  const results: Result[] = [];
  for (let i = 0; i < 40; i += 1) {
    const result = await ask(ws, ['--sonuc'], env);
    results.push(result);
    if (!result.out.includes('sürüyor')) return results;
    await sleep(500);
  }
  throw new Error('arama bitmedi');
}

/** The lines printed under `# <n>: …` in one answer. */
function block(out: string, search: number): string[] {
  const lines = out.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`# ${String(search)}: `));
  if (start < 0) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^# \d+: /.test(line) || /^\d+: (sürüyor|bitti)/.test(line));
  return end < 0 ? rest : rest.slice(0, end);
}

describe('K-432: bin/hindsight-ara --arka and --sonuc (local: the key is read at call time)', () => {
  it('starts at once, hands the banks over piece by piece and each once; two searches do not mix', async () => {
    const service = await knowledge({
      banks: ['portal-a', 'portal-b', 'portal-c', 'portal-d', 'diger-x'],
      delayMs: BANK_MS,
      failing: ['portal-c'],
    });
    const ws = workspace({ knowledgeUrl: service.origin, anchor: ['PRJ-1'] });

    const first = await ask(ws, ['--arka', 'giriş kuralı']);
    expect(first.code, first.err).toBe(0);
    expect(first.ms).toBeLessThan(1000);
    expect(first.err).toBe('');
    expect(first.out).toBe(
      'arama 1 arka planda başladı (sorguya eklendi: PRJ-1); bekleme, işine dön. Geleni okumak için: bin/hindsight-ara --sonuc\n',
    );
    const second = await ask(ws, ['--arka', '--bank', 'portal-b', '--ham', 'ikinci soru']);
    expect(second.ms).toBeLessThan(1000);
    expect(second.out).toBe(
      'arama 2 arka planda başladı; bekleme, işine dön. Geleni okumak için: bin/hindsight-ara --sonuc\n',
    );
    childPid(ws, 1);
    childPid(ws, 2);

    // Asked before any bank has answered: no wait, nothing but the two status lines.
    const early = await ask(ws, ['--sonuc']);
    expect(early.ms).toBeLessThan(1000);
    expect(early.out).toMatch(
      /^1: sürüyor, 0\/[4?] banka, \d+ sn\n2: sürüyor, 0\/[1?] banka, \d+ sn\n$/,
    );

    const answers = await readUntilDone(ws);
    for (const answer of answers) {
      expect(answer.code).toBe(0);
      expect(answer.err).toBe('');
      expect(answer.ms).toBeLessThan(1000);
    }
    const one = answers.map((answer) => block(answer.out, 1));
    const two = answers.map((answer) => block(answer.out, 2));
    // Piece by piece: the first search's banks arrived over several calls, and while the call
    // that brought the first of them was made the search was still running.
    const withBanks = answers.filter((_, i) => one[i]!.some((line) => line.startsWith('## ')));
    expect(withBanks.length).toBeGreaterThanOrEqual(2);
    expect(withBanks[0]!.out).toMatch(/^1: sürüyor, [1-3]\/4 banka, \d+ sn$/m);
    // Each bank once, in the order they are asked; the bank that failed is named once, at the end.
    expect(one.flat()).toEqual([
      '## portal-a',
      '- portal-a yanıtı: giriş kuralı PRJ-1',
      '## portal-b',
      '- portal-b yanıtı: giriş kuralı PRJ-1',
      '## portal-d',
      '- portal-d yanıtı: giriş kuralı PRJ-1',
      EKSIK('portal-c'),
    ]);
    // The second search: its own bank, its own question as written (--ham), under its own number.
    expect(two.flat()).toEqual(['## portal-b', '- portal-b yanıtı: ikinci soru']);
    expect(answers.at(-1)!.out).toMatch(/1: bitti\n2: bitti\n$/);
    // Asked again: nothing is repeated.
    const again = await ask(ws, ['--sonuc']);
    expect(again.out).toBe('1: bitti\n2: bitti\n');

    // The banks of the first search in today's order; a bank outside the prefix is not asked.
    expect(service.seen.filter((s) => s.query === 'giriş kuralı PRJ-1').map((s) => s.bank)).toEqual(
      ['portal-a', 'portal-b', 'portal-c', 'portal-d'],
    );
    // The detached search read the key itself (every call carried it); it is in no state file
    // and in nothing that was printed.
    expect(service.seen.every((s) => s.auth === `Bearer ${KEY}`)).toBe(true);
    const printed = [first, second, early, again, ...answers].map((r) => r.out + r.err).join('\n');
    expect(printed).not.toContain(KEY);
    expect(stateText(ws)).not.toContain(KEY);
    expect(stateText(ws)).toContain('giriş kuralı');
    process.stdout.write(
      `K-432 ölçüm (yerel): --arka ${String(first.ms)} ms ve ${String(second.ms)} ms; --sonuc en uzun ${String(Math.max(...answers.map((a) => a.ms)))} ms, ${String(answers.length)} çağrı, bankalar ${String(withBanks.length)} ayrı çağrıda geldi\n`,
    );
  }, 40_000);

  it('the search ends by itself when the run’s directory is removed', async () => {
    const service = await knowledge({
      banks: ['portal-a', 'portal-b', 'portal-c'],
      delayMs: BANK_MS,
    });
    const ws = workspace({ knowledgeUrl: service.origin });
    expect((await ask(ws, ['--arka', 'soru'])).code).toBe(0);
    const pid = childPid(ws);
    await until(() => service.seen.length === 1, 5000);
    expect(alive(pid)).toBe(true);
    // Only the directory goes (no signal): the search notices and exits.
    rmSync(ws.dir, { recursive: true, force: true });
    const ms = await until(() => !alive(pid), 4000);
    expect(existsSync(ws.dir)).toBe(false);
    await sleep(BANK_MS + 300);
    expect(service.seen.length).toBeLessThanOrEqual(2);
    process.stdout.write(
      `K-432 ölçüm: dizin silindikten ${String(ms)} ms sonra arama süreci bitti\n`,
    );
  }, 30_000);

  it('at its upper limit the search stops and names the banks it did not reach', async () => {
    const service = await knowledge({
      banks: ['portal-a', 'portal-b', 'portal-c'],
      delayMs: BANK_MS,
    });
    const ws = workspace({ knowledgeUrl: service.origin });
    const file = path.join(ws.dir, 'bin', 'hindsight-ara');
    const script = readFileSync(file, 'utf8');
    expect(script).toContain('const ARKA_MS = 300000;');
    // The plain call's limit is what it was (the shell's 120 s); only the background has its own.
    expect(script).toContain('const TOTAL_MS = 110000;');
    writeFileSync(file, script.replace('const ARKA_MS = 300000;', 'const ARKA_MS = 3000;'));
    expect((await ask(ws, ['--arka', 'soru'])).code).toBe(0);
    childPid(ws);
    const answers = await readUntilDone(ws);
    expect(answers.flatMap((answer) => block(answer.out, 1))).toEqual([
      '## portal-a',
      '- portal-a yanıtı: soru',
      EKSIK('portal-b, portal-c'),
    ]);
    expect(service.seen.map((s) => s.bank)).toEqual(['portal-a']);
  }, 30_000);

  it('a call without the new flags answers as before and leaves no state behind', async () => {
    const service = await knowledge({
      banks: ['portal-a', 'portal-b'],
      delayMs: 0,
      failing: ['portal-b'],
    });
    const ws = workspace({ knowledgeUrl: service.origin });
    const plain = await ask(ws, ['soru']);
    expect(plain.code).toBe(0);
    expect(plain.out).toBe('## portal-a\n- portal-a yanıtı: soru\n');
    expect(plain.err).toBe(
      `portal-b: POST /v1/default/banks/portal-b/memories/recall → 500\n${EKSIK('portal-b')}\n`,
    );
    expect((await ask(ws, ['--banks'])).out).toBe('portal-a\nportal-b\n');
    expect(existsSync(stateDir(ws))).toBe(false);
    // Nothing started yet: said in one line, without waiting.
    const none = await ask(ws, ['--sonuc']);
    expect(none.code).toBe(0);
    expect(none.out).toBe(
      'arka planda arama yok; başlatmak için: bin/hindsight-ara --arka "<soru>"\n',
    );
    // No question: nothing is started.
    const empty = await ask(ws, ['--arka']);
    expect(empty.code).toBe(2);
    expect(empty.out).toBe('');
    expect(existsSync(stateDir(ws))).toBe(false);
  }, 30_000);
});

describe('K-432: the background search through Studio (no keychain; the run’s token, K-342)', () => {
  it('asks with the run’s token, writes it nowhere, and dies when the run ends', async () => {
    const service = await knowledge({
      banks: ['portal-a', 'portal-b', 'portal-c'],
      delayMs: BANK_MS,
    });
    const tokens: Array<string> = [];
    const app = Fastify();
    app.setErrorHandler(errorHandler);
    registerSkillKnowledgeRoutes(app, {
      origin: service.origin,
      apiKey: () => Promise.resolve(KEY),
      tokenLive: (token) => {
        tokens.push(token);
        return token === TOKEN;
      },
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    closers.push(() => app.close());
    const studio = `http://127.0.0.1:${String((app.server.address() as AddressInfo).port)}`;
    const ws = workspace({
      knowledgeUrl: 'http://unused.invalid',
      proxy: { url: studio, token: TOKEN },
    });
    // No keychain command on this PATH at all: the helper must not need one.
    const env = { ...process.env, PATH: path.dirname(process.execPath) };

    const started = await ask(ws, ['--arka', 'soru'], env);
    expect(started.code, started.err).toBe(0);
    expect(started.ms).toBeLessThan(1000);
    const pid = childPid(ws);
    await until(() => existsSync(path.join(stateDir(ws), '1', 'b-0.json')), 6000);
    const mid = await ask(ws, ['--sonuc'], env);
    expect(mid.ms).toBeLessThan(1000);
    expect(mid.out).toMatch(
      /^# 1: soru\n## portal-a\n- portal-a yanıtı: soru\n1: sürüyor, 1\/3 banka, \d+ sn\n$/,
    );
    // Studio was asked with the run's token and added the key itself.
    expect(tokens.length).toBeGreaterThan(0);
    expect(tokens.every((token) => token === TOKEN)).toBe(true);
    expect(service.seen.every((s) => s.auth === `Bearer ${KEY}`)).toBe(true);
    expect(stateText(ws)).not.toContain(TOKEN);
    expect(stateText(ws)).not.toContain(KEY);
    expect(started.out + started.err + mid.out + mid.err).not.toContain(TOKEN);

    // The run ends: its searches are signalled (the directory is still there at this point).
    expect(alive(pid)).toBe(true);
    expect(stopBackgroundSearches(ws.dir)).toBe(1);
    const ms = await until(() => !alive(pid), 3000);
    // What a later reader would see: over, and the banks that never answered are named.
    const after = await ask(ws, ['--sonuc'], env);
    expect(after.out).toBe(`# 1: soru\n${EKSIK('portal-b, portal-c')}\n1: bitti\n`);
    expect(after.out).not.toContain(TOKEN);
    await sleep(BANK_MS + 300);
    expect(service.seen.map((s) => s.bank)).toEqual(['portal-a', 'portal-b']);
    removeSkillWorkspace(ws);
    expect(existsSync(ws.dir)).toBe(false);
    process.stdout.write(
      `K-432 ölçüm (Studio üzerinden): --arka ${String(started.ms)} ms, --sonuc ${String(mid.ms)} ms; koşu bitince arama süreci ${String(ms)} ms içinde öldü\n`,
    );
  }, 30_000);

  it('removing the workspace at the end of a run stops a search that is still running', async () => {
    const service = await knowledge({
      banks: ['portal-a', 'portal-b', 'portal-c'],
      delayMs: BANK_MS,
    });
    const ws = workspace({ knowledgeUrl: service.origin });
    expect((await ask(ws, ['--arka', 'soru'])).code).toBe(0);
    const pid = childPid(ws);
    await until(() => service.seen.length === 1, 5000);
    removeSkillWorkspace(ws);
    await until(() => !alive(pid), 3000);
    expect(existsSync(ws.dir)).toBe(false);
  }, 30_000);
});

describe('K-432: the two new forms and the run’s guards', () => {
  it('the credential guard of a skill-mode run lets both through, like the plain call', () => {
    const guard = {
      workspace: '/data/workspaces/agent-runs/r1',
      paths: ['~/gizli-veri', '/srv/secrets/accounts-table.md'],
      pipes: ['/data/workspaces/agent-runs/r1/.playwright-secrets'],
    };
    for (const command of [
      'bin/hindsight-ara "giriş kuralı"',
      'bin/hindsight-ara --arka "giriş kuralı"',
      'bin/hindsight-ara --arka --bank portal-a --ham "giriş kuralı"',
      'bin/hindsight-ara --sonuc',
    ])
      expect(credentialDenial(guard, 'Bash', { command }, guard.workspace, '/home/u')).toBeNull();
  });
});
