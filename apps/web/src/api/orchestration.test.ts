import { describe, expect, it } from 'vitest';
import { conversation } from '../test/chat';
import { taskSelection } from '../test/definitions';
import { apiError, call, hangingFetch, json, slowFetch, withFetch } from '../test/fetch';
import { createOrchestrationApi, SELECT_TIMEOUT_MS } from './orchestration';

const apiWith = withFetch(createOrchestrationApi);

describe('orchestration api', () => {
  it('asks for a selection with the task and the optional conversation', async () => {
    const selection = taskSelection('sel-1', { conversationId: 'c1' });
    const { api, fetch } = apiWith(() => json(selection));
    await expect(api.select({ task: 'Girişi test et', conversationId: 'c1' })).resolves.toEqual(
      selection,
    );
    await api.select({ task: 'Girişi test et' });
    expect(call(fetch, 0)).toEqual({
      url: '/api/orchestration/select',
      method: 'POST',
      body: { task: 'Girişi test et', conversationId: 'c1' },
    });
    expect(call(fetch, 1).body).toEqual({ task: 'Girişi test et' });
  });

  it('rejects a selection that does not match the contract', async () => {
    const { api } = apiWith(() => json({ ...taskSelection(), taskType: 'make_coffee' }));
    await expect(api.select({ task: 'x' })).rejects.toMatchObject({ kind: 'invalid_response' });
  });

  it('waits 120 seconds for a selection by default, far beyond the read deadline', async () => {
    expect(SELECT_TIMEOUT_MS).toBe(120_000);
    const selection = taskSelection();
    const patient = createOrchestrationApi({
      fetch: slowFetch(80, () => json(selection)) as typeof fetch,
      timeoutMs: 10,
    });
    await expect(patient.select({ task: 'x' })).resolves.toEqual(selection);
  });

  it('times a selection out at its own deadline and surfaces provider_unavailable', async () => {
    const hanging = createOrchestrationApi({
      fetch: hangingFetch() as typeof fetch,
      selectTimeoutMs: 20,
    });
    await expect(hanging.select({ task: 'x' })).rejects.toMatchObject({ kind: 'timeout' });
    const { api } = apiWith(() => apiError(503, 'provider_unavailable'));
    const error = await api.select({ task: 'x' }).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ code: 'provider_unavailable', isProviderUnavailable: true });
  });

  it('sets and clears the agent of a conversation', async () => {
    const { api, fetch } = apiWith((_url, init) =>
      json(
        conversation('c 1', {
          agentId: (JSON.parse(String(init?.body)) as { agentId: string | null }).agentId,
        }),
      ),
    );
    await expect(api.setConversationAgent('c 1', 'ui-uzmani')).resolves.toMatchObject({
      agentId: 'ui-uzmani',
    });
    await expect(api.setConversationAgent('c 1', null)).resolves.toMatchObject({ agentId: null });
    expect(call(fetch, 0)).toEqual({
      url: '/api/conversations/c%201/agent',
      method: 'PUT',
      body: { agentId: 'ui-uzmani' },
    });
    expect(call(fetch, 1).body).toEqual({ agentId: null });
  });

  it('surfaces a busy conversation when the agent is changed during a reply', async () => {
    const { api } = apiWith(() => apiError(409, 'conversation_busy'));
    await expect(api.setConversationAgent('c1', null)).rejects.toMatchObject({
      isConversationBusy: true,
    });
  });
});
