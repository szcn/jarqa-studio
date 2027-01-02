import type { TestCase, TestRun, WorkspacePanel, WorkspacePanelKind } from '@studio/contracts';
import { Link, useLocation, useParams } from '@tanstack/react-router';
import { ArrowLeft, CirclePlay, MessageCircleQuestion } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { Notice } from '../../agents/parts';
import { useQuestion } from '../../api/definitionQueries';
import { readFailureText } from '../../api/readFailure';
import { useTestRun } from '../../api/runQueries';
import { useAgentNames } from '../../chat/agentNames';
import { questionCardFor } from '../../chat/questions';
import { isOnline } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { Button, buttonClass, EmptyState, ErrorState, Skeleton } from '../../ds';
import { t } from '../../i18n';
import { evidencePanelTarget, parseEvidenceHash } from '../../reports/evidence/target';
import { isNotFound } from '../../runs/model';
import { RunCases } from '../../runs/RunCases';
import { useDocumentItem } from '../../shell/itemTitle';
import { RunControls } from '../../runs/RunControls';
import { RunInstructions } from '../../runs/RunInstructions';
import { RunRerun, useRerun } from '../../runs/RunRerun';
import { RunStatusBar } from '../../runs/RunStatusBar';
import { RunSummary } from '../../runs/RunSummary';
import { runControls } from '../../runs/status';
import { clearRunPanels, openRunPanel, RUN_PANEL_KINDS, seedRunPanels } from '../../runs/workspace';
import { panelRegistry } from '../../workspace/registry';
import { runWorkspace } from '../../workspace/store';
import { WorkspaceToggle } from '../../shell/WorkspaceToggle';

const frame =
  'mx-auto flex w-full max-w-(--layout-page-w) flex-col gap-4 px-4 py-6 @2xl:px-8 @2xl:py-8';

/** The way back and, at the end of the same line, the workspace button (K-451: it was in the top bar). */
function BackLink() {
  return (
    <div className="flex min-h-8 items-center justify-between gap-3">
      <Link
        to="/runs"
        className="inline-flex items-center gap-1.5 rounded-xs text-sm text-fg-secondary underline-offset-2 hover:text-fg hover:underline"
        data-testid="run-back"
      >
        <ArrowLeft className="size-3.5" aria-hidden="true" />
        {t('run.backToRuns')}
      </Link>
      <WorkspaceToggle />
    </div>
  );
}

/** Buttons that show the run's panels in the workspace on the right. */
function PanelOpeners({
  runId,
  open,
  limitReached,
}: {
  runId: string;
  open(kind: WorkspacePanelKind, target: WorkspacePanel['target']): void;
  limitReached: boolean;
}) {
  return (
    <nav
      aria-label={t('run.panels.label')}
      data-testid="run-panels"
      className="flex flex-col gap-2"
    >
      <ul className="flex flex-wrap gap-2">
        {RUN_PANEL_KINDS.map((kind) => {
          const definition = panelRegistry[kind];
          const Icon = definition.icon;
          return (
            <li key={kind}>
              <Button
                size="sm"
                icon={<Icon className="size-3.5" aria-hidden="true" />}
                aria-label={t('run.panels.open', { title: t(definition.titleKey) })}
                onClick={() => open(kind, { runId })}
                data-testid={`run-open-${kind}`}
              >
                {t(definition.titleKey)}
              </Button>
            </li>
          );
        })}
      </ul>
      <p className="text-xs text-pretty text-fg-muted">{t('run.panels.hint')}</p>
      {limitReached ? (
        <p role="alert" className="text-xs text-fg-body" data-testid="run-panels-limit">
          {t('run.panels.limit')}
        </p>
      ) : null}
    </nav>
  );
}

/**
 * The open question of the run when it is one the chat cannot answer with a message (a secret
 * input, an environment approval): its own card, answered right here. The card is the one the
 * conversation shows; the value typed into it never leaves the card. A question of text and
 * choices has no card here: "Soruyu aç" shows it in the workspace.
 */
function RunQuestionCard({ questionId }: { questionId: string }) {
  const question = useQuestion(questionId).data;
  const names = useAgentNames();
  if (question === undefined || question.status !== 'open') return null;
  const Card = questionCardFor(question);
  if (Card === null) return null;
  return (
    <section
      aria-label={t('questions.title')}
      data-testid="run-question-card"
      data-question-id={question.id}
      className="flex min-w-0 flex-col gap-2 rounded-md border border-line bg-panel p-4"
    >
      {/* Who asks: the text inside the card is the agent's, as in the conversation. */}
      <header className="flex min-w-0 items-center gap-2" data-testid="run-question-agent">
        <MessageCircleQuestion className="size-4 shrink-0 text-ai" aria-hidden="true" />
        <span className="min-w-0 truncate text-xs font-medium text-fg-secondary">
          {t('questions.titleFrom', { agent: names.name(question.agentId) })}
        </span>
      </header>
      <Card key={question.id} question={question} />
    </section>
  );
}

function RunScreen({
  run,
  cases,
  questionId,
  waits,
  online: reachable,
  stale,
  onRetry,
  retrying,
}: {
  run: TestRun;
  cases: readonly TestCase[];
  questionId: string | null;
  waits: string | null;
  online: boolean;
  /**
   * The last read of the run failed: `run` is the last state that could be read and may be
   * old (a run that ended can still say "Çalışıyor"). It is said so, the clock and the pulse
   * stop and the live controls are disabled until the run is read again.
   */
  stale: boolean;
  onRetry(): void;
  retrying: boolean;
}) {
  // Everything below treats an unreadable run like an unreachable server: nothing live.
  const online = reachable && !stale;
  const rerun = useRerun(run.id);
  const [limitReached, setLimitReached] = useState(false);
  const can = runControls(run);

  const openPanel = useCallback(
    (kind: WorkspacePanelKind, target: WorkspacePanel['target']) =>
      setLimitReached(openRunPanel(runWorkspace, kind, target) === null),
    [],
  );

  return (
    <div className={frame} data-testid="run-page" data-run-id={run.id} data-state={run.state}>
      <BackLink />
      {reachable ? null : (
        <Notice tone="warning" testId="run-offline">
          {t('run.offline')}
        </Notice>
      )}
      {reachable && stale ? (
        <Notice
          tone="warning"
          testId="run-stale"
          title={t('run.staleTitle')}
          actions={
            <Button size="sm" loading={retrying} onClick={onRetry} data-testid="run-stale-retry">
              {t('common.retry')}
            </Button>
          }
        >
          <p>{t('run.staleBody')}</p>
        </Notice>
      ) : null}

      <RunStatusBar
        run={run}
        cases={cases}
        waits={waits}
        online={online}
        controls={can.stop ? <RunControls run={run} online={online} /> : null}
      />

      {run.rerunOf !== null ? (
        <p className="flex flex-wrap items-center gap-x-2 text-sm text-fg-secondary">
          {t('run.rerunOf')}
          <Link
            to="/runs/$runId"
            params={{ runId: run.rerunOf }}
            className="rounded-xs font-mono text-xs text-brand-text underline underline-offset-2"
            aria-label={t('run.openSource')}
            data-testid="run-source"
          >
            {run.rerunOf}
          </Link>
        </p>
      ) : null}

      {run.state === 'waiting_for_input' ? (
        <Notice
          tone="warning"
          testId="run-question"
          title={t('run.question.waiting')}
          actions={
            <>
              {questionId !== null ? (
                <Button
                  size="sm"
                  variant="primary"
                  icon={<MessageCircleQuestion className="size-3.5" aria-hidden="true" />}
                  onClick={() => openPanel('user_input_request', { questionId })}
                  data-testid="run-question-open"
                >
                  {t('run.question.open')}
                </Button>
              ) : null}
              {run.conversationId !== null ? (
                <Link
                  to="/c/$conversationId"
                  params={{ conversationId: run.conversationId }}
                  className={buttonClass('secondary', 'sm')}
                  data-testid="run-question-chat"
                >
                  {t('run.openConversation')}
                </Link>
              ) : null}
            </>
          }
        >
          <p>{t('run.question.body')}</p>
        </Notice>
      ) : null}

      {run.state === 'waiting_for_input' && questionId !== null ? (
        <RunQuestionCard questionId={questionId} />
      ) : null}

      <PanelOpeners runId={run.id} open={openPanel} limitReached={limitReached} />

      <RunSummary run={run} openPanel={openPanel} />
      <RunCases run={run} cases={cases} online={online} openPanel={openPanel} rerun={rerun} />
      <RunInstructions run={run} online={online} />
      <RunRerun run={run} cases={cases} online={online} rerun={rerun} />

      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-muted">
        <span>
          {t('run.idLabel')}: <span className="font-mono">{run.id}</span>
        </span>
        {run.conversationId !== null && run.state !== 'waiting_for_input' ? (
          <Link
            to="/c/$conversationId"
            params={{ conversationId: run.conversationId }}
            className="rounded-xs text-brand-text underline underline-offset-2"
            data-testid="run-conversation"
          >
            {t('run.openConversation')}
          </Link>
        ) : null}
      </p>
    </div>
  );
}

/**
 * `/runs/$runId`: the run screen. The left column is the run's shell (status bar, controls,
 * summary, tests, instructions, rerun), all read from `GET /api/test-runs/:id` and kept fresh
 * by the run events, so a reload shows the server's state again. The workspace on the right
 * holds the run's panels (live browser, timeline, assertions, evidence, API inspector).
 */
export default function RunPage() {
  const { runId } = useParams({ strict: false });
  const id = runId ?? null;
  const online = useConnection(isOnline);
  const detail = useTestRun(id);
  useDocumentItem(detail.data?.run.title);
  const hash = useLocation({ select: (location) => location.hash });
  const missing = detail.isError && isNotFound(detail.error);

  // The workspace of this screen shows this run's panels and no other run's, from the first
  // frame; a run that does not exist has no panels at all.
  // The address may name a piece of evidence (`#evidence=…&case=…&step=…`, written by the
  // report's "Koşu ekranında aç"): the evidence viewer is pointed at it. The address is the
  // source, so a reload (or a pasted link) opens the same evidence, test and step again.
  useEffect(() => {
    if (id === null) return;
    if (missing) {
      clearRunPanels(runWorkspace);
      return;
    }
    seedRunPanels(runWorkspace, id);
    const target = parseEvidenceHash(hash, id);
    if (target !== null) openRunPanel(runWorkspace, 'evidence_viewer', evidencePanelTarget(target));
  }, [id, missing, hash]);

  if (detail.data) {
    return (
      <RunScreen
        key={detail.data.run.id}
        run={detail.data.run}
        cases={detail.data.cases}
        questionId={detail.data.questionId}
        waits={detail.data.queue?.message ?? null}
        online={online}
        stale={detail.isError}
        onRetry={() => void detail.refetch()}
        retrying={detail.isFetching}
      />
    );
  }

  return (
    <div className={frame} data-testid="run-page">
      <BackLink />
      <h1 className="text-lg font-semibold tracking-tight text-fg">{t('run.title')}</h1>
      {!online ? (
        <Notice tone="warning" testId="run-offline">
          {t('run.offlineNoData')}
        </Notice>
      ) : missing ? (
        <div
          className="flex justify-center rounded-md border border-line bg-panel px-4 py-10"
          data-testid="run-missing"
        >
          <EmptyState
            icon={<CirclePlay aria-hidden="true" />}
            title={t('run.missingTitle')}
            description={t('run.missingBody', { id: id ?? '' })}
          />
        </div>
      ) : detail.isError ? (
        <div className="rounded-md border border-line bg-panel p-4" data-testid="run-error">
          <ErrorState
            compact
            title={t('run.loadError')}
            description={readFailureText(detail.error).summary}
            detail={readFailureText(detail.error).detail ?? undefined}
            actions={
              <Button size="sm" onClick={() => void detail.refetch()}>
                {t('common.retry')}
              </Button>
            }
          />
        </div>
      ) : (
        <div
          className="flex flex-col gap-3 rounded-md border border-line bg-panel p-4"
          aria-busy="true"
          role="status"
          aria-label={t('run.loading')}
          data-testid="run-loading"
        >
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-3 w-80 max-w-full" />
          <Skeleton className="h-3 w-64 max-w-full" />
        </div>
      )}
    </div>
  );
}
