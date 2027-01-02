/**
 * K-340: in skill mode a Playwright MCP measurement (`browser_evaluate`,
 * `browser_network_requests`) becomes a counted, deterministic assertion: the server judges the
 * tool output it recorded, not what the agent says. Synthetic values only.
 */
import { describe, expect, it } from 'vitest';
import { judgeMeasurement, mcpSection, measureToolOf } from '../src/execution/measured.ts';
import { unsoundPass } from '../src/reports/outcome.ts';
import type { RuntimeEvent } from '../src/providers/types.ts';
import { agentChat, agentMd, FIXTURE_SKILLS, writeLibrary } from './agent-helpers.ts';
import { createDone } from './chat-helpers.ts';
import { BASE_URL, CASE, FakeBrowser, FakeHttp, rig } from './execution-fakes.ts';
import { callTool } from './fake-provider.ts';
import type { ToolResult } from '../src/providers/types.ts';

const SECRET = 'Synth-Vault-4417';

const evaluated = (value: string) =>
  [
    '### Result',
    value,
    '### Ran Playwright code',
    '```js',
    "await page.evaluate('() => document.title')",
    '```',
    '### Page',
    '- Page URL: http://127.0.0.1:8890/',
  ].join('\n');

const NETWORK = [
  '### Result',
  '[GET] http://127.0.0.1:8890/ => [200] OK',
  '[POST] http://127.0.0.1:8890/api/login => [200] OK',
].join('\n');

const step = (tool: string, output: string, status: 'succeeded' | 'failed' = 'succeeded') => ({
  tool,
  kind: 'browser' as const,
  title: `${tool}: ölçüm`,
  status,
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  output,
});

describe('K-340: judging a measurement (pure)', () => {
  it('reads one section of a Playwright MCP result', () => {
    expect(mcpSection(evaluated('true'), 'Result')).toBe('true');
    expect(mcpSection(evaluated('true'), 'Error')).toBeNull();
    expect(measureToolOf('playwright:browser_evaluate')?.source).toBe('evaluate');
    expect(measureToolOf('playwright:browser_network_requests')?.source).toBe('network');
    expect(measureToolOf('playwright:browser_click')).toBeNull();
    expect(measureToolOf('Bash')).toBeNull();
  });

  it('equals: a single measured value decides passed or failed', () => {
    const ok = (output: string) => ({ succeeded: true, output });
    expect(judgeMeasurement('evaluate', ok(evaluated('true')), { equals: true })).toMatchObject({
      type: 'mcp.evaluate.equals',
      status: 'passed',
      actual: true,
    });
    expect(judgeMeasurement('evaluate', ok(evaluated('false')), { equals: true })).toMatchObject({
      status: 'failed',
      actual: false,
    });
    // No loose equality: the text "true" is not the boolean.
    expect(judgeMeasurement('evaluate', ok(evaluated('"true"')), { equals: true }).status).toBe(
      'failed',
    );
    expect(judgeMeasurement('evaluate', ok(evaluated('3')), { equals: 3 }).status).toBe('passed');
    expect(
      judgeMeasurement('evaluate', ok(evaluated('"Hoş geldin"')), { equals: 'Hoş geldin' }).status,
    ).toBe('passed');
    // An object is not a single value.
    expect(
      judgeMeasurement('evaluate', ok(evaluated('{\n  "ok": true\n}')), { equals: true }).status,
    ).toBe('failed');
  });

  it('a measurement that produced no value is an error, never passed or failed', () => {
    const cases = [
      judgeMeasurement(
        'evaluate',
        { succeeded: false, output: evaluated('true') },
        { equals: true },
      ),
      judgeMeasurement(
        'evaluate',
        { succeeded: true, output: '### Error\nReferenceError: x is not defined' },
        { equals: true },
      ),
      judgeMeasurement('evaluate', { succeeded: true, output: 'no sections' }, { equals: true }),
      judgeMeasurement(
        'evaluate',
        { succeeded: true, output: evaluated('not json') },
        { equals: 1 },
      ),
      judgeMeasurement('network', { succeeded: true, output: NETWORK }, { equals: true }),
      judgeMeasurement('network', { succeeded: true, output: '' }, { contains: 'x' }),
    ];
    for (const outcome of cases) {
      expect(outcome.status).toBe('error');
      expect(outcome.reason).not.toBeNull();
    }
  });

  it('contains / notContains look in the recorded output', () => {
    const measured = { succeeded: true, output: NETWORK };
    expect(
      judgeMeasurement('network', measured, { contains: '/api/login => [200]' }),
    ).toMatchObject({ type: 'mcp.network.contains', status: 'passed', actual: { found: true } });
    expect(judgeMeasurement('network', measured, { contains: '=> [500]' }).status).toBe('failed');
    expect(judgeMeasurement('network', measured, { notContains: '=> [500]' }).status).toBe(
      'passed',
    );
    expect(judgeMeasurement('network', measured, { notContains: '=> [200]' }).status).toBe(
      'failed',
    );
  });
});

describe('K-340: the engine records a measured check', () => {
  it('a passed check makes the case passed by the engine, with the measurement as evidence', async () => {
    const r = await rig({ config: { guards: 'off' } });
    const runId = await r.startRun();
    await r.tools.beginCase(runId, CASE, r.caller());
    const recorded = await r.tools.recordAgentStep!(
      runId,
      step('playwright:browser_evaluate', evaluated('true')),
      'ui-test-expert',
    );
    const { assertion, measured } = await r.tools.checkMeasured!(
      runId,
      { description: 'Giriş sonrası çıkış düğmesi görünür', expect: { equals: true } },
      r.caller(),
    );
    expect(measured.tool).toBe('evaluate');
    expect(assertion).toMatchObject({
      type: 'mcp.evaluate.equals',
      status: 'passed',
      source: 'deterministic',
      stepId: recorded!.id,
      expected: true,
      actual: true,
    });
    expect(assertion.evidenceIds.length).toBeGreaterThan(0);

    const ended = await r.tools.endCase(runId, {}, r.caller());
    expect(ended.testCase).toMatchObject({ result: 'passed', verdictSource: 'engine' });
    // The report's own re-check: a stored pass with a counted, evidenced check is sound.
    const store = r.execution.store;
    const assertions = store.listCaseAssertions(ended.testCase.id).map((row) => row.assertion);
    expect(
      unsoundPass(
        {
          testCase: ended.testCase,
          steps: store.listCaseSteps(ended.testCase.id).map(({ step: s }) => ({
            id: s.id,
            index: s.index,
            status: s.status,
            error: s.error,
          })),
          assertions,
        },
        { has: (id) => store.getEvidence(id) !== undefined },
      ),
    ).toBeNull();
  });

  it('a failed check makes the case failed; the agent need not say so', async () => {
    const r = await rig({ config: { guards: 'off' } });
    const runId = await r.startRun();
    await r.tools.beginCase(runId, CASE, r.caller());
    await r.tools.recordAgentStep!(
      runId,
      step('playwright:browser_evaluate', evaluated('false')),
      null,
    );
    const { assertion } = await r.tools.checkMeasured!(
      runId,
      { description: 'Çıkış düğmesi görünür', expect: { equals: true } },
      r.caller(),
    );
    expect(assertion.status).toBe('failed');
    const ended = await r.tools.endCase(runId, {}, r.caller());
    expect(ended.testCase).toMatchObject({ result: 'failed', verdictSource: 'engine' });
  });

  it('without a check the agent verdict alone stays unsound for the report', async () => {
    const r = await rig({ config: { guards: 'off' } });
    const runId = await r.startRun();
    await r.tools.beginCase(runId, CASE, r.caller());
    await r.tools.recordAgentStep!(
      runId,
      step('playwright:browser_evaluate', evaluated('true')),
      null,
    );
    const ended = await r.tools.endCase(
      runId,
      { outcome: 'passed', reason: 'Gördüm.' },
      r.caller(),
    );
    expect(ended.testCase).toMatchObject({ result: 'passed', verdictSource: 'agent' });
    expect(
      unsoundPass({ testCase: ended.testCase, steps: [], assertions: [] }, { has: () => true }),
    ).toBe('missing_required_check');
  });

  it('picks the latest measurement, or the named source; several checks may share one', async () => {
    const r = await rig({ config: { guards: 'off' } });
    const runId = await r.startRun();
    await r.tools.beginCase(runId, CASE, r.caller());
    await r.tools.recordAgentStep!(
      runId,
      step('playwright:browser_evaluate', evaluated('false')),
      null,
    );
    await r.tools.recordAgentStep!(
      runId,
      step('playwright:browser_network_requests', NETWORK),
      null,
    );
    // Something that is not a measurement does not become "the latest".
    await r.tools.recordAgentStep!(runId, step('playwright:browser_click', 'ok'), null);
    const latest = await r.tools.checkMeasured!(
      runId,
      { description: 'Giriş isteği 200', expect: { contains: '/api/login => [200]' } },
      r.caller(),
    );
    expect(latest.measured.tool).toBe('network');
    expect(latest.assertion.status).toBe('passed');
    const second = await r.tools.checkMeasured!(
      runId,
      { description: 'Sunucu hatası yok', expect: { notContains: '=> [5' } },
      r.caller(),
    );
    expect(second.assertion.stepId).toBe(latest.assertion.stepId);
    // A newer evaluate becomes the latest again.
    await r.tools.recordAgentStep!(
      runId,
      step('playwright:browser_evaluate', evaluated('true')),
      null,
    );
    const again = await r.tools.checkMeasured!(
      runId,
      { description: 'Çıkış düğmesi görünür', expect: { equals: true } },
      r.caller(),
    );
    expect(again.measured.tool).toBe('evaluate');
    expect(again.assertion.status).toBe('passed');
    const named = await r.tools.checkMeasured!(
      runId,
      { description: 'Ağ', source: 'network', expect: { contains: '[GET]' } },
      r.caller(),
    );
    expect(named.measured.tool).toBe('network');
  });

  it('refuses without a measurement in THIS case, without an open case, and with guards on', async () => {
    const r = await rig({ config: { guards: 'off' } });
    const runId = await r.startRun();
    await expect(
      r.tools.checkMeasured!(runId, { description: 'x', expect: { equals: true } }, r.caller()),
    ).rejects.toMatchObject({ code: 'no_open_case' });
    await r.tools.beginCase(runId, CASE, r.caller());
    await r.tools.recordAgentStep!(
      runId,
      step('playwright:browser_evaluate', evaluated('true')),
      null,
    );
    await r.tools.endCase(runId, { outcome: 'skipped', reason: 'Deneme.' }, r.caller());
    // The earlier case's measurement cannot back a check of the next case.
    await r.tools.beginCase(runId, { ...CASE, title: 'İkinci' }, r.caller());
    await expect(
      r.tools.checkMeasured!(runId, { description: 'x', expect: { equals: true } }, r.caller()),
    ).rejects.toMatchObject({ code: 'invalid_state' });

    const guarded = await rig();
    const guardedRun = await guarded.startRun();
    await guarded.tools.beginCase(guardedRun, CASE, guarded.caller());
    await expect(
      guarded.tools.checkMeasured!(
        guardedRun,
        { description: 'x', expect: { equals: true } },
        guarded.caller(),
      ),
    ).rejects.toMatchObject({ code: 'invalid_state' });
  }, 15_000);

  it('a measurement tool that failed gives an error check, and the case is not passed', async () => {
    const r = await rig({ config: { guards: 'off' } });
    const runId = await r.startRun();
    await r.tools.beginCase(runId, CASE, r.caller());
    await r.tools.recordAgentStep!(
      runId,
      step('playwright:browser_evaluate', '### Error\nTimeout', 'failed'),
      null,
    );
    const { assertion } = await r.tools.checkMeasured!(
      runId,
      { description: 'Çıkış düğmesi görünür', expect: { equals: true } },
      r.caller(),
    );
    expect(assertion.status).toBe('error');
    const ended = await r.tools.endCase(runId, {}, r.caller());
    expect(ended.testCase.result).toBe('error');
  });
});

describe('K-340: a skill-mode run, from the tool call to the report', () => {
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
    const environment = await built.app.studio.execution.environments.create({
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

  function* measure(id: string, tool: string, output: string): Generator<RuntimeEvent> {
    const call = { toolUseId: id, tool, summary: `${tool}: ölçüm`, external: true as const };
    yield { type: 'tool', phase: 'started', ...call };
    yield { type: 'tool', phase: 'completed', ...call, output };
  }

  it('measure, check, end without an outcome: the report says passed, not inconclusive', async () => {
    const { app, provider } = await setup('off');
    const results: Array<{ tool: string; result: ToolResult | null }> = [];
    provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield* callTool(input, 'run.start', { title: 'Skill koşusu', baseUrl: BASE_URL });
      const { requirement: _none, ...begin } = CASE;
      yield* callTool(input, 'run.case', { action: 'begin', ...begin }, results);
      // Neither `equals` nor a text: refused, nothing recorded.
      yield* callTool(
        input,
        'run.case',
        { action: 'check', check: { description: 'eksik' } },
        results,
      );
      yield* measure('ev-1', 'playwright:browser_evaluate', evaluated('true'));
      yield* callTool(
        input,
        'run.case',
        { action: 'check', check: { description: 'Çıkış düğmesi görünür', equals: true } },
        results,
      );
      // The measured text holds a vault value: what is recorded is masked.
      yield* measure(
        'net-1',
        'playwright:browser_network_requests',
        `${NETWORK}\n[GET] http://127.0.0.1:8890/me?token=${SECRET} => [200] OK`,
      );
      yield* callTool(
        input,
        'run.case',
        {
          action: 'check',
          check: {
            description: 'Giriş isteği 200',
            source: 'network',
            contains: '/api/login => [200]',
          },
        },
        results,
      );
      yield* callTool(input, 'run.case', { action: 'end' }, results);
      yield* callTool(input, 'run.finish', { summary: 'Giriş ölçülerek doğrulandı.' });
      yield { type: 'text', text: 'Bitti.' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    };
    await createDone(app, 'Mağazayı test et', { agentId: 'ui-test-expert' });

    expect(results[1]!.result).toMatchObject({ isError: true });
    expect(results[0]!.result!.isError).not.toBe(true);
    expect(results[2]!.result!.text).toContain('Ölçülen doğrulama kaydedildi: GEÇTİ');
    expect(results[2]!.result!.text).toContain('Bağlanan ölçüm (evaluate, masaüstü tarayıcısı)');
    expect(results[3]!.result!.text).toContain('Bağlanan ölçüm (network, masaüstü tarayıcısı)');
    expect(results[4]!.result!.text).toContain('SUNUCUNUN TÜRETTİĞİ SONUÇ: passed');
    for (const entry of results) expect(entry.result!.text).not.toContain(SECRET);

    const store = app.studio.execution.store;
    const run = store.listRuns({ limit: 5 })[0]!;
    expect(run.result).toBe('passed');
    const testCase = store.listCases(run.id)[0]!;
    expect(testCase).toMatchObject({ result: 'passed', verdictSource: 'engine' });
    const assertions = store.listCaseAssertions(testCase.id).map((row) => row.assertion);
    expect(assertions.map((a) => [a.type, a.status, a.source])).toEqual([
      ['mcp.evaluate.equals', 'passed', 'deterministic'],
      ['mcp.network.contains', 'passed', 'deterministic'],
    ]);
    expect(JSON.stringify(assertions)).not.toContain(SECRET);
    const report = await app.inject({ method: 'GET', url: `/api/test-runs/${run.id}/report` });
    expect(report.json().verdict).toMatchObject({ overall: 'passed', result: 'passed' });
    expect(JSON.stringify(report.json())).not.toContain(SECRET);
  });
});
