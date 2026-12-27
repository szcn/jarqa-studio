import {
  EXPERT_ROLES,
  ExpertRole,
  type AgentPerformance,
  type AgentSelectionRationale,
} from '@studio/contracts';
import { useState, type ReactNode } from 'react';
import { Badge } from '../ds';
import { t } from '../i18n';
import { formatDateTime, formatDuration, formatNumber } from '../lib/format';

/*
 * FAZ 8 §6 (W2): why an agent was chosen, short and plain. `rationale.summary` is the one line
 * always shown; the criteria behind it open on request. There is no score anywhere (K-045): the
 * criteria are facts from the definitions and the performance is counts the server verified.
 * Without verified runs the performance says "henüz veri yok" and nothing is estimated.
 *
 * Standalone so that any place that shows a chosen agent can mount it: the task selection panel
 * (`SelectedAgent.rationale`) and the graph panels (`GraphTask.rationale`, W1).
 */

/** The §5 roles an agent fills (`EXPERT_ROLES`); one agent may fill two (evidence + report). */
export function expertRolesOf(agentId: string): ExpertRole[] {
  return ExpertRole.options.filter((role) => EXPERT_ROLES[role].agentId === agentId);
}

export function ExpertRoleBadges({ agentId }: { agentId: string }) {
  const roles = expertRolesOf(agentId);
  if (roles.length === 0) return null;
  return (
    <span className="inline-flex flex-wrap gap-1" data-testid="expert-roles">
      {roles.map((role) => (
        <span key={role} data-role={role}>
          <Badge>{t(`agentRationale.expertRole.${role}`)}</Badge>
        </span>
      ))}
    </span>
  );
}

/** No verified run in the window is the same as no data: nothing to say about the agent yet. */
export const hasPerformanceData = (
  performance: AgentPerformance | null,
): performance is AgentPerformance => performance !== null && performance.runs.total > 0;

export function PerformanceLine({ performance }: { performance: AgentPerformance | null }) {
  if (!hasPerformanceData(performance)) {
    return (
      <p className="text-xs text-fg-secondary" data-testid="agent-performance" data-state="none">
        {t('agentRationale.performance.title')}:{' '}
        <span className="text-fg-muted">{t('agentRationale.performance.noData')}</span>
      </p>
    );
  }
  const { runs, cases, reviews, window, medianDurationMs } = performance;
  const n = (value: number) => formatNumber(value);
  return (
    <div
      className="flex flex-col gap-0.5 text-xs text-fg-secondary"
      data-testid="agent-performance"
      data-state="data"
    >
      <p className="font-medium">{t('agentRationale.performance.title')}</p>
      <p data-testid="agent-performance-runs">
        {t('agentRationale.performance.runs', {
          total: n(runs.total),
          completed: n(runs.completed),
          failed: n(runs.failed),
          cancelled: n(runs.cancelled),
          interrupted: n(runs.interrupted),
        })}
      </p>
      {cases.total === 0 ? null : (
        <p data-testid="agent-performance-cases">
          {t('agentRationale.performance.cases', {
            total: n(cases.total),
            passed: n(cases.passed),
            failed: n(cases.failed),
            inconclusive: n(cases.inconclusive),
            blocked: n(cases.blocked),
            error: n(cases.error),
            retracted: n(cases.retracted),
          })}
        </p>
      )}
      {reviews.confirmed + reviews.disputed + reviews.inconclusive === 0 ? null : (
        <p data-testid="agent-performance-reviews">
          {t('agentRationale.performance.reviews', {
            confirmed: n(reviews.confirmed),
            disputed: n(reviews.disputed),
            inconclusive: n(reviews.inconclusive),
          })}
        </p>
      )}
      <p className="text-fg-muted">
        {medianDurationMs === null
          ? null
          : `${t('agentRationale.performance.median', { duration: formatDuration(medianDurationMs) })} · `}
        {window.from === null
          ? t('agentRationale.performance.windowOpen', { to: formatDateTime(window.to) })
          : t('agentRationale.performance.window', {
              from: formatDateTime(window.from),
              to: formatDateTime(window.to),
            })}
      </p>
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
      <dt className="text-xs text-fg-secondary">{label}:</dt>
      <dd className="min-w-0 text-xs break-words text-fg-body">{children}</dd>
    </div>
  );
}

const list = (items: readonly string[]) =>
  items.length === 0 ? t('agentRationale.empty') : items.join(', ');

function Details({ rationale }: { rationale: AgentSelectionRationale }) {
  const { capabilities, model, tools, environment, permissions, skills } = rationale;
  return (
    <dl className="flex flex-col gap-1" data-testid="agent-rationale-details">
      <Fact label={t('agentRationale.taskTypes')}>
        {list(rationale.taskTypes.map((type) => t(`agents.taskType.${type}`)))}
      </Fact>
      {rationale.domain === null ? null : (
        <Fact label={t('agentRationale.domain')}>{rationale.domain}</Fact>
      )}
      <Fact label={t('agentRationale.capabilities')}>
        {list(capabilities.matched.map((cap) => t(`agents.capability.${cap}`)))}
      </Fact>
      {capabilities.missing.length === 0 ? null : (
        <Fact label={t('agentRationale.missingCapabilities')}>
          <span className="text-warning">
            {list(capabilities.missing.map((cap) => t(`agents.capability.${cap}`)))}
          </span>
        </Fact>
      )}
      <Fact label={t('agentRationale.model')}>
        <span data-testid="agent-rationale-model" data-fit={model.fit}>
          {[model.provider, model.model].filter((part) => part !== null).join(' · ')}
          {model.provider === null && model.model === null ? '' : ' — '}
          <span className={model.fit === 'unsupported' ? 'text-warning' : undefined}>
            {t(`agentRationale.modelFit.${model.fit}`)}
          </span>
        </span>
      </Fact>
      <Fact label={t('agentRationale.tools')}>
        <span className="font-mono">{list(tools.granted)}</span>
      </Fact>
      {tools.missing.length === 0 ? null : (
        <Fact label={t('agentRationale.missingTools')}>
          <span className="font-mono text-warning">{list(tools.missing)}</span>
        </Fact>
      )}
      <Fact label={t('agentRationale.environment')}>
        {t(`agentRationale.environmentStatus.${environment.status}`)}
        {environment.environmentId === null ? null : (
          <span className="font-mono text-fg-muted"> {environment.environmentId}</span>
        )}
      </Fact>
      <Fact label={t('agentRationale.permissions')}>
        {t(permissions.writes ? 'agentRationale.writes' : 'agentRationale.readOnly')}
        {permissions.needsApproval ? ` · ${t('agentRationale.needsApproval')}` : null}
        {permissions.knowledge === true ? ` · ${t('agentRationale.knowledgeAccess')}` : null}
      </Fact>
      <Fact label={t('agentRationale.skills')}>
        <span className="font-mono">{list(skills.compatible)}</span>
      </Fact>
      {skills.incompatible.length === 0 ? null : (
        <Fact label={t('agentRationale.incompatibleSkills')}>
          <span className="text-warning">
            {skills.incompatible
              .map((skill) => `${skill.name} (${t(`agentRationale.skillReason.${skill.reason}`)})`)
              .join(', ')}
          </span>
        </Fact>
      )}
    </dl>
  );
}

export interface AgentRationaleProps {
  /** `SelectedAgent.rationale` (absent before FAZ 8) or `GraphTask.rationale` (null). */
  rationale: AgentSelectionRationale | null | undefined;
  /** The user replaced the suggested agent; `previousAgentId` is the suggestion. */
  override?: { previousAgentId: string; at: string } | null;
}

export function AgentRationale({ rationale, override }: AgentRationaleProps) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="agent-rationale">
      {override === null || override === undefined ? null : (
        <p className="text-xs text-fg-secondary" data-testid="agent-rationale-override">
          {t('agentRationale.overridden', { agent: override.previousAgentId })}
        </p>
      )}
      {rationale === null || rationale === undefined ? (
        <p
          className="text-xs text-fg-muted"
          data-testid="agent-rationale-summary"
          data-state="none"
        >
          {t('agentRationale.none')}
        </p>
      ) : (
        <>
          <p className="text-sm break-words text-fg-body" data-testid="agent-rationale-summary">
            <span className="text-fg-secondary">{t('agentRationale.title')}: </span>
            {rationale.summary}
          </p>
          <PerformanceLine performance={rationale.performance} />
          <div>
            <button
              type="button"
              aria-expanded={open}
              data-testid="agent-rationale-toggle"
              onClick={() => setOpen((value) => !value)}
              className="rounded-xs text-xs text-brand-text underline underline-offset-2"
            >
              {t(open ? 'agentRationale.hideDetails' : 'agentRationale.details')}
            </button>
          </div>
          {open ? (
            <>
              <Details rationale={rationale} />
              <p className="text-xs text-fg-muted">{t('agentRationale.noScore')}</p>
            </>
          ) : null}
        </>
      )}
    </div>
  );
}
