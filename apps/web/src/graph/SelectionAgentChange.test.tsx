import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../api/client';
import { queryClient } from '../api/queries';
import { workspaceDraftsApi } from '../api/workspaceDrafts';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { TooltipProvider } from '../ds';
import { t } from '../i18n';
import { agentSummary, selectionDraft } from '../test/definitions';
import { apiError, fakeFetch, json } from '../test/fetch';
import { SelectionAgentChange } from './SelectionAgentChange';

const selection = {
  id: 'sel-1',
  agents: [
    {
      agentId: 'ui-test-expert',
      name: 'UI Test Expert',
      reason: 'Arayüz testi',
      signals: [],
      responsibility: 'Senaryolar',
    },
  ],
};

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    fakeFetch((url) =>
      new URL(url, 'http://studio.test').pathname === '/api/agents'
        ? json({
            items: [
              agentSummary('ui-test-expert', { name: 'UI Test Expert' }),
              agentSummary('api-test-expert', { name: 'API Test Expert' }),
            ],
            tools: [],
            defaultAgentId: null,
          })
        : apiError(404, 'not_found'),
    ),
  );
  useConnection.setState({ ...initialConnectionState, health: 'ok', socket: 'open' });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  queryClient.clear();
  useConnection.setState(initialConnectionState);
});

async function pick(api: { changeSelectionAgent: ReturnType<typeof vi.fn> }) {
  render(
    <TooltipProvider>
      <SelectionAgentChange selection={selection} agentId="ui-test-expert" api={api as never} />
    </TooltipProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole('combobox'));
  await user.click(await screen.findByRole('option', { name: /API Test Expert/ }));
  await user.click(screen.getByTestId('selection-agent-submit'));
  return user;
}

describe('single-agent selection change (paket B)', () => {
  it('sends the new agent and reads the selection draft again', async () => {
    const changeSelectionAgent = vi.fn().mockResolvedValue({
      ...selection,
      agents: [{ ...selection.agents[0]!, agentId: 'api-test-expert' }],
    });
    const reread = vi
      .spyOn(workspaceDraftsApi, 'get')
      .mockResolvedValue(selectionDraft('sel-1', { conversationId: 'c1' }));
    await pick({ changeSelectionAgent });
    await waitFor(() =>
      expect(screen.getByTestId('selection-agent-done').textContent).toBe(
        t('agentRationale.change.done', { agent: 'api-test-expert' }),
      ),
    );
    expect(changeSelectionAgent).toHaveBeenCalledWith('sel-1', 'ui-test-expert', 'api-test-expert');
    expect(reread).toHaveBeenCalledWith('sel-1');
  });

  it('says why the server refused (agent_unusable, graph_started, already in it)', async () => {
    const refusal = (kind: string) =>
      new ApiClientError('api', 'reddedildi', {
        status: 409,
        code: 'conflict',
        details: [{ path: 'kind', message: kind }],
      });
    const changeSelectionAgent = vi
      .fn()
      .mockRejectedValueOnce(refusal('agent_unusable'))
      .mockRejectedValueOnce(refusal('graph_started'))
      .mockRejectedValueOnce(
        new ApiClientError('api', 'zaten var', { status: 400, code: 'bad_request' }),
      );
    const user = await pick({ changeSelectionAgent });
    const error = () => screen.getByTestId('selection-agent-error').textContent;
    await waitFor(() => expect(error()).toContain(t('selection.change.agentUnusable')));
    await user.click(screen.getByTestId('selection-agent-submit'));
    await waitFor(() => expect(error()).toContain(t('selection.change.graphStarted')));
    await user.click(screen.getByTestId('selection-agent-submit'));
    await waitFor(() => expect(error()).toContain(t('selection.change.alreadyIn')));
    expect(error()).toContain('zaten var');
  });
});
