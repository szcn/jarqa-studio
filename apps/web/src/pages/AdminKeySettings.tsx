import { EXTERNAL_KEY_SCOPES } from '@studio/contracts';
import type { AdminKey, AdminKeyAction, AdminKeyScope } from '@studio/contracts';
import { useEffect, useState } from 'react';
import { ApiClientError } from '../api/client';
import { deploymentApi } from '../api/deployment';
import { Button, Chip, Input, Panel, toast } from '../ds';
import { t } from '../i18n';
import { formatDateTime } from '../lib/format';

const reasonOf = (error: unknown): string | undefined =>
  error instanceof ApiClientError && !error.isUnreachable ? error.message : undefined;

const DAYS = [7, 30, 90] as const;
type Days = (typeof DAYS)[number];
const SCOPES: readonly AdminKeyScope[] = ['vault:write', 'runs:read', 'tests:run', 'fixes:write'];

/**
 * One line of what a key did: a vault entry's name, the run that was read or (K-436) the person an
 * external system acted for. Never a value.
 */
const actionText = (action: AdminKeyAction): string =>
  action.action === 'read' || action.action === 'act'
    ? t(`settings.adminKey.action.${action.action}`, {
        time: formatDateTime(action.at),
        name: action.name,
      })
    : t(`settings.adminKey.action.${action.action}`, {
        time: formatDateTime(action.at),
        environment: action.environmentName,
        name: action.name,
      });

/**
 * K-375: "Yönetici anahtarları". An administrator issues a key for a script outside the sign-in:
 * it writes an environment's vault, (K-398) reads test runs, (K-436) lets another system of the
 * company start tests for people or (K-456) is the development agent's; each does one job. The key
 * is shown once and kept nowhere; it always has an end. Rendered only where the server says so (a
 * shared installation, an administrator).
 */
export function AdminKeySettings() {
  const [keys, setKeys] = useState<AdminKey[] | null>(null);
  const [scope, setScope] = useState<AdminKeyScope>('vault:write');
  const [days, setDays] = useState<Days>(90);
  const [fresh, setFresh] = useState<string | null>(null);
  const [freshScope, setFreshScope] = useState<AdminKeyScope>('vault:write');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    deploymentApi.adminKeys().then(
      (next) => {
        if (alive) setKeys(next.available ? next.items : null);
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, []);

  if (keys === null) return null;

  const issue = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const { key, ...made } = await deploymentApi.issueAdminKey({ scope, days });
      setKeys([made, ...keys]);
      setFresh(key);
      setFreshScope(made.scope);
      toast({ tone: 'success', title: t('settings.adminKey.issued') });
    } catch (failure) {
      const reason = reasonOf(failure);
      const title = t('settings.adminKey.issueFailed');
      setError(reason ? title + ': ' + reason : title);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (id: string) => {
    setBusy(true);
    try {
      await deploymentApi.revokeAdminKey(id);
      // The row stays, ended, with what the key did.
      setKeys(
        keys.map((key) =>
          key.id === id ? { ...key, active: false, revokedAt: new Date().toISOString() } : key,
        ),
      );
      toast({ tone: 'success', title: t('settings.adminKey.revoked') });
    } catch (failure) {
      toast({
        tone: 'failure',
        title: t('settings.adminKey.revokeFailed'),
        description: reasonOf(failure),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel flush title={t('settings.adminKey.title')}>
      <div className="flex flex-col gap-3 px-4 py-3.5" data-testid="admin-key-settings">
        <p className="text-sm text-pretty text-fg-secondary">{t('settings.adminKey.body')}</p>

        {keys.length === 0 ? (
          <p className="text-sm text-fg-muted" data-testid="admin-key-empty">
            {t('settings.adminKey.empty')}
          </p>
        ) : (
          <ul className="flex flex-col gap-2" data-testid="admin-key-list">
            {keys.map((key) => (
              <li
                key={key.id}
                className="flex flex-col gap-1 rounded-md border border-line px-3 py-2"
                data-testid="admin-key-row"
              >
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <code className="text-sm text-fg-body">{key.id}</code>
                  <span className="text-xs text-fg-muted">
                    {t(`settings.adminKey.scope.${key.scope}`)}
                  </span>
                  <span className="text-xs text-fg-muted">
                    {t('settings.adminKey.expiresAt', { time: formatDateTime(key.expiresAt) })}
                  </span>
                  <span className="text-xs text-fg-muted">
                    {key.lastUsedAt
                      ? t('settings.adminKey.lastUsedAt', { time: formatDateTime(key.lastUsedAt) })
                      : t('settings.adminKey.neverUsed')}
                  </span>
                  {key.active ? (
                    <Button
                      type="button"
                      variant="danger"
                      className="ml-auto"
                      disabled={busy}
                      onClick={() => void revoke(key.id)}
                      data-testid="admin-key-revoke"
                    >
                      {t('settings.adminKey.revoke')}
                    </Button>
                  ) : (
                    <span className="ml-auto text-xs text-fg-muted" data-testid="admin-key-ended">
                      {key.revokedAt
                        ? t('settings.adminKey.revokedAt', { time: formatDateTime(key.revokedAt) })
                        : t('settings.adminKey.expired')}
                    </span>
                  )}
                </div>
                {key.recent.length > 0 ? (
                  <ul className="flex flex-col gap-0.5" data-testid="admin-key-recent">
                    {key.recent.slice(0, 5).map((action) => (
                      <li
                        key={action.at + action.name + action.action}
                        className="text-xs text-fg-muted"
                      >
                        {actionText(action)}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </li>
            ))}
          </ul>
        )}

        {fresh !== null ? (
          <div className="flex flex-col gap-2">
            <Input
              label={t('settings.adminKey.keyLabel')}
              value={fresh}
              readOnly
              autoComplete="off"
              spellCheck={false}
              onFocus={(event) => event.target.select()}
              data-testid="admin-key-value"
            />
            <p className="text-xs text-pretty text-fg-body" data-testid="admin-key-once">
              {t(
                EXTERNAL_KEY_SCOPES.includes(freshScope)
                  ? 'settings.adminKey.onceSystem'
                  : 'settings.adminKey.once',
              )}
            </p>
            <div>
              <Button
                type="button"
                variant="primary"
                onClick={() => setFresh(null)}
                data-testid="admin-key-done"
              >
                {t('settings.adminKey.done')}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm text-fg-secondary" id="admin-key-scope">
                {t('settings.adminKey.scopeLabel')}
              </span>
              <div
                className="flex flex-wrap gap-1.5"
                role="group"
                aria-labelledby="admin-key-scope"
              >
                {SCOPES.map((option) => (
                  <Chip
                    key={option}
                    pressed={scope === option}
                    onClick={() => setScope(option)}
                    data-testid={'admin-key-scope-' + option.replace(':', '-')}
                  >
                    {t(`settings.adminKey.scope.${option}`)}
                  </Chip>
                ))}
              </div>
            </div>
            <p className="text-xs text-pretty text-fg-body" data-testid="admin-key-scope-note">
              {t(`settings.adminKey.scopeNote.${scope}`)}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm text-fg-secondary" id="admin-key-days">
                {t('settings.adminKey.daysLabel')}
              </span>
              <div className="flex gap-1.5" role="group" aria-labelledby="admin-key-days">
                {DAYS.map((option) => (
                  <Chip
                    key={option}
                    pressed={days === option}
                    onClick={() => setDays(option)}
                    data-testid={'admin-key-days-' + String(option)}
                  >
                    {t('settings.adminKey.days', { count: option })}
                  </Chip>
                ))}
              </div>
              {/* K-467: what is chosen is a pressed chip; the filled button is the action. */}
              <Button
                type="button"
                variant="primary"
                loading={busy}
                onClick={() => void issue()}
                className="ml-auto"
                data-testid="admin-key-issue"
              >
                {t('settings.adminKey.issue')}
              </Button>
            </div>
          </div>
        )}
        {error ? (
          <p className="text-xs text-failure" role="alert" data-testid="admin-key-error">
            {error}
          </p>
        ) : null}
      </div>
    </Panel>
  );
}
