import { TaskSelection, type MatchSignal, type StepExecutability } from '@studio/contracts';
import { useMemo } from 'react';
import { Badge, Button, StatusIndicator, type Tone } from '../../ds';
import { AgentRationale, ExpertRoleBadges } from '../../graph/AgentRationale';
import { SelectionAgentChange } from '../../graph/SelectionAgentChange';
import { t, type MessageKey } from '../../i18n';
import { openDraftPanel, usePanelDraft } from '../draftsStore';
import type { WorkspacePanelProps } from '../registry';
import { usePanelWorkspace } from '../store';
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

/** Never `success`: a step that can run has not run. */
export const EXECUTABILITY: Record<StepExecutability, { key: MessageKey; tone: Tone }> = {
  ready: { key: 'selection.executability.ready', tone: 'neutral' },
  pending: { key: 'selection.executability.pending', tone: 'warning' },
  blocked: { key: 'selection.executability.blocked', tone: 'failure' },
};

/** The matched criteria behind a choice. They are facts from the definitions, not a score. */
function Signals({ signals }: { signals: readonly MatchSignal[] }) {
  if (signals.length === 0) return null;
  return (
    <ul aria-label={t('selection.signals')} className="flex flex-wrap gap-1.5">
      {signals.map((signal, index) => (
        <li
          key={`${index}:${signal.criterion}:${signal.value}`}
          className="rounded-xs border border-line bg-panel px-1.5 py-0.5 text-xs text-fg-secondary"
        >
          {t(`selection.criteria.${signal.criterion}`)}:{' '}
          <span className="font-mono text-fg-body">{signal.value}</span>
        </li>
      ))}
    </ul>
  );
}

const card = 'flex flex-col gap-1.5 rounded-sm border border-line bg-panel px-3 py-2.5';

/**
 * The automatic choice for a task: agents, skills, why each was chosen, what is missing, the
 * steps and what the user still has to provide. Shown exactly as the orchestrator returned it
 * (`TaskSelection`); there is no ranking or score anywhere, because none exists.
 */
export default function TaskSelectionPanel({ panel }: WorkspacePanelProps) {
  const workspace = usePanelWorkspace();
  const state = usePanelDraft(panel, 'selection');
  const content = state.status === 'ready' ? state.draft.content : null;
  const parsed = useMemo(
    () => (content === null ? null : parseDraftJson(TaskSelection, content)),
    [content],
  );

  if (state.status === 'loading') return <PanelLoading />;
  if (state.status === 'error') return <PanelError error={state.error} onRetry={state.retry} />;
  if (state.status === 'none' || parsed === null) {
    return <PanelMessage title={t('selection.none.title')} body={t('selection.none.body')} />;
  }
  if (!parsed.ok) {
    return (
      <div className="flex flex-col gap-3 p-4" data-testid="selection-invalid">
        <PanelMessage title={t('selection.invalid.title')} body={t('selection.invalid.body')} />
        <IssueList issues={state.draft.issues} />
      </div>
    );
  }

  const selection = parsed.value;
  const agentName = (id: string) =>
    selection.agents.find((agent) => agent.agentId === id)?.name ?? id;

  return (
    <article data-testid="task-selection" className="flex min-w-0 flex-col gap-5 p-4">
      <header className="flex flex-col gap-2">
        <h3 className="text-base font-semibold text-fg">{t('selection.title')}</h3>
        <p className="text-sm break-words text-fg-body">{selection.task}</p>
        <div className="flex flex-wrap items-center gap-2">
          {/* I-UX #436: identifiers are not Turkish words; no dotted İ when upper-cased. */}
          <Badge>
            <span lang="en">{selection.taskType}</span>
          </Badge>
          {selection.domain ? (
            <Badge>
              <span lang="en">{selection.domain}</span>
            </Badge>
          ) : null}
          {selection.mode ? <Badge>{t(`agentRationale.mode.${selection.mode}`)}</Badge> : null}
        </div>
        {selection.summary ? (
          <p className="text-sm break-words text-fg-secondary">{selection.summary}</p>
        ) : null}
        {selection.graphId ? (
          <div>
            <Button
              size="sm"
              onClick={() => {
                const graphId = selection.graphId!;
                const state = workspace.getState();
                const open = state.findPanel('multi_agent', { graphId });
                if (open) state.focusPanel(open.id, { by: 'user' });
                else state.openPanel({ kind: 'multi_agent', target: { graphId } });
              }}
              data-testid="selection-open-graph"
            >
              {t('graph.open')}
            </Button>
          </div>
        ) : null}
        <p className="text-xs text-fg-muted">{t('selection.noScores')}</p>
      </header>

      <Section title={t('selection.agents')} count={selection.agents.length}>
        {selection.agents.length === 0 ? <Muted>{t('selection.noAgents')}</Muted> : null}
        <ul className="flex flex-col gap-2" data-testid="selection-agents">
          {selection.agents.map((agent) => (
            <li key={agent.agentId} className={card}>
              <div className="flex flex-wrap items-baseline gap-2">
                <span className="text-sm font-medium text-fg">{agent.name}</span>
                <span className="font-mono text-xs text-fg-muted">{agent.agentId}</span>
                <ExpertRoleBadges agentId={agent.agentId} />
              </div>
              {agent.responsibility ? (
                <p className="text-sm break-words text-fg-body">
                  <span className="text-fg-secondary">{t('selection.responsibility')}: </span>
                  {agent.responsibility}
                </p>
              ) : null}
              <p className="text-sm break-words text-fg-body">
                <span className="text-fg-secondary">{t('selection.reason')}: </span>
                {agent.reason}
              </p>
              <Signals signals={agent.signals} />
              {agent.rationale === undefined && !agent.override ? null : (
                <AgentRationale rationale={agent.rationale} override={agent.override} />
              )}
              {/* Paket B: only a single-agent selection is changed here; a graph's on the graph. */}
              {selection.mode === 'single_agent' ? (
                <SelectionAgentChange selection={selection} agentId={agent.agentId} />
              ) : null}
            </li>
          ))}
        </ul>
      </Section>

      <Section title={t('selection.skills')} count={selection.skills.length}>
        {selection.skills.length === 0 ? <Muted>{t('selection.noSkills')}</Muted> : null}
        <ul className="flex flex-col gap-2" data-testid="selection-skills">
          {selection.skills.map((skill) => (
            <li key={skill.skill} className={card}>
              <div className="flex flex-wrap items-baseline gap-2">
                <span className="text-sm font-medium text-fg">{skill.title}</span>
                <span className="font-mono text-xs text-fg-muted">{skill.skill}</span>
              </div>
              <p className="text-sm break-words text-fg-body">
                <span className="text-fg-secondary">{t('selection.reason')}: </span>
                {skill.reason}
              </p>
              {skill.agents.length > 0 ? (
                <p className="text-xs break-words text-fg-secondary">
                  {t('selection.usedBy', { agents: skill.agents.map(agentName).join(', ') })}
                </p>
              ) : null}
              <Signals signals={skill.signals} />
            </li>
          ))}
        </ul>
      </Section>

      <Section
        title={t('selection.missing')}
        count={selection.missingCapabilities.length + selection.missingSkills.length}
      >
        {selection.missingCapabilities.length + selection.missingSkills.length === 0 ? (
          <Muted>{t('selection.noMissing')}</Muted>
        ) : (
          <ul className="flex flex-col gap-2" data-testid="selection-missing">
            {selection.missingCapabilities.map((missing, index) => (
              <li key={`capability:${index}`} className={card}>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone="warning">{t('selection.missingCapability')}</Badge>
                  <span className="font-mono text-xs break-all text-fg-body">
                    {missing.capability}
                  </span>
                </div>
                <p className="text-sm break-words text-fg-body">{missing.impact}</p>
              </li>
            ))}
            {selection.missingSkills.map((missing) => {
              const { draftId } = missing;
              return (
                <li key={`skill:${missing.name}`} className={card}>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="warning">{t('selection.missingSkill')}</Badge>
                    <span className="font-mono text-xs break-all text-fg-body">{missing.name}</span>
                  </div>
                  <p className="text-sm break-words text-fg-body">{missing.purpose}</p>
                  {draftId === null ? (
                    <p className="text-xs text-fg-muted">{t('selection.noDraft')}</p>
                  ) : (
                    <div>
                      <Button
                        size="sm"
                        onClick={() =>
                          openDraftPanel(
                            { id: draftId, kind: 'skill', title: missing.name },
                            { store: workspace },
                          )
                        }
                      >
                        {t('selection.openDraft')}
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Section>

      <Section title={t('selection.steps')} count={selection.steps.length}>
        {selection.steps.length === 0 ? <Muted>{t('selection.noSteps')}</Muted> : null}
        <ol className="flex flex-col gap-2" data-testid="selection-steps">
          {selection.steps.map((step, index) => {
            const exec = EXECUTABILITY[step.executability];
            return (
              <li key={index} data-executability={step.executability} className={card}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 text-sm font-medium break-words text-fg">
                    {index + 1}. {step.title}
                  </span>
                  <StatusIndicator tone={exec.tone} label={t(exec.key)} />
                </div>
                {step.agentId ? (
                  <p className="text-xs text-fg-secondary">{agentName(step.agentId)}</p>
                ) : null}
                {step.note ? <p className="text-sm break-words text-fg-body">{step.note}</p> : null}
              </li>
            );
          })}
        </ol>
        <p className="text-xs text-fg-muted">{t('selection.stepsNote')}</p>
      </Section>

      <Section
        title={t('selection.requiredInformation')}
        count={selection.requiredInformation.length}
      >
        {selection.requiredInformation.length === 0 ? (
          <Muted>{t('selection.noRequiredInformation')}</Muted>
        ) : (
          <TextList items={selection.requiredInformation} />
        )}
      </Section>
    </article>
  );
}
