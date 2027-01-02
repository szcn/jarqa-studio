import type { KnowledgeHealth } from '@studio/contracts';
import { useId, useState } from 'react';
import { Badge, Button, Panel, StatusIndicator } from '../ds';
import { t } from '../i18n';
import { formatDateTime } from '../lib/format';
import { errorCodeText, hindsightHealth, LLM_PROFILE, radioLabel } from './labels';

/**
 * Hindsight's health and the model profile Studio accepts as active, on one line.
 * `null` means the health was not read: it is shown as unknown, never as healthy.
 */
export function HindsightBadge({ health }: { health: KnowledgeHealth | null }) {
  const status = health?.status ?? 'unknown';
  const info = hindsightHealth(status, health?.profileReadable);
  const profile = health?.profile?.active ?? 'unknown';
  // Where the profile is never read there is none to name ("Bilinmiyor" would look like a fault).
  const profileUnreadable = health?.profileReadable === false;
  return (
    <div
      className="flex flex-wrap items-center gap-x-3 gap-y-1.5"
      data-testid="knowledge-hindsight"
      data-health={status}
      data-profile={profile}
    >
      <StatusIndicator
        variant="pill"
        tone={info.tone}
        label={t('knowledge.hindsight.summary', { state: t(info.labelKey) })}
        data-testid="knowledge-hindsight-health"
      />
      {profileUnreadable ? null : (
        <span className="text-xs text-fg-secondary" data-testid="knowledge-hindsight-profile">
          {t('knowledge.hindsight.profileLabel')}:{' '}
          <span className="text-fg">{t(LLM_PROFILE[profile].labelKey)}</span>
        </span>
      )}
      {health?.version ? (
        <span className="font-mono text-xs text-fg-muted">
          {t('knowledge.hindsight.version', { version: health.version })}
        </span>
      ) : null}
    </div>
  );
}

type Declared = 'local' | 'subscription';

/** One fact of the health card: a line in a narrow card, a column in a wide one. */
const fact =
  'flex min-h-10 items-center justify-between gap-4 py-2 @lg:min-h-0 @lg:flex-col @lg:items-start @lg:justify-start @lg:gap-0.5 @lg:py-0';

export interface ProfileCardProps {
  health: KnowledgeHealth | null;
  /** Saves the owner's declaration. Studio never changes Hindsight's own profile. */
  onDeclare?(declared: Declared): void;
  declaring?: boolean;
  /** Why the last declaration was not saved. */
  declareError?: string | null;
  onRecheck?(): void;
  rechecking?: boolean;
}

/**
 * The health card: is the knowledge service reachable, and which LLM profile does it run with.
 * Hindsight does not say its profile, so three values are shown apart: what the owner declared
 * here, what Studio observed, and whether the two agree (`verified`) or contradict each other
 * (`mismatch`). `local_only` content is imported only while the profile is verified local.
 */
export function ProfileCard({
  health,
  onDeclare,
  declaring,
  declareError,
  onRecheck,
  rechecking,
}: ProfileCardProps) {
  const name = useId();
  const profile = health?.profile ?? null;
  const [choice, setChoice] = useState<Declared | null>(null);
  const chosen: Declared = choice ?? profile?.declared ?? 'local';
  const status = health?.status ?? 'unknown';
  const info = hindsightHealth(status, health?.profileReadable);
  // A shared installation, or the probe is off: the profile is never read here. Not a warning.
  const profileUnreadable = health?.profileReadable === false;
  return (
    <Panel
      title={t('knowledge.hindsight.cardTitle')}
      data-testid="knowledge-health"
      data-status={status}
      data-verified={profile?.verified ? 'true' : 'false'}
      data-mismatch={profile?.mismatch ? 'true' : 'false'}
      data-profile-readable={profileUnreadable ? 'false' : 'true'}
      actions={
        onRecheck ? (
          <Button
            size="sm"
            variant="ghost"
            loading={rechecking}
            onClick={onRecheck}
            data-testid="knowledge-health-recheck"
          >
            {t('knowledge.hindsight.recheck')}
          </Button>
        ) : undefined
      }
    >
      {/* A container of its own: the card is a third of the overview and the whole reading
          column of the settings, so the facts follow the card's width, not the page's. */}
      <div className="@container flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
          <StatusIndicator
            tone={info.tone}
            label={t(info.labelKey)}
            data-testid="knowledge-health-state"
          />
          {profileUnreadable && status !== 'down' ? (
            <span
              className="min-w-0 text-xs text-pretty text-fg-secondary"
              data-testid="knowledge-profile-unreadable"
            >
              {t('knowledge.overview.profileUnreadableNote')}
            </span>
          ) : null}
          {health?.version ? (
            <span className="font-mono text-xs text-fg-muted">
              {t('knowledge.hindsight.version', { version: health.version })}
            </span>
          ) : null}
          {health?.error ? (
            <span className="text-xs text-failure" data-testid="knowledge-health-error">
              {errorCodeText(health.error)}
            </span>
          ) : null}
          {health ? (
            <span className="text-xs text-fg-muted">
              {t('knowledge.hindsight.checkedAt')}{' '}
              <time dateTime={health.checkedAt}>{formatDateTime(health.checkedAt)}</time>
            </span>
          ) : null}
        </div>
        {/* In a narrow card each fact is a line (name left, value right); in a wide one they
            stand side by side. */}
        <dl className="flex flex-col divide-y divide-line-subtle border-y border-line-subtle @lg:grid @lg:grid-cols-4 @lg:gap-x-6 @lg:divide-y-0 @lg:border-y-0">
          <div className={fact}>
            <dt className="text-xs text-fg-muted">{t('knowledge.hindsight.active')}</dt>
            <dd className="text-sm text-fg" data-testid="knowledge-profile-active">
              {t(LLM_PROFILE[profile?.active ?? 'unknown'].labelKey)}
            </dd>
          </div>
          <div className={fact}>
            <dt className="text-xs text-fg-muted">{t('knowledge.hindsight.declared')}</dt>
            <dd
              className="text-sm text-fg"
              data-testid="knowledge-profile-declared"
              data-value={profile?.declared ?? 'none'}
            >
              {profile?.declared
                ? t(LLM_PROFILE[profile.declared].labelKey)
                : t('knowledge.hindsight.notDeclared')}
            </dd>
          </div>
          <div className={fact}>
            <dt className="text-xs text-fg-muted">{t('knowledge.hindsight.observed')}</dt>
            <dd
              className="text-sm text-fg"
              data-testid="knowledge-profile-observed"
              data-value={profile?.observed ?? 'unknown'}
            >
              {t(LLM_PROFILE[profile?.observed ?? 'unknown'].labelKey)}
            </dd>
          </div>
          <div className={fact}>
            <dt className="text-xs text-fg-muted">{t('knowledge.hindsight.verification')}</dt>
            <dd className="text-sm" data-testid="knowledge-profile-verified">
              {profileUnreadable ? (
                <Badge>{t('knowledge.overview.profileUnreadable')}</Badge>
              ) : (
                <Badge
                  tone={profile?.verified ? 'success' : profile?.mismatch ? 'failure' : 'warning'}
                >
                  {profile?.verified
                    ? t('knowledge.hindsight.verified')
                    : profile?.mismatch
                      ? t('knowledge.hindsight.mismatch')
                      : t('knowledge.hindsight.notVerified')}
                </Badge>
              )}
            </dd>
          </div>
        </dl>
        {profile?.mismatch ? (
          <p className="text-sm text-warning" role="alert" data-testid="knowledge-profile-mismatch">
            {t(
              health?.codePolicy?.external
                ? 'knowledge.hindsight.mismatchNoteCodeExternal'
                : 'knowledge.hindsight.mismatchNote',
            )}
          </p>
        ) : null}
        {onDeclare ? (
          <div className="flex flex-col gap-1.5">
            <fieldset className="flex min-w-0 flex-col gap-1.5" disabled={declaring}>
              <legend className="mb-1.5 text-sm font-medium text-fg">
                {t('knowledge.hindsight.declareLabel')}
              </legend>
              <div className="flex flex-wrap items-center gap-1.5">
                {(['local', 'subscription'] as const).map((value) => (
                  <label key={value} className={radioLabel}>
                    <input
                      type="radio"
                      name={name}
                      value={value}
                      checked={chosen === value}
                      onChange={() => setChoice(value)}
                      className="size-3.5 shrink-0 accent-brand"
                      data-testid={`knowledge-profile-${value}`}
                    />
                    {t(LLM_PROFILE[value].labelKey)}
                  </label>
                ))}
                <Button
                  loading={declaring}
                  onClick={() => onDeclare(chosen)}
                  data-testid="knowledge-profile-declare"
                >
                  {t('knowledge.hindsight.declare')}
                </Button>
              </div>
            </fieldset>
            <p className="text-xs text-pretty text-fg-muted" data-testid="knowledge-profile-note">
              {t(
                health?.codePolicy?.external
                  ? 'knowledge.hindsight.declareNoteCodeExternal'
                  : 'knowledge.hindsight.declareNote',
              )}
            </p>
            {declareError ? (
              <p
                className="text-sm whitespace-pre-line text-failure"
                role="alert"
                data-testid="knowledge-profile-error"
              >
                {declareError}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
    </Panel>
  );
}
