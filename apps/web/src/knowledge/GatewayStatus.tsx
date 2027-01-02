import type { KnowledgeBankStatesResponse, KnowledgeGatewayStatus } from '@studio/contracts';
import type { ReactNode } from 'react';
import { readFailureText } from '../api/readFailure';
import { Badge, Button, Panel, Skeleton, StatusIndicator, type Tone } from '../ds';
import { t, type MessageKey } from '../i18n';
import { formatDateTime, formatDuration, formatNumber } from '../lib/format';
import { attachedSummary } from './AttachedBanks';
import { errorCodeText, hindsightHealth, LLM_PROFILE, PRIVACY_MODE } from './labels';

/**
 * Is knowledge available? `/health` answers without the key, so the status alone cannot say
 * yes: "Kullanılabilir" needs a keyed request that succeeded (`bankStates.key`). Until that
 * answer is here the screen says it is checking; a refused key is said as that.
 */
export type GatewayAvailability =
  'off' | 'unavailable' | 'checking' | 'key-rejected' | 'unchecked' | 'available';

export function gatewayAvailability(
  status: KnowledgeGatewayStatus,
  bankStates: KnowledgeBankStatesResponse | null | undefined,
): GatewayAvailability {
  if (!status.enabled) return 'off';
  if (!status.available) return 'unavailable';
  if (bankStates === undefined) return 'checking';
  if (bankStates === null || bankStates.key === 'unreachable') return 'unchecked';
  return bankStates.key === 'rejected' ? 'key-rejected' : 'available';
}

const AVAILABILITY: Record<GatewayAvailability, { labelKey: MessageKey; tone: Tone }> = {
  off: { labelKey: 'knowledge.overview.knowledgeOff', tone: 'neutral' },
  unavailable: { labelKey: 'knowledge.overview.unavailable', tone: 'failure' },
  checking: { labelKey: 'knowledge.overview.keyChecking', tone: 'running' },
  'key-rejected': { labelKey: 'knowledge.overview.keyRejected', tone: 'failure' },
  unchecked: { labelKey: 'knowledge.overview.keyUnchecked', tone: 'warning' },
  available: { labelKey: 'knowledge.overview.available', tone: 'success' },
};

function Item({ label, testId, children }: { label: string; testId: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="text-sm text-fg" data-testid={testId}>
        {children}
      </dd>
    </div>
  );
}

export interface GatewayStatusPanelProps {
  /** undefined while the first read is on its way. */
  status: KnowledgeGatewayStatus | undefined;
  /**
   * The keyed check and the attached banks' real counts (their own read): undefined while on
   * their way, null when they could not be read.
   */
  bankStates?: KnowledgeBankStatesResponse | null;
  /** The read failed (and nothing was read before). */
  error?: unknown;
  onRetry?(): void;
  rechecking?: boolean;
}

/**
 * FAZ 7.4 overview: the gateway as the server reports it (numbers and codes only): is
 * knowledge available, the local model (profile verified local or not), the processing of the
 * sources (runs in progress, failing sources, last sync), the permitted banks, the default
 * privacy mode and the limits. Read-only.
 */
export function GatewayStatusPanel({
  status,
  bankStates,
  error,
  onRetry,
  rechecking,
}: GatewayStatusPanelProps) {
  const recheck = onRetry ? (
    <Button
      size="sm"
      variant="ghost"
      loading={rechecking}
      onClick={onRetry}
      data-testid="knowledge-gateway-recheck"
    >
      {t('knowledge.hindsight.recheck')}
    </Button>
  ) : undefined;

  if (status === undefined) {
    const failure = error !== undefined && error !== null ? readFailureText(error) : null;
    return (
      <Panel
        title={t('knowledge.overview.gatewayTitle')}
        data-testid="knowledge-gateway"
        data-state={failure ? 'error' : 'loading'}
        aria-busy={failure ? undefined : 'true'}
        actions={failure ? recheck : undefined}
      >
        {failure ? (
          <p
            className="text-sm whitespace-pre-line text-failure"
            role="alert"
            data-testid="knowledge-gateway-error"
          >
            {t('knowledge.overview.gatewayError')}
            {'\n'}
            {failure.summary}
            {failure.detail ? `\n${failure.detail}` : ''}
          </p>
        ) : (
          <div role="status" aria-label={t('knowledge.overview.gatewayLoading')}>
            <Skeleton className="h-3 w-80 max-w-full" />
          </div>
        )}
      </Panel>
    );
  }

  const health = hindsightHealth(status.health, status.profileReadable);
  const { sync, limits } = status;
  const availability = gatewayAvailability(status, bankStates);
  const attached = status.banks.filter((bank) => bank.origin === 'attached').length;
  const profileUnreadable = status.profileReadable === false;
  return (
    <Panel
      title={t('knowledge.overview.gatewayTitle')}
      data-testid="knowledge-gateway"
      data-state={availability}
      actions={recheck}
    >
      {/* A container of its own: the facts follow the card's width (see `ProfileCard`). */}
      <div className="@container flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
          <StatusIndicator
            tone={AVAILABILITY[availability].tone}
            label={t(AVAILABILITY[availability].labelKey)}
            pulse={availability === 'checking'}
            data-testid="knowledge-gateway-availability"
          />
          <StatusIndicator tone={health.tone} label={t(health.labelKey)} />
          {status.version ? (
            <span className="font-mono text-xs text-fg-muted">
              {t('knowledge.hindsight.version', { version: status.version })}
            </span>
          ) : null}
          {status.error ? (
            <span className="text-xs text-failure" data-testid="knowledge-gateway-error-code">
              {errorCodeText(status.error)}
            </span>
          ) : null}
          <span className="text-xs text-fg-muted">
            {t('knowledge.hindsight.checkedAt')}{' '}
            <time dateTime={status.checkedAt}>{formatDateTime(status.checkedAt)}</time>
          </span>
        </div>
        {availability === 'unavailable' ? (
          <p className="text-sm text-warning" data-testid="knowledge-gateway-unavailable">
            {t('knowledge.overview.unavailableNote')}
          </p>
        ) : null}
        <dl className="grid grid-cols-2 gap-x-6 gap-y-3 @xl:grid-cols-3">
          <Item label={t('knowledge.overview.localModel')} testId="knowledge-gateway-local">
            <span className="flex flex-wrap items-center gap-1.5">
              {t(LLM_PROFILE[status.profile].labelKey)}
              {profileUnreadable ? (
                <Badge>{t('knowledge.overview.profileUnreadable')}</Badge>
              ) : (
                <Badge tone={status.profileVerifiedLocal ? 'success' : 'warning'}>
                  {status.profileVerifiedLocal
                    ? t('knowledge.overview.localVerified')
                    : t('knowledge.overview.localNotVerified')}
                </Badge>
              )}
            </span>
          </Item>
          <Item label={t('knowledge.overview.processing')} testId="knowledge-gateway-processing">
            <span
              className="flex flex-col gap-0.5 text-xs"
              data-active-runs={sync.activeRuns}
              data-failed={sync.failedSources}
            >
              {attached > 0 ? (
                <span data-testid="knowledge-gateway-attached" data-attached={attached}>
                  {attachedSummary(attached, bankStates)}
                </span>
              ) : null}
              {/* With ready-made banks and no source of its own, "0 kaynak · 0 belge" would
                  read as "no knowledge": the banks' line above is what this install holds. */}
              {attached > 0 && sync.sources === 0 ? null : (
                <span data-testid="knowledge-gateway-sources">
                  {t('knowledge.overview.sourcesValue', {
                    count: formatNumber(sync.sources),
                    enabled: formatNumber(sync.enabledSources),
                  })}{' '}
                  · {formatNumber(sync.documents)} {t('knowledge.overview.documentCount')}
                </span>
              )}
              <span>
                {t('knowledge.overview.activeRuns')}: {formatNumber(sync.activeRuns)}
              </span>
              <span className={sync.failedSources > 0 ? 'text-failure' : undefined}>
                {t('knowledge.overview.failedSources')}: {formatNumber(sync.failedSources)}
              </span>
            </span>
          </Item>
          <Item label={t('knowledge.overview.lastSync')} testId="knowledge-gateway-last-sync">
            {sync.lastSyncAt === null ? (
              t('knowledge.overview.never')
            ) : (
              <time dateTime={sync.lastSyncAt}>{formatDateTime(sync.lastSyncAt)}</time>
            )}
          </Item>
          <Item label={t('knowledge.overview.permittedBanks')} testId="knowledge-gateway-banks">
            {formatNumber(status.banks.length)}
          </Item>
          <Item label={t('knowledge.overview.defaultMode')} testId="knowledge-gateway-mode">
            <span data-value={status.defaults.privacyMode}>
              {t(PRIVACY_MODE[status.defaults.privacyMode].labelKey)}
            </span>
          </Item>
          <Item label={t('knowledge.overview.limits')} testId="knowledge-gateway-limits">
            <span className="text-xs">
              {t('knowledge.overview.limitsValue', {
                recall: formatDuration(limits.recallTimeoutMs),
                reflect: formatDuration(limits.reflectTimeoutMs),
                budget: formatNumber(limits.queryBudget),
                cache: formatDuration(limits.cacheTtlMs),
              })}
            </span>
          </Item>
        </dl>
        <p className="text-xs text-pretty text-fg-muted" data-testid="knowledge-gateway-local-note">
          {status.codePolicy?.external
            ? t(`knowledge.overview.codeExternalNote.${status.codePolicy.generator}`)
            : t('knowledge.overview.localNote')}
        </p>
      </div>
    </Panel>
  );
}
