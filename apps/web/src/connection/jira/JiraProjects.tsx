import type { JiraConnection } from '@studio/contracts';
import { useId, useState } from 'react';
import { useJiraProjects } from '../../api/jiraQueries';
import { Button, Skeleton } from '../../ds';
import { t } from '../../i18n';
import { jiraFailureText } from './model';
import { FailureNote } from './parts';

/**
 * The projects the connection's account can see (`GET …/projects`, at most 50). The server
 * asks Jira, so the list is read only on request. Project names are Jira text: plain text.
 */
export function JiraProjects({ connection }: { connection: JiraConnection }) {
  const testId = `jira-connection-${connection.id}-projects`;
  const titleId = useId();
  const [wanted, setWanted] = useState(false);
  const projects = useJiraProjects(connection.id, wanted);
  const data = projects.data;

  return (
    <section className="flex flex-col gap-3" aria-labelledby={titleId} data-testid={testId}>
      <div>
        <h4 id={titleId} className="text-xs font-medium text-fg-secondary">
          {t('jira.connection.projects.title')}
        </h4>
        <p className="mt-1 text-sm text-pretty text-fg-secondary">
          {t('jira.connection.projects.body')}
        </p>
      </div>

      {!wanted ? (
        <div>
          <Button size="sm" onClick={() => setWanted(true)} data-testid={`${testId}-load`}>
            {t('jira.connection.projects.load')}
          </Button>
        </div>
      ) : projects.isError ? (
        <FailureNote
          title={t('jira.connection.projects.loadError')}
          failure={jiraFailureText(projects.error)}
          testId={`${testId}-load-error`}
          actions={
            <Button
              size="sm"
              onClick={() => void projects.refetch()}
              data-testid={`${testId}-retry`}
            >
              {t('common.retry')}
            </Button>
          }
        />
      ) : data === undefined ? (
        <div className="flex flex-col gap-2" aria-busy="true" data-testid={`${testId}-loading`}>
          <span className="sr-only">{t('common.loading')}</span>
          <Skeleton className="h-8 w-72" />
        </div>
      ) : data.items.length === 0 ? (
        <p className="text-sm text-fg-muted" data-testid={`${testId}-empty`}>
          {t('jira.connection.projects.empty')}
        </p>
      ) : (
        <>
          <ul
            className="flex max-h-64 flex-col divide-y divide-line-subtle overflow-auto rounded-sm border border-line-subtle"
            aria-labelledby={titleId}
            // A scrolling list must be reachable from the keyboard.
            tabIndex={0}
            data-testid={`${testId}-list`}
          >
            {data.items.map((project) => (
              <li
                key={project.id}
                className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 py-1.5"
                data-testid={`${testId}-item`}
                data-project={project.key}
              >
                <span className="font-mono text-xs text-fg">{project.key}</span>
                <span className="min-w-0 flex-1 text-sm break-words text-fg-body">
                  {project.name}
                </span>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <p className="text-xs text-fg-muted" data-testid={`${testId}-count`}>
              {t('jira.connection.projects.count', { n: data.items.length })}
            </p>
            <Button
              size="sm"
              variant="ghost"
              loading={projects.isFetching}
              disabled={projects.isFetching}
              onClick={() => void projects.refetch()}
              data-testid={`${testId}-refresh`}
            >
              {t('jira.connection.projects.refresh')}
            </Button>
          </div>
          {data.truncated ? (
            <p
              role="note"
              className="rounded-sm border border-line bg-warning-soft px-3 py-2 text-sm text-pretty text-fg-body"
              data-testid={`${testId}-truncated`}
            >
              {t('jira.connection.projects.truncated', { n: data.items.length })}
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}
