import type { TaskGraph } from '@studio/contracts';
import { Play, Square } from 'lucide-react';
import { useState } from 'react';
import { InlineConfirm } from '../../../agents/parts';
import { conflictKind } from '../../../api/conflict';
import { applyGraph, graphsApi, type GraphsApi } from '../../../api/graphs';
import { readFailureText } from '../../../api/readFailure';
import { Button } from '../../../ds';
import { t } from '../../../i18n';

/** Graph states in which tasks are still under way (the graph can be cancelled). */
const CANCELLABLE: ReadonlySet<TaskGraph['status']> = new Set(['running', 'waiting_for_input']);

interface Failure {
  kind: 'graph_started' | 'other';
  summary: string;
  detail: string | null;
}

function describe(error: unknown, action: 'start' | 'cancel'): Failure {
  const { summary, detail } = readFailureText(error);
  if (conflictKind(error) === 'graph_started')
    return { kind: 'graph_started', summary: t('graph.actions.graphStarted'), detail };
  return {
    kind: 'other',
    summary: `${t(action === 'start' ? 'graph.actions.startFailed' : 'graph.actions.cancelFailed')} ${summary}`,
    detail,
  };
}

/**
 * Start a planned graph, cancel one under way (FAZ 8 §4, paket A). The server decides: a graph
 * that is no longer `planned` answers 409 `graph_started` and that is said in words, with the
 * server's own text below. The answered graph becomes the cached copy (`applyGraph`); the
 * `graph.*` events that follow change nothing older than it.
 */
export function GraphActions({ graph, api = graphsApi }: { graph: TaskGraph; api?: GraphsApi }) {
  const [busy, setBusy] = useState<'start' | 'cancel' | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const canStart = graph.status === 'planned';
  const canCancel = CANCELLABLE.has(graph.status);

  async function run(action: 'start' | 'cancel') {
    setBusy(action);
    setFailure(null);
    try {
      applyGraph(await (action === 'start' ? api.start(graph.id) : api.cancel(graph.id)));
    } catch (error) {
      setFailure(describe(error, action));
    } finally {
      setBusy(null);
      setConfirming(false);
    }
  }

  if (!canStart && !canCancel && failure === null) return null;
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="graph-actions">
      <div className="flex flex-wrap items-center gap-2">
        {canStart ? (
          <>
            <Button
              size="sm"
              variant="primary"
              loading={busy === 'start'}
              disabled={busy !== null}
              onClick={() => void run('start')}
              data-testid="graph-start"
            >
              <Play className="size-3.5" aria-hidden="true" />
              {t('graph.actions.start')}
            </Button>
            <span className="text-xs text-fg-muted">{t('graph.actions.startHint')}</span>
          </>
        ) : null}
        {canCancel ? (
          <Button
            size="sm"
            variant="secondary"
            loading={busy === 'cancel'}
            disabled={busy !== null || confirming}
            onClick={() => setConfirming(true)}
            data-testid="graph-cancel"
          >
            <Square className="size-3.5" aria-hidden="true" />
            {t('graph.actions.cancel')}
          </Button>
        ) : null}
      </div>
      {confirming ? (
        <InlineConfirm
          testId="graph-cancel-confirm"
          danger
          busy={busy === 'cancel'}
          title={t('graph.actions.cancelConfirm.title')}
          body={t('graph.actions.cancelConfirm.body')}
          confirmLabel={t('graph.actions.cancelConfirm.accept')}
          onConfirm={() => void run('cancel')}
          onCancel={() => setConfirming(false)}
        />
      ) : null}
      {failure === null ? null : (
        <div
          role="alert"
          data-testid="graph-action-error"
          data-kind={failure.kind}
          className="flex flex-col gap-1 rounded-sm border border-line bg-panel px-3 py-2"
        >
          <p className="text-sm text-fg">{failure.summary}</p>
          {failure.detail === null ? null : (
            <p className="font-mono text-xs break-words whitespace-pre-wrap text-fg-muted">
              {failure.detail}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
