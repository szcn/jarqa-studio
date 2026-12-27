import { TestPlan, type PlanScenario, type ScenarioState } from '@studio/contracts';
import { useMemo } from 'react';
import { useAgents, useSkills } from '../../api/definitionQueries';
import { Badge, StatusIndicator, type Tone } from '../../ds';
import { t, type MessageKey } from '../../i18n';
import { usePanelDraft } from '../draftsStore';
import type { WorkspacePanelProps } from '../registry';
import { planCoverage } from './context/coverage';
import { CoverageTable } from './context/CoverageTable';
import { sourceByLabel } from './knowledge/parts';
import {
  PlanKnowledgeSources,
  ScenarioKnowledge,
  type PlanKnowledgeContext,
} from './knowledge/PlanKnowledge';
import { KnowledgeUncertainties } from './knowledge/roles';
import {
  IssueList,
  Muted,
  PanelError,
  PanelLoading,
  PanelMessage,
  parseDraftJson,
  Section,
  TextList,
} from './parts';

/**
 * A scenario is designed, waiting for information, or blocked. Nothing runs in this version,
 * so there is no "passed" state to show and no `success` tone.
 */
export const SCENARIO_STATE: Record<ScenarioState, { key: MessageKey; tone: Tone }> = {
  designed: { key: 'plan.state.designed', tone: 'neutral' },
  pending: { key: 'plan.state.pending', tone: 'warning' },
  blocked: { key: 'plan.state.blocked', tone: 'failure' },
};

const RISK_TONE = { high: 'failure', medium: 'warning', low: 'neutral' } as const;
const card = 'flex flex-col gap-1.5 rounded-sm border border-line bg-panel px-3 py-2.5';

function Scenario({
  scenario,
  knowledge,
}: {
  scenario: PlanScenario;
  knowledge: PlanKnowledgeContext;
}) {
  const state = SCENARIO_STATE[scenario.state];
  return (
    <li data-scenario={scenario.id} data-state={scenario.state} className={card}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 text-sm font-medium break-words text-fg">
          <span className="font-mono text-xs text-fg-muted">{scenario.id}</span> {scenario.title}
        </span>
        <StatusIndicator tone={state.tone} label={t(state.key)} />
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge>{t(`plan.type.${scenario.type}`)}</Badge>
        <Badge>{t(`plan.priority.${scenario.priority}`)}</Badge>
        {scenario.covers.length > 0 ? (
          <span className="text-xs text-fg-muted">
            {t('plan.covers', { ids: scenario.covers.join(', ') })}
          </span>
        ) : null}
      </div>
      <ScenarioKnowledge scenario={scenario} context={knowledge} />
      {scenario.stateReason ? (
        <p className="text-sm break-words text-fg-body">
          <span className="text-fg-secondary">{t('plan.stateReason')}: </span>
          {scenario.stateReason}
        </p>
      ) : null}
      {scenario.preconditions.length > 0 ? (
        <div className="flex flex-col gap-1">
          <span className="text-xs text-fg-secondary">{t('plan.preconditions')}</span>
          <TextList items={scenario.preconditions} />
        </div>
      ) : null}
      <div className="flex flex-col gap-1">
        <span className="text-xs text-fg-secondary">{t('plan.scenarioSteps')}</span>
        <ol className="flex list-decimal flex-col gap-1 pl-5 text-sm text-fg-body">
          {scenario.steps.map((step, index) => (
            <li key={index} className="break-words">
              {step}
            </li>
          ))}
        </ol>
      </div>
      <p className="text-sm break-words text-fg-body">
        <span className="text-fg-secondary">{t('plan.expectedResult')}: </span>
        {scenario.expectedResult}
      </p>
    </li>
  );
}

function Listed({ title, items }: { title: string; items: readonly string[] }) {
  return (
    <Section title={title} count={items.length}>
      {items.length === 0 ? <Muted>{t('plan.none')}</Muted> : <TextList items={items} />}
    </Section>
  );
}

/**
 * The structured test plan the orchestrator submitted (`TestPlan`, validated by the server).
 * It is a design: scenarios are listed with the state the plan gives them and are never shown
 * as executed.
 */
export default function TestPlanPanel({ panel }: WorkspacePanelProps) {
  const state = usePanelDraft(panel, 'plan');
  const content = state.status === 'ready' ? state.draft.content : null;
  const parsed = useMemo(
    () => (content === null ? null : parseDraftJson(TestPlan, content)),
    [content],
  );
  // The library names the experts and gives each selected skill its version.
  const skills = useSkills();
  const agents = useAgents();
  const coverage = useMemo(
    () =>
      parsed?.ok === true
        ? planCoverage(parsed.value, skills.data?.items, agents.data?.items)
        : null,
    [parsed, skills.data, agents.data],
  );

  if (state.status === 'loading') return <PanelLoading />;
  if (state.status === 'error') return <PanelError error={state.error} onRetry={state.retry} />;
  if (state.status === 'none' || parsed === null) {
    return <PanelMessage title={t('plan.noPlan.title')} body={t('plan.noPlan.body')} />;
  }
  if (!parsed.ok) {
    return (
      <div className="flex flex-col gap-3 p-4" data-testid="plan-invalid">
        <PanelMessage title={t('plan.invalid.title')} body={t('plan.invalid.body')} />
        <IssueList issues={state.draft.issues} />
      </div>
    );
  }

  const plan = parsed.value;
  const { draft } = state;
  const knowledge: PlanKnowledgeContext = {
    draftId: draft.id,
    conversationId: draft.conversationId,
    sources: sourceByLabel(plan.knowledgeSources),
  };
  const counts = { designed: 0, pending: 0, blocked: 0 };
  for (const scenario of plan.scenarios) counts[scenario.state] += 1;

  return (
    <article
      data-testid="test-plan"
      data-iteration={draft.iteration}
      className="flex min-w-0 flex-col gap-5 p-4"
    >
      <header className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="min-w-0 text-base font-semibold break-words text-fg">{draft.title}</h3>
          <Badge>{t('drafts.iteration', { n: draft.iteration })}</Badge>
        </div>
        <p
          data-testid="plan-not-executed"
          className="rounded-sm border border-line bg-panel px-3 py-2 text-sm text-fg-body"
        >
          {t('plan.notExecuted')}
        </p>
        <p className="text-xs text-fg-secondary" data-testid="plan-counts">
          {t('plan.counts', counts)}
        </p>
      </header>
      <IssueList issues={draft.issues} />

      <Section title={t('plan.taskUnderstanding')}>
        <p className="text-sm break-words whitespace-pre-wrap text-fg-body">
          {plan.taskUnderstanding}
        </p>
      </Section>

      {coverage === null ? null : (
        <Section title={t('context.coverage.planTitle')} count={coverage.length}>
          <CoverageTable
            rows={coverage}
            label={t('context.coverage.planTitle')}
            scenarioHeading={t('context.coverage.scenario')}
          />
          <p className="text-xs text-fg-muted" data-testid="coverage-note">
            {t(
              skills.isError || agents.isError
                ? 'context.coverage.libraryError'
                : 'context.coverage.planNote',
            )}
          </p>
        </Section>
      )}

      <Section title={t('plan.requirements')} count={plan.requirements.length}>
        <ul className="flex flex-col gap-2">
          {plan.requirements.map((requirement) => (
            <li key={requirement.id} className={card}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-xs text-fg-muted">{requirement.id}</span>
                <Badge tone={requirement.testable ? 'neutral' : 'warning'}>
                  {t(requirement.testable ? 'plan.testable' : 'plan.notTestable')}
                </Badge>
              </div>
              <p className="text-sm break-words text-fg-body">{requirement.text}</p>
              {requirement.ambiguity ? (
                <p className="text-sm break-words text-fg-body">
                  <span className="text-fg-secondary">{t('plan.ambiguity')}: </span>
                  {requirement.ambiguity}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      </Section>

      <Listed title={t('plan.inScope')} items={plan.scope.inScope} />
      <Listed title={t('plan.outOfScope')} items={plan.scope.outOfScope} />
      <Section title={t('plan.assumptions')} count={plan.assumptions.length}>
        {plan.assumptions.length === 0 ? (
          <Muted>{t('plan.none')}</Muted>
        ) : (
          <>
            <TextList items={plan.assumptions} />
            <p className="text-xs text-fg-muted">{t('plan.assumptionsNote')}</p>
          </>
        )}
      </Section>
      <Listed title={t('plan.requiredInformation')} items={plan.requiredInformation} />

      <Section title={t('plan.selected')}>
        <dl className="flex flex-col gap-1.5 text-sm">
          {(
            [
              ['plan.selectedAgents', plan.selectedAgents],
              ['plan.selectedSkills', plan.selectedSkills],
            ] as const
          ).map(([key, names]) => (
            <div key={key} className="flex flex-wrap items-baseline gap-2">
              <dt className="text-fg-secondary">{t(key)}:</dt>
              <dd className="font-mono text-xs break-all text-fg-body">
                {names.length === 0 ? t('plan.none') : names.join(', ')}
              </dd>
            </div>
          ))}
        </dl>
      </Section>

      <Section title={t('plan.scenarios')} count={plan.scenarios.length}>
        <ul className="flex flex-col gap-2" data-testid="plan-scenarios">
          {plan.scenarios.map((scenario) => (
            <Scenario key={scenario.id} scenario={scenario} knowledge={knowledge} />
          ))}
        </ul>
      </Section>

      {plan.knowledgeSources === undefined || plan.knowledgeSources.length === 0 ? null : (
        <PlanKnowledgeSources
          sources={plan.knowledgeSources}
          conversationId={draft.conversationId}
        />
      )}
      <KnowledgeUncertainties items={plan.knowledgeUncertainties ?? []} />

      <Listed title={t('plan.preconditions')} items={plan.preconditions} />
      <Listed title={t('plan.dependencies')} items={plan.dependencies} />
      <Section title={t('plan.verificationStrategy')}>
        <p className="text-sm break-words whitespace-pre-wrap text-fg-body">
          {plan.verificationStrategy}
        </p>
      </Section>
      <Listed title={t('plan.evidenceRequirements')} items={plan.evidenceRequirements} />
      <Section title={t('plan.risks')} count={plan.risks.length}>
        {plan.risks.length === 0 ? (
          <Muted>{t('plan.none')}</Muted>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {plan.risks.map((risk, index) => (
              <li key={index} className="flex items-start gap-2 text-sm text-fg-body">
                <Badge tone={RISK_TONE[risk.level]}>{t(`plan.risk.${risk.level}`)}</Badge>
                <span className="min-w-0 break-words">{risk.text}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </article>
  );
}
