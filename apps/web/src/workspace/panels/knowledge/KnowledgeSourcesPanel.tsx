import type {
  ConversationKnowledge,
  KnowledgeActivity,
  KnowledgeDocumentInfo,
  KnowledgeUsedSource,
} from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { Library } from 'lucide-react';
import { useEffect, useState } from 'react';
import { isKnowledgeDisabled } from '../../../api/knowledge';
import {
  currentStages,
  dropKnowledgeDocumentText,
  useConversationKnowledge,
  useKnowledgeDocumentText,
  useKnowledgeDocumentTrace,
  type KnowledgeDocRef,
  type KnowledgeTraceDocRef,
} from '../../../api/knowledgeContext';
import { useKnowledgeGatewayStatus, useKnowledgeUsage } from '../../../api/knowledgeGateway';
import { readFailureText } from '../../../api/readFailure';
import { Badge, Button, StatusIndicator, toast } from '../../../ds';
import { t } from '../../../i18n';
import { JiraText } from '../../../jira/JiraText';
import { formatDateTime, formatNumber } from '../../../lib/format';
import { openRunPanel } from '../../../runs/workspace';
import type { WorkspacePanelProps } from '../../registry';
import { usePanelWorkspace } from '../../store';
import { Muted, PanelLoading, PanelMessage, Section } from '../parts';
import {
  areaLabel,
  STAGE_STATUS,
  stageCodeLabel,
  stageCountsText,
  stageLabel,
  stageStatusLabel,
} from './labels';
import { openKnowledgePanel } from './open';
import {
  BasisBadge,
  DocumentBadges,
  DocumentFacts,
  DocumentTitle,
  KnowledgeDocumentsLink,
  linkClass,
  PrivacyLine,
} from './parts';

/** How much of a document's stored text the excerpt shows. */
export const EXCERPT_CHARS = 1200;

const card = 'flex min-w-0 flex-col gap-2 rounded-sm border border-line bg-panel px-3 py-2.5';
const icon = <Library aria-hidden="true" />;

/** The codes of an activity that mean Hindsight could not be asked. */
const UNAVAILABLE_CODES = new Set(['knowledge_unavailable']);

function Failure({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const { summary, detail } = readFailureText(error);
  return (
    <div
      role="alert"
      data-testid="knowledge-panel-failure"
      className="flex flex-col gap-1.5 rounded-sm border border-line bg-failure-soft px-3 py-2 text-sm"
    >
      <p className="font-medium text-fg">{summary}</p>
      {detail === null ? null : (
        <p className="text-xs break-words whitespace-pre-wrap text-fg-secondary">{detail}</p>
      )}
      {onRetry ? (
        <div>
          <Button size="sm" onClick={onRetry}>
            {t('common.retry')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * `knowledge_sources` panel (FAZ 7.4). Target: `conversationId` (the sources the conversation
 * used and the real stages of its last task flow), `runId` (only what that agent run used), a
 * document in focus (`knowledgeDocumentId` + `knowledgeBank`: the document and the tests it
 * reached). The panel carries no content: everything is read from the server, and stages move
 * as `knowledge.activity` events arrive (`startKnowledgeContextSync`).
 */
export default function KnowledgeSourcesPanel({ panel }: WorkspacePanelProps) {
  const { target } = panel;
  const focusKey = `${target.knowledgeDocumentId ?? ''}|${target.knowledgeBank ?? ''}`;
  return (
    <KnowledgePanelBody
      key={`${target.conversationId ?? ''}|${target.runId ?? ''}|${focusKey}`}
      conversationId={target.conversationId ?? null}
      runId={target.runId ?? null}
      focus={
        target.knowledgeDocumentId === undefined
          ? null
          : {
              documentId: target.knowledgeDocumentId,
              ...(target.knowledgeBank === undefined ? {} : { bank: target.knowledgeBank }),
            }
      }
    />
  );
}

function KnowledgePanelBody({
  conversationId,
  runId,
  focus: initialFocus,
}: {
  conversationId: string | null;
  runId: string | null;
  focus: KnowledgeTraceDocRef | null;
}) {
  // The module's status first (#394 follow-up): with it off nothing else is asked; until it is
  // known nothing is asked either. An unreadable status does not block (the reads then tell).
  const status = useKnowledgeGatewayStatus(conversationId !== null || runId !== null);
  const off = status.data?.enabled === false;
  const allowed = !off && (status.data !== undefined || status.isError);
  const conversation = useConversationKnowledge(allowed ? conversationId : null);
  const run = useKnowledgeUsage(allowed && runId !== null ? { agentRunId: runId } : null);
  const [focus, setFocus] = useState<KnowledgeTraceDocRef | null>(initialFocus);

  if (conversationId === null && runId === null && focus === null) {
    return (
      <div data-testid="knowledge-panel-unbound" className="h-full">
        <PanelMessage
          icon={icon}
          title={t('knowledgeContext.panel.none.title')}
          body={t('knowledgeContext.panel.none.body')}
        />
      </div>
    );
  }
  if (off || isKnowledgeDisabled(conversation.error) || isKnowledgeDisabled(run.error)) {
    return (
      <div data-testid="knowledge-panel-disabled" className="h-full">
        <PanelMessage
          icon={icon}
          title={t('knowledgeContext.panel.disabled.title')}
          body={t('knowledgeContext.panel.disabled.body')}
        />
      </div>
    );
  }

  const usage = runId !== null ? run : conversation;
  const knowledge = conversation.data;
  const sources: readonly KnowledgeUsedSource[] | undefined =
    runId !== null ? run.data?.items : knowledge?.usedSources;
  const localIds = runId !== null ? run.data?.localDocumentIds : knowledge?.localDocumentIds;
  const known = new Map((sources ?? []).map((source) => [source.document.documentId, source]));

  return (
    <article
      data-testid="knowledge-sources-panel"
      data-conversation={conversationId ?? ''}
      data-run={runId ?? ''}
      className="flex min-w-0 flex-col gap-5 p-4"
    >
      <header className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-base font-semibold text-fg">
            {runId === null
              ? t('knowledgeContext.panel.title')
              : t('knowledgeContext.panel.runTitle')}
          </h3>
          <KnowledgeDocumentsLink />
        </div>
        {knowledge === undefined ? null : <SettingsSummary knowledge={knowledge} />}
      </header>

      {conversationId !== null && conversation.isError ? (
        <Failure error={conversation.error} onRetry={() => void conversation.refetch()} />
      ) : null}

      {knowledge === undefined ? null : <Stages activities={knowledge.activity} runId={runId} />}

      {focus === null ? null : (
        <DocumentFocus
          key={`${focus.documentId}|${focus.bank ?? ''}`}
          focus={focus}
          fallback={known.get(focus.documentId)?.document ?? null}
          conversationId={conversationId}
          onClose={() => setFocus(null)}
        />
      )}

      {conversationId === null && runId === null ? null : (
        <Section title={t('knowledgeContext.panel.used')} count={sources?.length}>
          {sources === undefined ? (
            usage.isError && usage !== conversation ? (
              <Failure error={usage.error} onRetry={() => void usage.refetch()} />
            ) : usage.isError ? null : (
              <PanelLoading />
            )
          ) : sources.length === 0 ? (
            <Muted>{t('knowledgeContext.panel.noneUsed')}</Muted>
          ) : (
            <ul className="flex flex-col gap-2" data-testid="knowledge-used-sources">
              {sources.map((source) => (
                <SourceRow
                  key={`${source.document.bank}|${source.document.documentId}`}
                  source={source}
                  focused={focus?.documentId === source.document.documentId}
                  onFocus={() =>
                    setFocus({ documentId: source.document.documentId, bank: source.document.bank })
                  }
                />
              ))}
            </ul>
          )}
          {localIds !== undefined && localIds.length > 0 ? (
            <p className="text-xs text-fg-muted" data-testid="knowledge-local-documents">
              {t('knowledgeContext.panel.localDocuments', { n: formatNumber(localIds.length) })}
            </p>
          ) : null}
        </Section>
      )}
    </article>
  );
}

function SettingsSummary({ knowledge }: { knowledge: ConversationKnowledge }) {
  const { settings } = knowledge;
  return (
    <div className="flex flex-col gap-1" data-testid="knowledge-settings-summary">
      <p className="flex flex-wrap items-center gap-2 text-xs text-fg-secondary">
        <span data-testid="knowledge-enabled" data-enabled={settings.enabled}>
          <Badge tone={settings.enabled ? 'success' : 'neutral'}>
            {t(settings.enabled ? 'knowledgeContext.state.on' : 'knowledgeContext.state.off')}
          </Badge>
        </span>
        <span>
          {t(
            knowledge.inherited
              ? 'knowledgeContext.control.inherited'
              : 'knowledgeContext.control.own',
          )}
        </span>
        <span className="text-fg-muted">
          ·{' '}
          {settings.areas.length === 0
            ? t('knowledgeContext.control.allAreas')
            : settings.areas.map(areaLabel).join(', ')}
        </span>
      </p>
      <PrivacyLine privacy={knowledge.privacy} />
    </div>
  );
}

function Stages({
  activities,
  runId,
}: {
  activities: readonly KnowledgeActivity[];
  runId: string | null;
}) {
  const own = runId === null ? activities : activities.filter((item) => item.agentRunId === runId);
  const stages = currentStages(own);
  const unavailable = own.some((item) => item.code !== null && UNAVAILABLE_CODES.has(item.code));
  return (
    <Section title={t('knowledgeContext.panel.stages')} count={stages.length}>
      {unavailable ? (
        <p
          role="status"
          data-testid="knowledge-unavailable"
          className="rounded-sm border border-line bg-warning-soft px-3 py-2 text-sm text-fg-body"
        >
          {t('knowledgeContext.panel.unavailable')}
        </p>
      ) : null}
      {stages.length === 0 ? (
        <Muted>{t('knowledgeContext.panel.noStages')}</Muted>
      ) : (
        <ol className="flex flex-col gap-1.5" data-testid="knowledge-stages" aria-live="polite">
          {stages.map((activity) => {
            const status = STAGE_STATUS[activity.status];
            return (
              <li
                key={activity.stage}
                data-stage={activity.stage}
                data-status={activity.status}
                className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm"
              >
                <span className="min-w-0 flex-1 break-words text-fg-body">
                  {stageLabel(activity.stage)}
                </span>
                <StatusIndicator
                  tone={status.tone}
                  label={stageStatusLabel(activity)}
                  pulse={activity.status === 'started'}
                />
                {activity.code === null ? null : (
                  <span
                    className="text-xs text-fg-muted"
                    data-testid="knowledge-stage-code"
                    data-code={activity.code}
                  >
                    {stageCodeLabel(activity.code)}
                  </span>
                )}
                {activity.counts === null ? null : (
                  <span className="text-xs text-fg-muted" data-testid="knowledge-stage-counts">
                    {stageCountsText(activity.counts)}
                  </span>
                )}
                <time className="text-xs text-fg-muted" dateTime={activity.at}>
                  {formatDateTime(activity.at)}
                </time>
              </li>
            );
          })}
        </ol>
      )}
    </Section>
  );
}

function SourceRow({
  source,
  focused,
  onFocus,
}: {
  source: KnowledgeUsedSource;
  focused: boolean;
  onFocus(): void;
}) {
  const { document } = source;
  return (
    <li
      className={card}
      data-testid="knowledge-source"
      data-label={source.label}
      data-document={document.documentId}
      data-focused={focused || undefined}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="font-mono text-xs text-fg-muted">[{source.label}]</span>
        <DocumentTitle title={document.title} />
        <DocumentBadges document={document} />
      </div>
      <DocumentFacts document={document} />
      <p className="text-xs text-fg-secondary">
        {t('knowledgeContext.panel.uses', {
          n: formatNumber(source.uses),
          via: source.via.map((via) => t(`knowledgeContext.via.${via}`)).join(', '),
          last: formatDateTime(source.lastUsedAt),
        })}
        {source.agents.length === 0 ? null : (
          <span className="font-mono"> · {source.agents.join(', ')}</span>
        )}
      </p>
      <div>
        <button
          type="button"
          className={linkClass}
          data-testid="knowledge-source-trace"
          aria-pressed={focused}
          onClick={onFocus}
        >
          {t('knowledgeContext.panel.showTrace')}
        </button>
      </div>
    </li>
  );
}

/** One document: what it is, an excerpt on request, and which tests it reached. */
function DocumentFocus({
  focus,
  fallback,
  conversationId,
  onClose,
}: {
  focus: KnowledgeTraceDocRef;
  fallback: KnowledgeDocumentInfo | null;
  conversationId: string | null;
  onClose(): void;
}) {
  const store = usePanelWorkspace();
  const trace = useKnowledgeDocumentTrace(focus);
  const document = trace.data?.document ?? fallback;
  const bank = focus.bank ?? document?.bank;
  const show = (id: string | null) => {
    if (id === null) toast({ tone: 'warning', title: t('chat.parts.panelLimit') });
  };

  return (
    <section
      data-testid="knowledge-document-focus"
      data-document={focus.documentId}
      aria-label={t('knowledgeContext.panel.focusLabel')}
      className="flex min-w-0 flex-col gap-3 rounded-sm border border-line-strong bg-sunken px-3 py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-xs font-medium text-fg-secondary">
          {t('knowledgeContext.panel.focus')}
        </h4>
        <Button size="sm" onClick={onClose} data-testid="knowledge-focus-close">
          {t('common.close')}
        </Button>
      </div>
      {document === null ? (
        <p className="font-mono text-xs break-all text-fg-body">{focus.documentId}</p>
      ) : (
        <>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <DocumentTitle title={document.title} />
            <DocumentBadges document={document} />
          </div>
          <DocumentFacts document={document} />
        </>
      )}

      {bank === undefined ? null : <Excerpt docRef={{ bank, documentId: focus.documentId }} />}

      <Section title={t('knowledgeContext.trace.title')}>
        {trace.data === undefined ? (
          trace.isError ? (
            <Failure error={trace.error} onRetry={() => void trace.refetch()} />
          ) : (
            <PanelLoading />
          )
        ) : (
          <div className="flex flex-col gap-3" data-testid="knowledge-document-trace">
            <div className="flex flex-col gap-1">
              <span className="text-xs text-fg-secondary">
                {t('knowledgeContext.trace.scenarios')}
              </span>
              {trace.data.scenarios.length === 0 ? (
                <Muted>{t('knowledgeContext.trace.noScenarios')}</Muted>
              ) : (
                <ul className="flex flex-col gap-1">
                  {trace.data.scenarios.map((link) => (
                    <li
                      key={`${link.draftId}|${link.scenarioId}|${link.label}`}
                      className="flex min-w-0 flex-wrap items-center gap-2"
                      data-testid="knowledge-trace-scenario"
                    >
                      <button
                        type="button"
                        className={linkClass}
                        onClick={() =>
                          show(
                            openRunPanel(store, 'test_plan', {
                              draftId: link.draftId,
                              conversationId: link.conversationId,
                            }),
                          )
                        }
                      >
                        <span className="font-mono text-xs">{link.scenarioId}</span>{' '}
                        {link.scenarioTitle}
                      </button>
                      <BasisBadge basis={link.basis} />
                      <span className="text-xs text-fg-muted">
                        {t('knowledgeContext.trace.iteration', {
                          n: link.iteration,
                          label: link.label,
                        })}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-xs text-fg-secondary">
                {t('knowledgeContext.trace.agentRuns')}
              </span>
              {trace.data.agentRuns.length === 0 ? (
                <Muted>{t('knowledgeContext.trace.noAgentRuns')}</Muted>
              ) : (
                <ul className="flex flex-col gap-1">
                  {trace.data.agentRuns.map((agentRun) => (
                    <li
                      key={`${agentRun.agentRunId}|${agentRun.via}`}
                      className="flex min-w-0 flex-wrap items-center gap-2 text-sm"
                      data-testid="knowledge-trace-agent-run"
                    >
                      <button
                        type="button"
                        className={linkClass}
                        onClick={() =>
                          show(
                            openKnowledgePanel(store, {
                              runId: agentRun.agentRunId,
                              ...(agentRun.conversationId === null
                                ? conversationId === null
                                  ? {}
                                  : { conversationId }
                                : { conversationId: agentRun.conversationId }),
                            }),
                          )
                        }
                      >
                        <span className="font-mono text-xs">{agentRun.agentId}</span>
                      </button>
                      <span className="text-xs text-fg-muted">
                        {t(`knowledgeContext.via.${agentRun.via}`)} · {formatDateTime(agentRun.at)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-xs text-fg-secondary">
                {t('knowledgeContext.trace.testRuns')}
              </span>
              {trace.data.testRuns.length === 0 ? (
                <Muted>{t('knowledgeContext.trace.noTestRuns')}</Muted>
              ) : (
                <ul className="flex flex-col gap-1">
                  {trace.data.testRuns.map((testRun) => (
                    <li
                      key={testRun.testRunId}
                      className="flex min-w-0 flex-wrap items-center gap-2 text-sm"
                      data-testid="knowledge-trace-test-run"
                    >
                      <Link
                        to="/runs/$runId"
                        params={{ runId: testRun.testRunId }}
                        className={linkClass}
                      >
                        <span className="font-mono text-xs">{testRun.testRunId}</span>
                      </Link>
                      <span className="text-xs text-fg-muted">
                        {formatDateTime(testRun.startedAt)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </Section>
    </section>
  );
}

/**
 * A part of the document's stored text, read only when the user asks and gone (from the screen
 * and the cache) when the excerpt closes. Plain text: nothing in it becomes a link or markup.
 */
function Excerpt({ docRef }: { docRef: KnowledgeDocRef }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col gap-2" data-testid="knowledge-excerpt">
      <div>
        <Button
          size="sm"
          aria-expanded={open}
          data-testid="knowledge-excerpt-toggle"
          onClick={() => setOpen((value) => !value)}
        >
          {t(open ? 'knowledgeContext.excerpt.hide' : 'knowledgeContext.excerpt.show')}
        </Button>
      </div>
      {open ? <ExcerptText docRef={docRef} /> : null}
    </div>
  );
}

function ExcerptText({ docRef }: { docRef: KnowledgeDocRef }) {
  const text = useKnowledgeDocumentText(docRef);
  const { bank, documentId } = docRef;
  useEffect(() => () => dropKnowledgeDocumentText({ bank, documentId }), [bank, documentId]);
  if (text.data === undefined)
    return text.isError ? <Failure error={text.error} /> : <PanelLoading />;
  const body = text.data.text;
  const clipped = body.length > EXCERPT_CHARS;
  return (
    <div
      data-testid="knowledge-excerpt-text"
      data-trust="untrusted"
      className="flex min-w-0 flex-col gap-1.5 rounded-sm border border-dashed border-line-strong bg-panel px-3 py-2"
    >
      <p className="kicker text-fg-muted">{t('knowledgeContext.excerpt.label')}</p>
      {body.trim() === '' ? (
        <Muted>{t('knowledgeContext.excerpt.empty')}</Muted>
      ) : (
        <JiraText
          text={clipped ? `${body.slice(0, EXCERPT_CHARS)}…` : body}
          className="text-sm text-fg-body"
        />
      )}
      {clipped || text.data.truncated ? (
        <p className="text-xs text-fg-muted">{t('knowledgeContext.excerpt.clipped')}</p>
      ) : null}
    </div>
  );
}
