import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TestRun } from '@studio/contracts';
import type { RuntimeEvent } from '../src/providers/types.ts';
import type { IssueSourcesPort } from '../src/sources/types.ts';
import { agentChat, agentMd, FIXTURE_SKILLS, writeLibrary } from './agent-helpers.ts';
import { createDone } from './chat-helpers.ts';
import { BASE_URL, FakeBrowser, FakeHttp } from './execution-fakes.ts';
import { callTool } from './fake-provider.ts';
import { pdfOf } from './sources-helpers.ts';

/*
 * K-441: `bin/kaynaklar` of a skill-mode workspace: written for the run, holds the run's token and
 * no credential, and its door reads into THIS run's workspace. With the guards on there is no
 * workspace and so no command (a known limit, `docs/SOURCES.md`).
 */

const EXECUTOR = agentMd('ui-test-expert', {
  title: 'UI Test Expert',
  tools: ['run.start', 'run.case', 'run.finish', 'user.ask'],
  skills: ['form-validation'],
  capabilities: ['ui_testing'],
  tasks: ['ui_test'],
  body: '# ui-test-expert\n\nYönerge.',
});
const done = (): RuntimeEvent => ({
  type: 'done',
  stopReason: 'end_turn',
  usage: { inputTokens: 1, outputTokens: 1 },
});

const issueSources: IssueSourcesPort = {
  sourceMaterial: async (issueKey) => ({
    issueKey,
    connectionId: 'c1',
    withheld: false,
    attachments: [{ id: '7', filename: 'sözleşme.pdf', sizeBytes: 100 }],
    links: [],
    incomplete: false,
    download: async () => pdfOf('x'),
  }),
};

async function setup(guards: 'off' | 'on') {
  const libraryDir = writeLibrary({ 'ui-test-expert': EXECUTOR }, FIXTURE_SKILLS);
  const built = await agentChat({
    libraryDir,
    issueSources,
    config: { guards },
    skillModePlaywright: () => null,
    execution: {
      browser: new FakeBrowser(),
      http: new FakeHttp(),
      probe: () => Promise.resolve(true),
    },
  });
  await built.app.studio.execution.environments.create({
    name: 'Mağaza',
    baseUrl: BASE_URL,
    extraOrigins: [],
    kind: 'test',
    allowWrites: false,
  });
  return built;
}

describe('bin/kaynaklar', () => {
  it('guards off: the command of the run reads into the run’s workspace', async () => {
    const { app, provider } = await setup('off');
    let helper = '';
    let cwd = '';
    let printed = '';
    let again = '';
    let written = '';
    let mode = 0;
    const statuses: number[] = [];
    provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      cwd = input.profile!.skillMode!.cwd;
      const file = path.join(cwd, 'bin', 'kaynaklar');
      helper = readFileSync(file, 'utf8');
      mode = statSync(file).mode & 0o777;
      const token = /const TOKEN = "([0-9a-f]+)"/.exec(helper)![1]!;
      const ask = (key: string, value: string) =>
        app.inject({
          method: 'GET',
          url: `/api/skill-mode/sources/${key}`,
          headers: { 'x-studio-skill-token': value },
        });
      const res = await ask('SRC-9', token);
      statuses.push(res.statusCode);
      printed = res.body;
      expect(res.headers['content-type']).toContain('text/plain');
      again = (await ask('SRC-9', token)).body;
      // The workspace goes with the run: looked at while it is there.
      written = readFileSync(path.join(cwd, 'kaynaklar', 'SRC-9', '01-sözleşme.pdf'))
        .subarray(0, 5)
        .toString();
      statuses.push((await ask('SRC-9', 'f'.repeat(48))).statusCode);
      statuses.push((await ask('src-9', token)).statusCode);
      yield { type: 'text', text: 'tamam' };
      yield done();
    };
    await createDone(app, 'Mağazayı test et', { agentId: 'ui-test-expert' });
    expect(statuses).toEqual([200, 403, 400]);
    expect(mode & 0o100).toBe(0o100);
    expect(mode & 0o077).toBe(0);
    expect(helper).toContain('/api/skill-mode/sources');
    expect(helper).toContain("method: 'GET'");
    expect(helper).not.toMatch(/Basic |Bearer |api[_-]?token|X-Figma-Token|JIRA_|FIGMA_|ZEPLIN_/i);
    expect(printed).toContain(
      '1. sözleşme.pdf · PDF · Ek · OKUNDU · kaynaklar/SRC-9/01-sözleşme.pdf',
    );
    expect(again).toContain('Bu koşuda daha önce okundu; yeniden indirilmedi.');
    expect(written).toBe('%PDF-');
    // The token dies with the run.
    const token = /const TOKEN = "([0-9a-f]+)"/.exec(helper)![1]!;
    const late = await app.inject({
      method: 'GET',
      url: '/api/skill-mode/sources/SRC-9',
      headers: { 'x-studio-skill-token': token },
    });
    expect(late.statusCode).toBe(403);
  });

  it('guards off: what the command read is on the test run the agent opens afterwards', async () => {
    const { app, provider } = await setup('off');
    let call = 0;
    provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      call += 1;
      if (call === 1) {
        yield { type: 'session', sessionId: null, mode: 'new' };
        const helper = readFileSync(
          path.join(input.profile!.skillMode!.cwd, 'bin', 'kaynaklar'),
          'utf8',
        );
        const token = /const TOKEN = "([0-9a-f]+)"/.exec(helper)![1]!;
        await app.inject({
          method: 'GET',
          url: '/api/skill-mode/sources/SRC-9',
          headers: { 'x-studio-skill-token': token },
        });
        yield* callTool(input, 'run.start', { title: 'Kaynaklı koşu', baseUrl: BASE_URL });
        yield* callTool(input, 'run.finish', { summary: 'bitti', verdict: 'passed' });
      }
      yield { type: 'text', text: 'tamam' };
      yield done();
    };
    await createDone(app, 'Mağazayı test et', { agentId: 'ui-test-expert' });
    const runs = app.studio.execution.store.listRuns({ limit: 10 });
    expect(runs).toHaveLength(1);
    expect(TestRun.parse(runs[0]).sources).toEqual([
      {
        id: 'a-7',
        issueKey: 'SRC-9',
        kind: 'pdf',
        origin: 'attachment',
        name: 'sözleşme.pdf',
        state: 'read',
        reason: null,
        format: 'pdf',
        sizeBytes: pdfOf('x').length,
      },
    ]);
  });

  it('guards on: no workspace, no command', async () => {
    const { app, provider } = await setup('on');
    let skillMode: unknown = 'unset';
    provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      skillMode = input.profile?.skillMode;
      yield { type: 'text', text: 'tamam' };
      yield done();
    };
    await createDone(app, 'Mağazayı test et', { agentId: 'ui-test-expert' });
    expect(skillMode).toBeUndefined();
    expect(existsSync(path.join(app.studio.config.dataDir, 'workspaces'))).toBe(false);
  });
});
