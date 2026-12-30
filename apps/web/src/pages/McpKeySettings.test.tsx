import type { McpKeyIssued, McpKeyStatus } from '@studio/contracts';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deploymentApi } from '../api/deployment';
import { ToastProvider } from '../ds';
import { t } from '../i18n';
import { MCP_SERVER_NAME, mcpInstallCommand } from '../lib/mcp-install';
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

const ADD =
  'claude mcp add --scope user --transport http jarqa-studio-mcp ' +
  URL +
  ' --header "Authorization: Bearer ' +
  KEY +
  '"';
const REMOVE = 'claude mcp remove --scope user jarqa-studio-mcp';

describe('mcpInstallCommand (K-377)', () => {
  it('first key: one line, the fixed name, the address, the key; --header stays last', () => {
    expect(MCP_SERVER_NAME).toBe('jarqa-studio-mcp');
    const first = mcpInstallCommand({ url: URL, key: KEY, renewed: false });
    expect(first).toBe(ADD);
    expect(first).not.toContain('\n');
    expect(first?.endsWith('Bearer ' + KEY + '"')).toBe(true);
  });

  it('a renewed key: two lines, remove first; never joined with ; or &&', () => {
    const again = mcpInstallCommand({ url: URL, key: KEY, renewed: true });
    expect(again).toBe(REMOVE + '\n' + ADD);
    expect(again).not.toMatch(/;|&&/);
  });

  it('no address, or anything a shell would read as more than a word: no command at all', () => {
    expect(mcpInstallCommand({ url: null, key: KEY, renewed: false })).toBeNull();
    expect(mcpInstallCommand({ url: '', key: KEY, renewed: false })).toBeNull();
    for (const bad of [
      'https://studio.example.test/mcp; rm -rf x',
      'https://studio.example.test/mcp?a=1&b=2',
      'https://studio.example.test/$(id)',
      'https://studio.example.test/a b',
      'https://studio.example.test/`id`',
      'javascript:alert(1)',
      '--header',
    ])
      expect(mcpInstallCommand({ url: bad, key: KEY, renewed: false }), bad).toBeNull();
    for (const bad of ['jsk_" ; id', 'jsk_$(id)', 'a b', ''])
      expect(mcpInstallCommand({ url: URL, key: bad, renewed: false }), bad).toBeNull();
  });
});

describe('McpKeySettings: the ready command (K-377)', () => {
  const start = async (present: boolean, over: Partial<McpKeyStatus> = {}) => {
    vi.spyOn(deploymentApi, 'mcpKey').mockResolvedValue(
      status({ present, createdAt: present ? '2026-12-28T10:00:00.000Z' : null, ...over }),
    );
    vi.spyOn(deploymentApi, 'issueMcpKey').mockResolvedValue({ ...issued(), ...over });
    const user = mount();
    await user.click(await screen.findByTestId('mcp-key-issue'));
    await screen.findByTestId('mcp-key-value');
    return user;
  };
  const copyButton = () =>
    screen.getByTestId('mcp-key-command').querySelector('button') as HTMLButtonElement;

  it('first key: the one-line command, the three steps, and what to do if the name is taken', async () => {
    await start(false);
    expect(screen.getByTestId('mcp-key-command').querySelector('code')?.textContent).toBe(ADD);
    const steps = screen.getByTestId('mcp-key-steps').textContent ?? '';
    for (const key of ['prerequisite', 'step1', 'step2', 'step3'] as const)
      expect(steps).toContain(t(`settings.mcpKey.install.${key}`));
    expect(screen.getByTestId('mcp-key-command-exists').textContent).toContain(REMOVE);
    expect(screen.queryByTestId('mcp-key-command-renewed')).toBeNull();
    expect(screen.getByTestId('mcp-key-plain-note').textContent).toContain(
      t('settings.mcpKey.install.plainNote'),
    );
  });

  it('copy: the exact command goes to the clipboard and the button says so', async () => {
    const user = await start(false);
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    await user.click(copyButton());
    expect(writeText).toHaveBeenCalledWith(ADD);
    await waitFor(() => expect(copyButton().textContent).toContain(t('common.copied')));
    expect(
      screen.getByTestId('mcp-key-command').querySelector('[data-code-copy-failed]'),
    ).toBeNull();
  });

  it('copy refused by the browser: the command is left selected, with the key hint', async () => {
    const user = await start(false);
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
    await user.click(copyButton());
    await waitFor(() =>
      expect(
        screen.getByTestId('mcp-key-command').querySelector('[data-code-copy-failed]')?.textContent,
      ).toContain(t('settings.mcpKey.install.copyFailed')),
    );
    expect(copyButton().textContent).not.toContain(t('common.copied'));
    expect(window.getSelection()?.toString()).toBe(ADD);
  });

  it('a renewed key: two lines (remove, then add) and a line saying why', async () => {
    const user = await start(true);
    expect(screen.getByTestId('mcp-key-command').querySelector('code')?.textContent).toBe(
      REMOVE + '\n' + ADD,
    );
    expect(screen.getByTestId('mcp-key-command-renewed').textContent).toContain(
      t('settings.mcpKey.install.renewed'),
    );
    expect(screen.queryByTestId('mcp-key-command-exists')).toBeNull();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    await user.click(copyButton());
    expect(writeText).toHaveBeenCalledWith(REMOVE + '\n' + ADD);
  });

  it("no address: no command and no steps; the key and today's text stay", async () => {
    await start(false, { url: null });
    expect(screen.queryByTestId('mcp-key-command')).toBeNull();
    expect(screen.queryByTestId('mcp-key-steps')).toBeNull();
    expect(screen.getByTestId('mcp-key-url').textContent).toContain(
      t('settings.mcpKey.urlMissing'),
    );
    expect((screen.getByTestId('mcp-key-value') as HTMLInputElement).value).toBe(KEY);
    expect(screen.getByTestId('mcp-key-once').textContent).toContain(t('settings.mcpKey.once'));
  });

  it('after "Tamam" neither the key nor the command is anywhere in the page', async () => {
    const user = await start(true);
    expect(document.body.innerHTML).toContain('claude mcp add');
    await user.click(screen.getByTestId('mcp-key-done'));
    expect(document.body.innerHTML).not.toContain(KEY);
    expect(document.body.innerHTML).not.toContain('claude mcp');
    expect(window.getSelection()?.toString() ?? '').not.toContain(KEY);
  });
});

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
    expect(screen.getByTestId('mcp-key-once').textContent).toContain(
      t('settings.mcpKey.install.once'),
    );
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
