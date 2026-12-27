import { z } from 'zod';
import { AgentQuestion, EventPageResponse } from '@studio/contracts';
import type { ExecutionEvent } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { agentChat, agentMd, ALL_WORKING_TOOLS, fixtureAgents } from './agent-helpers.ts';
import type { AgentChat } from './agent-helpers.ts';
import { FakeRunTools } from './agent-run-fake.ts';
import type { AgentStep } from './fake-provider.ts';

export const RUN_BASE = 'http://127.0.0.1:8930';
const UI_TOOLS = [
  'run.start',
  'run.case',
  'run.finish',
  'browser.open',
  'browser.observe',
  'browser.act',
  'browser.assert',
  'browser.screenshot',
  'browser.close',
  'test.compare',
  'test.verify',
  'test.judgement',
  'user.ask',
  'http.request',
  'http.openapi',
];

export function executionAgents(): Record<string, string> {
  return {
    ...fixtureAgents(),
    'qa-orchestrator': agentMd('qa-orchestrator', {
      title: 'QA Orchestrator',
      tools: [...ALL_WORKING_TOOLS, 'run.start', 'run.finish'],
      capabilities: ['orchestration'],
      tasks: ['general'],
    }),
    'ui-test-expert': agentMd('ui-test-expert', {
      title: 'UI Test Expert',
      tools: UI_TOOLS,
      skills: ['form-validation'],
      capabilities: ['ui_testing'],
      tasks: ['ui_test'],
      version: '2.1.0',
    }),
  };
}

export interface AgentRig extends AgentChat {
  fake: FakeRunTools;
}

/** An agent chat whose execution tools go to a fake engine that records every call. */
export async function agentRig(options: Parameters<typeof agentChat>[0] = {}): Promise<AgentRig> {
  const built = await agentChat({ agents: executionAgents(), ...options });
  const fake = new FakeRunTools();
  built.app.studio.agents.useExecution(fake);
  return { ...built, fake };
}

export const START: AgentStep = { tool: 'run.start', args: { title: 'Giriş', baseUrl: RUN_BASE } };
export const BEGIN: AgentStep = {
  tool: 'run.case',
  args: {
    action: 'begin',
    title: 'geçerli giriş',
    kind: 'ui',
    technique: 'positive',
    requirement: 'R1: geçerli kullanıcı ilanlara yönlenir',
    expected: 'Kullanıcı /listings sayfasına yönlenir',
  },
};
export const ask = (questions: unknown[]): AgentStep => ({ tool: 'user.ask', args: { questions } });

export async function lastQuestion(
  app: FastifyInstance,
  conversationId: string,
): Promise<AgentQuestion> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/conversations/${conversationId}/workspace`,
  });
  return z
    .array(AgentQuestion)
    .parse((res.json() as { questions: unknown }).questions)
    .at(-1)!;
}

export const get = (app: FastifyInstance, url: string) => app.inject({ method: 'GET', url });

/** Reads a scope page by page from `after`; returns every item and the pages' metadata. */
export async function readEventLog(
  app: FastifyInstance,
  scope: string,
  id: string,
  options: { after?: number; limit?: number } = {},
): Promise<{ items: ExecutionEvent[]; pages: EventPageResponse[] }> {
  const items: ExecutionEvent[] = [];
  const pages: EventPageResponse[] = [];
  let after = options.after ?? 0;
  for (let guard = 0; guard < 10_000; guard += 1) {
    const res = await get(
      app,
      `/api/event-log?scope=${scope}&id=${id}&after=${after}` +
        (options.limit !== undefined ? `&limit=${options.limit}` : ''),
    );
    if (res.statusCode !== 200) throw new Error(`event log ${res.statusCode}: ${res.body}`);
    const page = EventPageResponse.parse(res.json());
    pages.push(page);
    items.push(...page.items);
    after = page.lastSequence;
    if (!page.hasMore) return { items, pages };
  }
  throw new Error('event log never ended');
}
