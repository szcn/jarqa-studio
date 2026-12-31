import type { McpKeyStatus } from '@studio/contracts';
import { useEffect, useRef, useState } from 'react';
import { ApiClientError } from '../api/client';
import { deploymentApi } from '../api/deployment';
import { deviceBridgeApi } from '../api/deviceBridge';
import { Badge, Button, CodeBlock, Input, Panel, Tab, TabList, TabPanel, Tabs, toast } from '../ds';
import { t } from '../i18n';
import { formatDateTime } from '../lib/format';
import {
  bridgeInstallCommand,
  bridgeInstallCommandWindows,
  MCP_REMOVE_COMMAND,
  mcpInstallCommand,
} from '../lib/mcp-install';
import { currentOs } from '../lib/os';

/** The server's own words when it gave some, else nothing (the title already says what failed). */
const reasonOf = (error: unknown): string | undefined =>
  error instanceof ApiClientError && !error.isUnreachable ? error.message : undefined;

/**
 * K-371: "MCP anahtarım". A signed-in person issues their own key for Studio's MCP server; the
 * key is shown once, right after it was issued, and is kept nowhere (not in state after "Tamam",
 * never in storage). Rendered only where the server says a key can be issued (a shared
 * installation with the MCP server beside it).
 *
 * K-377: with the key, the ready command that adds the server to Claude Code. It is built here
 * from the key in state and goes when the key goes; a renewed key gets the two-line form.
 *
 * K-379: "Bilgisayarını bağla", the one line that installs the device bridge on the person's
 * computer. It carries no key (the script asks for it), so it stays on screen whenever the
 * server gives the script's address; the Claude Code command moved under "Elle kurulum".
 */
export function McpKeySettings() {
  const [status, setStatus] = useState<McpKeyStatus | null>(null);
  const [key, setKey] = useState<string | null>(null);
  /** The key on screen replaced an earlier one: the name is already taken in Claude Code. */
  const [renewed, setRenewed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  /** Address of the bridge's install script; null until known, or where there is none. */
  const [installMac, setInstallMac] = useState<string | null>(null);
  const [installWindows, setInstallWindows] = useState<string | null>(null);
  const [keyCopy, setKeyCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  const keyField = useRef<HTMLDivElement>(null);
  const available = status?.available === true;

  useEffect(() => {
    if (!available) return;
    let alive = true;
    deviceBridgeApi.deviceBridge().then(
      (view) => {
        if (!alive) return;
        setInstallMac(view.available ? view.installMac : null);
        setInstallWindows(view.available ? view.installWindows : null);
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [available]);

  useEffect(() => {
    if (keyCopy !== 'copied') return;
    const timer = setTimeout(() => setKeyCopy('idle'), 1600);
    return () => clearTimeout(timer);
  }, [keyCopy]);

  useEffect(() => {
    let alive = true;
    deploymentApi.mcpKey().then(
      (next) => {
        if (alive) setStatus(next);
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, []);

  if (status === null || !status.available) return null;

  const issue = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const had = status.present;
      const { key: fresh, ...next } = await deploymentApi.issueMcpKey();
      setStatus(next);
      setRenewed(had);
      setKeyCopy('idle');
      setKey(fresh);
      toast({ tone: 'success', title: t('settings.mcpKey.issued') });
    } catch (failure) {
      const reason = reasonOf(failure);
      const title = t('settings.mcpKey.issueFailed');
      setError(reason ? title + ': ' + reason : title);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await deploymentApi.removeMcpKey();
      setKey(null);
      setStatus({ ...status, present: false, createdAt: null });
      toast({ tone: 'success', title: t('settings.mcpKey.removed') });
    } catch (failure) {
      toast({
        tone: 'failure',
        title: t('settings.mcpKey.removeFailed'),
        description: reasonOf(failure),
      });
    } finally {
      setBusy(false);
    }
  };

  const copyKey = async () => {
    if (key === null) return;
    try {
      await navigator.clipboard.writeText(key);
      setKeyCopy('copied');
    } catch {
      // Refused by the browser: the key is left selected so the person's own shortcut works.
      keyField.current?.querySelector('input')?.select();
      setKeyCopy('failed');
    }
  };

  const command = key === null ? null : mcpInstallCommand({ url: status.url, key, renewed });
  const bridgeCommand = bridgeInstallCommand(installMac);
  const windowsCommand = bridgeInstallCommandWindows(installWindows);
  // The command is pasted on the computer the person sits at: its tab is the one open first.
  const firstTab = currentOs() === 'windows' ? 'windows' : 'mac';
  const bridge =
    bridgeCommand === null ? null : (
      <section className="flex flex-col gap-2" data-testid="mcp-key-bridge">
        <h3 className="text-sm font-medium text-fg">{t('settings.mcpKey.bridge.title')}</h3>
        <Tabs defaultValue={firstTab} className="flex min-w-0 flex-col gap-2">
          <div className="flex h-8 items-stretch border-b border-line-subtle">
            <TabList aria-label={t('settings.mcpKey.bridge.tabsLabel')}>
              <Tab value="mac">{t('settings.mcpKey.bridge.mac')}</Tab>
              <Tab value="windows">{t('settings.mcpKey.bridge.windows')}</Tab>
            </TabList>
          </div>
          <TabPanel value="mac" className="flex flex-col gap-2">
            <div data-testid="mcp-key-bridge-command">
              <CodeBlock
                code={bridgeCommand}
                label={t('settings.mcpKey.bridge.commandLabel')}
                copyLabel={t('common.copy')}
                copiedLabel={t('common.copied')}
                copyFailedLabel={t('settings.mcpKey.bridge.copyFailed')}
              />
            </div>
            <p className="text-xs text-pretty text-fg-secondary" data-testid="mcp-key-bridge-asks">
              {t('settings.mcpKey.bridge.asksKey')}
            </p>
          </TabPanel>
          <TabPanel value="windows" className="flex flex-col gap-2">
            {windowsCommand === null ? (
              <p className="text-sm text-fg-muted" data-testid="mcp-key-bridge-windows">
                {t('settings.mcpKey.bridge.windowsSoon')}
              </p>
            ) : (
              <div className="flex flex-col gap-2" data-testid="mcp-key-bridge-windows">
                <div data-testid="mcp-key-bridge-windows-command">
                  <CodeBlock
                    code={windowsCommand}
                    label={t('settings.mcpKey.bridge.windowsCommandLabel')}
                    copyLabel={t('common.copy')}
                    copiedLabel={t('common.copied')}
                    copyFailedLabel={t('settings.mcpKey.bridge.windowsCopyFailed')}
                  />
                </div>
                <ol
                  className="flex list-decimal flex-col gap-1 pl-5 text-sm text-pretty text-fg-body"
                  data-testid="mcp-key-bridge-windows-steps"
                >
                  <li>{t('settings.mcpKey.bridge.windowsStep1')}</li>
                  <li>{t('settings.mcpKey.bridge.windowsStep2')}</li>
                  <li>{t('settings.mcpKey.bridge.windowsStep3')}</li>
                </ol>
                <p
                  className="text-xs text-pretty text-fg-secondary"
                  data-testid="mcp-key-bridge-windows-new"
                >
                  {t('settings.mcpKey.bridge.windowsNew')}
                </p>
              </div>
            )}
          </TabPanel>
        </Tabs>
        <p className="text-xs text-pretty text-fg-muted" data-testid="mcp-key-bridge-desktop">
          {t('settings.mcpKey.bridge.desktopPermission')}
        </p>
      </section>
    );

  return (
    <Panel flush title={t('settings.mcpKey.title')}>
      <div className="flex flex-col gap-3 px-4 py-3.5" data-testid="mcp-key-settings">
        <div className="flex flex-wrap items-center gap-2">
          <span data-testid="mcp-key-state">
            <Badge tone={status.present ? 'success' : 'neutral'}>
              {t(status.present ? 'settings.mcpKey.state.present' : 'settings.mcpKey.state.absent')}
            </Badge>
          </span>
          {status.present && status.createdAt ? (
            <span className="text-xs text-fg-muted">
              {t('settings.mcpKey.createdAt', { time: formatDateTime(status.createdAt) })}
            </span>
          ) : null}
        </div>

        <p className="text-sm text-pretty text-fg-secondary">{t('settings.mcpKey.body')}</p>

        <p className="text-sm break-all text-fg-body" data-testid="mcp-key-url">
          {status.url ? (
            <>
              <span className="text-fg-muted">{t('settings.mcpKey.urlLabel')}: </span>
              <code>{status.url}</code>
            </>
          ) : (
            <span className="text-fg-muted">{t('settings.mcpKey.urlMissing')}</span>
          )}
        </p>

        {key !== null ? (
          <div className="flex flex-col gap-2">
            <div className="flex items-end gap-2" ref={keyField}>
              <div className="min-w-0 flex-1">
                <Input
                  label={t('settings.mcpKey.keyLabel')}
                  value={key}
                  readOnly
                  autoComplete="off"
                  spellCheck={false}
                  onFocus={(event) => event.target.select()}
                  data-testid="mcp-key-value"
                />
              </div>
              <Button
                type="button"
                aria-label={t('settings.mcpKey.copyKey')}
                onClick={() => void copyKey()}
                data-testid="mcp-key-copy"
              >
                <span aria-live="polite">
                  {t(keyCopy === 'copied' ? 'common.copied' : 'common.copy')}
                </span>
              </Button>
            </div>
            {keyCopy === 'failed' ? (
              <p
                className="text-xs text-pretty text-warning"
                role="status"
                data-testid="mcp-key-copy-failed"
              >
                {t('settings.mcpKey.copyKeyFailed')}
              </p>
            ) : null}
            {bridge}
            {command !== null ? (
              <section className="flex flex-col gap-2" data-testid="mcp-key-manual">
                <h3 className="text-sm font-medium text-fg">{t('settings.mcpKey.manualTitle')}</h3>
                <div
                  className="flex flex-col gap-1 text-sm text-pretty text-fg-body"
                  data-testid="mcp-key-steps"
                >
                  <p className="text-xs text-fg-muted">
                    {t('settings.mcpKey.install.prerequisite')}
                  </p>
                  <ol className="flex list-decimal flex-col gap-1 pl-5">
                    <li>{t('settings.mcpKey.install.step1')}</li>
                    <li>{t('settings.mcpKey.install.step2')}</li>
                    <li>{t('settings.mcpKey.install.step3')}</li>
                  </ol>
                </div>
                <div data-testid="mcp-key-command">
                  <CodeBlock
                    code={command}
                    label={t('settings.mcpKey.install.commandLabel')}
                    copyLabel={t('common.copy')}
                    copiedLabel={t('common.copied')}
                    copyFailedLabel={t('settings.mcpKey.install.copyFailed')}
                  />
                </div>
                {renewed ? (
                  <p
                    className="text-xs text-pretty text-fg-secondary"
                    data-testid="mcp-key-command-renewed"
                  >
                    {t('settings.mcpKey.install.renewed')}
                  </p>
                ) : (
                  <p
                    className="text-xs text-pretty text-fg-secondary"
                    data-testid="mcp-key-command-exists"
                  >
                    {t('settings.mcpKey.install.exists')} <code>{MCP_REMOVE_COMMAND}</code>
                  </p>
                )}
                <p className="text-xs text-pretty text-fg-muted" data-testid="mcp-key-plain-note">
                  {t('settings.mcpKey.install.plainNote')}
                </p>
              </section>
            ) : null}
            <p className="text-xs text-pretty text-fg-body" data-testid="mcp-key-once">
              {t(command !== null ? 'settings.mcpKey.install.once' : 'settings.mcpKey.once')}
            </p>
            <div>
              <Button
                type="button"
                variant="primary"
                onClick={() => setKey(null)}
                data-testid="mcp-key-done"
              >
                {t('settings.mcpKey.done')}
              </Button>
            </div>
          </div>
        ) : (
          <>
            {bridge}
            {status.present ? (
              <p className="text-xs text-pretty text-fg-muted" data-testid="mcp-key-renew-note">
                {t('settings.mcpKey.renewNote')}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                {...(status.present ? {} : { variant: 'primary' as const })}
                loading={busy}
                onClick={() => void issue()}
                data-testid="mcp-key-issue"
              >
                {t(status.present ? 'settings.mcpKey.renew' : 'settings.mcpKey.issue')}
              </Button>
              {status.present ? (
                <Button
                  type="button"
                  variant="danger"
                  disabled={busy}
                  onClick={() => void remove()}
                  data-testid="mcp-key-remove"
                >
                  {t('settings.mcpKey.remove')}
                </Button>
              ) : null}
            </div>
          </>
        )}
        {error ? (
          <p className="text-xs text-failure" role="alert" data-testid="mcp-key-error">
            {error}
          </p>
        ) : null}
      </div>
    </Panel>
  );
}
