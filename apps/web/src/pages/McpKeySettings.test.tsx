import {
  deviceBridgeText,
  type DeviceBridgeView,
  type McpKeyIssued,
  type McpKeyStatus,
} from '@studio/contracts';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deploymentApi } from '../api/deployment';
import { deviceBridgeApi } from '../api/deviceBridge';
import { ToastProvider } from '../ds';
import { t } from '../i18n';
import {
  bridgeInstallCommand,
  bridgeInstallCommandWindows,
  MCP_SERVER_NAME,
  mcpInstallCommand,
} from '../lib/mcp-install';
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

const INSTALL_MAC = 'https://studio.example.test/api/device-bridge/install/mac';
const BRIDGE = '/bin/zsh -c "$(curl -fsSL ' + INSTALL_MAC + ')"';
const INSTALL_WINDOWS = 'https://studio.example.test/api/device-bridge/install/windows';
const BRIDGE_WINDOWS = 'irm ' + INSTALL_WINDOWS + ' | iex';
const bridgeView = (over: Partial<DeviceBridgeView> = {}): DeviceBridgeView => ({
  available: true,
  code: 'not_connected',
  message: deviceBridgeText('not_connected'),
  computers: [],
  installMac: INSTALL_MAC,
  installWindows: INSTALL_WINDOWS,
  ...over,
});

/** What the browser says its computer is; jsdom's own answer follows the machine the tests run on. */
const onPlatform = (platform: string) =>
  Object.defineProperty(navigator, 'platform', { value: platform, configurable: true });

// Unless a test says otherwise this installation offers no device bridge (K-379), and the
// person sits at a Mac.
beforeEach(() => {
  onPlatform('MacIntel');
  vi.spyOn(deviceBridgeApi, 'deviceBridge').mockResolvedValue(
    bridgeView({ available: false, installMac: null, installWindows: null }),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  // Back to jsdom's own getter on the prototype.
  delete (navigator as { platform?: string }).platform;
});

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

describe('McpKeySettings: "Bilgisayarını bağla" (K-379)', () => {
  const bridgeCode = () =>
    screen.getByTestId('mcp-key-bridge-command').querySelector('code')?.textContent;
  const withBridge = (over: Partial<DeviceBridgeView> = {}, present = false) => {
    vi.spyOn(deploymentApi, 'mcpKey').mockResolvedValue(
      status({ present, createdAt: present ? '2026-12-28T10:00:00.000Z' : null }),
    );
    vi.spyOn(deploymentApi, 'issueMcpKey').mockResolvedValue(issued());
    vi.spyOn(deviceBridgeApi, 'deviceBridge').mockResolvedValue(bridgeView(over));
    return mount();
  };

  it('the command is one line built from the address; anything unsafe gives none', () => {
    expect(bridgeInstallCommand(INSTALL_MAC)).toBe(BRIDGE);
    expect(BRIDGE).not.toContain('\n');
    expect(bridgeInstallCommand(null)).toBeNull();
    for (const bad of [
      INSTALL_MAC + '?key=1',
      INSTALL_MAC + '; id',
      INSTALL_MAC + ')" && id "$(',
      'https://studio.example.test/$(id)',
      'javascript:alert(1)',
      '',
    ])
      expect(bridgeInstallCommand(bad), bad).toBeNull();
  });

  it('shown without a key on screen: the Mac command, its copy, and that it asks for the key', async () => {
    const user = withBridge({}, true);
    expect(await screen.findByTestId('mcp-key-bridge')).toBeTruthy();
    // K-417: one line on where Claude Desktop's own tool permission is set.
    expect(screen.getByTestId('mcp-key-bridge-desktop').textContent).toBe(
      'Claude Desktop araçlar için izin sorarsa: Ayarlar > Bağlayıcılar > jarqa-studio-mcp > araç izinleri > Always allow.',
    );
    expect(screen.queryByTestId('mcp-key-value')).toBeNull();
    expect(screen.getByRole('heading', { name: t('settings.mcpKey.bridge.title') })).toBeTruthy();
    expect(bridgeCode()).toBe(BRIDGE);
    expect(screen.getByTestId('mcp-key-bridge-asks').textContent).toBe(
      t('settings.mcpKey.bridge.asksKey'),
    );
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    await user.click(
      screen.getByTestId('mcp-key-bridge-command').querySelector('button') as HTMLButtonElement,
    );
    expect(writeText).toHaveBeenCalledWith(BRIDGE);
  });

  it('with the key on screen the bridge command still carries no key', async () => {
    const user = withBridge();
    await user.click(await screen.findByTestId('mcp-key-issue'));
    await screen.findByTestId('mcp-key-value');
    expect(bridgeCode()).toBe(BRIDGE);
    expect(screen.getByTestId('mcp-key-bridge').innerHTML).not.toContain(KEY);
    expect(screen.getByTestId('mcp-key-bridge').textContent).not.toContain('jsk_');
    // K-377's command is still there, as it was, under its own heading.
    const manual = screen.getByTestId('mcp-key-manual');
    expect(manual.textContent).toContain(t('settings.mcpKey.manualTitle'));
    expect(screen.getByTestId('mcp-key-command').querySelector('code')?.textContent).toBe(ADD);
    expect(manual.contains(screen.getByTestId('mcp-key-command'))).toBe(true);
    expect(manual.contains(screen.getByTestId('mcp-key-bridge'))).toBe(false);
    // "Tamam" takes the key away and leaves the bridge command.
    await user.click(screen.getByTestId('mcp-key-done'));
    expect(document.body.innerHTML).not.toContain(KEY);
    expect(bridgeCode()).toBe(BRIDGE);
  });

  it('no install address (or no bridge here): the block is not drawn at all', async () => {
    const user = withBridge({ installMac: null });
    await user.click(await screen.findByTestId('mcp-key-issue'));
    await screen.findByTestId('mcp-key-value');
    expect(screen.queryByTestId('mcp-key-bridge')).toBeNull();
    expect(screen.queryByText(t('settings.mcpKey.bridge.title'))).toBeNull();
    expect(document.body.innerHTML).not.toContain('curl');
  });

  it('a bridge that is not offered here gives no block even with an address', async () => {
    const get = vi
      .spyOn(deviceBridgeApi, 'deviceBridge')
      .mockResolvedValue(bridgeView({ available: false }));
    vi.spyOn(deploymentApi, 'mcpKey').mockResolvedValue(status());
    mount();
    await screen.findByTestId('mcp-key-issue');
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(screen.queryByTestId('mcp-key-bridge')).toBeNull();
  });

  it('the Windows command is one line built from the address; anything unsafe gives none', () => {
    expect(bridgeInstallCommandWindows(INSTALL_WINDOWS)).toBe(BRIDGE_WINDOWS);
    expect(bridgeInstallCommandWindows(null)).toBeNull();
    for (const bad of [
      'https://studio.example.test/x; rm -rf ~',
      'https://studio.example.test/$(whoami)',
      'https://studio.example.test/a|b',
      "https://studio.example.test/a'b",
      'javascript:alert(1)',
    ])
      expect(bridgeInstallCommandWindows(bad), bad).toBeNull();
  });

  it('Windows is a tab of its own: the command, three steps, and that it is new', async () => {
    const user = withBridge();
    await screen.findByTestId('mcp-key-bridge');
    expect(screen.queryByTestId('mcp-key-bridge-windows')).toBeNull();
    await user.click(screen.getByRole('tab', { name: t('settings.mcpKey.bridge.windows') }));
    // The Mac command is gone from the screen; the Windows one is what the copy button gives.
    expect(screen.queryByTestId('mcp-key-bridge-command')).toBeNull();
    const command = screen.getByTestId('mcp-key-bridge-windows-command');
    expect(command.querySelector('code')?.textContent).toBe(BRIDGE_WINDOWS);
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
    await user.click(command.querySelector('button') as HTMLButtonElement);
    expect(writeText).toHaveBeenCalledWith(BRIDGE_WINDOWS);
    const steps = within(screen.getByTestId('mcp-key-bridge-windows-steps')).getAllByRole(
      'listitem',
    );
    expect(steps.map((step) => step.textContent)).toEqual([
      'Başlat’a “Windows PowerShell” yaz, Enter.',
      'Komutu yapıştır, Enter.',
      'Sorunca anahtarını yapıştır (Ctrl + V), Enter.',
    ]);
    expect(screen.getByTestId('mcp-key-bridge-windows-new').textContent).toBe(
      'Windows kurulumu yeni. Takılırsan aşağıdaki “Elle kurulum” Claude Code’u bağlar.',
    );
    // No key in it, ever.
    expect(screen.getByTestId('mcp-key-bridge').textContent).not.toContain('jsk_');
  });

  it('Mac and Windows are tabs; without a Windows address it says only that it is coming', async () => {
    const user = withBridge({ installWindows: null });
    await screen.findByTestId('mcp-key-bridge');
    expect(
      screen.getByRole('tablist', { name: t('settings.mcpKey.bridge.tabsLabel') }),
    ).toBeTruthy();
    const mac = screen.getByRole('tab', { name: t('settings.mcpKey.bridge.mac') });
    const windows = screen.getByRole('tab', { name: t('settings.mcpKey.bridge.windows') });
    expect(mac.getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByTestId('mcp-key-bridge-windows')).toBeNull();
    await user.click(windows);
    expect(windows.getAttribute('aria-selected')).toBe('true');
    const panel = screen.getByRole('tabpanel');
    expect(panel.textContent).toBe(t('settings.mcpKey.bridge.windowsSoon'));
    expect(panel.textContent).toContain('yakında');
    expect(screen.queryByTestId('mcp-key-bridge-command')).toBeNull();
  });

  it('in a browser on Windows the Windows tab is the one open first (Düzeltme 8)', async () => {
    onPlatform('Win32');
    const user = withBridge();
    await screen.findByTestId('mcp-key-bridge');
    const mac = screen.getByRole('tab', { name: t('settings.mcpKey.bridge.mac') });
    const windows = screen.getByRole('tab', { name: t('settings.mcpKey.bridge.windows') });
    expect(windows.getAttribute('aria-selected')).toBe('true');
    expect(mac.getAttribute('aria-selected')).toBe('false');
    expect(
      screen.getByTestId('mcp-key-bridge-windows-command').querySelector('code')?.textContent,
    ).toBe(BRIDGE_WINDOWS);
    expect(screen.queryByTestId('mcp-key-bridge-command')).toBeNull();
    // The Mac command is one click away.
    await user.click(mac);
    expect(screen.getByTestId('mcp-key-bridge-command').querySelector('code')?.textContent).toBe(
      BRIDGE,
    );
    expect(screen.queryByTestId('mcp-key-bridge-windows')).toBeNull();
  });

  it('the key has its own copy button: the key alone goes to the clipboard', async () => {
    const user = withBridge();
    await user.click(await screen.findByTestId('mcp-key-issue'));
    await screen.findByTestId('mcp-key-value');
    const copy = screen.getByRole('button', { name: t('settings.mcpKey.copyKey') });
    expect(copy).toBe(screen.getByTestId('mcp-key-copy'));
    expect(copy.textContent).toBe(t('common.copy'));
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    await user.click(copy);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(KEY);
    await waitFor(() => expect(copy.textContent).toBe(t('common.copied')));
    expect(screen.queryByTestId('mcp-key-copy-failed')).toBeNull();
  });

  it('key copy refused by the browser: the key is left selected and the page says so', async () => {
    const user = withBridge();
    await user.click(await screen.findByTestId('mcp-key-issue'));
    const field = (await screen.findByTestId('mcp-key-value')) as HTMLInputElement;
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
    await user.click(screen.getByTestId('mcp-key-copy'));
    expect((await screen.findByTestId('mcp-key-copy-failed')).textContent).toBe(
      t('settings.mcpKey.copyKeyFailed'),
    );
    expect(field.selectionStart).toBe(0);
    expect(field.selectionEnd).toBe(KEY.length);
    expect(screen.getByTestId('mcp-key-copy').textContent).toBe(t('common.copy'));
  });
});
