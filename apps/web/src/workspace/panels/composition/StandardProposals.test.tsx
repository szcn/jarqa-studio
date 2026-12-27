import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../../api/client';
import { queryClient } from '../../../api/queries';
import { initialConnectionState } from '../../../connection/machine';
import { useConnection } from '../../../connection/monitor';
import { t } from '../../../i18n';
import { skillSummary } from '../../../test/definitions';
import { apiError, fakeFetch, json } from '../../../test/fetch';
import { createWorkspaceStore, WorkspaceStoreContext } from '../../store';
import { StandardProposals } from './StandardProposals';

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    fakeFetch((url) =>
      new URL(url, 'http://studio.test').pathname === '/api/skills'
        ? json({
            items: [
              skillSummary('form-validation', { title: 'Form Validation' }),
              skillSummary('api-contract', { title: 'API Contract' }),
            ],
          })
        : apiError(404, 'not_found'),
    ),
  );
  useConnection.setState({ ...initialConnectionState, health: 'ok', socket: 'open' });
});
afterEach(() => {
  vi.unstubAllGlobals();
  queryClient.clear();
  useConnection.setState(initialConnectionState);
});

function mount(standardProposals: ReturnType<typeof vi.fn>) {
  const store = createWorkspaceStore();
  render(
    <WorkspaceStoreContext.Provider value={store}>
      <StandardProposals
        composition={{ id: 'comp-1', conversationId: 'c1' }}
        api={{ standardProposals } as never}
      />
    </WorkspaceStoreContext.Provider>,
  );
  return { user: userEvent.setup(), store };
}

describe('standard proposals (#374)', () => {
  it('opens one draft per chosen skill and says why a skill got none', async () => {
    const standardProposals = vi.fn().mockResolvedValue({
      items: [
        { skill: 'form-validation', draftId: 'd-1', reason: null },
        { skill: 'api-contract', draftId: null, reason: 'invalid' },
      ],
    });
    const { user, store } = mount(standardProposals);
    await user.click(screen.getByTestId('standard-proposal-submit'));
    expect(screen.getByTestId('standard-proposal-error').textContent).toBe(
      t('composition.standard.noSkills'),
    );
    for (const box of await screen.findAllByTestId('standard-proposal-skill'))
      await user.click(box);
    await user.click(screen.getByTestId('standard-proposal-submit'));
    await waitFor(() => expect(standardProposals).toHaveBeenCalledTimes(1));
    expect(standardProposals).toHaveBeenCalledWith({
      conversationId: 'c1',
      skills: ['form-validation', 'api-contract'],
      instruction: t('composition.standard.defaultInstruction'),
      compositionId: 'comp-1',
    });
    const results = await screen.findByTestId('standard-proposal-results');
    expect(results.textContent).toContain(
      t('composition.standard.reason.invalid', { skill: 'api-contract' }),
    );
    await user.click(within(results).getByRole('button', { name: t('composition.standard.open') }));
    expect(store.getState().layout.panels.map((panel) => panel.target.draftId)).toContain('d-1');
  });

  it('shows the server’s refusal', async () => {
    const standardProposals = vi
      .fn()
      .mockRejectedValue(
        new ApiClientError('api', 'Skill yok', { status: 400, code: 'bad_request' }),
      );
    const { user } = mount(standardProposals);
    await user.click((await screen.findAllByTestId('standard-proposal-skill'))[0]!);
    await user.click(screen.getByTestId('standard-proposal-submit'));
    expect((await screen.findByTestId('standard-proposal-error')).textContent).toContain(
      t('composition.standard.failed'),
    );
  });
});
