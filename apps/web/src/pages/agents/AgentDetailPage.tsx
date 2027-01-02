import { Link, useParams } from '@tanstack/react-router';
import { Bot } from 'lucide-react';
import { AgentEditor } from '../../agents/AgentEditor';
import { describeFailure } from '../../agents/model';
import { Notice } from '../../agents/parts';
import { ApiClientError } from '../../api/client';
import { useAgent } from '../../api/definitionQueries';
import { isOnline } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { Button, buttonClass, EmptyState, ErrorState, Skeleton } from '../../ds';
import { t } from '../../i18n';
import { useDocumentItem } from '../../shell/itemTitle';
import { PageFrame } from '../PageFrame';

/**
 * `/agents/$agentId`: one agent: definition editor, assigned skills, tools, revisions, trial
 * task and run history. The agent is read from the server and stays current through
 * `agent.changed`.
 */
export default function AgentDetailPage() {
  const { agentId } = useParams({ strict: false });
  const online = useConnection(isOnline);
  const agent = useAgent(agentId ?? null);
  const notFound =
    agent.error instanceof ApiClientError &&
    agent.error.kind === 'api' &&
    (agent.error.code === 'not_found' || agent.error.code === 'validation_failed');

  const name = agent.data?.agent.name ?? null;
  useDocumentItem(name);

  // B71-16, K-451: the page's h1 is the agent: the editor draws the name as that heading. Until
  // the agent is there (loading, not found, an error) the frame names the page.
  return (
    <PageFrame title={name ?? t('agents.title')} ownTitle={agent.data !== undefined}>
      <div data-testid="agent-detail-page" data-agent={agentId}>
        {agent.data ? (
          // Keyed: another agent starts from its own definition, never from leftover edits.
          <AgentEditor key={agent.data.agent.id} detail={agent.data} />
        ) : !online ? (
          <Notice tone="warning" testId="agent-offline">
            {t('agents.offline')}
          </Notice>
        ) : agent.isPending ? (
          <div
            className="flex flex-col gap-3 rounded-md border border-line bg-panel p-4"
            aria-busy="true"
            data-testid="agent-loading"
          >
            <Skeleton className="h-5 w-56" />
            <Skeleton className="h-3 w-80 max-w-full" />
            <Skeleton className="h-3 w-64 max-w-full" />
          </div>
        ) : notFound ? (
          <div
            className="flex justify-center rounded-md border border-line bg-panel px-4 py-10"
            data-testid="agent-not-found"
          >
            <EmptyState
              icon={<Bot aria-hidden="true" />}
              title={t('agents.notFound.title')}
              description={t('agents.notFound.body', { id: agentId ?? '' })}
              actions={
                <Link to="/agents" className={buttonClass('secondary', 'md')}>
                  {t('agents.editor.back')}
                </Link>
              }
            />
          </div>
        ) : (
          <div className="rounded-md border border-line bg-panel p-4">
            <ErrorState
              compact
              title={t('agents.editor.loadError')}
              description={describeFailure(agent.error).message}
              detail={describeFailure(agent.error).detail ?? undefined}
              actions={
                <Button size="sm" onClick={() => void agent.refetch()}>
                  {t('common.retry')}
                </Button>
              }
            />
          </div>
        )}
      </div>
    </PageFrame>
  );
}
