import type { McpKeyStatus } from '@studio/contracts';
import { useEffect, useState } from 'react';
import { ApiClientError } from '../api/client';
import { deploymentApi } from '../api/deployment';
import { Badge, Button, Input, Panel, toast } from '../ds';
import { t } from '../i18n';
import { formatDateTime } from '../lib/format';

/** The server's own words when it gave some, else nothing (the title already says what failed). */
const reasonOf = (error: unknown): string | undefined =>
  error instanceof ApiClientError && !error.isUnreachable ? error.message : undefined;

/**
 * K-371: "MCP anahtarım". A signed-in person issues their own key for Studio's MCP server; the
 * key is shown once, right after it was issued, and is kept nowhere (not in state after "Tamam",
 * never in storage). Rendered only where the server says a key can be issued (a shared
 * installation with the MCP server beside it).
 */
export function McpKeySettings() {
  const [status, setStatus] = useState<McpKeyStatus | null>(null);
  const [key, setKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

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
      const { key: fresh, ...next } = await deploymentApi.issueMcpKey();
      setStatus(next);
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
            <Input
              label={t('settings.mcpKey.keyLabel')}
              value={key}
              readOnly
              autoComplete="off"
              spellCheck={false}
              onFocus={(event) => event.target.select()}
              data-testid="mcp-key-value"
            />
            <p className="text-xs text-pretty text-fg-body" data-testid="mcp-key-once">
              {t('settings.mcpKey.once')}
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
