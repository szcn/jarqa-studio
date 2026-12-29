import type { McpKeyIssued, McpKeyStatus } from '@studio/contracts';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deploymentApi } from '../api/deployment';
import { ToastProvider } from '../ds';
import { t } from '../i18n';
import { McpKeySettings } from './McpKeySettings';

const URL = 'https://studio.example.test/mcp/mcp';
const KEY = 'jsk_' + 'S'.repeat(43);
const status = (over: Partial<McpKeyStatus> = {}): McpKeyStatus => ({
  available: true,
  present: false,
  createdAt: null,
  url: URL,
  ...over,
});
const issued = (): McpKeyIssued => ({
  ...status({ present: true, createdAt: '2026-12-29T13:00:00.000Z' }),
  key: KEY,
});

function mount() {
  render(
    <ToastProvider closeLabel={t('common.close')}>
      <McpKeySettings />
    </ToastProvider>,
  );
  return userEvent.setup();
}

afterEach(() => vi.restoreAllMocks());

describe('McpKeySettings (K-371)', () => {
  it('renders nothing where a key cannot be issued (local install, no key file)', async () => {
    const get = vi
      .spyOn(deploymentApi, 'mcpKey')
      .mockResolvedValue(status({ available: false, url: null }));
    const { container } = render(<McpKeySettings />);
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });

  it('issues a key: shown once with the address, gone after "Tamam"', async () => {
    vi.spyOn(deploymentApi, 'mcpKey').mockResolvedValue(status());
    const post = vi.spyOn(deploymentApi, 'issueMcpKey').mockResolvedValue(issued());
    const user = mount();
    expect((await screen.findByTestId('mcp-key-state')).textContent).toContain(
      t('settings.mcpKey.state.absent'),
    );
    expect(screen.getByTestId('mcp-key-url').textContent).toContain(URL);
    await user.click(screen.getByTestId('mcp-key-issue'));
    expect(post).toHaveBeenCalledTimes(1);
    const shown = await screen.findByTestId('mcp-key-value');
    expect((shown as HTMLInputElement).value).toBe(KEY);
    expect(screen.getByTestId('mcp-key-once').textContent).toContain(t('settings.mcpKey.once'));
    expect(screen.getByTestId('mcp-key-state').textContent).toContain(
      t('settings.mcpKey.state.present'),
    );
    await user.click(screen.getByTestId('mcp-key-done'));
    expect(screen.queryByTestId('mcp-key-value')).toBeNull();
    expect(document.body.innerHTML).not.toContain(KEY);
  });

  it('an existing key: renewing says the old one stops working; removing asks nothing more', async () => {
    vi.spyOn(deploymentApi, 'mcpKey').mockResolvedValue(
      status({ present: true, createdAt: '2026-12-28T10:00:00.000Z' }),
    );
    const post = vi.spyOn(deploymentApi, 'issueMcpKey').mockResolvedValue(issued());
    const remove = vi.spyOn(deploymentApi, 'removeMcpKey').mockResolvedValue(undefined);
    const user = mount();
    expect((await screen.findByTestId('mcp-key-state')).textContent).toContain(
      t('settings.mcpKey.state.present'),
    );
    expect(screen.getByTestId('mcp-key-issue').textContent).toContain(t('settings.mcpKey.renew'));
    expect(screen.getByTestId('mcp-key-renew-note').textContent).toContain(
      t('settings.mcpKey.renewNote'),
    );
    await user.click(screen.getByTestId('mcp-key-issue'));
    expect(post).toHaveBeenCalledTimes(1);
    await user.click(await screen.findByTestId('mcp-key-done'));
    await user.click(screen.getByTestId('mcp-key-remove'));
    expect(remove).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(screen.getByTestId('mcp-key-state').textContent).toContain(
        t('settings.mcpKey.state.absent'),
      ),
    );
  });

  it('a failed issue shows the reason and no key', async () => {
    vi.spyOn(deploymentApi, 'mcpKey').mockResolvedValue(status());
    vi.spyOn(deploymentApi, 'issueMcpKey').mockRejectedValue(new Error('olmadı'));
    const user = mount();
    await user.click(await screen.findByTestId('mcp-key-issue'));
    expect((await screen.findByTestId('mcp-key-error')).textContent).toContain(
      t('settings.mcpKey.issueFailed'),
    );
    expect(screen.queryByTestId('mcp-key-value')).toBeNull();
  });
});
