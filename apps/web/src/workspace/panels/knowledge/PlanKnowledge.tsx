import type { KnowledgePlanSource, PlanScenario } from '@studio/contracts';
import { useState } from 'react';
import { useKnowledgeScenarioTrace } from '../../../api/knowledgeContext';
import { readFailureText } from '../../../api/readFailure';
import { toast } from '../../../ds';
import { t } from '../../../i18n';
import { JiraText } from '../../../jira/JiraText';
import { usePanelWorkspace } from '../../store';
import { Muted, Section } from '../parts';
import { openKnowledgePanel } from './open';
import { BasisBadge, DocumentBadges, KnowledgeDocumentsLink, linkClass } from './parts';
import { RecordStatusBadge, RoleBadge, sortByRole } from './roles';

/*
 * FAZ 7.4 on the test plan: which company knowledge a scenario rests on. The server resolved
 * every label (`TestPlan.knowledgeSources`) and wrote the basis (K-226); a label it could not
 * resolve is shown as it is, marked, never as a link. A chip opens the knowledge panel on that
 * document (and from there the tests it reached).
 */

export interface PlanKnowledgeContext {
  draftId: string;
  conversationId: string;
  sources: ReadonlyMap<string, KnowledgePlanSource>;
}

function useOpenDocument(conversationId: string) {
  const store = usePanelWorkspace();
  return (source: Pick<KnowledgePlanSource, 'documentId' | 'bank'>) => {
    const id = openKnowledgePanel(store, {
      conversationId,
      knowledgeDocumentId: source.documentId,
      knowledgeBank: source.bank,
    });
    if (id === null) toast({ tone: 'warning', title: t('chat.parts.panelLimit') });
  };
}

function SourceChip({
  source,
  onOpen,
}: {
  source: KnowledgePlanSource;
  onOpen(source: KnowledgePlanSource): void;
}) {
  return (
    <button
      type="button"
      data-testid="plan-knowledge-chip"
      data-label={source.label}
      data-document={source.documentId}
      aria-label={t('knowledgeContext.plan.openSource', { label: source.label })}
      onClick={() => onOpen(source)}
      className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-xs border border-line bg-canvas px-1.5 py-0.5 text-xs text-fg-body transition-colors motion-fast hover:border-line-strong hover:bg-hover hover:text-fg"
    >
      <span className="shrink-0 font-mono text-fg-muted">{source.label}</span>
      {source.title === null ? null : (
        <JiraText as="span" text={source.title} className="truncate" />
      )}
    </button>
  );
}

/** The chips of one scenario: its basis, each cited source, and the trace on request. */
export function ScenarioKnowledge({
  scenario,
  context,
}: {
  scenario: PlanScenario;
  context: PlanKnowledgeContext;
}) {
  const refs = scenario.knowledgeRefs ?? [];
  const basis = scenario.knowledgeBasis;
  const open = useOpenDocument(context.conversationId);
  const [traceOpen, setTraceOpen] = useState(false);
  if (refs.length === 0 && (basis === undefined || basis === 'none')) return null;

  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="scenario-knowledge">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="text-xs text-fg-secondary">{t('knowledgeContext.plan.basis')}:</span>
        {basis === undefined ? null : <BasisBadge basis={basis} />}
        {refs.map((label) => {
          const source = context.sources.get(label);
          return source === undefined ? (
            <span
              key={label}
              data-testid="plan-knowledge-unresolved"
              className="font-mono text-xs text-fg-muted"
            >
              {t('knowledgeContext.plan.unresolved', { label })}
            </span>
          ) : (
            <SourceChip key={label} source={source} onOpen={open} />
          );
        })}
        <button
          type="button"
          className={linkClass}
          aria-expanded={traceOpen}
          data-testid="scenario-trace-toggle"
          onClick={() => setTraceOpen((value) => !value)}
        >
          <span className="text-xs">
            {t(traceOpen ? 'knowledgeContext.plan.traceHide' : 'knowledgeContext.plan.traceShow')}
          </span>
        </button>
      </div>
      {traceOpen ? (
        <ScenarioTrace draftId={context.draftId} scenarioId={scenario.id} onOpen={open} />
      ) : null}
    </div>
  );
}

/** "Which documents does this scenario rest on", as the server keeps it for the plan's last iteration. */
function ScenarioTrace({
  draftId,
  scenarioId,
  onOpen,
}: {
  draftId: string;
  scenarioId: string;
  onOpen(source: KnowledgePlanSource): void;
}) {
  const trace = useKnowledgeScenarioTrace({ draftId, scenarioId });
  if (trace.data === undefined) {
    return (
      <p className="text-xs text-fg-muted" data-testid="scenario-trace-state" role="status">
        {trace.isError
          ? readFailureText(trace.error).summary
          : t('knowledgeContext.plan.traceLoading')}
      </p>
    );
  }
  const { documents } = trace.data;
  return (
    <div
      className="flex flex-col gap-1.5 border-l border-line-subtle pl-3"
      data-testid="scenario-trace"
      data-iteration={trace.data.iteration}
    >
      {documents.length === 0 ? (
        <Muted>{t('knowledgeContext.plan.traceEmpty')}</Muted>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {documents.map((document) => (
            <li
              key={`${document.label}|${document.documentId}`}
              className="flex min-w-0 flex-wrap items-center gap-2"
              data-testid="scenario-trace-document"
            >
              <button
                type="button"
                className={linkClass}
                aria-label={t('knowledgeContext.plan.openSource', { label: document.label })}
                onClick={() => onOpen(document)}
              >
                <span className="font-mono text-xs">[{document.label}]</span>{' '}
                {document.title ?? t('knowledgeContext.document.untitled')}
              </button>
              <DocumentBadges document={document} />
              <span className="font-mono text-xs break-all text-fg-muted">
                {document.documentId}
              </span>
            </li>
          ))}
        </ul>
      )}
      <KnowledgeDocumentsLink />
    </div>
  );
}

/** Every source the plan rests on (server-resolved), each opening the knowledge panel. */
export function PlanKnowledgeSources({
  sources,
  conversationId,
}: {
  sources: readonly KnowledgePlanSource[];
  conversationId: string;
}) {
  const open = useOpenDocument(conversationId);
  // FAZ 8 §9: strongest role first; a record written before FAZ 8 has no role (kept last).
  const ordered = sortByRole(sources);
  const roled = sources.some((source) => source.role !== undefined);
  return (
    <Section title={t('knowledgeContext.plan.sources')} count={sources.length}>
      <ul className="flex flex-col gap-1.5" data-testid="plan-knowledge-sources">
        {ordered.map((source) => (
          <li
            key={`${source.label}|${source.documentId}`}
            className="flex min-w-0 flex-wrap items-center gap-2"
          >
            <SourceChip source={source} onOpen={open} />
            <RoleBadge role={source.role} />
            <RecordStatusBadge status={source.recordStatus} />
            <DocumentBadges document={source} />
            <span className="font-mono text-xs break-all text-fg-muted">{source.documentId}</span>
          </li>
        ))}
      </ul>
      <p className="text-xs text-fg-muted">{t('knowledgeContext.plan.sourcesNote')}</p>
      {roled ? <p className="text-xs text-fg-muted">{t('knowledgeRoles.priorityNote')}</p> : null}
    </Section>
  );
}
