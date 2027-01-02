/**
 * K-330 (owner decision 21.12): "skill kipi". `STUDIO_GUARDS` defaults to `off`: an executor
 * works like a skill run in Claude (built-in tools, native skills in its own workspace,
 * Playwright MCP, no budgets) and the run's verdict is the agent's own. What stays: vault
 * masking in what Studio records, no Jira/Confluence writes. Synthetic values only.
 */
import { execFile } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { AgentQuestion } from '@studio/contracts';
import {
  AgentRunVerdict,
  ConversationWorkspace,
  ExecutionPolicy,
  HealthResponse,
  SkillSessionListResponse,
  TestRun,
} from '@studio/contracts';
import { SHARED_SESSION_KEY, sessionKey } from '../src/agents/skill-session.ts';
import { guardsOf, loadConfig } from '../src/config.ts';
import {
  changedSkills,
  claudeMdExcludes,
  isExecutable,
  outFiles,
  playwrightMcp,
  prepareSkillWorkspace,
  secretsPipe,
  workspaceSkills,
} from '../src/agents/skill-workspace.ts';
import { lsofSource, RUN_MARK_ENV, serverPipeReaders } from '../src/agents/pipe-readers.ts';
import { agentModeRunResult, verdictResult } from '../src/execution/engine.ts';
import { nameWords, productionForms } from '../src/execution/environment-names.ts';
import { externalToolName, profileOptions } from '../src/providers/claude-code.ts';
import { redactKeepLines } from '../src/providers/redact.ts';
import type { RuntimeEvent, ToolSpec, TurnInput } from '../src/providers/types.ts';
import {
  agentChat,
  agentMd,
  byAgent,
  FIXTURE_SKILLS,
  fixtureAgents,
  resultsOf,
  writeLibrary,
} from './agent-helpers.ts';
import { create, createDone, detail, idle, post, rid } from './chat-helpers.ts';
import { BASE_URL, CASE, FakeBrowser, FakeHttp, rig } from './execution-fakes.ts';
import { callTool } from './fake-provider.ts';
import { skillMd } from './skill-fixtures.ts';
import { startApp, tempDir, waitFor } from './helpers.ts';
import { z } from 'zod';

const SECRET = 'Synth-Vault-7731';
const OTHER_VALUE = 'Synth-Third-9025';

const cat = (file: string) =>
  new Promise<string>((resolve, reject) =>
    execFile('cat', [file], (err, out) => (err ? reject(err) : resolve(out))),
  );

/**
 * K-464: a stand-in for the browser server's cli, a real script file that reads its `--secrets`
 * file once. (`tempDir` is emptied after every test; this one lasts for the file.)
 */
const SERVER_DIR = mkdtempSync(path.join(tmpdir(), 'studio-test-k330-'));
afterAll(() => rmSync(SERVER_DIR, { recursive: true, force: true }));
const SERVER_CLI = path.join(SERVER_DIR, 'cli.js');
writeFileSync(
  SERVER_CLI,
  'process.stdout.write(require("fs").readFileSync(process.argv[process.argv.indexOf("--secrets") + 1]));\n',
);
const MARK = 'k330-synthetic-mark';
/** The command a test's `skillModePlaywright` configures for the server of a pipe. */
const serverCommand = (file: string) => ({
  command: process.execPath,
  args: [SERVER_CLI, '--secrets', file],
});
/** The product's check for that stand-in (unit tests; a run makes its own). */
const serverCheck = (file: string) =>
  serverPipeReaders({ server: () => serverCommand(file), mark: MARK });

/**
 * #509: reads a vault pipe the way Playwright MCP does. K-464: not "a process with `--secrets
 * <pipe>` in its command line" any more (that shape is refused, see k464), but the configured
 * command itself, started with the run's mark the way the provider starts the agent process
 * (`env`: the run's `skillMode.processEnv`).
 */
const readAsServer = (file: string, env: Record<string, string> = { [RUN_MARK_ENV]: MARK }) =>
  new Promise<string>((resolve, reject) =>
    execFile(
      process.execPath,
      serverCommand(file).args,
      { env: { ...process.env, ...env } },
      (err, out) => (err ? reject(err) : resolve(out)),
    ),
  );

const READ: ToolSpec = {
  id: 'skill.read',
  description: 'okur',
  input: { name: z.string() },
  summarize: () => 'skill: x',
  run: async () => ({ text: 'içerik' }),
};

async function readEvidence(
  app: Awaited<ReturnType<typeof startApp>>['app'],
  id: string,
): Promise<string> {
  const execution = app.studio.execution;
  const content = execution.evidence.open(execution.evidence.get(id));
  if (content.status !== 'ok') throw new Error(content.status);
  const chunks: Buffer[] = [];
  for await (const chunk of content.stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

describe('K-330: the switch', () => {
  it('STUDIO_GUARDS defaults to off; hand-built configs without it mean on', () => {
    expect(loadConfig({}).guards).toBe('off');
    expect(loadConfig({ STUDIO_GUARDS: 'on' }).guards).toBe('on');
    expect(() => loadConfig({ STUDIO_GUARDS: 'maybe' })).toThrow(/STUDIO_GUARDS/);
    expect(guardsOf({})).toBe('on');
    expect(
      loadConfig({ STUDIO_SKILL_BLOCKED_ORIGINS: 'https://www.example.com, https://b.example.com' })
        .skillBlockedOrigins,
    ).toEqual(['https://www.example.com', 'https://b.example.com']);
    expect(() => loadConfig({ STUDIO_SKILL_BLOCKED_ORIGINS: 'www.example.com' })).toThrow(
      /STUDIO_SKILL_BLOCKED_ORIGINS/,
    );
    expect(guardsOf({ guards: 'off' })).toBe('off');
  });

  it('health and /api/execution/policy report the policy', async () => {
    for (const guards of ['off', 'on'] as const) {
      const { app } = await startApp({ config: { guards } });
      const health = HealthResponse.parse(
        (await app.inject({ method: 'GET', url: '/api/health' })).json(),
      );
      expect(health.policy).toEqual({ guards, skillMode: guards === 'off' });
      const policy = await app.inject({ method: 'GET', url: '/api/execution/policy' });
      expect(policy.statusCode).toBe(200);
      expect(ExecutionPolicy.parse(policy.json())).toEqual({
        guards,
        skillMode: guards === 'off',
      });
    }
  });
});

describe('K-330: executor options (Claude Code provider)', () => {
  it('skill mode: built-in tools, project skills, MCP servers, no gate, no turn limit', () => {
    const options = profileOptions({
      systemPrompt: 'STUDIO',
      tools: [READ],
      skillMode: {
        cwd: '/tmp/ws',
        mcpServers: { playwright: { command: 'node', args: ['cli.js', '--headless'] } },
      },
    });
    expect(options.tools).toEqual({ type: 'preset', preset: 'claude_code' });
    expect(options.systemPrompt).toEqual({
      type: 'preset',
      preset: 'claude_code',
      append: 'STUDIO',
    });
    expect(options.settingSources).toEqual(['project']);
    expect(options.skills).toBe('all');
    expect(options.cwd).toBe('/tmp/ws');
    expect(options.verbatimPrompts).toBe(false);
    expect(Object.keys(options.mcpServers!).sort()).toEqual(['playwright', 'studio']);
    expect(options.mcpServers!.playwright).toEqual({
      type: 'stdio',
      command: 'node',
      args: ['cli.js', '--headless'],
    });
    expect(options.permissionMode).toBe('bypassPermissions');
    expect(options.allowDangerouslySkipPermissions).toBe(true);
    expect(options.canUseTool).toBeUndefined();
    expect('maxTurns' in options).toBe(false);
  });

  it('guards on: the profile is as before (gate, Studio tools only, turn limit)', () => {
    const options = profileOptions({ systemPrompt: 'STUDIO', tools: [READ], maxTurns: 7 });
    expect(options.systemPrompt).toBe('STUDIO');
    expect(options.permissionMode).toBe('default');
    expect(options.canUseTool).toBeTypeOf('function');
    expect(options.maxTurns).toBe(7);
    expect(options.tools).toBeUndefined();
    expect(options.settingSources).toBeUndefined();
    expect(Object.keys(options.mcpServers!)).toEqual(['studio']);
  });

  it('external tool names and recorded output are masked like the rest', () => {
    expect(externalToolName('mcp__playwright__browser_evaluate')).toBe(
      'playwright:browser_evaluate',
    );
    expect(externalToolName('Bash')).toBe('Bash');
    const out = redactKeepLines(
      'satır 1\n  Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123\n',
    );
    expect(out).toContain('satır 1\n');
    expect(out).not.toContain('abcdefghijklmnopqrstuvwxyz0123');
  });

  it('the Playwright MCP command: headless, isolated, devtools, proxy', () => {
    const command = playwrightMcp({
      workspace: '/tmp/ws',
      proxy: { kind: 'socks5', host: '127.0.0.1', port: 1080 },
      blockedOrigins: ['https://www.example.com', 'https://b.example.com'],
    });
    if (command === null) return; // package not installed: nothing to start
    expect(command.args).toEqual(
      expect.arrayContaining(['--headless', '--isolated', '--caps', 'devtools', '--proxy-server']),
    );
    expect(command.args[command.args.indexOf('--proxy-server') + 1]).toBe(
      'socks5://127.0.0.1:1080',
    );
    expect(command.args[command.args.indexOf('--blocked-origins') + 1]).toBe(
      'https://www.example.com;https://b.example.com',
    );
    // `STUDIO_PLAYWRIGHT_HEADED=1` (config, not the process environment): a visible window.
    const headed = playwrightMcp({ workspace: '/tmp/ws', proxy: null, headed: true });
    expect(headed!.args).not.toContain('--headless');
    expect(loadConfig({ STUDIO_PLAYWRIGHT_HEADED: '1' }).skillPlaywrightHeaded).toBe(true);
    expect(loadConfig({}).skillPlaywrightHeaded).toBeUndefined();
  });
});

describe('K-330: the workspace', () => {
  it('writes skills in Claude format, keeps parent CLAUDE.md out, finds changed skills', () => {
    const root = tempDir('studio-ws-');
    const markdown = skillMd('form-validation', {
      body: 'Ayrıntı references/kurallar.md içinde.',
    });
    const ws = prepareSkillWorkspace({
      root,
      runId: 'run-1',
      skills: workspaceSkills([{ name: 'form-validation', markdown }], (_name, file) =>
        file === 'references/kurallar.md' ? 'KURAL' : '',
      ),
      knowledgeUrl: 'http://127.0.0.1:9',
    });
    const skill = path.join(ws.dir, '.claude', 'skills', 'form-validation', 'SKILL.md');
    expect(readFileSync(skill, 'utf8')).toBe(markdown);
    expect(readFileSync(skill, 'utf8')).toMatch(/^---\nname: form-validation\ndescription: /);
    expect(
      readFileSync(
        path.join(ws.dir, '.claude', 'skills', 'form-validation', 'references', 'kurallar.md'),
        'utf8',
      ),
    ).toBe('KURAL');
    expect(statSync(skill).mode & 0o777).toBe(0o600);
    const settings = JSON.parse(
      readFileSync(path.join(ws.dir, '.claude', 'settings.json'), 'utf8'),
    ) as { claudeMdExcludes: string[] };
    expect(settings.claudeMdExcludes).toEqual(claudeMdExcludes(ws.dir));
    expect(settings.claudeMdExcludes).toContain(path.join(root, 'CLAUDE.md'));
    // The knowledge helper reads its key itself; the workspace holds none.
    const helper = path.join(ws.dir, 'bin', 'hindsight-ara');
    expect(isExecutable(helper)).toBe(true);
    expect(readFileSync(helper, 'utf8')).toContain('find-generic-password');
    expect(readFileSync(helper, 'utf8')).not.toMatch(/method: 'PUT'|'DELETE'/);

    expect(changedSkills(ws)).toEqual([]);
    writeFileSync(skill, `${markdown}\n3. **Yeni adım** — eklendi.\n`);
    mkdirSync(path.join(ws.skillsDir, 'yeni-skill'));
    writeFileSync(path.join(ws.skillsDir, 'yeni-skill', 'SKILL.md'), skillMd('yeni-skill'));
    expect(changedSkills(ws).map(({ name, created }) => ({ name, created }))).toEqual([
      { name: 'form-validation', created: false },
      { name: 'yeni-skill', created: true },
    ]);

    writeFileSync(path.join(ws.outDir, 'rapor.md'), '# Rapor');
    writeFileSync(path.join(ws.outDir, 'baska.txt'), 'x');
    mkdirSync(path.join(ws.outDir, 'playwright'));
    writeFileSync(path.join(ws.outDir, 'S01.png'), Buffer.from('89504e47', 'hex'));
    writeFileSync(path.join(ws.outDir, 'playwright', 'b.jpg'), Buffer.from('ffd8ff', 'hex'));
    expect(outFiles(ws).map((f) => [f.name, f.mediaType])).toEqual([
      ['rapor.md', 'text/markdown'],
      ['playwright/b.jpg', 'image/jpeg'],
      ['S01.png', 'image/png'],
    ]);

    // A skill that writes per issue (`out/<KEY>/`): its report files and nested screenshots.
    mkdirSync(path.join(ws.outDir, 'ABC-1', 'ekran', 'derin'), { recursive: true });
    writeFileSync(path.join(ws.outDir, 'ABC-1', 'rapor.md'), '# Rapor');
    writeFileSync(path.join(ws.outDir, 'ABC-1', 'sonuc.json'), '{"verdict":"GEÇTİ"}');
    writeFileSync(path.join(ws.outDir, 'ABC-1', 'ekran', 'u1.png'), Buffer.from('89504e47', 'hex'));
    writeFileSync(
      path.join(ws.outDir, 'ABC-1', 'ekran', 'derin', 'x.png'),
      Buffer.from('89504e47', 'hex'),
    );
    expect(outFiles(ws).map((f) => [f.name, f.mediaType])).toEqual([
      ['rapor.md', 'text/markdown'],
      ['ABC-1/rapor.md', 'text/markdown'],
      ['ABC-1/sonuc.json', 'application/json'],
      ['ABC-1/ekran/u1.png', 'image/png'],
      ['playwright/b.jpg', 'image/jpeg'],
      ['S01.png', 'image/png'],
    ]);
  });
});

describe('K-330a (#502): the vault reaches Playwright MCP through a pipe', () => {
  it('hands the dotenv text to each server once, writes no value to disk, then goes away (K-330b)', async () => {
    const dir = tempDir();
    const pipe = secretsPipe(
      dir,
      [
        ['portal_admin', SECRET],
        ['portal_admin_user', 'qa.user'],
        ['bad name', 'x'],
        ['multi', 'a\nb'],
      ],
      2,
    );
    expect(pipe).not.toBeNull();
    expect(pipe!.names).toEqual(['portal_admin', 'portal_admin_user']);
    expect(lstatSync(pipe!.path).isFIFO()).toBe(true);
    expect(lstatSync(pipe!.path).mode & 0o777).toBe(0o600);
    const read = () =>
      new Promise<string>((resolve, reject) =>
        execFile('cat', [pipe!.path], (err, out) => (err ? reject(err) : resolve(out))),
      );
    const first = await read();
    expect(first).toBe(`portal_admin='${SECRET}'\nportal_admin_user='qa.user'\n`);
    // The second server (mobile) reads it too; after that nobody can (S15-5).
    expect(await read()).toBe(first);
    await waitFor(() => !existsSync(pipe!.path));
    // Nothing in the workspace holds the value as a regular file.
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name);
      if (lstatSync(file).isFile()) expect(readFileSync(file, 'utf8')).not.toContain(SECRET);
    }
    pipe!.close();
    expect(existsSync(pipe!.path)).toBe(false);
    expect(secretsPipe(dir, [])).toBeNull();
    // The Playwright MCP command reads the pipe.
    const command = playwrightMcp({ workspace: dir, proxy: null, secretsFile: pipe!.path });
    if (command !== null)
      expect(command.args.slice(command.args.indexOf('--secrets'))).toEqual([
        '--secrets',
        pipe!.path,
      ]);
  });
});

describe('K-330: the verdict', () => {
  it('helpers: partial is stored as inconclusive; withdrawn cases do not count', () => {
    expect(verdictResult('partial')).toBe('inconclusive');
    expect(verdictResult('passed')).toBe('passed');
    expect(
      agentModeRunResult([
        { result: 'passed', verification: null },
        {
          result: 'inconclusive',
          verification: { classification: 'test_error' },
        },
      ] as Parameters<typeof agentModeRunResult>[0]),
    ).toBe('passed');
    expect(
      AgentRunVerdict.parse({ verdict: 'partial', notes: null, evidenceRefs: [] }),
    ).toBeTruthy();
  });

  it('guards off: the agent decides the case and the run; the source says so', async () => {
    const r = await rig({ config: { guards: 'off' } });
    const runId = await r.startRun();
    await r.tools.beginCase(runId, CASE, r.caller());
    const ended = await r.tools.endCase(
      runId,
      { outcome: 'passed', reason: 'Sayfa açıldı, başlık doğru (ekran görüntüsü e1).' },
      r.caller(),
    );
    expect(ended.testCase).toMatchObject({ result: 'passed', verdictSource: 'agent' });
    const { run } = await r.tools.finish(
      runId,
      {
        summary: 'Giriş test edildi.',
        verdict: 'partial',
        notes: 'Bir senaryo ortam yüzünden yürütülemedi.',
        evidenceRefs: ['e1'],
      },
      r.caller(),
    );
    expect(TestRun.parse(run)).toMatchObject({
      result: 'inconclusive',
      verdictSource: 'agent',
      agentVerdict: {
        verdict: 'partial',
        notes: 'Bir senaryo ortam yüzünden yürütülemedi.',
        evidenceRefs: ['e1'],
      },
    });
  });

  it('guards on: the agent cannot claim passed; the engine derives the result', async () => {
    const r = await rig();
    const runId = await r.startRun();
    await r.tools.beginCase(runId, CASE, r.caller());
    await expect(
      r.tools.endCase(runId, { outcome: 'passed', reason: 'bence geçti' }, r.caller()),
    ).rejects.toMatchObject({ code: 'invalid_state' });
    const ended = await r.tools.endCase(runId, {}, r.caller());
    expect(ended.testCase.result).toBe('inconclusive');
    expect(ended.testCase.verdictSource ?? null).toBeNull();
    const { run } = await r.tools.finish(runId, { summary: 'Bitti.' }, r.caller());
    expect(run.verdictSource ?? null).toBeNull();
    expect(run.agentVerdict ?? null).toBeNull();
  });
});

describe('K-330: an executor run in skill mode', () => {
  const executor = agentMd('ui-test-expert', {
    title: 'UI Test Expert',
    tools: ['skill.read', 'run.start', 'run.case', 'run.finish', 'browser.open'],
    skills: ['form-validation'],
    capabilities: ['ui_testing'],
    tasks: ['ui_test'],
  });

  async function setup(guards: 'off' | 'on') {
    const libraryDir = writeLibrary({ 'ui-test-expert': executor }, FIXTURE_SKILLS);
    const built = await agentChat({
      libraryDir,
      config: { guards },
      skillModePlaywright: () => null,
      execution: {
        browser: new FakeBrowser(),
        http: new FakeHttp(),
        probe: () => Promise.resolve(true),
      },
    });
    const execution = built.app.studio.execution;
    const environment = await execution.environments.create({
      name: 'Mağaza',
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
    return built;
  }

  it('workspace with the skill, no budgets, external tools recorded masked, drafts and files', async () => {
    const { app, provider } = await setup('off');
    const seen: {
      input?: TurnInput;
      skill?: string;
      cwd?: string;
      masked?: string;
    } = {};
    provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      seen.input = input;
      const cwd = input.profile!.skillMode!.cwd;
      seen.cwd = cwd;
      seen.skill = readFileSync(
        path.join(cwd, '.claude', 'skills', 'form-validation', 'SKILL.md'),
        'utf8',
      );
      yield* callTool(input, 'run.start', { title: 'Skill koşusu', baseUrl: BASE_URL });
      seen.masked = input.profile!.skillMode!.mask!(`belirteç ${SECRET}`);
      yield* callTool(input, 'run.case', { action: 'begin', ...CASE });
      // Claude's own tool: what it printed holds the vault value; Studio stores it masked.
      yield {
        type: 'tool',
        phase: 'started',
        toolUseId: 'bash-1',
        tool: 'Bash',
        summary: 'Bash: curl',
        external: true,
      };
      yield {
        type: 'tool',
        phase: 'completed',
        toolUseId: 'bash-1',
        tool: 'Bash',
        summary: 'Bash: curl',
        external: true,
        output: `HTTP 200\nbelirteç=${SECRET}\n`,
      };
      // A tool the connection's `toolsAllow` leaves out: refused, it never ran.
      const refused = {
        type: 'tool' as const,
        toolUseId: 'mcp-1',
        tool: 'mobil:mobile_install_app',
        summary: 'mobile_install_app',
        external: true as const,
      };
      yield { ...refused, phase: 'started' };
      yield { ...refused, phase: 'denied', output: 'Bu araç kapalı.' };
      yield* callTool(input, 'run.case', {
        action: 'end',
        outcome: 'passed',
        reason: 'curl 200 döndü (Bash çıktısı).',
      });
      mkdirSync(path.join(cwd, '.claude', 'skills', 'yeni-skill'), { recursive: true });
      writeFileSync(
        path.join(cwd, '.claude', 'skills', 'yeni-skill', 'SKILL.md'),
        skillMd('yeni-skill'),
      );
      writeFileSync(path.join(cwd, 'out', 'rapor.md'), `# Rapor\n\nGeçti. ${SECRET}\n`);
      yield* callTool(input, 'run.finish', { summary: 'Tek test geçti.', verdict: 'passed' });
      yield { type: 'text', text: 'Bitti.' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    };
    const done = await createDone(app, 'Mağazayı test et', { agentId: 'ui-test-expert' });

    const profile = seen.input!.profile!;
    expect(profile.maxTurns).toBeUndefined();
    expect(profile.skillMode!.mcpServers).toEqual({});
    expect(seen.skill).toBe(FIXTURE_SKILLS['form-validation']);
    expect(profile.systemPrompt).toContain('# JARQA Studio · skill kipi');
    expect(seen.masked).not.toContain(SECRET);

    const run = app.studio.execution.store.listRuns({ limit: 5 })[0]!;
    expect(run).toMatchObject({ result: 'passed', verdictSource: 'agent' });
    // #504: the report says the recorded result is the agent's own claim (JSON and HTML).
    const report = await app.inject({ method: 'GET', url: `/api/test-runs/${run.id}/report` });
    expect(report.json().verdict).toMatchObject({
      result: 'passed',
      source: 'agent',
      agent: { verdict: 'passed' },
    });
    const html = await app.inject({ method: 'GET', url: `/api/test-runs/${run.id}/report.html` });
    expect(html.body).toContain('id="verdict-source" data-source="agent"');
    const steps = app.studio.execution.store.listSteps(run.id, { limit: 50 });
    const bash = steps.find((s) => s.tool === 'Bash');
    expect(bash).toMatchObject({ kind: 'observation', status: 'succeeded' });
    // The refused call is on the agent run's record, not among the test run's steps.
    const [agentRun] = app.studio.agents.runs.listByConversation(done.conversation.id);
    expect(
      agentRun!.toolCalls.filter((c) => !/^run\./.test(c.tool)).map((c) => [c.tool, c.status]),
    ).toEqual([
      ['Bash', 'completed'],
      ['mobil:mobile_install_app', 'denied'],
    ]);
    expect(steps.some((s) => s.tool === 'mobil:mobile_install_app')).toBe(false);

    // Report file attached after the run closed; skill offered back as a draft.
    await waitFor(() =>
      app.studio.execution.store.listEvidence(run.id).some((e) => e.title.includes('out/rapor.md')),
    );
    await waitFor(() => !existsSync(seen.cwd!));
    const evidence = app.studio.execution.store.listEvidence(run.id);
    for (const e of evidence) expect(await readEvidence(app, e.id)).not.toContain(SECRET);
    const log = evidence.find((e) => e.stepId === bash!.id && e.type === 'log');
    expect(await readEvidence(app, log!.id)).toContain('HTTP 200\n');
    const drafts = app.studio.agents.drafts.list(done.conversation.id);
    expect(drafts.map((d) => [d.kind, d.name])).toContainEqual(['skill', 'yeni-skill']);
  });

  it('guards on: no workspace, budgets as before', async () => {
    const { app, provider } = await setup('on');
    let input: TurnInput | undefined;
    provider.script = async function* (given): AsyncGenerator<RuntimeEvent> {
      input = given;
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield { type: 'text', text: 'tamam' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    };
    await createDone(app, 'Mağazayı test et', { agentId: 'ui-test-expert' });
    expect(input!.profile!.skillMode).toBeUndefined();
    expect(input!.profile!.maxTurns).toBe(12);
    expect(input!.profile!.systemPrompt).not.toContain('# Skill kipi');
  });
});

describe('#508: the K-330b fast path starts Playwright MCP with the environment vault', () => {
  const executor = agentMd('ui-test-expert', {
    title: 'UI Test Expert',
    tools: ['run.start', 'run.case', 'run.finish'],
    skills: ['form-validation'],
    capabilities: ['ui_testing'],
    tasks: ['ui_test'],
  });
  const OTHER = 'Synth-Other-4410';

  async function setup(
    extra: { skillStorageState?: boolean; askWaitMs?: number; askWaitChat?: boolean } = {},
    agents: Record<string, string> = { 'ui-test-expert': executor },
  ) {
    const libraryDir = writeLibrary(agents, FIXTURE_SKILLS);
    const launched: Array<{
      secretsFile?: string | undefined;
      mobile?: boolean | undefined;
      session?: { file: string; load: boolean; initPage: string } | undefined;
    }> = [];
    const built = await agentChat({
      libraryDir,
      config: { guards: 'off', ...extra },
      skillModePlaywright: (input) => {
        launched.push({
          secretsFile: input.secretsFile,
          mobile: input.mobile,
          session: input.session,
        });
        return input.secretsFile !== undefined
          ? serverCommand(input.secretsFile)
          : { command: 'true', args: [] };
      },
      execution: {
        browser: new FakeBrowser(),
        http: new FakeHttp(),
        probe: () => Promise.resolve(true),
      },
    });
    const execution = built.app.studio.execution;
    for (const [name, baseUrl, secret, value] of [
      ['Mağaza', BASE_URL, 'synth_token', SECRET],
      ['Diğer', 'http://other.test', 'other_token', OTHER],
    ] as const) {
      const environment = await execution.environments.create({
        name,
        baseUrl,
        extraOrigins: [],
        kind: 'test',
        allowWrites: false,
      });
      const put = await built.app.inject({
        method: 'PUT',
        url: `/api/environments/${environment.id}/secrets/${secret}`,
        payload: { value },
      });
      expect(put.statusCode).toBe(204);
    }
    return { ...built, launched };
  }

  it('no live run: the vault of the environment the request names reaches both servers', async () => {
    const { app, provider, launched } = await setup();
    const seen: { prompt?: string; reads: string[]; file?: string; live?: boolean; cat?: string } =
      { reads: [] };
    provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      seen.prompt = input.profile!.systemPrompt;
      // No test run is live yet: the executor opens its own run later (K-330b).
      seen.live = app.studio.execution.store.listRuns({ limit: 5 }).length > 0;
      seen.file = launched[0]?.secretsFile;
      // The two servers start together: both read at the same moment.
      if (seen.file && launched[1]?.secretsFile)
        seen.reads.push(
          ...(await Promise.all([
            readAsServer(seen.file, input.profile!.skillMode!.processEnv),
            readAsServer(launched[1].secretsFile, input.profile!.skillMode!.processEnv),
          ])),
        );
      // #509: any other reader (the agent's Bash) gets nothing.
      if (seen.file) seen.cat = await cat(seen.file);
      yield { type: 'text', text: 'tamam' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    };
    await createDone(app, 'http://shop.test formunu test et', { agentId: 'ui-test-expert' });

    expect(seen.live).toBe(false);
    expect(launched.map((l) => [Boolean(l.secretsFile), Boolean(l.mobile)])).toEqual([
      [true, false],
      [true, true],
    ]);
    // One pipe per server (S16: two servers opening one pipe at once shared one hand-over).
    expect(launched[1]!.secretsFile).not.toBe(seen.file);
    // Both servers got the named environment's vault, not the other environment's.
    expect(seen.reads).toEqual([`synth_token='${SECRET}'\n`, `synth_token='${SECRET}'\n`]);
    expect(seen.cat).toBe('');
    expect(seen.prompt).toContain('`synth_token`');
    expect(seen.prompt).not.toContain('other_token');
    await waitFor(() => !existsSync(seen.file!) && !existsSync(launched[1]!.secretsFile!));
  });

  it('K-351: off by default; on, the browser gets the session file of the environment the request names', async () => {
    const off = await setup();
    off.provider.script = (input) => off.provider.echo(input);
    await createDone(off.app, 'http://shop.test formunu test et', { agentId: 'ui-test-expert' });
    expect(off.launched.length).toBeGreaterThan(0);
    expect(off.launched.every((l) => l.session === undefined)).toBe(true);

    const { app, provider, launched } = await setup({ skillStorageState: true });
    const prompts: string[] = [];
    const guards: string[][] = [];
    provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      prompts.push(input.profile!.systemPrompt);
      guards.push([...(input.profile!.skillMode!.guard?.paths ?? [])]);
      yield { type: 'text', text: 'tamam' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    };
    await createDone(app, 'http://shop.test formunu test et', { agentId: 'ui-test-expert' });
    const first = launched[0]!.session!;
    const dir = path.join(app.studio.config.dataDir, 'skill-sessions');
    expect(path.dirname(first.file)).toBe(dir);
    expect(first.file).toBe(path.join(dir, `${sessionKey('http://shop.test')}.json`));
    expect(first.load).toBe(false);
    expect(launched[1]!.session).toEqual(first); // the mobile browser shares the environment's session
    expect(prompts[0]).toContain('bu ortam için saklı oturum yok');
    // K-331: the run may not read the stored sessions.
    expect(guards[0]).toContain(dir);

    // A browser saved a session: the next run against the same environment starts with it.
    writeFileSync(
      first.file,
      JSON.stringify({ cookies: [{ name: 'sid', value: 'Synth-Cookie-9' }], origins: [] }),
      { mode: 0o600 },
    );
    launched.length = 0;
    await createDone(app, 'http://shop.test sepetini test et', { agentId: 'ui-test-expert' });
    expect(launched[0]!.session).toEqual({ ...first, load: true });
    expect(prompts[1]).toContain('önceki koşudan saklanan oturumuyla açıldı');
    expect(prompts.join('\n')).not.toContain('Synth-Cookie-9');
    // Another environment has its own file; no target named = the shared session (canlı kusur 25.12).
    launched.length = 0;
    await createDone(app, 'http://other.test formunu test et', { agentId: 'ui-test-expert' });
    expect(launched[0]!.session).toMatchObject({ load: false });
    expect(launched[0]!.session!.file).not.toBe(first.file);
    launched.length = 0;
    await createDone(app, 'Formu test et', { agentId: 'ui-test-expert' });
    expect(launched[0]!.session).toMatchObject({
      file: path.join(dir, `${SHARED_SESSION_KEY}.json`),
      load: false,
    });

    // The routes: counts only, and the delete path.
    const list = await app.inject({ method: 'GET', url: '/api/skill-sessions' });
    expect(list.body).not.toContain('Synth-Cookie-9');
    expect(SkillSessionListResponse.parse(list.json())).toMatchObject({
      enabled: true,
      items: [
        { key: sessionKey('http://shop.test'), environments: ['Mağaza'], cookies: 1, origins: 0 },
      ],
    });
    const gone = await app.inject({
      method: 'DELETE',
      url: `/api/skill-sessions/${sessionKey('http://shop.test')}`,
    });
    expect(gone.json()).toEqual({ deleted: 1 });
    expect(existsSync(first.file)).toBe(false);
    expect(
      (await app.inject({ method: 'DELETE', url: '/api/skill-sessions/..%2Fx' })).statusCode,
    ).toBe(400);
    expect((await app.inject({ method: 'DELETE', url: '/api/skill-sessions' })).json()).toEqual({
      deleted: 0,
    });
  });

  it('K-354: the expert given the work asks for a one-time code, waits in its call and types it by reference', async () => {
    const CODE = 'Synth-Otp-481516';
    const { app, provider } = await setup(
      { askWaitMs: 10_000, askWaitChat: true },
      {
        'qa-orchestrator': fixtureAgents()['qa-orchestrator']!,
        'ui-test-expert': agentMd('ui-test-expert', {
          title: 'UI Test Expert',
          tools: ['run.start', 'run.case', 'run.finish', 'user.ask'],
          skills: ['form-validation'],
          capabilities: ['ui_testing'],
          tasks: ['ui_test'],
        }),
      },
    );
    let resolve: ((text: string) => { text: string } | { unknown: string }) | undefined;
    let mask: ((text: string) => string) | undefined;
    const expertTools: string[][] = [];
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        {
          tool: 'agent.run',
          args: { agentId: 'ui-test-expert', task: 'http://shop.test girişini test et' },
        },
        { text: 'YÖNETİCİ-BİTTİ' },
      ],
      // The skill-mode executor's prompt has no agent heading: `byAgent` reads it as ''.
      '': (input) => {
        resolve = input.profile?.skillMode?.resolveSecrets ?? resolve;
        mask = input.profile?.skillMode?.mask ?? mask;
        expertTools.push((input.profile?.tools ?? []).map((tool) => tool.id));
        return [
          { tool: 'run.start', args: { title: 'Giriş', baseUrl: BASE_URL } },
          {
            tool: 'user.ask',
            args: {
              questions: [
                {
                  text: 'Telefona gelen tek kullanımlık kod',
                  kind: 'secret',
                  secretName: 'OTP_KODU',
                },
              ],
            },
          },
          // A second question keeps the run live while the test looks at the vault.
          {
            tool: 'user.ask',
            args: { questions: [{ text: 'Sürdüreyim mi?', options: ['Evet', 'Hayır'] }] },
          },
          { text: 'UZMAN-SÜRDÜ' },
        ];
      },
    });
    const sent = await create(app, 'http://shop.test girişini test et');
    const id = sent.conversation.id;
    let question: AgentQuestion | undefined;
    for (let i = 0; i < 300 && question === undefined; i += 1) {
      const res = await app.inject({ method: 'GET', url: `/api/conversations/${id}/workspace` });
      question = ConversationWorkspace.parse(res.json()).questions[0];
      if (question === undefined) await new Promise((done) => setTimeout(done, 20));
    }
    if (question === undefined)
      throw new Error(
        `no question: ${JSON.stringify([resultsOf(provider, 'user.ask'), resultsOf(provider, 'run.start'), resultsOf(provider, 'agent.run'), expertTools]).slice(0, 900)}`,
      );
    // The expert (depth 1) was offered `user.ask`, asked, and is waiting inside the call.
    expect(expertTools[0]).toContain('user.ask');
    expect(question).toMatchObject({ status: 'open', waiting: true, agentId: 'ui-test-expert' });
    expect(question.testRunId).not.toBeNull();
    expect(Date.parse(question.waitingUntil!)).toBeGreaterThan(Date.now());

    // K-355: the live view of the run is the frame its own browser wrote. The test run belongs to
    // the top run and was opened by the expert; the frame is found through either.
    const frameUrl = `/api/test-runs/${question.testRunId!}/frame`;
    expect((await app.inject({ method: 'GET', url: frameUrl })).statusCode).toBe(404);
    const agentRuns = (
      await app.inject({ method: 'GET', url: `/api/agent-runs?conversationId=${id}` })
    ).json() as { items: { id: string; agentId: string }[] };
    const expertRun = agentRuns.items.find((run) => run.agentId === 'ui-test-expert')!;
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    writeFileSync(
      path.join(app.studio.config.dataDir, 'skill-frames', `${expertRun.id}.jpg`),
      jpeg,
    );
    const shown = await app.inject({ method: 'GET', url: frameUrl });
    expect(shown.statusCode, shown.body).toBe(200);
    expect(shown.headers).toMatchObject({
      'content-type': 'image/jpeg',
      'x-frame-sequence': '1',
      'x-frame-sensitive': '0',
      'cache-control': 'no-store',
    });
    expect(shown.rawPayload.equals(jpeg)).toBe(true);
    // The caller already shows this frame: no body again.
    const same = await app.inject({ method: 'GET', url: `${frameUrl}?after=1` });
    expect(same.statusCode).toBe(304);
    expect(same.headers['x-frame-sequence']).toBe('1');
    expect(same.rawPayload).toHaveLength(0);
    expect((await app.inject({ method: 'GET', url: `${frameUrl}?after=0` })).statusCode).toBe(200);
    expect(resolve!('{{secret:OTP_KODU}}')).toEqual({ unknown: 'OTP_KODU' });
    expect(resultsOf(provider, 'user.ask')).toHaveLength(0);

    const res = await post(app, `/api/questions/${question.id}/answer`, {
      answers: [{ id: question.questions[0]!.id, value: CODE }],
      clientRequestId: rid(),
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).not.toContain(CODE);
    expect(res.json()).toMatchObject({ userMessageId: null, assistantMessageId: null });
    // The expert went on in the same call and now waits again: the run is live, and the value
    // is in its vault: typed by reference, masked wherever it is echoed.
    let second: AgentQuestion | undefined;
    for (let i = 0; i < 300 && second === undefined; i += 1) {
      const list = await app.inject({ method: 'GET', url: `/api/conversations/${id}/workspace` });
      second = ConversationWorkspace.parse(list.json()).questions.find((q) => q.status === 'open');
      if (second === undefined) await new Promise((done) => setTimeout(done, 20));
    }
    expect(second).toMatchObject({ waiting: true });
    expect(resolve!('kod {{secret:OTP_KODU}}')).toEqual({ text: `kod ${CODE}` });
    expect(mask!(`girildi: ${CODE}`)).not.toContain(CODE);
    const go = await post(app, `/api/questions/${second!.id}/answer`, {
      answers: [{ id: second!.questions[0]!.id, value: 'Evet' }],
      clientRequestId: rid(),
    });
    expect(go.statusCode, go.body).toBe(200);
    await idle(app, id);
    const answer = resultsOf(provider, 'user.ask')[0]!;
    expect(answer.isError).toBeFalsy();
    expect(answer.text).toContain('OTP_KODU');
    expect(answer.text).not.toContain(CODE);
    // One turn: the expert went on, then the manager; no message was added.
    const messages = (await detail(app, id)).messages;
    expect(messages).toHaveLength(2);
    expect(
      (await app.inject({ method: 'GET', url: `/api/agent-runs?conversationId=${id}` })).body,
    ).toContain('UZMAN-SÜRDÜ');
    // Nothing stored or sent to a model carries the value.
    expect(JSON.stringify(messages)).not.toContain(CODE);
    expect(JSON.stringify(provider.calls)).not.toContain(CODE);
    for (const url of [
      `/api/conversations/${id}/workspace`,
      `/api/agent-runs?conversationId=${id}`,
      `/api/test-runs/${question.testRunId}`,
    ]) {
      const body = (await app.inject({ method: 'GET', url })).body;
      expect(body, url).not.toContain(CODE);
    }
    const rows = app.studio.database.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[];
    for (const { name } of rows) {
      const dump = JSON.stringify(
        app.studio.database.sqlite.prepare(`SELECT * FROM "${name}"`).all(),
      );
      expect(dump.includes(CODE), `table ${name}`).toBe(false);
    }
  });

  it('K-361: a secret stored in the vault after the run started is not asked; the run types it by reference, its browsers stay', async () => {
    const LATE = 'Synth-Late-7781';
    const { app, provider } = await setup(
      {},
      {
        'ui-test-expert': agentMd('ui-test-expert', {
          title: 'UI Test Expert',
          tools: ['run.start', 'run.case', 'run.finish', 'user.ask'],
          skills: ['form-validation'],
          capabilities: ['ui_testing'],
          tasks: ['ui_test'],
        }),
      },
    );
    const restarts: string[] = [];
    const seen: {
      prompt?: string;
      put?: number;
      before?: unknown;
      known?: { text: string; isError?: boolean } | null;
      late?: { text: string; isError?: boolean } | null;
      restartsAfterKnown?: number;
      after?: unknown;
      masked?: string;
    } = {};
    provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      const skill = input.profile!.skillMode!;
      skill.onSession!({
        restartMcpServer: async (name) => {
          restarts.push(name);
        },
      });
      seen.prompt = input.profile!.systemPrompt;
      yield* callTool(input, 'run.start', { title: 'Giriş', baseUrl: BASE_URL });
      // The run's copy of the vault is taken; the user stores an account now (the 28.12 case).
      const environment = app.studio.execution.environments
        .list()
        .find((e) => e.baseUrl === BASE_URL)!;
      const put = await app.inject({
        method: 'PUT',
        url: `/api/environments/${environment.id}/secrets/late_account`,
        payload: { value: LATE },
      });
      seen.put = put.statusCode;
      seen.before = skill.resolveSecrets!('{{secret:late_account}}');
      // A name the run already has: no question, and nothing to restart.
      seen.known = yield* callTool(input, 'user.ask', {
        questions: [{ text: 'Belirteç', kind: 'secret', secretName: 'SYNTH_TOKEN' }],
      });
      seen.restartsAfterKnown = restarts.length;
      seen.late = yield* callTool(input, 'user.ask', {
        questions: [{ text: 'Hesabın parolası', kind: 'secret', secretName: 'LATE_ACCOUNT' }],
      });
      seen.after = skill.resolveSecrets!('{{secret:late_account}}');
      // What the browser echoes after typing it is masked before the model sees it (K-354).
      seen.masked = skill.mask!(`fill('${LATE}')`);
      yield* callTool(input, 'run.finish', { summary: 'bitti', verdict: 'passed' });
      yield { type: 'text', text: 'tamam' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    };
    const sent = await createDone(app, 'http://shop.test formunu test et', {
      agentId: 'ui-test-expert',
    });

    expect(seen.put).toBe(204);
    expect(seen.prompt).not.toContain('late_account');
    expect(seen.before).toEqual({ unknown: 'late_account' });
    expect(seen.known!.isError).toBeFalsy();
    expect(seen.known!.text).toContain('`{{secret:synth_token}}` (istediğin ad: SYNTH_TOKEN)');
    expect(seen.restartsAfterKnown).toBe(0);
    // The late one: not asked either. The run has it; the browsers are NOT restarted (their pages
    // stay): the value is put in place from the reference as a typing call leaves (K-354).
    expect(seen.late!.isError).toBeFalsy();
    expect(seen.late!.text).toContain('Soru sorulmadı');
    expect(seen.late!.text).toContain('`{{secret:late_account}}` (istediğin ad: LATE_ACCOUNT)');
    expect(seen.late!.text).toContain('`browser_type`');
    expect(seen.late!.text).toContain('yeniden başlatılmadı');
    expect(app.studio.agents.questions.listByConversation(sent.conversation.id)).toEqual([]);
    expect(restarts).toEqual([]);
    expect(seen.after).toEqual({ text: LATE });
    expect(seen.masked).not.toContain(LATE);
    // No value in what the model, the file or a stored record gets.
    for (const text of [seen.known!.text, seen.late!.text]) {
      expect(text).not.toContain(LATE);
      expect(text).not.toContain(SECRET);
    }
    expect(JSON.stringify(provider.calls)).not.toContain(LATE);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/agent-runs?conversationId=${sent.conversation.id}`,
        })
      ).body,
    ).not.toContain(LATE);
  });

  it('K-361: before any test run: the late secret is typed by reference too, and masked in what the browser echoes', async () => {
    const LATE = 'Synth-Late-9902';
    const { app, provider } = await setup(
      {},
      {
        'ui-test-expert': agentMd('ui-test-expert', {
          title: 'UI Test Expert',
          tools: ['run.start', 'run.case', 'run.finish', 'user.ask'],
          skills: ['form-validation'],
          capabilities: ['ui_testing'],
          tasks: ['ui_test'],
        }),
      },
    );
    const restarts: string[] = [];
    const seen: {
      live?: boolean;
      asked?: { text: string; isError?: boolean } | null;
      after?: unknown;
      masked?: string;
      known?: string;
    } = {};
    provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      const skill = input.profile!.skillMode!;
      skill.onSession!({
        restartMcpServer: async (name) => {
          restarts.push(name);
        },
      });
      const environment = app.studio.execution.environments
        .list()
        .find((e) => e.baseUrl === BASE_URL)!;
      await app.inject({
        method: 'PUT',
        url: `/api/environments/${environment.id}/secrets/late_account`,
        payload: { value: LATE },
      });
      seen.live = app.studio.execution.store.listRuns({ limit: 5 }).length > 0;
      seen.asked = yield* callTool(input, 'user.ask', {
        questions: [{ text: 'Hesabın parolası', kind: 'secret', secretName: 'LATE_ACCOUNT' }],
      });
      seen.after = skill.resolveSecrets!('{{secret:late_account}}');
      seen.masked = skill.mask!(`fill('${LATE}')`);
      // What the browsers got when they started is not rewritten (they mask it themselves).
      seen.known = skill.mask!(`fill('${SECRET}')`);
      yield { type: 'text', text: 'tamam' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    };
    const sent = await createDone(app, 'http://shop.test formunu test et', {
      agentId: 'ui-test-expert',
    });
    expect(seen.live).toBe(false);
    expect(seen.asked!.isError).toBeFalsy();
    expect(seen.asked!.text).toContain('`{{secret:late_account}}` (istediğin ad: LATE_ACCOUNT)');
    expect(seen.asked!.text).toContain('yeniden başlatılmadı');
    expect(seen.asked!.text).not.toContain(LATE);
    expect(app.studio.agents.questions.listByConversation(sent.conversation.id)).toEqual([]);
    expect(restarts).toEqual([]);
    expect(seen.after).toEqual({ text: LATE });
    expect(seen.masked).toBe("fill('{{secret:late_account}}')");
    expect(seen.known).toBe(`fill('${SECRET}')`);
  });

  it('#514: no target named: no vault, the prompt lists the environments to choose from', async () => {
    const { app, provider, launched } = await setup();
    const seen: { prompt?: string; read?: string; accounts?: string } = {};
    provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      seen.prompt = input.profile!.systemPrompt;
      seen.read = await readAsServer(
        launched[0]!.secretsFile!,
        input.profile!.skillMode!.processEnv,
      );
      seen.accounts = readFileSync(path.join(input.profile!.skillMode!.cwd, 'hesaplar.md'), 'utf8');
      yield { type: 'text', text: 'tamam' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    };
    // Two environments hold secrets and the request names neither: no vault is guessed (K-330c
    // gave the single environment with secrets; #514 gives none).
    await createDone(app, 'Formu test et', { agentId: 'ui-test-expert' });
    expect(seen.read).toBe('');
    expect(seen.prompt).toContain('Hedef ortam iletiden ya da iş kaydından belirlenemedi');
    expect(seen.prompt).toContain('Mağaza (`http://shop.test`)');
    expect(seen.prompt).toContain('Diğer (`http://other.test`)');
    expect(seen.accounts).toContain('tarayıcıya kasa verilmedi');
    expect(seen.accounts).not.toContain(SECRET);
    // K-428: the agent chooses by the subject; both texts used to tell it to ask the user.
    expect(seen.prompt).toContain('işin konusuna uyan kayıtlı ortamı sen seç');
    expect(seen.accounts).toContain('İşin konusuna uyan ortamı sen seç');
    expect(seen.accounts).not.toContain('kullanıcıya sor');

    const engine = app.studio.execution.tools;
    // Both named: both vaults (the request may target more than one environment).
    const both = engine.skillEnvironmentVault!({
      conversationId: null,
      text: 'shop.test ve other.test',
    })!;
    expect(both.names).toEqual(['other_token', 'synth_token']);
    expect(new Map(await both.values)).toEqual(
      new Map([
        ['synth_token', SECRET],
        ['other_token', OTHER],
      ]),
    );
    // A host inside another host is not a match.
    expect(
      engine.skillEnvironmentVault!({ conversationId: null, text: 'pre-shop.test.example' }),
    ).toBeNull();
    // By the environment's distinctive name word ("Diğer" → `diğer`), any case.
    expect(
      engine.skillEnvironmentVault!({
        conversationId: null,
        text: "DİĞER'de formu dene",
      })!.environments.map((e) => e.name),
    ).toEqual(['Diğer']);
  });
});

describe('K-428: one registered environment is not a choice', () => {
  it('its vault is used when the text names no address, never for an address nobody registered', async () => {
    const { app } = await agentChat({ config: { guards: 'off' } });
    const execution = app.studio.execution;
    const only = await execution.environments.create({
      name: 'Mağaza',
      baseUrl: 'http://shop.test',
      extraOrigins: [],
      kind: 'test',
      allowWrites: true,
    });
    await execution.environments.create({
      name: 'Canlı mağaza',
      baseUrl: 'https://magaza.example',
      extraOrigins: [],
      kind: 'production',
      allowWrites: false,
    });
    const named = (text: string) =>
      execution.tools.skillEnvironmentVault!({ conversationId: null, text })?.environmentIds ??
      null;
    expect(named('Formu test et')).toEqual([only.id]);
    expect(named('https://baska.example adresindeki formu test et')).toBeNull();
    // A second one, and the text decides again (the agent chooses when it does not).
    await execution.environments.create({
      name: 'Panel',
      baseUrl: 'http://panel.test',
      extraOrigins: [],
      kind: 'test',
      allowWrites: true,
    });
    expect(named('Formu test et')).toBeNull();
  });
});

describe('#514: the fast path chooses the vault by the work, not by the skill', () => {
  it('helpers: the production form of a test host; the distinctive words of a name', () => {
    expect(productionForms('test.example.test')).toEqual(['example.test', 'www.example.test']);
    expect(productionForms('test-crm.example.test')).toEqual(['crm.example.test']);
    expect(productionForms('crm-qa.example.test')).toEqual(['crm.example.test']);
    expect(productionForms('test-crm-api.example.test')).toEqual(['crm-api.example.test']);
    expect(productionForms('crm.example.test')).toEqual([]);
    expect(productionForms('example.test')).toEqual([]);
    expect(nameWords('CRM test ortamı')).toEqual(['crm']);
    expect(nameWords('Yeni web sitesi')).toEqual([]);
    expect(nameWords('Panel test web')).toEqual(['panel']);
    expect(nameWords('Mağaza')).toEqual(['mağaza']);
  });

  const executor = agentMd('ui-test-expert', {
    title: 'UI Test Expert',
    tools: ['run.start', 'run.case', 'run.finish', 'user.ask'],
    skills: ['iki-urun'],
    capabilities: ['ui_testing'],
    tasks: ['ui_test'],
  });
  // A skill written for two products: it names both test hosts (S16's skill did).
  const twoHosts = skillMd('iki-urun', {
    body: 'Ürün A: `https://crm-test.example.test`. Ürün B: `https://test.example.test`.',
  });
  const OTHER = 'Synth-Other-4410';

  async function setup() {
    const libraryDir = writeLibrary(
      { 'ui-test-expert': executor },
      {
        ...FIXTURE_SKILLS,
        'iki-urun': twoHosts,
      },
    );
    const launched: Array<{ secretsFile?: string | undefined }> = [];
    const built = await agentChat({
      libraryDir,
      config: { guards: 'off' },
      skillModePlaywright: (input) => {
        launched.push({ secretsFile: input.secretsFile });
        return input.secretsFile !== undefined
          ? serverCommand(input.secretsFile)
          : { command: 'true', args: [] };
      },
      execution: {
        browser: new FakeBrowser(),
        http: new FakeHttp(),
        probe: () => Promise.resolve(true),
      },
    });
    const execution = built.app.studio.execution;
    const ids: Record<string, string> = {};
    for (const [name, baseUrl, secret, value] of [
      ['CRM test', 'https://crm-test.example.test', 'crm_admin', SECRET],
      ['Vitrin test', 'https://test.example.test', 'web_member', OTHER],
    ] as const) {
      const environment = await execution.environments.create({
        name,
        baseUrl,
        extraOrigins: [],
        kind: 'test',
        allowWrites: false,
      });
      ids[name] = environment.id;
      for (const [entry, v] of [
        [secret, value],
        [`${secret}_user`, `${secret}.synth`],
      ] as const) {
        const put = await built.app.inject({
          method: 'PUT',
          url: `/api/environments/${environment.id}/secrets/${entry}`,
          payload: { value: v },
        });
        expect(put.statusCode).toBe(204);
      }
    }
    return { ...built, launched, ids };
  }

  function script(
    provider: Awaited<ReturnType<typeof setup>>['provider'],
    launched: Awaited<ReturnType<typeof setup>>['launched'],
    seen: { reads: string[]; prompt?: string },
  ) {
    provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      seen.prompt = input.profile!.systemPrompt;
      seen.reads.push(
        await readAsServer(launched.at(-2)!.secretsFile!, input.profile!.skillMode!.processEnv),
      );
      yield { type: 'text', text: 'tamam' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    };
  }

  it('a skill that names two hosts gives neither vault; the request and the issue decide', async () => {
    const { app, provider, launched } = await setup();
    const seen: { reads: string[]; prompt?: string } = { reads: [] };
    script(provider, launched, seen);
    // The skill names both hosts, the request names none: no vault (S16 gave both).
    await createDone(app, 'Formu test et', { agentId: 'ui-test-expert' });
    expect(seen.reads.at(-1)).toBe('');
    expect(seen.prompt).not.toContain('crm_admin');
    expect(seen.prompt).not.toContain('web_member');

    // The request names the live address of one product: its test environment's vault.
    await createDone(app, 'https://www.example.test/ilan sayfasını test et', {
      agentId: 'ui-test-expert',
    });
    expect(seen.reads.at(-1)).toBe(`web_member='${OTHER}'\nweb_member_user='web_member.synth'\n`);
    // Accounts: user name told, password only by name (K-331).
    expect(seen.prompt).toContain('web_member: kullanıcı adı `web_member.synth`');
    expect(seen.prompt).toContain('tarayıcıda `web_member`');
    expect(seen.prompt).not.toContain(OTHER);
    expect(seen.prompt).not.toContain('crm_admin');

    // The request names a Jira issue: the issue's text (production host) decides.
    const issues: string[] = [];
    app.studio.agents.runtime.useJira({
      readIssue: async (request: { ref: string }) => {
        issues.push(request.ref);
        return {
          issueKey: request.ref,
          connectionId: 'c1',
          issue: {
            summary: 'Panelde filtre',
            description: 'Adres: https://crm.example.test/panel (canlı).',
            components: [],
            labels: [],
          },
        };
      },
    } as never);
    await createDone(app, 'ABC-12 işini test et', { agentId: 'ui-test-expert' });
    expect(issues).toEqual(['ABC-12']);
    expect(seen.reads.at(-1)).toBe(`crm_admin='${SECRET}'\ncrm_admin_user='crm_admin.synth'\n`);
    expect(seen.prompt).toContain('CRM test, `https://crm-test.example.test`');
  });

  it('#509: the agent asks, opens the run, and the browsers restart with its vault', async () => {
    const { app, provider, launched } = await setup();
    const restarts: string[] = [];
    const seen: { result?: string; read?: string; denied?: unknown } = {};
    provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      input.profile!.skillMode!.onSession!({
        restartMcpServer: async (name) => {
          restarts.push(name);
        },
      });
      // No target in the request: the agent learned the environment and opens its run there.
      const result = yield* callTool(input, 'run.start', {
        title: 'Panel',
        baseUrl: 'https://crm-test.example.test',
      });
      seen.result = result?.text;
      seen.read = await readAsServer(
        launched.at(-2)!.secretsFile!,
        input.profile!.skillMode!.processEnv,
      );
      yield* callTool(input, 'run.finish', { summary: 'bitti', verdict: 'passed' });
      yield { type: 'text', text: 'tamam' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    };
    await createDone(app, 'Paneli test et', { agentId: 'ui-test-expert' });
    expect(restarts).toEqual(['playwright', 'playwright-mobil']);
    expect(seen.result).toContain('bu koşunun kasasıyla yeniden başlatıldı');
    expect(seen.result).toContain('crm_admin: kullanıcı adı `crm_admin.synth`');
    expect(seen.result).not.toContain(SECRET);
    // The restarted server reads the run's vault (the pipe serves every start of its server).
    expect(seen.read).toContain(`crm_admin='${SECRET}'`);
  });

  it('K-418: the run keeps the accounts its first turn started with; the turn after the answer has them', async () => {
    const { app, provider, launched } = await setup();
    // As seen on a shared server: the tested address is registered on its own and has no vault;
    // the account comes from the other environment the request names.
    await app.studio.execution.environments.create({
      name: 'Panel',
      baseUrl: 'https://panel-test.example.test',
      extraOrigins: [],
      kind: 'test',
      allowWrites: false,
    });
    const turns: { prompt: string; read: string; resolved?: unknown }[] = [];
    provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      const turn: (typeof turns)[number] = {
        prompt: input.profile!.systemPrompt,
        read: await readAsServer(
          launched.at(-2)!.secretsFile!,
          input.profile!.skillMode!.processEnv,
        ),
      };
      turns.push(turn);
      if (turns.length === 1) {
        yield* callTool(input, 'run.start', {
          title: 'Panel',
          baseUrl: 'https://panel-test.example.test',
        });
        turn.resolved = input.profile!.skillMode!.resolveSecrets!('{{secret:crm_admin}}');
        yield* callTool(input, 'user.ask', {
          questions: [{ text: 'Doğrulama kodu', kind: 'secret', secretName: 'SSO_KODU' }],
        });
      } else turn.resolved = input.profile!.skillMode!.resolveSecrets!('{{secret:crm_admin}}');
      yield { type: 'text', text: 'tamam' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    };
    const { conversation } = await createDone(
      app,
      'https://panel-test.example.test ekranını https://crm-test.example.test hesabıyla test et',
      { agentId: 'ui-test-expert' },
    );
    expect(turns[0]!.read).toContain(`crm_admin='${SECRET}'`);
    expect(turns[0]!.resolved).toEqual({ text: SECRET });
    expect(turns[0]!.prompt).not.toContain('tarayıcı bu turda yeniden başladı');

    const list = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversation.id}/workspace`,
    });
    const question = ConversationWorkspace.parse(list.json()).questions[0]!;
    const res = await post(app, `/api/questions/${question.id}/answer`, {
      answers: [{ id: question.questions[0]!.id, value: 'Synth-Code-1' }],
      clientRequestId: rid(),
    });
    expect(res.statusCode, res.body).toBe(200);
    await idle(app, conversation.id);
    expect(turns).toHaveLength(2);
    // The answer names no environment and the run's own has no vault: the account is still there.
    expect(turns[1]!.read).toContain(`crm_admin='${SECRET}'`);
    expect(turns[1]!.resolved).toEqual({ text: SECRET });
    expect(turns[1]!.prompt).toContain('crm_admin: kullanıcı adı `crm_admin.synth`');
    expect(turns[1]!.prompt).toContain('tarayıcı bu turda yeniden başladı');
    expect(turns[1]!.prompt).not.toContain(SECRET);
  });

  it('K-418: a run opened in another environment adds its vault; the browsers keep the first accounts', async () => {
    const { app, provider, launched } = await setup();
    const restarts: string[] = [];
    let read = '';
    provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      input.profile!.skillMode!.onSession!({
        restartMcpServer: async (name) => {
          restarts.push(name);
        },
      });
      yield* callTool(input, 'run.start', {
        title: 'Vitrin',
        baseUrl: 'https://test.example.test',
      });
      read = await readAsServer(
        launched.at(-2)!.secretsFile!,
        input.profile!.skillMode!.processEnv,
      );
      yield* callTool(input, 'run.finish', { summary: 'bitti', verdict: 'passed' });
      yield { type: 'text', text: 'tamam' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    };
    await createDone(app, 'https://crm-test.example.test panelini test et', {
      agentId: 'ui-test-expert',
    });
    expect(restarts).toEqual(['playwright', 'playwright-mobil']);
    expect(read).toContain(`crm_admin='${SECRET}'`);
    expect(read).toContain(`web_member='${OTHER}'`);
  });
});

describe('#509: a vault pipe serves every start of its server and nobody else', () => {
  it('serves the server again after a restart, refuses cat, follows update', async () => {
    const dir = tempDir();
    let refused = 0;
    const pipe = secretsPipe(
      dir,
      { names: [], values: Promise.resolve([['crm_admin', SECRET]] as Array<[string, string]>) },
      1,
      '.playwright-secrets',
      {
        check: serverCheck(path.join(dir, '.playwright-secrets')),
        onRefused: () => (refused += 1),
      },
    )!;
    const expected = `crm_admin='${SECRET}'\n`;
    expect(await readAsServer(pipe.path)).toBe(expected);
    // Another process (the agent's Bash) gets nothing; the pipe stays for the server.
    expect(await cat(pipe.path)).toBe('');
    expect(refused).toBe(1);
    // The server restarts: it reads the vault again (#509).
    expect(await readAsServer(pipe.path)).toBe(expected);
    expect(pipe.update([['web_member', OTHER_VALUE]])).toEqual(['web_member']);
    expect(await readAsServer(pipe.path)).toBe(`web_member='${OTHER_VALUE}'\n`);
    expect(pipe.stats()).toEqual({ served: 3, refused: 1 });
    pipe.close();
    expect(existsSync(pipe.path)).toBe(false);
  });

  it('K-464: without a way to tell readers apart nothing is handed over (it used to fall back to one hand-over)', async () => {
    const dir = tempDir();
    const causes: string[] = [];
    const pipe = secretsPipe(dir, [['a', SECRET]], 1, '.playwright-secrets', {
      check: async () => 'unknown',
      onUnidentified: (cause) => causes.push(cause),
      lookAgain: [5],
    })!;
    expect(await cat(pipe.path)).toBe('');
    expect(causes).toEqual(['unknown']);
    expect(pipe.stats()).toEqual({ served: 0, refused: 0 });
    expect(existsSync(pipe.path)).toBe(true);
    pipe.close();
  });
});

describe('K-461: a reader that is not seen yet keeps its pipe; a cut listing is no answer', () => {
  const expected = `crm_admin='${SECRET}'\n`;
  /** A reader the test can kill (the checks of these tests are scripted; K-464 refuses this shape). */
  const serverReader = (file: string) =>
    execFile(process.execPath, [
      '-e',
      'require("fs").readFileSync(process.argv[1])',
      file,
      '--secrets',
      file,
    ]);

  it('hands the vault to the server when the first two looks do not see it', async () => {
    let looks = 0;
    const pipe = secretsPipe(tempDir(), [['crm_admin', SECRET]], 1, '.playwright-secrets', {
      check: async () => ((looks += 1) <= 2 ? 'gone' : 'ok'),
      lookAgain: [5, 5, 5],
    })!;
    expect(await readAsServer(pipe.path)).toBe(expected);
    expect(looks).toBe(3);
    expect(pipe.stats()).toEqual({ served: 1, refused: 0 });
    pipe.close();
  });

  it('does not read the half output of a killed lsof (or ps) as an answer', async () => {
    const file = path.join(tempDir(), '.playwright-secrets');
    const command = serverCommand(file);
    const line = [command.command, ...command.args].join(' ');
    const seen = `p4242\nn${file}\n`;
    let listings = 0;
    // K-464: the same rule on the new look (`lsofSource`): the listing, the program, the command
    // line, the environment and the parents each come from a command that may be cut short.
    const check = (lsof: { out: string; cut: boolean } | null, cutPs: string | null = null) =>
      serverPipeReaders({
        server: () => command,
        mark: MARK,
        source: lsofSource(async (name, args) => {
          if (name === 'lsof' && args.includes('-d'))
            return { out: `p4242\nftxt\nn${command.command}\n`, cut: false };
          if (name === 'lsof') {
            listings += 1;
            return lsof;
          }
          const kind = args.includes('-ax') ? 'table' : args.includes('-E') ? 'env' : 'line';
          return {
            out:
              kind === 'table'
                ? `4242 ${process.pid}\n`
                : kind === 'env'
                  ? `${line} PATH=/usr/bin ${RUN_MARK_ENV}=${MARK}\n`
                  : `${process.pid} ${line}\n`,
            cut: cutPs === kind,
          };
        }),
      });
    expect(await check({ out: seen, cut: false })(file)).toBe('ok');
    // The listing stopped after the server: a second reader further down was never printed.
    expect(await check({ out: seen, cut: true })(file)).toBe('gone');
    for (const kind of ['line', 'env', 'table'])
      expect(await check({ out: seen, cut: false }, kind)(file), kind).toBe('gone');
    // One look per call: the caller decides how long to go on (no 3 × 10 s in here).
    listings = 0;
    expect(await check({ out: '', cut: true })(file)).toBe('gone');
    expect(listings).toBe(1);
    // Only a system without the command cannot tell.
    expect(await check(null)(file)).toBe('unknown');
  });

  it('looks again after a cut listing and then serves the real server, still not cat', async () => {
    let cuts = 2;
    let refused = 0;
    const dir = tempDir();
    const real = serverCheck(path.join(dir, '.playwright-secrets'));
    const cutFirst = serverPipeReaders({
      server: () => null,
      mark: MARK,
      source: lsofSource(async () => ({ out: '', cut: true })),
    });
    const pipe = secretsPipe(dir, [['crm_admin', SECRET]], 1, '.playwright-secrets', {
      check: (file) => ((cuts -= 1) >= 0 ? cutFirst(file) : real(file)),
      onRefused: () => (refused += 1),
      lookAgain: [5, 5, 5],
    })!;
    expect(await readAsServer(pipe.path)).toBe(expected);
    cuts = 2;
    expect(await cat(pipe.path)).toBe('');
    expect(refused).toBe(1);
    expect(pipe.stats()).toEqual({ served: 1, refused: 1 });
    pipe.close();
  });

  it('gives up after its last look: the reader gets end of file, nothing is handed over', async () => {
    let looks = 0;
    let unseen = 0;
    const pipe = secretsPipe(tempDir(), [['crm_admin', SECRET]], 1, '.playwright-secrets', {
      check: async () => ((looks += 1), 'gone'),
      onUnidentified: () => (unseen += 1),
      lookAgain: [5, 5, 5],
    })!;
    expect(await readAsServer(pipe.path)).toBe('');
    expect(looks).toBe(4);
    expect(unseen).toBe(1);
    expect(pipe.stats()).toEqual({ served: 0, refused: 0 });
    pipe.close();
  });

  it('close() during the wait lets the reader go at once', async () => {
    let looks = 0;
    const pipe = secretsPipe(tempDir(), [['crm_admin', SECRET]], 1, '.playwright-secrets', {
      check: async () => ((looks += 1), 'gone'),
      lookAgain: [60_000],
    })!;
    const reading = readAsServer(pipe.path);
    await waitFor(() => looks === 1);
    const at = Date.now();
    pipe.close();
    expect(await reading).toBe('');
    expect(Date.now() - at).toBeLessThan(5_000);
    expect(looks).toBe(1);
    expect(existsSync(pipe.path)).toBe(false);
  });

  it('stops looking when the reader left during the wait, and serves the next one', async () => {
    let looks = 0;
    let answer: 'gone' | 'ok' = 'gone';
    const pipe = secretsPipe(tempDir(), [['crm_admin', SECRET]], 1, '.playwright-secrets', {
      check: async () => ((looks += 1), answer),
      lookAgain: Array.from({ length: 400 }, () => 20),
    })!;
    const reader = serverReader(pipe.path);
    await waitFor(() => looks >= 2);
    const left = new Promise((resolve) => reader.once('exit', resolve));
    reader.kill('SIGKILL');
    await left;
    // The wait ends (nobody holds the read end); the pipe is there for the next start.
    answer = 'ok';
    const before = looks;
    expect(await readAsServer(pipe.path)).toBe(expected);
    expect(looks).toBeLessThanOrEqual(before + 2);
    pipe.close();
  });
});
