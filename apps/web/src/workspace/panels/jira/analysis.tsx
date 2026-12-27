import type { JiraRiskAssessment, JiraTestScope, JiraTestScopeItem } from '@studio/contracts';
import { Badge } from '../../../ds';
import { t } from '../../../i18n';
import { Muted, Section } from '../parts';
import { RISK_TONE, riskScore, type AnalysisState } from './model';
import { JiraFrame, JiraPlain } from './parts';

/*
 * Test scope and risk (FAZ 7 wave 2). Both are computed by the server from the stored read with
 * fixed rules (no model); the panel only draws the answer. Their texts quote the issue (a
 * criterion, a component name, a priority), so they are drawn as Jira text: plain, framed.
 */

/** Why there is nothing to show: no conversation holds this issue, or the figures are another read's. */
function Unavailable({ state }: { state: Exclude<AnalysisState['state'], 'ready'> }) {
  return (
    <p className="text-sm text-fg-muted" data-testid="jira-analysis-none" data-state={state}>
      {t(state === 'none' ? 'jira.panel.analysis.none' : 'jira.panel.analysis.otherRead')}
    </p>
  );
}

function ScopeItems({
  items,
  testId,
  label,
}: {
  items: readonly JiraTestScopeItem[];
  testId: string;
  label: string;
}) {
  return (
    <JiraFrame label={label}>
      <ul className="flex min-w-0 flex-col gap-2" data-testid={testId} aria-label={label}>
        {items.map((item, index) => (
          <li
            key={`${index}:${item.source}:${item.ref}`}
            data-testid="jira-scope-item"
            data-source={item.source}
            className="flex min-w-0 flex-col gap-0.5"
          >
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-fg-muted">
              <span>{t(`jira.panel.scope.source.${item.source}`)}</span>
              {/* A description statement has no reference of its own. */}
              {item.source === 'description' || item.ref === item.text ? null : (
                <JiraPlain text={item.ref} className="font-mono break-all text-fg-muted" />
              )}
              {item.criterionIds.filter((id) => id !== item.ref).length === 0 ? null : (
                <span className="font-mono break-all">
                  {t('jira.panel.scope.criteria', {
                    ids: item.criterionIds.filter((id) => id !== item.ref).join(', '),
                  })}
                </span>
              )}
            </span>
            <JiraPlain text={item.text} className="text-sm" />
          </li>
        ))}
      </ul>
    </JiraFrame>
  );
}

function ScopeBody({ scope }: { scope: JiraTestScope }) {
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="jira-scope">
      <div className="flex min-w-0 flex-col gap-1.5">
        <h5 className="kicker text-fg-muted">
          {t('jira.panel.scope.inScope', { n: scope.inScope.length })}
        </h5>
        {scope.inScope.length === 0 ? (
          <Muted>{t('jira.panel.scope.noInScope')}</Muted>
        ) : (
          <ScopeItems
            items={scope.inScope}
            testId="jira-scope-in"
            label={t('jira.panel.scope.inScopeLabel')}
          />
        )}
      </div>
      <div className="flex min-w-0 flex-col gap-1.5">
        <h5 className="kicker text-fg-muted">
          {t('jira.panel.scope.outOfScope', { n: scope.outOfScope.length })}
        </h5>
        {scope.outOfScope.length === 0 ? (
          <Muted>{t('jira.panel.scope.noOutOfScope')}</Muted>
        ) : (
          <ScopeItems
            items={scope.outOfScope}
            testId="jira-scope-out"
            label={t('jira.panel.scope.outOfScopeLabel')}
          />
        )}
      </div>
      {scope.basis.length === 0 ? null : (
        <div className="flex min-w-0 flex-col gap-1.5">
          <h5 className="kicker text-fg-muted">{t('jira.panel.scope.basis')}</h5>
          <JiraFrame label={t('jira.panel.scope.basisLabel')}>
            <ul className="flex min-w-0 flex-col gap-1" data-testid="jira-scope-basis">
              {scope.basis.map((fact, index) => (
                <li
                  key={`${index}:${fact.source}`}
                  className="flex min-w-0 flex-wrap gap-x-2 text-sm"
                >
                  <span className="text-xs text-fg-muted">
                    {t(`jira.panel.scope.source.${fact.source}`)}
                  </span>
                  <JiraPlain text={fact.detail} />
                </li>
              ))}
            </ul>
          </JiraFrame>
        </div>
      )}
    </div>
  );
}

export function ScopeSection({ analysis }: { analysis: AnalysisState }) {
  return (
    <Section title={t('jira.panel.scope.title')}>
      <p className="text-xs text-fg-muted">{t('jira.panel.analysis.note')}</p>
      {analysis.state === 'ready' ? (
        <ScopeBody scope={analysis.analysis.scope} />
      ) : (
        <Unavailable state={analysis.state} />
      )}
    </Section>
  );
}

/** The level in words with the score it comes from; the colour is never the only signal. */
export function RiskLevel({ risk }: { risk: JiraRiskAssessment }) {
  const score = riskScore(risk);
  return (
    <span
      className="flex min-w-0 flex-wrap items-center gap-2"
      data-testid="jira-risk-level"
      data-level={risk.level}
      data-score={score}
    >
      <Badge tone={RISK_TONE[risk.level]}>{t(`jira.panel.risk.level.${risk.level}`)}</Badge>
      <span className="text-sm text-fg-body">{t('jira.panel.risk.score', { score })}</span>
    </span>
  );
}

function RiskBody({ risk }: { risk: JiraRiskAssessment }) {
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="jira-risk">
      <RiskLevel risk={risk} />
      {risk.factors.length === 0 ? (
        <Muted>{t('jira.panel.risk.noFactors')}</Muted>
      ) : (
        <JiraFrame label={t('jira.panel.risk.factorsLabel')}>
          <ul
            className="flex min-w-0 flex-col gap-1.5"
            data-testid="jira-risk-factors"
            aria-label={t('jira.panel.risk.factors')}
          >
            {risk.factors.map((factor, index) => (
              <li
                key={`${index}:${factor.code}`}
                data-testid="jira-risk-factor"
                data-code={factor.code}
                data-weight={factor.weight}
                className="flex min-w-0 flex-col gap-0.5"
              >
                <span className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-fg-muted">
                  <span className="font-medium text-fg-secondary">
                    {t(`jira.panel.risk.factor.${factor.code}`)}
                  </span>
                  <span className="font-mono">
                    {t('jira.panel.risk.weight', { weight: factor.weight })}
                  </span>
                </span>
                <JiraPlain text={factor.detail} className="text-sm" />
              </li>
            ))}
          </ul>
        </JiraFrame>
      )}
    </div>
  );
}

export function RiskSection({ analysis }: { analysis: AnalysisState }) {
  return (
    <Section title={t('jira.panel.risk.title')}>
      <p className="text-xs text-fg-muted">{t('jira.panel.risk.note')}</p>
      {analysis.state === 'ready' ? (
        <RiskBody risk={analysis.analysis.risk} />
      ) : (
        <Unavailable state={analysis.state} />
      )}
    </Section>
  );
}
