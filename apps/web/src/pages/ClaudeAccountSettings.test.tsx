import type { ClaudeAccountState, ClaudeAccountStatus } from '@studio/contracts';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../api/client';
import { deploymentApi } from '../api/deployment';
import { ToastProvider } from '../ds';
import { t } from '../i18n';
import { ClaudeAccountSettings } from './ClaudeAccountSettings';

function account(state: ClaudeAccountState): ClaudeAccountStatus {
  return {
    state,
    savedAt: state === 'absent' ? null : '2026-12-22T10:00:00.000Z',
    expiresAt: null,
    lastUsedAt: state === 'connected' ? '2026-12-22T12:00:00.000Z' : null,
    rejectedAt: state === 'rejected' ? '2026-12-22T11:00:00.000Z' : null,
  };
}

function mount(state: ClaudeAccountState) {
  const onChanged = vi.fn();
  render(
    <ToastProvider closeLabel={t('common.close')}>
      <ClaudeAccountSettings account={account(state)} onChanged={onChanged} />
    </ToastProvider>,
  );
  return { onChanged, user: userEvent.setup() };
}

/** A 400 validation_failed refusal, as the client surfaces it. */
function refusal(message: 'api_key' | 'malformed' | 'expired'): ApiClientError {
  return new ApiClientError('api', 'reddedildi', {
    status: 400,
    details: [{ path: 'body.token', message }],
  });
}

describe('ClaudeAccountSettings', () => {
  it('a fresh install starts on the token form and saves', async () => {
    const save = vi
      .spyOn(deploymentApi, 'saveClaudeAccount')
      .mockResolvedValue(account('connected'));
    const { onChanged, user } = mount('absent');

    expect(screen.getByTestId('claude-account-state').textContent).toBe(
      t('settings.claude.state.absent'),
    );
    await user.type(
      screen.getByTestId('claude-account-token'),
      'sk-ant-oat01-aaaaaaaaaaaaaaaaaaaaaa',
    );
    await user.click(screen.getByTestId('claude-account-save'));

    expect(save).toHaveBeenCalledWith({ token: 'sk-ant-oat01-aaaaaaaaaaaaaaaaaaaaaa' });
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    save.mockRestore();
  });

  it('maps an API-key refusal to its field error and does not reload', async () => {
    const save = vi.spyOn(deploymentApi, 'saveClaudeAccount').mockRejectedValue(refusal('api_key'));
    const { onChanged, user } = mount('absent');

    await user.type(screen.getByTestId('claude-account-token'), 'sk-ant-api03-secretsecretsecret');
    await user.click(screen.getByTestId('claude-account-save'));

    expect(await screen.findByText(t('settings.claude.err.api_key'))).toBeTruthy();
    expect(onChanged).not.toHaveBeenCalled();
    save.mockRestore();
  });

  it('a connected account shows its status and can be removed', async () => {
    const remove = vi.spyOn(deploymentApi, 'removeClaudeAccount').mockResolvedValue(undefined);
    const { onChanged, user } = mount('connected');

    expect(screen.getByTestId('claude-account-state').textContent).toBe(
      t('settings.claude.state.connected'),
    );
    expect(screen.queryByTestId('claude-account-token')).toBeNull();
    await user.click(screen.getByTestId('claude-account-remove'));

    expect(remove).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    remove.mockRestore();
  });

  it('a rejected account explains why and offers the form', () => {
    mount('rejected');
    expect(screen.getByTestId('claude-account-state').textContent).toBe(
      t('settings.claude.state.rejected'),
    );
    expect(screen.getByText(t('settings.claude.bodyRejected'))).toBeTruthy();
    // Değiştir yerine doğrudan form açık: rejected'da state absent değil ama yeniden girilmeli.
    expect(screen.getByTestId('claude-account-change')).toBeTruthy();
  });
});
