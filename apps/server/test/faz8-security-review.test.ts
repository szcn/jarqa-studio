/**
 * FAZ 8 Agent J (security review, `docs/review/acceptance/faz8/J-security.md`): the independent
 * review. #404 a reviewer started by the endpoint gets only reading and reporting tools; #405 a
 * reviewer run of another conversation cannot adopt a standalone run's unbound report.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AgentRun, ReviewReport } from '@studio/contracts';
import type { ToolRunContext } from '../src/agents/ports.ts';
import { reviewToolModule } from '../src/review/tools.ts';
import { agentMd, FIXTURE_SKILLS, writeLibrary } from './agent-helpers.ts';
import { post } from './chat-helpers.ts';
import { agentScript, stall } from './fake-provider.ts';
import { executionAgents } from './faz5-helpers.ts';
import { failedCase, start, uiCase, world } from './faz6-helpers.ts';
import type { World } from './faz6-helpers.ts';
import { waitFor } from './helpers.ts';

/* ------------------------------------------------------------------ review */

const WIDE_REVIEWER = agentMd('qa-reviewer', {
  title: 'QA Reviewer',
  tools: [
    'skill.list',
    'run.read',
    'review.submit',
    'user.ask',
    'skill.draft',
    'conversation.handoff',
    'agent.run',
  ],
  capabilities: ['independent_review'],
  tasks: ['qa_review'],
});

async function reviewWorld(): Promise<World> {
  const libraryDir = writeLibrary(
    { ...executionAgents(), 'qa-reviewer': WIDE_REVIEWER },
    FIXTURE_SKILLS,
  );
  const w = await world({ config: { libraryDir } });
  w.provider.toolUse = true;
  return w;
}

function conversationRow(w: World): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  w.app.studio.database.sqlite
    .prepare(
      `INSERT INTO conversations (id, title, title_source, provider_kind, created_at, updated_at)
       VALUES (?, 'İnceleme', 'user', 'claude-local', ?, ?)`,
    )
    .run(id, now, now);
  return id;
}

async function endedRun(w: World, conversationId: string | null) {
  const c = w.caller({ conversationId });
  const run = await start(w, c);
  await uiCase(w, run.id, c);
  await failedCase(w, run.id, c);
  await w.tools.finish(run.id, { summary: 'Bitti' }, c);
  return run;
}

function readSpec(w: World, conversationId: string | null) {
  const runId = randomUUID();
  const context = {
    conversationId,
    messageId: null,
    runId,
    rootRunId: runId,
    agentId: 'qa-reviewer',
    signal: new AbortController().signal,
  } as unknown as ToolRunContext;
  return reviewToolModule(() => w.app.studio.review).build(context)['run.read']!()!;
}

describe('#404 #405 the independent review', () => {
  it('#404 a reviewer started by the endpoint gets only reading and reporting tools', async () => {
    const w = await reviewWorld();
    const run = await endedRun(w, conversationRow(w));
    w.provider.script = agentScript(w.provider, [{ text: 'Rapor yok.' }]);
    const res = await post(w.app, `/api/test-runs/${run.id}/reviews`, {});
    expect(res.statusCode, res.body).toBe(202);
    const report = ReviewReport.parse(res.json());
    await waitFor(() => w.app.studio.review.get(report.id).status !== 'running', 5000);
    const reviewer = AgentRun.parse(
      w.app.studio.agents.runs.get(w.app.studio.review.get(report.id).reviewerAgentRunId!),
    );
    expect(reviewer.tools).toEqual(expect.arrayContaining(['run.read', 'review.submit']));
    for (const tool of ['user.ask', 'skill.draft', 'conversation.handoff', 'agent.run'] as const)
      expect(reviewer.tools, tool).not.toContain(tool);
  });

  it("#405 a reviewer run of another conversation cannot adopt a standalone run's unbound report", async () => {
    const w = await reviewWorld();
    const run = await endedRun(w, null);
    w.provider.script = stall();
    const res = await post(w.app, `/api/test-runs/${run.id}/reviews`, {});
    expect(res.statusCode, res.body).toBe(202);
    const id = ReviewReport.parse(res.json()).id;
    // The window between the report and its reviewer run's binding.
    const report = w.app.studio.review.store.get(id)!;
    w.app.studio.review.store.update({ ...report, reviewerAgentRunId: null });

    const foreign = await readSpec(w, conversationRow(w)).run({
      runId: run.id,
      include: ['summary'],
    });
    expect(foreign.isError).toBe(true);
    expect(w.app.studio.review.store.get(id)!.reviewerAgentRunId).toBeNull();

    // The endpoint's own reviewer (standalone like the run) still adopts it.
    const own = await readSpec(w, null).run({ runId: run.id, include: ['summary'] });
    expect(own.isError).toBeFalsy();
    expect(w.app.studio.review.store.get(id)!.reviewerAgentRunId).not.toBeNull();
  });
});
