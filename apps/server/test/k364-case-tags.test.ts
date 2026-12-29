/**
 * K-364: a test can carry tags (first use: `security`). The agent gives them when it opens the
 * test (`run.case` `begin`) or in the skill's result file (`etiketler` / `tags`); they are stored
 * with the case and reach the run record, the summary and the report. Additive: a case without
 * tags reads as before.
 */
import { describe, expect, it } from 'vitest';
import { TestCase } from '@studio/contracts';
import { parseSkillResult } from '../src/agents/skill-workspace.ts';
import { normalizeTags } from '../src/execution/tags.ts';
import type { RuntimeEvent, TurnInput } from '../src/providers/types.ts';
import { agentChat, agentMd, FIXTURE_SKILLS, writeLibrary } from './agent-helpers.ts';
import { BASE_URL, CASE, FakeBrowser, FakeHttp } from './execution-fakes.ts';
import { callTool, ScriptedProvider } from './fake-provider.ts';

describe('K-364: tag normalisation (pure)', () => {
  it('lower case, folded, de-duplicated, at most five; what is not a tag is dropped', () => {
    expect(normalizeTags(['Security', ' security ', 'Yetki Denetimi', 'OWASP_A01'])).toEqual([
      'security',
      'yetki-denetimi',
      'owasp_a01',
    ]);
    expect(normalizeTags(['a', 'b', 'c', 'd', 'e', 'f'])).toHaveLength(5);
    expect(normalizeTags(['', '   ', '!!!', 42, null, 'x'.repeat(40)])).toEqual([]);
    expect(normalizeTags('security')).toEqual(['security']);
    expect(normalizeTags(undefined)).toEqual([]);
  });

  it("the team's word for security is the same tag", () => {
    expect(normalizeTags(['Güvenlik'])).toEqual(['security']);
    expect(normalizeTags(['GÜVENLİK', 'security'])).toEqual(['security']);
  });

  it('the contract takes what the normaliser gives and nothing else', () => {
    expect(TestCase.shape.tags.safeParse(['security', 'owasp_a01']).success).toBe(true);
    expect(TestCase.shape.tags.safeParse(undefined).success).toBe(true);
    expect(TestCase.shape.tags.safeParse(['Security']).success).toBe(false);
    expect(TestCase.shape.tags.safeParse(['a', 'b', 'c', 'd', 'e', 'f']).success).toBe(false);
  });

  it('sonuc.json scenarios carry their tags (etiketler / tags)', () => {
    const parsed = parseSkillResult(
      'ABC-1/sonuc.json',
      JSON.stringify({
        verdict: 'GEÇTİ',
        scenarios: [
          {
            id: 'G1',
            title: 'Kimliksiz istek reddedilir',
            result: 'GEÇTİ',
            etiketler: ['Güvenlik'],
          },
          { id: 'G2', title: 'Yabancı kayıt okunamaz', result: 'GEÇTİ', tags: 'security' },
          { id: 'F1', title: 'Ekleme', result: 'GEÇTİ' },
        ],
      }),
    );
    expect(parsed!.cases.map((c) => c.tags ?? null)).toEqual([['security'], ['security'], null]);
  });
});

const executor = agentMd('api-test-expert', {
  title: 'API Test Expert',
  tools: ['run.start', 'run.case', 'run.finish', 'browser.open'],
  capabilities: ['api_testing'],
  tasks: ['api_test'],
});

async function rig(guards: 'off' | 'on') {
  const provider = new ScriptedProvider();
  const built = await agentChat({
    provider,
    libraryDir: writeLibrary({ 'api-test-expert': executor }, FIXTURE_SKILLS),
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
  return { ...built, provider };
}

describe('K-364: run.case stores the tags; the run, the summary and the report show them', () => {
  it.each(['off', 'on'] as const)('guards %s', async (guards) => {
    const { app, provider } = await rig(guards);
    const texts: string[] = [];
    provider.script = async function* (input: TurnInput): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield* callTool(input, 'run.start', { title: 'Güvenlik: ilan ucu', baseUrl: BASE_URL });
      const tagged = yield* callTool(input, 'run.case', {
        action: 'begin',
        ...CASE,
        requirement: undefined,
        title: 'Güvenlik: kimliksiz istek reddedilir',
        technique: 'negative',
        tags: ['Güvenlik', 'security', 'OWASP_A01'],
      });
      texts.push(tagged?.text ?? '');
      yield* callTool(input, 'run.case', {
        action: 'end',
        outcome: 'inconclusive',
        reason: 'ölçülmedi',
      });
      const plain = yield* callTool(input, 'run.case', {
        action: 'begin',
        ...CASE,
        requirement: undefined,
        title: 'Ekleme',
      });
      texts.push(plain?.text ?? '');
      yield* callTool(input, 'run.case', {
        action: 'end',
        outcome: 'inconclusive',
        reason: 'ölçülmedi',
      });
      yield* callTool(input, 'run.finish', { summary: 'Bitti.' });
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const agentRun = await app.studio.agents.runtime.run({
      agentId: 'api-test-expert',
      input: 'İlan ucunun güvenlik denetimlerini yürüt',
      depth: 0,
      rootRunId: 'root-k364-' + guards,
    });
    expect(agentRun.status).toBe('completed');
    // The agent is told what was recorded.
    expect(texts[0]).toContain('Etiket: security, owasp_a01');
    expect(texts[1]).not.toContain('Etiket:');

    const list = await app.inject({ method: 'GET', url: '/api/test-runs' });
    const runId = (list.json() as { items: Array<{ id: string }> }).items[0]!.id;
    const detail = (await app.inject({ method: 'GET', url: '/api/test-runs/' + runId })).json() as {
      cases: TestCase[];
    };
    expect(detail.cases.map((c) => c.tags ?? null)).toEqual([['security', 'owasp_a01'], null]);

    const summary = (
      await app.inject({ method: 'GET', url: '/api/test-runs/' + runId + '/summary' })
    ).json() as { cases: Array<{ tags?: string[] }> };
    expect(summary.cases.map((c) => c.tags ?? null)).toEqual([['security', 'owasp_a01'], null]);

    const report = (
      await app.inject({ method: 'GET', url: '/api/test-runs/' + runId + '/report' })
    ).json() as { cases: Array<{ tags?: string[] }> };
    expect(report.cases.map((c) => c.tags ?? null)).toEqual([['security', 'owasp_a01'], null]);

    const html = (
      await app.inject({ method: 'GET', url: '/api/test-runs/' + runId + '/report.html' })
    ).body;
    expect(html).toContain('data-tags="security owasp_a01"');
    expect(html).toContain('Güvenlik</span>');
    expect(html.match(/data-tags=/g)).toHaveLength(1);
  });
});
