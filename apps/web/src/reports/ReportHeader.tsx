import { isRunTerminal, type RunReport, type SnapshotDefinition } from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { Notice } from '../agents/parts';
import { Badge } from '../ds';
import { t } from '../i18n';
import { formatDateTime, formatDuration } from '../lib/format';
import { ProxyNote, ResultLabel, RunSection } from '../runs/parts';
import { RunAppBuildCards } from '../runs/RunAppBuilds';
import { RUN_STATE } from '../runs/status';
import { CompareLink } from './compare/CompareLink';
import { ReportJiraSource } from './jira/ReportJiraSource';
import { Fact, reportLink } from './parts';

/** A run named by its title: its report once it ended, its run screen while it is live. */
function RunRef({
  id,
  ended,
  testId,
  children,
}: {
  id: string;
  ended: boolean;
  testId: string;
  children: ReactNode;
}) {
  return ended ? (
    <Link
      to="/runs/$runId/report"
      params={{ runId: id }}
      className={reportLink}
      title={t('report.header.openReportOf', { id })}
      data-testid={testId}
      data-run={id}
    >
      {children}
    </Link>
  ) : (
    <Link
      to="/runs/$runId"
      params={{ runId: id }}
      className={reportLink}
      title={t('report.header.openRunOf', { id })}
      data-testid={testId}
      data-run={id}
    >
      {children}
    </Link>
  );
}

/**
 * An agent or skill definition as it was when the run started. Where the record came from
 * (`source`) and whether the definition changed since (`drift`) are the server's statements;
 * both are shown, so a version that was not recorded is never passed off as the original.
 */
function Definition({ definition, owner }: { definition: SnapshotDefinition; owner?: string }) {
  return (
    <li
      className="flex min-w-0 flex-col gap-0.5"
      data-definition={definition.name}
      data-kind={definition.kind}
      data-revision={definition.revision ?? ''}
      data-source={definition.source}
      data-drift={definition.drift}
    >
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
        {definition.title !== null ? <span>{definition.title}</span> : null}
        <span className="font-mono text-xs break-all text-fg" lang="en">
          {definition.version === null
            ? definition.name
            : `${definition.name}@${definition.version}`}
        </span>
        <span className="font-mono text-xs text-fg-secondary">
          {definition.revision === null
            ? t('report.header.revisionUnknown')
            : t('report.header.revision', { revision: definition.revision })}
        </span>
        {owner !== undefined ? <span className="text-xs text-fg-muted">{owner}</span> : null}
      </span>
      <span className="flex min-w-0 flex-wrap items-center gap-1.5">
        <Badge tone={definition.source === 'recorded' ? 'neutral' : 'warning'}>
          {t(`report.header.source_.${definition.source}`)}
        </Badge>
        {definition.drift === 'changed' ? (
          <Badge tone="warning">
            {definition.currentRevision === null
              ? t('report.header.drift.changed')
              : t('report.header.drift.changedTo', { revision: definition.currentRevision })}
          </Badge>
        ) : definition.drift === 'deleted' ? (
          <Badge tone="warning">{t('report.header.drift.deleted')}</Badge>
        ) : null}
      </span>
      {definition.note !== null ? (
        <span className="text-xs text-fg-secondary">{definition.note}</span>
      ) : null}
    </li>
  );
}

/**
 * What was run, from the run's start snapshot (`RunSnapshot`): task, scope, the environment as
 * it was then, the agents and the skill versions, when it ran, and how it is related to other
 * runs (its source, its reruns). A snapshot the server does not have is said to be missing.
 */
export function ReportHeader({ report }: { report: RunReport }) {
  const { run, snapshot } = report;
  const { environment, scope, provider } = snapshot;
  const agentTitle = (name: string | null) =>
    name === null
      ? t('report.header.runSkill')
      : (snapshot.agents.find((agent) => agent.name === name)?.title ?? name);

  return (
    <RunSection
      title={t('report.header.title')}
      kicker={
        snapshot.capturedAt === null
          ? undefined
          : t('report.header.capturedAt', { at: formatDateTime(snapshot.capturedAt) })
      }
      testId="report-header"
    >
      {snapshot.status === 'absent' ? (
        <Notice
          testId="report-snapshot-absent"
          tone={snapshot.absentReason === 'capture_failed' ? 'warning' : undefined}
          title={t('report.header.snapshotAbsent')}
        >
          {/* Why there is none: the run is older than the record, or writing it failed. */}
          {snapshot.absentReason !== null && snapshot.absentReason !== undefined ? (
            <p data-testid="report-snapshot-absent-reason" data-reason={snapshot.absentReason}>
              {t(`report.header.snapshotAbsentReason.${snapshot.absentReason}`)}
            </p>
          ) : null}
          {snapshot.note !== null ? <p>{snapshot.note}</p> : null}
        </Notice>
      ) : null}
      <dl className="grid grid-cols-1 gap-x-6 gap-y-3 @md:grid-cols-2">
        <Fact label={t('report.header.task')} testId="report-task" wide>
          <p className="max-h-48 overflow-y-auto whitespace-pre-line">{snapshot.task}</p>
        </Fact>

        {/* FAZ 7: the Jira issue the run is linked to; nothing for a run without one. */}
        <ReportJiraSource runId={run.id} jiraKey={run.jiraKey} />

        <Fact label={t('report.header.scope')} testId="report-scope" wide>
          {scope === null ? (
            <span className="text-fg-muted" data-testid="report-scope-none">
              {t('report.header.scopeNone')}
            </span>
          ) : (
            <div className="flex flex-col gap-1">
              <p>
                <span className="text-fg-secondary">{t('report.header.inScope')}: </span>
                {scope.inScope.length > 0 ? scope.inScope.join(' · ') : t('report.header.listNone')}
              </p>
              <p>
                <span className="text-fg-secondary">{t('report.header.outOfScope')}: </span>
                {scope.outOfScope.length > 0
                  ? scope.outOfScope.join(' · ')
                  : t('report.header.listNone')}
              </p>
            </div>
          )}
        </Fact>

        {/* The mobile builds installed for the run; nothing for a run without one. */}
        {run.appBuilds !== undefined && run.appBuilds.length > 0 ? (
          <Fact label={t('appBuilds.run.title')} testId="report-app-builds" wide>
            <div className="flex min-w-0 flex-col gap-2">
              <RunAppBuildCards builds={run.appBuilds} />
            </div>
          </Fact>
        ) : null}

        <Fact label={t('report.header.environment')} testId="report-environment">
          <span>{environment.name}</span>{' '}
          <span className="font-mono text-xs break-all text-fg-secondary">
            {environment.baseUrl}
          </span>
          <ProxyNote proxy={environment.proxy} />
          <span className="mt-1 flex flex-wrap gap-1.5">
            <Badge>{t(`environments.kind.${environment.kind}`)}</Badge>
            <Badge tone={environment.allowWrites ? 'warning' : 'neutral'}>
              {t(environment.allowWrites ? 'report.header.writesOn' : 'report.header.writesOff')}
            </Badge>
          </span>
        </Fact>

        <Fact label={t('report.header.mode')} testId="report-mode">
          {t(`report.header.modeOf.${run.mode}`)}
          <span className="block text-xs text-fg-secondary" data-testid="report-provider">
            {provider.kind === null && provider.model === null
              ? t('report.header.providerNone')
              : [provider.kind, provider.model].filter((part) => part !== null).join(' · ')}
          </span>
        </Fact>

        <Fact label={t('report.header.agents')} testId="report-agents">
          {snapshot.agents.length === 0 ? (
            <span className="text-fg-muted">{t('report.header.agentsNone')}</span>
          ) : (
            <ul className="flex flex-col gap-2">
              {snapshot.agents.map((agent) => (
                <Definition key={agent.name} definition={agent} />
              ))}
            </ul>
          )}
        </Fact>

        <Fact label={t('report.header.skills')} testId="report-skills">
          {snapshot.skills.length === 0 ? (
            <span className="text-fg-muted">{t('report.header.skillsNone')}</span>
          ) : (
            <ul className="flex flex-col gap-2">
              {snapshot.skills.map((skill) => (
                <Definition
                  key={`${skill.agentId ?? ''}:${skill.name}`}
                  definition={skill}
                  owner={agentTitle(skill.agentId)}
                />
              ))}
            </ul>
          )}
          <p className="mt-1 text-xs text-fg-muted">{t('report.header.versionsNote')}</p>
        </Fact>

        <Fact label={t('report.header.plan')} testId="report-plan">
          {snapshot.plan === null ? (
            <span className="text-fg-muted">{t('report.header.planNone')}</span>
          ) : (
            t(`report.header.planOf.${snapshot.plan.phase}`, {
              iteration: snapshot.plan.iteration,
              at: formatDateTime(snapshot.plan.capturedAt),
            })
          )}
        </Fact>

        <Fact label={t('report.header.started')} testId="report-started">
          {run.startedAt === null ? t('report.header.notStarted') : formatDateTime(run.startedAt)}
          <span className="block">
            <span className="text-fg-secondary">{t('report.header.finished')}: </span>
            {run.finishedAt === null
              ? t('report.header.notFinished')
              : formatDateTime(run.finishedAt)}
            {run.durationMs !== null ? (
              <span className="text-fg-secondary">
                {' · '}
                {t('report.header.duration', { duration: formatDuration(run.durationMs) })}
              </span>
            ) : null}
          </span>
        </Fact>

        <Fact label={t('report.header.source')} testId="report-source">
          {run.rerunOf === null ? (
            <span className="text-fg-muted">{t('report.header.sourceNone')}</span>
          ) : (
            // Only an ended run can be rerun, so the source always opens on its report.
            <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
              <RunRef id={run.rerunOf} ended testId="report-source-link">
                {run.rerunOfTitle ?? <span className="font-mono text-xs">{run.rerunOf}</span>}
              </RunRef>
              <CompareLink runId={run.id} otherId={run.rerunOf} />
            </span>
          )}
        </Fact>

        <Fact label={t('report.header.reruns')} testId="report-reruns">
          {run.reruns.length === 0 ? (
            <span className="text-fg-muted" data-testid="report-reruns-none">
              {t('report.header.rerunsNone')}
            </span>
          ) : (
            <ul className="flex flex-col gap-1.5" data-testid="report-reruns-list">
              {run.reruns.map((rerun) => (
                <li
                  key={rerun.id}
                  className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"
                  data-state={rerun.state}
                  data-result={rerun.result ?? 'none'}
                >
                  <RunRef id={rerun.id} ended={isRunTerminal(rerun.state)} testId="report-rerun">
                    {rerun.title}
                  </RunRef>
                  <span className="text-xs text-fg-muted">{formatDateTime(rerun.createdAt)}</span>
                  <Badge tone={RUN_STATE[rerun.state].tone}>
                    {t(RUN_STATE[rerun.state].labelKey)}
                  </Badge>
                  <ResultLabel result={rerun.result} />
                  {/* A comparison needs both runs' final records. */}
                  {isRunTerminal(rerun.state) ? (
                    <CompareLink runId={run.id} otherId={rerun.id}>
                      {t('report.header.compareRerun')}
                    </CompareLink>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </Fact>

        {run.agentSummary !== null && run.agentSummary !== '' ? (
          <Fact label={t('report.header.agentSummary')} testId="report-agent-summary" wide>
            <p className="max-h-48 overflow-y-auto whitespace-pre-line">{run.agentSummary}</p>
            <p className="mt-1 text-xs text-fg-muted">{t('report.header.agentSummaryNote')}</p>
          </Fact>
        ) : null}
      </dl>
    </RunSection>
  );
}
