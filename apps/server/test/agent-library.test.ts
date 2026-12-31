import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_ID } from '../src/agents/runtime.ts';
import { isExecutionTool } from '../src/agents/tool-catalog.ts';
import {
  DRAFT_AGENT,
  DRAFT_AGENT_NAME,
  DRAFT_SKILL,
  DRAFT_SKILL_NAME,
  INVALID_DRAFT_SKILL,
  writeFixtureLibrary,
} from '../../../tests/e2e/helpers/fixture-library.ts';
import { agentChat, FAZ8_UNWIRED_TOOLS } from './agent-helpers.ts';

const LIBRARY = path.resolve(import.meta.dirname, '../../../library');

describe('the built-in library', () => {
  it('every agent is valid, enabled and assigned only skills that exist and are valid', async () => {
    const { app } = await agentChat({ libraryDir: LIBRARY });
    const agents = app.studio.agents.service.loadAll();
    expect(agents.length).toBeGreaterThan(0);
    const problems = agents.flatMap((agent) =>
      agent.parsed.issues.map(
        (issue) => `${agent.id}: ${issue.severity} ${issue.code} ${issue.message}`,
      ),
    );
    expect(problems).toEqual([]);
    expect(agents.every((agent) => agent.valid && agent.summary.status === 'enabled')).toBe(true);
    expect(agents.map((agent) => agent.id)).toContain(DEFAULT_AGENT_ID);
  });

  it('every agent can be prepared for a provider with tool use', async () => {
    const { app } = await agentChat({ libraryDir: LIBRARY });
    for (const id of app.studio.agents.service.ids())
      expect(() => app.studio.agents.runtime.prepare(id, 'claude-local'), id).not.toThrow();
  });
});

describe('the built-in library and real execution', () => {
  const RUN = ['run.start', 'run.case', 'run.finish'];
  const BROWSER = [
    'browser.open',
    'browser.observe',
    'browser.act',
    'browser.assert',
    'browser.screenshot',
    'browser.close',
  ];

  it('the experts execute, the orchestrator owns the run, reviewers get no execution tool', async () => {
    const { app } = await agentChat({ libraryDir: LIBRARY });
    const service = app.studio.agents.service;
    const tools = (id: string): string[] => service.load(id)!.definition.allowedTools;

    expect(tools('ui-test-expert')).toEqual(
      expect.arrayContaining([
        ...RUN,
        ...BROWSER,
        'test.compare',
        'test.verify',
        'test.judgement',
        'user.ask',
      ]),
    );
    expect(tools('ui-test-expert')).not.toContain('http.request');
    expect(tools('api-test-expert')).toEqual(
      expect.arrayContaining([
        ...RUN,
        'http.request',
        'http.openapi',
        'test.verify',
        'test.judgement',
        'user.ask',
      ]),
    );
    // K-325: the API expert logs in through the browser only to hand the session to its HTTP
    // requests; it neither asserts on nor screenshots the UI (that is the UI expert's).
    expect(tools('api-test-expert').filter((tool) => tool.startsWith('browser.'))).toEqual([
      'browser.open',
      'browser.observe',
      'browser.act',
    ]);
    expect(tools('qa-orchestrator')).toEqual(
      expect.arrayContaining([
        'run.start',
        'run.finish',
        'agent.run',
        'graph.submit',
        'user.ask',
        'plan.submit',
      ]),
    );
    expect(tools('qa-orchestrator')).not.toContain('run.case');
    for (const id of ['qa-reviewer', 'evidence-report-analyst', 'requirement-analyst'])
      expect(tools(id).filter(isExecutionTool), id).toEqual([]);

    // Executing takes one turn per tool call: the limits allow a real session.
    for (const id of ['ui-test-expert', 'api-test-expert']) {
      const { limits } = service.load(id)!.definition;
      expect(limits.maxTurns, id).toBeGreaterThanOrEqual(100);
      expect(limits.maxDurationMs, id).toBe(30 * 60_000);
    }
    expect(service.load('qa-orchestrator')!.definition.limits.maxDurationMs).toBeGreaterThan(
      30 * 60_000,
    );

    // With the engine every listed tool is offered (the knowledge tools only with company
    // knowledge on: FAZ 7.4, K-223; `review.reverify` only once the engine's re-verification is
    // wired: FAZ 8 F, K-257; `app.acquire` only with its definition file, as in
    // `agent-routes.test.ts`); without it the experts only design.
    const isKnowledgeTool = (tool: string) => tool.startsWith('knowledge.');
    const unwired: readonly string[] = FAZ8_UNWIRED_TOOLS;
    expect(
      service
        .list()
        .flatMap((agent) => agent.unavailableTools)
        .filter(
          (tool) => !isKnowledgeTool(tool) && !unwired.includes(tool) && tool !== 'app.acquire',
        ),
    ).toEqual([]);
    app.studio.agents.useExecution(null);
    expect(service.load('ui-test-expert')!.summary.unavailableTools).toEqual(
      tools('ui-test-expert').filter((tool) => isExecutionTool(tool) || isKnowledgeTool(tool)),
    );
  });

  it('no definition still says that execution does not exist in this version', async () => {
    const { app } = await agentChat({ libraryDir: LIBRARY });
    for (const agent of app.studio.agents.service.loadAll()) {
      const text = agent.record.markdown;
      expect(text, agent.id).not.toMatch(/browser\.navigate|browser\.interact/);
      expect(text, agent.id).not.toMatch(/bu sürümde (sunulmaz|yok)/i);
    }
  });

  it('every copy of a shared reference is identical to its master', () => {
    const masters = path.join(LIBRARY, 'references');
    for (const file of readdirSync(masters)) {
      const master = readFileSync(path.join(masters, file), 'utf8');
      for (const skill of readdirSync(path.join(LIBRARY, 'skills'))) {
        const copy = path.join(LIBRARY, 'skills', skill, 'references', file);
        if (existsSync(copy)) expect(readFileSync(copy, 'utf8'), copy).toBe(master);
      }
    }
    const status = readFileSync(path.join(masters, 'execution-status.md'), 'utf8');
    for (const word of [
      'passed',
      'failed',
      'blocked',
      'skipped',
      'inconclusive',
      'error',
      'cancelled',
    ])
      expect(status, word).toContain(`\`${word}\``);
    expect(status).not.toContain('browser.navigate');
  });
});

describe('the E2E fixture library', () => {
  it('has valid agents and skills, and drafts that behave as their markers promise', async () => {
    const { app } = await agentChat({ libraryDir: writeFixtureLibrary() });
    const agents = app.studio.agents.service.loadAll();
    expect(agents.map((agent) => agent.id)).toEqual([
      'qa-orchestrator',
      'skill-architect',
      'ui-test-expert',
    ]);
    expect(agents.flatMap((agent) => agent.parsed.issues)).toEqual([]);
    expect(app.studio.skills.list().map((skill) => [skill.name, skill.valid])).toEqual([
      ['api-contract', true],
      ['form-validation', true],
    ]);
    expect(app.studio.skills.validate(DRAFT_SKILL, DRAFT_SKILL_NAME).valid).toBe(true);
    expect(app.studio.skills.validate(INVALID_DRAFT_SKILL, DRAFT_SKILL_NAME).valid).toBe(false);
    expect(app.studio.agents.service.validate(DRAFT_AGENT, DRAFT_AGENT_NAME).valid).toBe(true);
  });
});
