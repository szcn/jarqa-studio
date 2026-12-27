import { describe, expect, it } from 'vitest';
import {
  agentDefinition,
  agentDetail,
  agentRun,
  agentSummary,
  toolInfo,
} from '../test/definitions';
import { call, conflict, hangingFetch, json, slowFetch, withFetch } from '../test/fetch';
import { AGENT_RUN_START_TIMEOUT_MS, createAgentsApi } from './agents';
import { conflictKind } from './conflict';

const apiWith = withFetch(createAgentsApi);
const detail = agentDetail('ui-uzmani');
const definition = agentDefinition('ui-uzmani');

describe('agents api', () => {
  it('lists agents with the tool catalogue, filtered by status when asked', async () => {
    const { api, fetch } = apiWith(() =>
      json({ items: [agentSummary('a')], tools: [toolInfo('skill.read')], defaultAgentId: null }),
    );
    const data = await api.list();
    await api.list({ status: 'archived' });
    expect(data.items[0]?.id).toBe('a');
    expect(data.tools[0]?.id).toBe('skill.read');
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      '/api/agents',
      '/api/agents?status=archived',
    ]);
  });

  it('rejects an agent that does not match the contract', async () => {
    const { api } = apiWith(() =>
      json({ ...detail, definition: { ...definition, allowedTools: ['shell.exec'] } }),
    );
    await expect(api.get('ui-uzmani')).rejects.toMatchObject({ kind: 'invalid_response' });
  });

  it('validates markdown and previews a structured definition without saving', async () => {
    const preview = { definition, issues: [], valid: true, markdown: detail.markdown };
    const { api, fetch } = apiWith((url) =>
      json(url.endsWith('/preview') ? preview : { definition: null, issues: [], valid: false }),
    );
    await expect(api.validate('---\n')).resolves.toMatchObject({ definition: null, valid: false });
    await expect(api.preview({ definition, baseMarkdown: detail.markdown })).resolves.toEqual(
      preview,
    );
    expect(call(fetch, 0)).toEqual({
      url: '/api/agents/validate',
      method: 'POST',
      body: { markdown: '---\n' },
    });
    expect(call(fetch, 1)).toEqual({
      url: '/api/agents/preview',
      method: 'POST',
      body: { definition, baseMarkdown: detail.markdown },
    });
  });

  it('creates, updates and changes an agent with the contract bodies', async () => {
    const { api, fetch } = apiWith(() => json(detail));
    await api.create({ definition });
    await api.update('ui-uzmani', { definition, baseRevision: 2, note: 'not' });
    await api.duplicate('ui-uzmani', 'ui-uzmani-2');
    await api.setStatus('ui-uzmani', 'disabled');
    await api.assignSkills('ui-uzmani', { skills: ['a', 'b'], baseRevision: 2 });
    await api.rollback('ui-uzmani', 1);
    expect([0, 1, 2, 3, 4, 5].map((index) => call(fetch, index))).toEqual([
      { url: '/api/agents', method: 'POST', body: { definition } },
      {
        url: '/api/agents/ui-uzmani',
        method: 'PUT',
        body: { definition, baseRevision: 2, note: 'not' },
      },
      { url: '/api/agents/ui-uzmani/duplicate', method: 'POST', body: { name: 'ui-uzmani-2' } },
      { url: '/api/agents/ui-uzmani/status', method: 'POST', body: { status: 'disabled' } },
      {
        url: '/api/agents/ui-uzmani/skills',
        method: 'PUT',
        body: { skills: ['a', 'b'], baseRevision: 2 },
      },
      { url: '/api/agents/ui-uzmani/rollback', method: 'POST', body: { revision: 1 } },
    ]);
  });

  it('deletes with DELETE (204) and reads revisions and diffs', async () => {
    const diff = { from: 1, to: 2, added: 0, removed: 0, hunks: [] };
    const { api, fetch } = apiWith((url, init) =>
      init?.method === 'DELETE'
        ? new Response(null, { status: 204 })
        : json(url.includes('/diff') ? diff : { revision: 1, markdown: detail.markdown }),
    );
    await expect(api.remove('ui-uzmani')).resolves.toBeUndefined();
    await expect(api.revision('ui-uzmani', 1)).resolves.toMatchObject({ revision: 1 });
    await expect(api.diff('ui-uzmani', 1, 2)).resolves.toEqual(diff);
    expect(
      fetch.mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${String(url)}`),
    ).toEqual([
      'DELETE /api/agents/ui-uzmani',
      'GET /api/agents/ui-uzmani/revisions/1',
      'GET /api/agents/ui-uzmani/diff?from=1&to=2',
    ]);
  });

  it('starts, lists, reads and cancels runs', async () => {
    const run = agentRun('run-1', { agentId: 'ui-uzmani' });
    const { api, fetch } = apiWith((url, init) =>
      init?.method !== 'POST' && (url.endsWith('/runs') || url.includes('?conversationId='))
        ? json({ items: [run] })
        : json(run, url.endsWith('/runs') ? 202 : 200),
    );
    await expect(api.startRun('ui-uzmani', { input: 'Dene', draftId: 'd1' })).resolves.toEqual(run);
    await expect(api.listRuns('ui-uzmani')).resolves.toEqual({ items: [run] });
    await expect(api.listConversationRuns('c 1')).resolves.toEqual({ items: [run] });
    await expect(api.getRun('run-1')).resolves.toEqual(run);
    await expect(api.cancelRun('run-1')).resolves.toEqual(run);
    expect([0, 1, 2, 3, 4].map((index) => call(fetch, index))).toEqual([
      { url: '/api/agents/ui-uzmani/runs', method: 'POST', body: { input: 'Dene', draftId: 'd1' } },
      { url: '/api/agents/ui-uzmani/runs', method: 'GET', body: undefined },
      { url: '/api/agent-runs?conversationId=c+1', method: 'GET', body: undefined },
      { url: '/api/agent-runs/run-1', method: 'GET', body: undefined },
      { url: '/api/agent-runs/run-1/cancel', method: 'POST', body: undefined },
    ]);
  });

  it('surfaces conflicts with their reason', async () => {
    const stale = apiWith(() => conflict('stale_revision'));
    const taken = apiWith(() => conflict('name_conflict'));
    const builtin = apiWith(() => conflict('builtin_read_only'));
    const reason = (promise: Promise<unknown>) =>
      promise.then(
        () => 'resolved',
        (cause: unknown) => conflictKind(cause),
      );
    expect(await reason(stale.api.assignSkills('a', { skills: [], baseRevision: 1 }))).toBe(
      'stale_revision',
    );
    expect(await reason(taken.api.duplicate('a', 'b'))).toBe('name_conflict');
    expect(await reason(builtin.api.remove('a'))).toBe('builtin_read_only');
  });

  it('gives a run start the send deadline, not the read deadline, and still times out', async () => {
    expect(AGENT_RUN_START_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
    const run = agentRun();
    const patient = createAgentsApi({
      fetch: slowFetch(60, () => json(run, 202)) as typeof fetch,
      timeoutMs: 10,
    });
    await expect(patient.startRun('a', { input: 'Dene' })).resolves.toEqual(run);

    const hanging = createAgentsApi({
      fetch: hangingFetch() as typeof fetch,
      runStartTimeoutMs: 20,
    });
    await expect(hanging.startRun('a', { input: 'Dene' })).rejects.toMatchObject({
      kind: 'timeout',
    });
  });
});
