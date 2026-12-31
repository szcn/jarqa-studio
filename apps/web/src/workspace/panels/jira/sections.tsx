import {
  JiraIssueKey,
  TestPlan,
  type JiraCriterion,
  type JiraCriterionKind,
  type JiraCriterionTrace,
  type JiraEnvironmentMatch,
  type JiraIssue,
  type JiraIssueRead,
  type JiraOpenQuestion,
  type JiraQuestionAnswer,
  type JiraRelated,
  type WorkspaceDraft,
} from '@studio/contracts';
import { useState } from 'react';
import { jiraApi } from '../../../api/jira';
import { Badge, Button, toast } from '../../../ds';
import { t } from '../../../i18n';
import { cx } from '../../../lib/cx';
import { answersOf, QuestionAnswer } from '../../../jira/QuestionAnswer';
import { formatDateTime, formatNumber } from '../../../lib/format';
import { openRunPanel } from '../../../runs/workspace';
import { latestDraft, openDraftPanel } from '../../draftsStore';
import { usePanelWorkspace } from '../../store';
import { formatBytes } from '../evidence/shared';
import { Muted, parseDraftJson, Section } from '../parts';
import { TraceChain, TraceStatusBadge, type TraceLookup } from './JiraTrace';
import { CRITERION_KIND, CRITERION_KINDS, type CriteriaGroups } from './model';
import { FailureNote, JiraDate, JiraFrame, JiraPlain } from './parts';

/** Opens another issue of the same connection in a Jira panel; says so when no panel is free. */
function useOpenIssue(connectionId: string): (issueKey: string) => void {
  const store = usePanelWorkspace();
  return (issueKey) => {
    const id = openRunPanel(store, 'jira_viewer', { connectionId, issueKey });
    if (id === null) toast({ tone: 'warning', title: t('chat.parts.panelLimit') });
  };
}

/* ---- Epic / parent issue ---- */

/** The epic (or the parent of a subtask). Data Center gives only the key: no summary is made up. */
export function ParentRef({
  parent,
  connectionId,
}: {
  parent: NonNullable<JiraIssue['parent']>;
  connectionId: string;
}) {
  const openIssue = useOpenIssue(connectionId);
  return (
    <span
      className="flex min-w-0 flex-col items-start gap-0.5"
      data-testid="jira-parent"
      data-epic={parent.isEpic ? 'true' : 'false'}
    >
      <span className="font-mono text-xs break-all text-fg-secondary">{parent.key}</span>
      {parent.summary === undefined || parent.summary === '' ? (
        <span className="text-xs text-fg-muted">{t('jira.panel.source.parentNoSummary')}</span>
      ) : (
        <JiraPlain text={parent.summary} />
      )}
      <Button size="sm" variant="ghost" onClick={() => openIssue(parent.key)}>
        {t('jira.panel.related.open')}
      </Button>
    </span>
  );
}

/* ---- Extra fields (only the connection's allow-listed custom fields) ---- */

export function CustomFieldsSection({ fields }: { fields: JiraIssue['customFields'] }) {
  if (fields.length === 0) return null;
  return (
    <Section title={t('jira.panel.customFields.title')} count={fields.length}>
      <p className="text-xs text-fg-muted">{t('jira.panel.customFields.note')}</p>
      <ul className="flex min-w-0 flex-col gap-2" data-testid="jira-custom-fields">
        {fields.map((field) => (
          <li key={field.id} data-testid="jira-custom-field" data-field-id={field.id}>
            <JiraFrame label={t('jira.panel.customFields.field')}>
              <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-xs text-fg-muted">
                <JiraPlain text={field.name} className="font-medium text-fg-secondary" />
                {field.name === field.id ? null : (
                  <span className="font-mono break-all">{field.id}</span>
                )}
              </p>
              {field.text.trim() === '' ? (
                <p className="text-sm text-fg-muted">{t('jira.panel.frame.empty')}</p>
              ) : (
                <JiraPlain text={field.text} className="text-sm" />
              )}
            </JiraFrame>
          </li>
        ))}
      </ul>
    </Section>
  );
}

/* ---- Registered environment (Studio's own record, not Jira data) ---- */

export function EnvironmentSection({ environment }: { environment: JiraEnvironmentMatch }) {
  const chosen = environment.candidates.find((item) => item.id === environment.environmentId);
  return (
    <Section title={t('jira.panel.environment.title')}>
      <div
        data-testid="jira-environment"
        data-status={environment.status}
        className="flex min-w-0 flex-col gap-2 rounded-sm border border-line bg-panel px-3 py-2"
      >
        <p className="text-xs text-fg-muted">{t('jira.panel.environment.note')}</p>
        <p className="text-sm text-fg-body">
          {t(
            environment.status === 'resolved' && environment.basis !== undefined
              ? `jira.panel.environment.basis.${environment.basis}`
              : `jira.panel.environment.status.${environment.status}`,
            { name: chosen?.name ?? '' },
          )}
        </p>
        {environment.requested === null ? null : (
          <p className="text-sm text-fg-secondary">
            {t('jira.panel.environment.requested')}{' '}
            <span className="font-mono break-all text-fg-body">{environment.requested}</span>
          </p>
        )}
        {environment.candidates.length === 0 ? null : (
          <ul aria-label={t('jira.panel.environment.candidates')} className="flex min-w-0 flex-col">
            {environment.candidates.map((candidate) => (
              <li
                key={candidate.id}
                data-testid="jira-environment-candidate"
                data-selected={candidate.id === environment.environmentId ? 'true' : 'false'}
                className="flex min-w-0 flex-col gap-1 border-t border-line-subtle py-2 first:border-t-0"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="min-w-0 text-sm font-medium break-words text-fg">
                    {candidate.name}
                  </span>
                  <Badge>{t(`jira.panel.environment.kind.${candidate.kind}`)}</Badge>
                  {candidate.id === environment.environmentId ? (
                    <Badge tone="success">{t('jira.panel.environment.matched')}</Badge>
                  ) : null}
                </div>
                <p className="text-sm text-fg-secondary">
                  {t('jira.panel.environment.baseUrl')}{' '}
                  {candidate.baseUrl === undefined ? (
                    <span className="text-fg-muted">{t('jira.panel.environment.unknown')}</span>
                  ) : (
                    <span className="font-mono break-all text-fg-body">{candidate.baseUrl}</span>
                  )}
                </p>
                <p className="text-sm text-fg-secondary">
                  {t('jira.panel.environment.allowWrites')}{' '}
                  <span className="text-fg-body">
                    {candidate.allowWrites === undefined
                      ? t('jira.panel.environment.unknown')
                      : t(
                          candidate.allowWrites
                            ? 'jira.panel.environment.writesYes'
                            : 'jira.panel.environment.writesNo',
                        )}
                  </span>
                </p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Section>
  );
}

/* ---- Criteria: three groups, each with its own tone, each criterion with its flow ---- */

const groupFrame: Record<JiraCriterionKind, string> = {
  explicit: 'border-line',
  ai_suggested: 'border-ai-line',
  assumption: 'border-warning',
};

function CriterionItem({
  criterion,
  trace,
  lookup,
}: {
  criterion: JiraCriterion;
  trace: JiraCriterionTrace | undefined;
  lookup: TraceLookup | null;
}) {
  const info = CRITERION_KIND[criterion.kind];
  return (
    <li
      data-testid={`jira-criterion-${criterion.id}`}
      data-kind={criterion.kind}
      className={cx(
        'flex min-w-0 flex-col gap-2 rounded-sm border bg-panel px-3 py-2',
        groupFrame[criterion.kind],
      )}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="font-mono text-xs text-fg-muted">{criterion.id}</span>
        <Badge tone={info.tone}>{t(info.labelKey)}</Badge>
        {trace === undefined ? null : <TraceStatusBadge status={trace.status} />}
      </div>
      {criterion.kind === 'explicit' ? (
        <JiraFrame label={criterion.sourceLabel}>
          <JiraPlain text={criterion.text} className="text-sm" />
        </JiraFrame>
      ) : (
        <>
          <p className="min-w-0 text-sm break-words whitespace-pre-wrap text-fg-body">
            {criterion.text}
          </p>
          {criterion.rationale === null ? null : (
            <p className="min-w-0 text-sm break-words text-fg-secondary">
              <span className="kicker text-fg-muted">{t('jira.panel.criteria.rationale')} </span>
              {criterion.rationale}
            </p>
          )}
        </>
      )}
      {trace === undefined || lookup === null ? null : <TraceChain trace={trace} lookup={lookup} />}
    </li>
  );
}

export function CriteriaSection({
  groups,
  traces,
  lookup,
}: {
  groups: CriteriaGroups;
  traces: ReadonlyMap<string, JiraCriterionTrace>;
  lookup: TraceLookup | null;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="jira-criteria">
      {CRITERION_KINDS.map((kind) => {
        const info = CRITERION_KIND[kind];
        const items = groups[kind];
        return (
          <Section key={kind} title={t(info.titleKey)} count={items.length}>
            <p className="text-xs text-fg-muted">{t(info.noteKey)}</p>
            {items.length === 0 ? (
              <p className="text-sm text-fg-muted" data-testid={`jira-criteria-empty-${kind}`}>
                {t(`jira.panel.criteria.none.${kind}`)}
              </p>
            ) : (
              <ul
                aria-label={t(info.titleKey)}
                data-testid={`jira-criteria-${kind}`}
                className="flex min-w-0 flex-col gap-2"
              >
                {items.map((criterion) => (
                  <CriterionItem
                    key={criterion.id}
                    criterion={criterion}
                    trace={traces.get(criterion.id)}
                    lookup={lookup}
                  />
                ))}
              </ul>
            )}
          </Section>
        );
      })}
    </div>
  );
}

/* ---- Open questions ---- */

/**
 * The issue's open questions. With `answerable` (the panel is on the focus issue of a
 * conversation) each one can be answered there (E-02, K-150); an answered one says who and when.
 * `answers` is the conversation's whole list, superseded ones included (K-180).
 */
export function QuestionsSection({
  questions,
  answers = [],
  answerable = null,
}: {
  questions: readonly JiraOpenQuestion[];
  answers?: readonly JiraQuestionAnswer[];
  /** The conversation the answers go to; null: answers are not taken here. */
  answerable?: string | null;
}) {
  return (
    <Section title={t('jira.panel.questions.title')} count={questions.length}>
      {questions.length === 0 ? (
        <Muted>{t('jira.panel.questions.none')}</Muted>
      ) : (
        <ul className="flex min-w-0 flex-col gap-2" data-testid="jira-questions">
          {questions.map((question) => {
            // K-180: answered only by an answer that was not superseded.
            const state = answersOf(answers, question.id);
            return (
              <li
                key={question.id}
                data-testid="jira-question"
                data-kind={question.kind}
                data-question-id={question.id}
                data-answered={state.current !== undefined ? 'true' : 'false'}
                data-superseded={state.superseded.length}
                className="flex min-w-0 flex-col gap-2 rounded-sm border border-line bg-panel px-3 py-2"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <Badge tone={question.kind === 'conflict' ? 'warning' : 'neutral'}>
                    {t(`jira.panel.questions.kind.${question.kind}`)}
                  </Badge>
                  <Badge tone={question.origin === 'agent' ? 'ai' : 'neutral'}>
                    {t(`jira.panel.questions.origin.${question.origin}`)}
                  </Badge>
                  {question.criterionId === null ? null : (
                    <span className="font-mono text-xs text-fg-muted">{question.criterionId}</span>
                  )}
                </div>
                <p className="min-w-0 text-sm break-words whitespace-pre-wrap text-fg-body">
                  {question.text}
                </p>
                {question.quotes.length === 0 ? null : (
                  <JiraFrame label={t('jira.panel.questions.quotes')}>
                    <ul className="flex min-w-0 flex-col gap-2">
                      {question.quotes.map((quote, index) => (
                        <li key={`${index}:${quote.ref}`} className="flex min-w-0 flex-col gap-0.5">
                          <span className="text-xs text-fg-muted">
                            {t(`jira.panel.questions.source.${quote.source}`)}{' '}
                            <span className="font-mono break-all">{quote.ref}</span>
                          </span>
                          <JiraPlain text={quote.excerpt} className="text-sm" />
                        </li>
                      ))}
                    </ul>
                  </JiraFrame>
                )}
                {answerable !== null ||
                state.current !== undefined ||
                state.superseded.length > 0 ? (
                  <QuestionAnswer
                    conversationId={answerable}
                    question={question}
                    answers={answers}
                  />
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

/* ---- Test plan ---- */

export interface PlanLink {
  draft: WorkspaceDraft;
  plan: TestPlan | null;
}

export function planLink(drafts: readonly WorkspaceDraft[]): PlanLink | null {
  const draft = latestDraft(drafts, 'plan');
  if (draft === null) return null;
  const parsed = parseDraftJson(TestPlan, draft.content);
  return { draft, plan: parsed.ok ? parsed.value : null };
}

export function PlanSection({
  conversationId,
  link,
  loaded,
  failed,
  criterionIds,
}: {
  conversationId: string | null;
  link: PlanLink | null;
  loaded: boolean;
  /** The conversation's drafts could not be read: said so, not shown as "no plan". */
  failed: boolean;
  criterionIds: readonly string[];
}) {
  const store = usePanelWorkspace();
  const title = t('jira.panel.plan.title');
  if (conversationId === null) {
    return (
      <Section title={title}>
        <Muted>{t('jira.panel.plan.noConversation')}</Muted>
      </Section>
    );
  }
  if (link === null) {
    return (
      <Section title={title}>
        <p className="text-sm text-fg-muted" data-testid="jira-plan-none">
          {t(
            loaded ? 'jira.panel.plan.none' : failed ? 'jira.panel.plan.failed' : 'common.loading',
          )}
        </p>
      </Section>
    );
  }
  const { draft, plan } = link;
  const planned = new Set(plan?.requirements.map((item) => item.id) ?? []);
  const missing = criterionIds.filter((id) => !planned.has(id));
  const open = () => {
    const id = openDraftPanel(
      { id: draft.id, kind: 'plan', title: draft.title, conversationId: draft.conversationId },
      { store },
    );
    if (id === null) toast({ tone: 'warning', title: t('chat.parts.panelLimit') });
  };
  return (
    <Section title={title}>
      <div
        data-testid="jira-plan"
        className="flex min-w-0 flex-col gap-2 rounded-sm border border-line bg-panel px-3 py-2"
      >
        <p className="min-w-0 text-sm font-medium break-words text-fg">{draft.title}</p>
        {plan === null ? (
          <p className="text-sm text-fg-muted">{t('jira.panel.plan.unreadable')}</p>
        ) : criterionIds.length === 0 ? (
          <p className="text-sm text-fg-muted">{t('jira.panel.plan.noCriteria')}</p>
        ) : (
          <>
            <p className="text-sm text-fg-body" data-testid="jira-plan-coverage">
              {t('jira.panel.plan.inPlan', {
                n: criterionIds.length - missing.length,
                total: criterionIds.length,
              })}
            </p>
            {missing.length === 0 ? null : (
              <p className="text-sm text-fg-secondary">
                {t('jira.panel.plan.missing')}{' '}
                <span className="font-mono text-xs break-all">{missing.join(', ')}</span>
              </p>
            )}
          </>
        )}
        <div>
          <Button size="sm" onClick={open} data-testid="jira-plan-open">
            {t('jira.panel.plan.open')}
          </Button>
        </div>
      </div>
    </Section>
  );
}

/* ---- Related: comments, subtasks, links (only when asked for) ---- */

const RELATED_LIMIT = 20;

export function RelatedSection({
  read,
  onLoaded,
}: {
  read: Pick<JiraIssueRead, 'connectionId' | 'issueKey'> & {
    /** Keys only, from the read itself; their content comes with the request below. */
    relatedKeys?: JiraIssue['relatedKeys'];
  };
  /** The answer carries conflicts between comments and criteria: the panel lists them as questions. */
  onLoaded: (related: JiraRelated) => void;
}) {
  const openIssue = useOpenIssue(read.connectionId);
  const [related, setRelated] = useState<JiraRelated | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const load = () => {
    setBusy(true);
    setError(null);
    jiraApi.issues
      .related({
        connectionId: read.connectionId,
        issueKey: read.issueKey,
        kinds: ['comments', 'subtasks', 'links'],
        limit: RELATED_LIMIT,
      })
      .then((answer) => {
        setRelated(answer);
        onLoaded(answer);
      }, setError)
      .finally(() => setBusy(false));
  };
  const keys = read.relatedKeys ?? { subtasks: [], links: [] };
  const keyGroups = (['subtasks', 'links'] as const).filter((name) => keys[name].length > 0);

  const refs = related === null ? [] : [...related.subtasks, ...related.links];
  return (
    <Section title={t('jira.panel.related.title')}>
      {related === null ? (
        <div className="flex min-w-0 flex-col gap-2">
          <p className="text-sm text-fg-muted">{t('jira.panel.related.hint')}</p>
          {keyGroups.length === 0 ? null : (
            <dl className="flex min-w-0 flex-col gap-2" data-testid="jira-related-keys">
              {keyGroups.map((name) => (
                <div key={name} className="flex min-w-0 flex-col gap-1">
                  <dt className="kicker text-fg-muted">
                    {t(`jira.panel.related.keys.${name}`, { n: keys[name].length })}
                  </dt>
                  <dd className="flex min-w-0 flex-wrap gap-1">
                    {keys[name].map((key) => (
                      <Button
                        key={key}
                        size="sm"
                        variant="ghost"
                        className="font-mono"
                        data-testid="jira-related-key"
                        data-kind={name}
                        aria-label={t('jira.panel.related.openNamed', { key })}
                        onClick={() => openIssue(key)}
                      >
                        {key}
                      </Button>
                    ))}
                  </dd>
                </div>
              ))}
            </dl>
          )}
          {error === null ? null : <FailureNote error={error} testId="jira-related-failure" />}
          <div>
            <Button size="sm" onClick={load} loading={busy} data-testid="jira-related-load">
              {t('jira.panel.related.load')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex min-w-0 flex-col gap-3" data-testid="jira-related">
          {related.redactions === 0 ? null : (
            <p className="text-xs text-fg-muted">
              {t('jira.panel.redactions', { n: related.redactions })}
            </p>
          )}
          <div className="flex min-w-0 flex-col gap-2">
            <h5 className="kicker text-fg-muted">
              {t('jira.panel.related.comments', {
                n: related.comments.length,
                total: related.commentsTotal ?? related.comments.length,
              })}
            </h5>
            {related.comments.length === 0 ? (
              <Muted>{t('jira.panel.related.noComments')}</Muted>
            ) : (
              <ul className="flex min-w-0 flex-col gap-2">
                {related.comments.map((comment) => (
                  <li key={comment.id} data-testid="jira-comment" className="min-w-0">
                    <JiraFrame label={t('jira.panel.related.comment')}>
                      <p className="flex min-w-0 flex-wrap gap-x-2 text-xs text-fg-muted">
                        <JiraPlain
                          text={comment.author ?? t('jira.panel.related.noAuthor')}
                          className="text-fg-secondary"
                        />
                        <JiraDate value={comment.created} />
                      </p>
                      <JiraPlain text={comment.body} className="text-sm" />
                    </JiraFrame>
                  </li>
                ))}
              </ul>
            )}
            {related.truncated.comments ? (
              <Muted>{t('jira.panel.related.truncated', { n: RELATED_LIMIT })}</Muted>
            ) : null}
            {related.restrictedCommentsHidden === 0 ? null : (
              <p className="text-sm text-fg-secondary" data-testid="jira-restricted-comments">
                {t('jira.panel.related.restrictedHidden', {
                  n: related.restrictedCommentsHidden,
                })}
              </p>
            )}
          </div>
          <div className="flex min-w-0 flex-col gap-2">
            <h5 className="kicker text-fg-muted">
              {t('jira.panel.related.issues', { n: refs.length })}
            </h5>
            {refs.length === 0 ? (
              <Muted>{t('jira.panel.related.noIssues')}</Muted>
            ) : (
              <ul className="flex min-w-0 flex-col gap-2">
                {refs.map((ref, index) => (
                  <li key={`${index}:${ref.key}`} data-testid="jira-related-issue">
                    <JiraFrame
                      label={t(
                        ref.direction === 'subtask'
                          ? 'jira.panel.related.subtask'
                          : 'jira.panel.related.link',
                      )}
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="font-mono text-xs break-all text-fg-secondary">
                          {ref.key}
                        </span>
                        <JiraPlain text={ref.relation} className="text-xs text-fg-muted" />
                        {ref.status === null ? null : (
                          <JiraPlain text={ref.status} className="text-xs text-fg-muted" />
                        )}
                      </div>
                      <JiraPlain text={ref.summary} className="text-sm" />
                    </JiraFrame>
                    {JiraIssueKey.safeParse(ref.key).success ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="mt-1"
                        onClick={() => openIssue(ref.key)}
                      >
                        {t('jira.panel.related.open')}
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            {related.truncated.subtasks || related.truncated.links ? (
              <Muted>{t('jira.panel.related.truncated', { n: RELATED_LIMIT })}</Muted>
            ) : null}
          </div>
        </div>
      )}
    </Section>
  );
}

/* ---- Read history ---- */

export function HistorySection({
  items,
  shownId,
  onShow,
  onCompare,
}: {
  items: readonly JiraIssueRead[];
  shownId: string;
  onShow: (readId: string) => void;
  /** Compare the shown read with this one. */
  onCompare: (readId: string) => void;
}) {
  return (
    <Section title={t('jira.panel.history.title')} count={items.length}>
      {items.length === 0 ? (
        <Muted>{t('jira.panel.history.none')}</Muted>
      ) : (
        <ul
          data-testid="jira-history"
          className="flex max-h-72 min-w-0 flex-col overflow-y-auto rounded-sm border border-line"
        >
          {items.map((item) => {
            const shown = item.id === shownId;
            return (
              <li
                key={item.id}
                data-testid="jira-history-item"
                data-shown={shown ? 'true' : 'false'}
                className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line-subtle px-3 py-2 last:border-b-0"
              >
                <span className="text-sm text-fg-body">
                  {t('jira.panel.history.readAt', { at: formatDateTime(item.readAt) })}
                </span>
                <span className="text-xs text-fg-muted">
                  {t('jira.panel.history.updated')} <JiraDate value={item.jiraUpdated} />
                </span>
                {item.changedSincePrevious ? (
                  <Badge tone="warning">{t('jira.panel.history.changed')}</Badge>
                ) : null}
                {shown ? (
                  <Badge>{t('jira.panel.history.shown')}</Badge>
                ) : (
                  <span className="ml-auto flex shrink-0 gap-1">
                    <Button size="sm" variant="ghost" onClick={() => onShow(item.id)}>
                      {t('jira.panel.history.show')}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => onCompare(item.id)}>
                      {t('jira.panel.history.compare')}
                    </Button>
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

/* ---- Attachments (metadata only; the content is never downloaded) ---- */

export function AttachmentsSection({ read }: { read: JiraIssueRead }) {
  const { attachments } = read.issue;
  if (attachments.length === 0) return null;
  return (
    <Section title={t('jira.panel.attachments.title')} count={attachments.length}>
      <p className="text-xs text-fg-muted">{t('jira.panel.attachments.note')}</p>
      <JiraFrame>
        <ul className="flex min-w-0 flex-col gap-1">
          {attachments.map((attachment) => (
            <li
              key={attachment.id}
              className="flex min-w-0 flex-wrap gap-x-2 text-sm"
              data-testid="jira-attachment"
            >
              <JiraPlain text={attachment.filename} />
              <span className="text-xs text-fg-muted">
                {attachment.mimeType ?? t('jira.panel.attachments.noType')}
                {attachment.sizeBytes === null ? null : ` · ${formatBytes(attachment.sizeBytes)}`}
              </span>
            </li>
          ))}
        </ul>
      </JiraFrame>
    </Section>
  );
}

export function Counts({ read }: { read: JiraIssueRead }) {
  const { counts } = read.issue;
  return (
    <p className="text-xs text-fg-muted" data-testid="jira-counts">
      {t('jira.panel.counts', {
        subtasks: formatNumber(counts.subtasks),
        links: formatNumber(counts.links),
        attachments: formatNumber(counts.attachments),
      })}
    </p>
  );
}
