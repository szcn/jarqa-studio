/**
 * K-330b (owner requirement 21.12): in skill mode Studio runs a skill exactly like Claude does.
 * A message that names a skill goes to the executor verbatim (no orchestrator turn, no
 * questions); the executor's prompt is a few lines (no AGENT.md rules); its Studio tools are only
 * recording, knowledge and questions (no `browser.*`, no `test.verify`); no Studio step changes a
 * case's reason; the skill's `sonuc.json` gives the cases and the verdict. Synthetic values only.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TestRun } from '@studio/contracts';
import { buildJiraTools } from '../src/jira/tools.ts';
import type { JiraToolPort } from '../src/jira/tools.ts';
import type { ToolRunContext } from '../src/agents/ports.ts';
import { isQaResultComment, withoutQaResults } from '../src/jira/qa-results.ts';
import { namedSkill } from '../src/agents/skill-pass-through.ts';
import { parseSkillResult, skillVerdict } from '../src/agents/skill-workspace.ts';
import { SKILL_MODE_STUDIO_TOOLS, skillModeTools } from '../src/agents/runtime.ts';
import type { RuntimeEvent, TurnInput } from '../src/providers/types.ts';
import { agentChat, agentMd, FIXTURE_SKILLS, writeLibrary } from './agent-helpers.ts';
import { createDone, detail, sendDone } from './chat-helpers.ts';
import { BASE_URL, CASE, FakeBrowser, FakeHttp, rig, VISIBLE, button } from './execution-fakes.ts';
import { skillMd } from './skill-fixtures.ts';
import { waitFor } from './helpers.ts';

const SKILL = 'qa-test-akisi';
const MESSAGE = `KLM-7222 işini ${SKILL} skill'iyle test et`;

const ORCHESTRATOR = agentMd('qa-orchestrator', {
  title: 'QA Orchestrator',
  tools: ['agent.run', 'run.start', 'run.finish', 'user.ask', 'jira.issue.get', 'knowledge.recall'],
  capabilities: ['orchestration'],
  tasks: ['general'],
  body: '# qa-orchestrator\n\nORKESTRATÖR-YÖNERGESİ',
});
const EXECUTOR = agentMd('ui-test-expert', {
  title: 'UI Test Expert',
  tools: [
    'skill.read',
    'user.ask',
    'run.start',
    'run.case',
    'run.finish',
    'browser.open',
    'browser.assert',
    'test.verify',
    'test.judgement',
    'test.compare',
    'knowledge.recall',
  ],
  skills: ['form-validation'],
  capabilities: ['ui_testing'],
  tasks: ['ui_test'],
  body: '# ui-test-expert\n\nUZUN-AGENT-MD-KURALLARI: her testi run.case ile kaydet, test.verify çalıştır.',
});

const done = (): RuntimeEvent => ({
  type: 'done',
  stopReason: 'end_turn',
  usage: { inputTokens: 1, outputTokens: 1 },
});

async function setup(guards: 'off' | 'on') {
  const libraryDir = writeLibrary(
    { 'qa-orchestrator': ORCHESTRATOR, 'ui-test-expert': EXECUTOR },
    {
      ...FIXTURE_SKILLS,
      [SKILL]: skillMd(SKILL, { body: 'SKILL-GÖVDESİ: bin/jira-oku <KEY> ile oku.' }),
    },
  );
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
  await built.app.studio.execution.environments.create({
    name: 'Mağaza',
    baseUrl: BASE_URL,
    extraOrigins: [],
    kind: 'test',
    allowWrites: false,
  });
  return built;
}

describe('K-330b: naming a skill', () => {
  const names = [SKILL, 'form-validation', 'qa-test'];
  it('a run request with the skill name is found; edits and unnamed requests are not', () => {
    expect(namedSkill(MESSAGE, names)).toBe(SKILL);
    expect(namedSkill(`\`${SKILL}\` skill'ini kullanarak ACR-1'i test et`, names)).toBe(SKILL);
    expect(namedSkill(`skill: ${SKILL} ile çalıştır`, names)).toBe(SKILL);
    expect(namedSkill('Qa-Test-Akisi skill ile koş', names)).toBe(SKILL);
    expect(namedSkill(`${SKILL} skill'ini güncelle`, names)).toBeNull();
    expect(namedSkill('KLM-7222 işini test et', names)).toBeNull();
    expect(namedSkill(`${SKILL}-v2 skill'iyle test et`, names)).toBeNull();
  });
});

describe('K-330b: the server fast path', () => {
  it('guards off: the message reaches the executor verbatim, with the skill, no question, no orchestrator turn', async () => {
    const { app, provider } = await setup('off');
    const inputs: TurnInput[] = [];
    let skillText = '';
    provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      inputs.push(input);
      yield { type: 'session', sessionId: 'sess-skill', mode: 'new' };
      const cwd = input.profile?.skillMode?.cwd;
      if (cwd !== undefined)
        skillText = readFileSync(path.join(cwd, '.claude', 'skills', SKILL, 'SKILL.md'), 'utf8');
      yield { type: 'text', text: 'Karar: KOŞULLU · out/KLM-7222/rapor.md' };
      yield done();
    };
    const accepted = await createDone(app, MESSAGE, { agentId: 'qa-orchestrator' });

    expect(inputs).toHaveLength(1);
    const [input] = inputs;
    expect(input!.prompt).toBe(MESSAGE);
    expect(input!.history).toEqual([]);
    expect(input!.session).toEqual({ id: null, resumeAt: null });
    expect(input!.profile!.skillMode).toBeDefined();
    expect(input!.profile!.systemPrompt).not.toContain('ORKESTRATÖR-YÖNERGESİ');
    expect(skillText).toContain('SKILL-GÖVDESİ');

    const conversation = await detail(app, accepted.conversation.id);
    const answer = conversation.messages.find((m) => m.role === 'assistant')!;
    expect(answer.agentId).toBe('ui-test-expert');
    // The conversation stays the orchestrator's; the skill run's session is not kept.
    expect(conversation.conversation.agentId).toBe('qa-orchestrator');
    expect(
      app.studio.stores.conversations.getConversation(accepted.conversation.id)
        ?.providerSessionId ?? null,
    ).toBeNull();
    const run = app.studio.agents.runs.get(answer.agentRunId!)!;
    expect(run.input).toBe(MESSAGE);
    expect(run.skills.map((s) => s.name)).toEqual([SKILL]);
    // No question was asked.
    const ws = await app.inject({
      method: 'GET',
      url: `/api/conversations/${accepted.conversation.id}/workspace`,
    });
    expect((ws.json() as { questions?: unknown[] }).questions ?? []).toEqual([]);

    // A message without a skill name goes to the orchestrator, with the history.
    await sendDone(app, accepted.conversation.id, 'teşekkürler, özetler misin?');
    expect(inputs).toHaveLength(2);
    expect(inputs[1]!.profile!.systemPrompt).toContain('ORKESTRATÖR-YÖNERGESİ');
    expect(inputs[1]!.profile!.skillMode).toBeUndefined();
    expect(inputs[1]!.history.length).toBeGreaterThan(0);
  });

  it('guards on: the same message goes to the orchestrator as before', async () => {
    const { app, provider } = await setup('on');
    const inputs: TurnInput[] = [];
    provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      inputs.push(input);
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield { type: 'text', text: 'tamam' };
      yield done();
    };
    await createDone(app, MESSAGE, { agentId: 'qa-orchestrator' });
    expect(inputs[0]!.profile!.systemPrompt).toContain('ORKESTRATÖR-YÖNERGESİ');
    expect(inputs[0]!.profile!.skillMode).toBeUndefined();
  });
});

describe('K-330b: the executor in skill mode', () => {
  async function executorInput(guards: 'off' | 'on'): Promise<TurnInput> {
    const { app, provider } = await setup(guards);
    let seen: TurnInput | undefined;
    provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      seen = input;
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield { type: 'text', text: 'tamam' };
      yield done();
    };
    await createDone(app, 'Mağazayı test et', { agentId: 'ui-test-expert' });
    return seen!;
  }

  it('guards off: a thin prompt, without the AGENT.md rules', async () => {
    const prompt = (await executorInput('off')).profile!.systemPrompt;
    expect(prompt).toMatch(/^# JARQA Studio · skill kipi/);
    expect(prompt).not.toContain('UZUN-AGENT-MD-KURALLARI');
    expect(prompt).not.toContain('## Yönerge');
    expect(prompt).toContain('`run.finish`');
    expect(prompt).toContain('`out/`');
    expect(prompt).toContain('{{secret:AD}}');
    expect(prompt).toContain(BASE_URL);
    expect(prompt.split('\n').length).toBeLessThan(16);
  });

  it('guards on: the full prompt with the agent rules and the execution protocol', async () => {
    const prompt = (await executorInput('on')).profile!.systemPrompt;
    expect(prompt).toContain('UZUN-AGENT-MD-KURALLARI');
    expect(prompt).toContain('## Yönerge');
    expect(prompt).toContain('# Yürütme protokolü');
    expect(prompt).not.toContain('skill kipi');
  });

  it('guards off: no browser.*, no test.verify / judgement / compare; recording tools stay', async () => {
    const tools = (await executorInput('off')).profile!.tools.map((t) => t.id).sort();
    // `knowledge.recall` is offered only where company knowledge is on (not in this app).
    expect(tools.filter((id) => id !== 'knowledge.recall')).toEqual([
      'run.case',
      'run.finish',
      'run.start',
      'user.ask',
    ]);
    expect(tools.some((id) => id.startsWith('browser.') || id.startsWith('test.'))).toBe(false);
    expect(skillModeTools(['run.case'])).toEqual([
      'run.start',
      'run.case',
      'run.finish',
      'account.acquire',
    ]);
    expect(SKILL_MODE_STUDIO_TOOLS).not.toContain('test.verify');
  });

  it('guards on: the definition decides the tools as before', async () => {
    const tools = (await executorInput('on')).profile!.tools.map((t) => t.id);
    expect(tools).toEqual(expect.arrayContaining(['browser.open', 'test.verify']));
  });

  it('bin/jira-oku: reads through Studio with the run token, QA result comments left out', async () => {
    const { app, provider } = await setup('off');
    const fake = {
      readIssue: () =>
        Promise.resolve({
          issueKey: 'KLM-7222',
          connectionId: 'c1',
          issue: {
            summary: 'Sentetik iş',
            status: 'UAT',
            issueType: 'Task',
            priority: 'Medium',
            components: [],
            labels: [],
            created: null,
            updated: '2026-12-01T00:00:00Z',
            description: 'Açıklama metni',
          },
          criteria: [{ id: 'AC-aaaa1111', kind: 'explicit', text: 'Süzgeç  sonucu\ndaraltır' }],
        }),
      // K-428: what the lead agent derived in this conversation before it handed the work over.
      derivedCriteria: (_conversation: string, read: { issueKey: string }) =>
        read.issueKey === 'KLM-7222'
          ? [{ id: 'AC-bbbb2222', kind: 'ai_suggested', text: 'Boş sonuçta ileti görünür' }]
          : [],
      related: () =>
        Promise.resolve({
          comments: [
            { id: '1', author: 'Kişi-1', created: 'x', body: 'Yapılanlar: filtre eklendi' },
            { id: '2', author: 'Kişi-2', created: 'y', body: 'TEST RAPORU — GEÇTİ' },
          ],
          links: [],
          subtasks: [],
          truncated: { comments: false, subtasks: false, links: false },
        }),
      contentPolicy: () => 'external_model_allowed',
    } as unknown as JiraToolPort;
    app.studio.agents.runtime.useJira(fake);
    let printed = '';
    let refused = 0;
    provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      const helper = readFileSync(
        path.join(input.profile!.skillMode!.cwd, 'bin', 'jira-oku'),
        'utf8',
      );
      expect(helper).not.toMatch(/Basic |api[_-]?token|JIRA_/i);
      const token = /const TOKEN = "([0-9a-f]+)"/.exec(helper)![1]!;
      const res = await app.inject({
        method: 'GET',
        url: '/api/skill-mode/jira/KLM-7222',
        headers: { 'x-studio-skill-token': token },
      });
      printed = res.body;
      refused = (
        await app.inject({
          method: 'GET',
          url: '/api/skill-mode/jira/KLM-7222',
          headers: { 'x-studio-skill-token': 'f'.repeat(48) },
        })
      ).statusCode;
      yield { type: 'text', text: 'tamam' };
      yield done();
    };
    await createDone(app, 'Mağazayı test et', { agentId: 'ui-test-expert' });
    expect(printed).toContain('# KLM-7222 · Sentetik iş');
    expect(printed).toContain('Yapılanlar: filtre eklendi');
    // K-428: with their ids, the derived ones apart: without the ids no test can name a criterion.
    expect(printed).toContain('Kayıttaki kabul kriterleri:\n- AC-aaaa1111: Süzgeç sonucu daraltır');
    expect(printed).toContain(
      'Ajan çıkarımı (kayıtta yazmıyor):\n- AC-bbbb2222: Boş sonuçta ileti görünür',
    );
    expect(printed).not.toContain('TEST RAPORU');
    expect(printed).toContain('İnsan QA sonuç yorumu çıkarıldı: 1');
    expect(refused).toBe(403);
    expect(isQaResultComment('re - test sonucu: kaldı')).toBe(true);
    expect(withoutQaResults([{ body: 'QA Sonucu' }, { body: 'ok' }]).hidden).toBe(1);
  });
});

describe('K-330b: the skill result and the reasons', () => {
  const SONUC = JSON.stringify({
    key: 'KLM-1',
    verdict: 'KOŞULLU',
    scenarios: [
      { id: 'F1', title: 'Filtre', result: 'geçti', note: 'API 200, 12 satır' },
      { id: 'F2', title: 'Boş liste', result: 'kaldı', note: 'boş mesaj yok' },
      { id: 'U1', title: 'Hizalama', result: 'bilgi', note: '2 px' },
      { id: 'F3', title: 'DB', result: 'koşulamadı', note: 'DB gerekir' },
    ],
  });

  it('parses the team format and the verdict words', () => {
    const result = parseSkillResult('KLM-1/sonuc.json', SONUC)!;
    expect(result.verdict).toEqual({ value: 'partial', label: 'KOŞULLU' });
    expect(result.cases.map((c) => [c.title, c.outcome])).toEqual([
      ['F1 · Filtre', 'passed'],
      ['F2 · Boş liste', 'failed'],
      ['U1 · Hizalama', 'skipped'],
      ['F3 · DB', 'blocked'],
    ]);
    expect(skillVerdict('GEÇTİ')?.value).toBe('passed');
    expect(skillVerdict('KALDI')?.value).toBe('failed');
    expect(skillVerdict('KOŞULAMADI')?.value).toBe('blocked');
    expect(parseSkillResult('x', 'not json')).toBeNull();
  });

  it('no run.case: the scenarios become the cases; the skill verdict wins over run.finish, label kept', async () => {
    const r = await rig({ config: { guards: 'off' } });
    const runId = await r.startRun();
    await r.tools.finish(
      runId,
      { summary: 'Bitti.', verdict: 'failed', notes: 'ajan notu' },
      r.caller(),
    );
    r.tools.importSkillResult!(
      runId,
      parseSkillResult('KLM-1/sonuc.json', SONUC)!,
      'ui-test-expert',
    );
    const { run, cases } = r.execution.runs.detail(runId);
    expect(TestRun.parse(run)).toMatchObject({
      result: 'inconclusive',
      verdictSource: 'agent',
      agentVerdict: { verdict: 'partial' },
    });
    expect(run.agentVerdict!.notes).toContain('Skill kararı: KOŞULLU (out/KLM-1/sonuc.json)');
    expect(run.agentVerdict!.notes).toContain('ajan notu');
    expect(cases.map((c) => [c.result, c.resultReason, c.verdictSource])).toEqual([
      ['passed', 'API 200, 12 satır', 'agent'],
      ['failed', 'boş mesaj yok', 'agent'],
      ['skipped', '2 px', 'agent'],
      ['blocked', 'DB gerekir', 'agent'],
    ]);
  });

  it('the agent recorded its cases: they and their reasons stay; only the verdict comes from the file', async () => {
    const r = await rig({ config: { guards: 'off' } });
    const runId = await r.startRun();
    await r.tools.beginCase(runId, CASE, r.caller());
    await r.tools.endCase(runId, { outcome: 'passed', reason: 'ajanın gerekçesi' }, r.caller());
    r.tools.importSkillResult!(runId, parseSkillResult('KLM-1/sonuc.json', SONUC)!, null);
    await r.tools.finish(runId, { summary: 'Bitti.' }, r.caller());
    const { run, cases } = r.execution.runs.detail(runId);
    expect(cases.map((c) => c.resultReason)).toEqual(['ajanın gerekçesi']);
    // Still open when the file came: the close used the skill's verdict.
    expect(run.agentVerdict?.verdict).toBe('partial');
  });

  it('guards off: test.verify is evidence only and never rewrites the result or reason', async () => {
    const r = await rig({ config: { guards: 'off' } });
    const caller = r.caller();
    const runId = await r.startRun(caller);
    r.browser.onAssert = (_spec, session) =>
      session === 3 ? {} : { status: 'failed', reason: 'yok' };
    await r.tools.beginCase(runId, CASE, caller);
    await r.tools.open(runId, '/login', caller);
    await r.tools.act(runId, { action: 'click', target: button('Giriş') }, caller);
    await r.tools.assertUi(runId, { description: 'Çıkış görünür', spec: VISIBLE }, caller);
    const ended = await r.tools.endCase(
      runId,
      { outcome: 'failed', reason: 'Çıkış düğmesi yok (ajan).' },
      caller,
    );
    const before = ended.testCase.resultReason;
    const { testCase, verification } = await r.tools.verify(
      runId,
      { caseId: ended.testCase.id, attempts: 3, allowSideEffects: false },
      caller,
    );
    expect(verification.reproducibility).toBe('intermittent');
    expect(testCase.result).toBe('failed');
    expect(testCase.resultReason).toBe(before);
    await waitFor(() => true);
  });
});

describe('K-330b: jira.issue.related in skill mode', () => {
  const port = {
    related: () =>
      Promise.resolve({
        connectionId: 'c1',
        issueKey: 'ACR-1',
        comments: [
          { id: '1', author: 'K-1', created: null, body: 'PR açıldı, kapsam: liste' },
          { id: '2', author: 'K-2', created: null, body: 'QA test raporu: KALDI' },
        ],
        commentsTotal: 2,
        subtasks: [],
        links: [],
        truncated: { comments: false, subtasks: false, links: false },
        questions: [],
        redactions: 0,
        restrictedCommentsHidden: 0,
      }),
    contentPolicy: () => 'external_model_allowed',
  } as unknown as JiraToolPort;
  const context = (guards: 'off' | 'on') =>
    ({
      conversationId: 'c1',
      messageId: null,
      runId: 'r1',
      rootRunId: 'r1',
      agentId: 'qa-orchestrator',
      depth: 0,
      signal: new AbortController().signal,
      guards,
    }) as unknown as ToolRunContext;

  const related = (guards: 'off' | 'on') => {
    const tool = buildJiraTools(context(guards), port)['jira.issue.related']();
    return tool.run({ issueKey: 'ACR-1', kinds: ['comments'] });
  };

  it('guards off leaves the human QA result comments out; guards on as before', async () => {
    const off = await related('off');
    expect(off.text).toContain('PR açıldı');
    expect(off.text).not.toContain('QA test raporu');
    expect(off.text).toContain('İnsan QA sonuç yorumu çıkarıldı (bağımsız karar için): 1');
    const on = await related('on');
    expect(on.text).toContain('QA test raporu');
  });
});
