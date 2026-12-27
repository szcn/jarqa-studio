import {
  ClaudeAccountRefusal,
  type ClaudeAccountState,
  type ClaudeAccountStatus,
} from '@studio/contracts';
import { useState } from 'react';
import { ApiClientError } from '../api/client';
import { deploymentApi } from '../api/deployment';
import { Badge, Button, Input, Panel, toast, type Tone } from '../ds';
import { t, type MessageKey } from '../i18n';
import { formatDateTime } from '../lib/format';

const STATE_TONE: Record<ClaudeAccountState, Tone> = {
  connected: 'success',
  absent: 'neutral',
  rejected: 'failure',
  expired: 'warning',
  unreadable: 'warning',
};

/** The body text under the heading, by state. */
const STATE_BODY: Record<ClaudeAccountState, MessageKey> = {
  absent: 'settings.claude.bodyAbsent',
  connected: 'settings.claude.bodyConnected',
  rejected: 'settings.claude.bodyRejected',
  expired: 'settings.claude.bodyExpired',
  unreadable: 'settings.claude.bodyUnreadable',
};

/**
 * The reason a save failed, in one line: the server's typed refusal (`api_key` / `malformed` /
 * `expired`) mapped to our copy, else the server's own words, else "could not reach the server".
 */
function failureText(error: unknown): string {
  if (error instanceof ApiClientError) {
    const refusal = ClaudeAccountRefusal.safeParse(error.details?.[0]?.message);
    if (refusal.success) return t(`settings.claude.err.${refusal.data}` as MessageKey);
    if (!error.isUnreachable) return error.message;
  }
  return t('settings.claude.err.unreachable');
}

/**
 * FAZ 10 (K-342): "Claude hesabım". The person pastes their `claude setup-token` token once; it
 * is stored encrypted and never read back, only its status is shown. Runs the viewer starts go
 * with their own token. Rendered only in a pod (`provider.tokenRequired`); in the local install
 * there is no personal account.
 */
export function ClaudeAccountSettings({
  account,
  onChanged,
}: {
  account: ClaudeAccountStatus;
  onChanged: () => void;
}) {
  // A fresh install starts on the form; a saved account starts on its status (Değiştir opens the form).
  const [editing, setEditing] = useState(account.state === 'absent');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await deploymentApi.saveClaudeAccount({ token });
      setToken('');
      setEditing(false);
      toast({ tone: 'success', title: t('settings.claude.saved') });
      onChanged();
    } catch (failure) {
      setError(failureText(failure));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    try {
      await deploymentApi.removeClaudeAccount();
      setToken('');
      setEditing(true);
      toast({ tone: 'success', title: t('settings.claude.removed') });
      onChanged();
    } catch (failure) {
      toast({
        tone: 'failure',
        title: t('settings.claude.removeFailed'),
        description: failureText(failure),
      });
    } finally {
      setBusy(false);
    }
  };

  const connected = account.state === 'connected';

  return (
    <Panel flush title={t('settings.claude.title')}>
      <div className="flex flex-col gap-3 px-4 py-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <span data-testid="claude-account-state">
            <Badge tone={STATE_TONE[account.state]}>
              {t(`settings.claude.state.${account.state}` as MessageKey)}
            </Badge>
          </span>
          {connected && account.lastUsedAt ? (
            <span className="text-xs text-fg-muted">
              {t('settings.claude.lastUsed', { time: formatDateTime(account.lastUsedAt) })}
            </span>
          ) : connected && account.savedAt ? (
            <span className="text-xs text-fg-muted">
              {t('settings.claude.savedAt', { time: formatDateTime(account.savedAt) })}
            </span>
          ) : null}
        </div>

        <p className="text-sm text-pretty text-fg-secondary">{t(STATE_BODY[account.state])}</p>

        {editing ? (
          <form
            className="flex flex-col gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (token.trim() !== '' && !busy) void save();
            }}
          >
            <Input
              label={t('settings.claude.tokenLabel')}
              hint={error ? undefined : t('settings.claude.tokenHint')}
              error={error}
              value={token}
              onChange={(event) => {
                setToken(event.target.value);
                if (error) setError(undefined);
              }}
              placeholder={t('settings.claude.placeholder')}
              type="password"
              autoComplete="off"
              spellCheck={false}
              data-testid="claude-account-token"
            />
            <div className="flex items-center gap-2">
              <Button
                type="submit"
                variant="primary"
                loading={busy}
                disabled={token.trim() === ''}
                data-testid="claude-account-save"
              >
                {t('settings.claude.save')}
              </Button>
              {account.state !== 'absent' ? (
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setEditing(false);
                    setToken('');
                    setError(undefined);
                  }}
                >
                  {t('common.cancel')}
                </Button>
              ) : null}
            </div>
          </form>
        ) : (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              disabled={busy}
              onClick={() => setEditing(true)}
              data-testid="claude-account-change"
            >
              {t('settings.claude.change')}
            </Button>
            <Button
              type="button"
              variant="danger"
              loading={busy}
              onClick={() => void remove()}
              data-testid="claude-account-remove"
            >
              {t('settings.claude.remove')}
            </Button>
          </div>
        )}
      </div>
    </Panel>
  );
}
