import type { Assertion, JiraIssueRead, JiraRelated, TestCase } from '@studio/contracts';
import { Ticket } from 'lucide-react';
import { useMemo, useState } from 'react';
import { jiraApi } from '../../../api/jira';
import {
  jiraKeys,
  useConversationJira,
  useJiraConnections,
  useJiraIssueReads,
  useJiraRead,
  useRunJiraLink,
} from '../../../api/jiraQueries';
import { queryClient } from '../../../api/queries';
import { useRunAssertions, useTestRun } from '../../../api/runQueries';
import { safeUrl } from '../../../chat/Markdown';
import { RegressionCandidates } from '../../../defects/regression';
import { Badge, Button, Select } from '../../../ds';
import { t } from '../../../i18n';
import { formatDateTime } from '../../../lib/format';
import { useConversationDrafts } from '../../draftsStore';
import type { WorkspacePanelProps } from '../../registry';
import { PanelLoading, PanelMessage, Section } from '../parts';
import { RiskSection, ScopeSection } from './analysis';
import { JiraDiffView } from './JiraDiffView';
import type { TraceLookup } from './JiraTrace';
import {
  analysisFor,
  contextFor,
  criteriaCount,
  descriptionText,
  groupCriteria,
  linkedRuns,
  mergeQuestions,
  newerChangedRead,
  panelSource,
  siteOf,
  sourceKey,
  traceById,
  traceCoverage,
  type JiraPanelSource,
} from './model';
import { Fact, FailureNote, JiraDate, JiraFrame, JiraPlain, JiraText, Notice } from './parts';
import {
  AttachmentsSection,
  Counts,
  CriteriaSection,
  CustomFieldsSection,
  EnvironmentSection,
  HistorySection,
  ParentRef,
  PlanSection,
  planLink,
  QuestionsSection,
  RelatedSection,
} from './sections';

/**
 * `jira_viewer` panel (FAZ 7). Target, most specific first: `readId` (one stored read),
 * `connectionId` + `issueKey` (the issue's latest read), `runId` (the frozen copy a run is
 * linked to), `conversationId` (the conversation's focus issue).
 *
 * The panel carries no content: it reads the stored, cleaned read from the server and shows
 * the source issue with its times, the criteria in three groups that are never mixed (written
 * in the issue / suggested by the agent / assumed), the open questions, the test plan, and for
 * every criterion its way through the linked run down to the evidence. When a later read of
 * the issue differs, it says so and shows the difference. Jira text is untrusted data
 * (`parts.tsx`); the registered environment is Studio's own record and is labelled as such.
 */
export default function JiraIssuePanel({ panel }: WorkspacePanelProps) {
  const source = panelSource(panel.target);
  return (
    <JiraPanelBody
      key={sourceKey(source)}
      source={source}
      conversationId={panel.target.conversationId ?? null}
    />
  );
}

const icon = <Ticket aria-hidden="true" />;

function JiraPanelBody({
  source,
  conversationId,
}: {
  source: JiraPanelSource;
  conversationId: string | null;
}) {
  const direct = useJiraRead(source.via === 'read' ? source.readId : null);
  const reads = useJiraIssueReads(
    source.via === 'issue' ? source.connectionId : null,
    source.via === 'issue' ? source.issueKey : null,
  );
  const runLink = useRunJiraLink(source.via === 'run' ? source.runId : null);
  const context = useConversationJira(source.via === 'conversation' ? source.conversationId : null);

  if (source.via === 'none') {
    return (
      <div data-testid="jira-panel-unbound" className="h-full">
        <PanelMessage
          icon={icon}
          title={t('jira.panel.none.title')}
          body={t('jira.panel.none.body')}
        />
      </div>
    );
  }
  const query =
    source.via === 'read'
      ? direct
      : source.via === 'issue'
        ? reads
        : source.via === 'run'
          ? runLink
          : context;
  if (query.data === undefined) {
    if (query.isError) {
      return (
        <div className="p-4">
          <FailureNote error={query.error} onRetry={() => void query.refetch()} />
        </div>
      );
    }
    return <PanelLoading />;
  }

  const base: JiraIssueRead | null =
    (source.via === 'read'
      ? direct.data
      : source.via === 'issue'
        ? reads.data?.items[0]
        : source.via === 'run'
          ? runLink.data?.snapshot
          : context.data?.read) ?? null;

  if (base === null) {
    if (source.via === 'issue') {
      return <UnreadIssue connectionId={source.connectionId} issueKey={source.issueKey} />;
    }
    return (
      <div data-testid="jira-panel-empty" className="h-full">
        <PanelMessage
          icon={icon}
          title={t(
            source.via === 'run'
              ? 'jira.panel.empty.runTitle'
              : 'jira.panel.empty.conversationTitle',
          )}
          body={t(
            source.via === 'run' ? 'jira.panel.empty.runBody' : 'jira.panel.empty.conversationBody',
          )}
        />
      </div>
    );
  }
  return (
    <JiraIssueView
      key={`${base.connectionId}:${base.issueKey}`}
      base={base}
      source={source}
      conversationId={conversationId ?? base.conversationId}
    />
  );
}

/** Reads the issue from Jira on the user's request and makes every cached Jira read stale. */
function refreshAfterRead(read: Pick<JiraIssueRead, 'connectionId' | 'issueKey'>) {
  void queryClient.invalidateQueries({
    queryKey: jiraKeys.issueReads(read.connectionId, read.issueKey),
  });
  void queryClient.invalidateQueries({ queryKey: jiraKeys.runs });
  void queryClient.invalidateQueries({ queryKey: jiraKeys.conversations });
}

/** An issue of a connection that Studio has no stored read of: nothing is shown until it is read. */
function UnreadIssue({ connectionId, issueKey }: { connectionId: string; issueKey: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const read = () => {
    setBusy(true);
    setError(null);
    jiraApi.issues
      .read({ ref: issueKey, connectionId })
      .then(() => refreshAfterRead({ connectionId, issueKey }), setError)
      .finally(() => setBusy(false));
  };
  return (
    <div className="flex min-w-0 flex-col gap-3 p-4" data-testid="jira-panel-unread">
      <p className="font-mono text-sm text-fg">{issueKey}</p>
      <p className="text-sm text-fg-body">{t('jira.panel.unread.body')}</p>
      {error === null ? null : <FailureNote error={error} testId="jira-read-failure" />}
      <div>
        <Button onClick={read} loading={busy} data-testid="jira-read">
          {t('jira.panel.unread.read')}
        </Button>
      </div>
    </div>
  );
}

const NO_READS: JiraIssueRead[] = [];

function JiraIssueView({
  base,
  source,
  conversationId,
}: {
  base: JiraIssueRead;
  source: JiraPanelSource;
  conversationId: string | null;
}) {
  const [pickedReadId, setPickedReadId] = useState<string | null>(null);
  const [pickedRunId, setPickedRunId] = useState<string | null>(null);
  const [diff, setDiff] = useState<{ from: string; to: string } | null>(null);
  const [related, setRelated] = useState<JiraRelated | null>(null);
  const [busy, setBusy] = useState(false);
  const [rereadError, setRereadError] = useState<unknown>(null);

  const history = useJiraIssueReads(base.connectionId, base.issueKey);
  const items = history.data?.items ?? NO_READS;
  const shown = items.find((item) => item.id === pickedReadId) ?? base;
  const { issue } = shown;

  const contextQuery = useConversationJira(conversationId);
  const context = contextFor(contextQuery.data, shown);
  const runs = linkedRuns(context, shown.issueKey);
  const runId =
    source.via === 'run'
      ? source.runId
      : (runs.find((run) => run.runId === pickedRunId)?.runId ?? runs[0]?.runId ?? null);
  const linkQuery = useRunJiraLink(runId);
  const connections = useJiraConnections();
  const link = linkQuery.data ?? null;
  const linkedRunId = link === null ? null : runId;
  const runDetail = useTestRun(linkedRunId);
  const runAssertions = useRunAssertions(linkedRunId);
  const drafts = useConversationDrafts(conversationId);
  const plan = useMemo(() => planLink(drafts.drafts), [drafts.drafts]);

  const groups = useMemo(
    () =>
      groupCriteria(
        shown.criteria,
        (context?.proposals ?? []).filter((item) => item.issueKey === shown.issueKey),
        (link?.criteria ?? []).filter((item) => item.kind !== 'explicit'),
      ),
    [shown, context, link],
  );
  const questions = useMemo(
    () => mergeQuestions(context?.questions ?? [], shown.questions, related?.questions ?? []),
    [context, shown, related],
  );
  const traces = useMemo(() => traceById(link), [link]);
  const lookup = useMemo<TraceLookup | null>(() => {
    if (linkedRunId === null) return null;
    const cases = new Map<string, TestCase>(
      (runDetail.data?.cases ?? []).map((item) => [item.id, item]),
    );
    const assertions = new Map<string, Assertion>(
      (runAssertions.data ?? []).map((item) => [item.id, item]),
    );
    const scenarios = new Map(
      (plan?.plan?.scenarios ?? []).map((scenario) => [scenario.id, scenario.title]),
    );
    return { runId: linkedRunId, cases, assertions, scenarioTitle: (id) => scenarios.get(id) };
  }, [linkedRunId, runDetail.data, runAssertions.data, plan]);

  // The connection's own setting, as the server reports it; nothing is said for a connection
  // that is gone or not read yet.
  const contentPolicy =
    connections.data?.items.find((item) => item.id === shown.connectionId)?.contentPolicy ?? null;
  const analysis = analysisFor(context, shown);
  const newer = newerChangedRead(shown, items);
  const site = siteOf(issue.url);
  const issueUrl = site === null ? undefined : safeUrl(issue.url);
  const coverage = link === null ? null : traceCoverage(link.traceability);
  const total = criteriaCount(groups);

  const reread = () => {
    setBusy(true);
    setRereadError(null);
    const request =
      source.via === 'run'
        ? jiraApi.runs.recheck(source.runId)
        : jiraApi.issues.read({
            ref: shown.issueKey,
            connectionId: shown.connectionId,
            // Only the conversation whose focus this issue already is gets the new read.
            ...(context !== null && conversationId !== null ? { conversationId } : {}),
          });
    request.then(() => refreshAfterRead(shown), setRereadError).finally(() => setBusy(false));
  };

  return (
    <div
      className="@container flex min-w-0 flex-col gap-5 p-4"
      data-testid="jira-panel"
      data-issue-key={shown.issueKey}
      data-read-id={shown.id}
      data-source={source.via}
    >
      <header className="flex min-w-0 flex-col gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {/* The panel's own heading: the sections below (h4) hang under it, not under the workspace's h2. */}
          <h3 className="font-mono text-sm font-semibold text-fg" data-testid="jira-key">
            {shown.issueKey}
          </h3>
          {source.via === 'run' && shown.id === base.id ? (
            <Badge>{t('jira.panel.source.snapshot')}</Badge>
          ) : null}
          {shown.id !== base.id ? <Badge>{t('jira.panel.source.picked')}</Badge> : null}
          <Button
            size="sm"
            className="ml-auto"
            onClick={reread}
            loading={busy}
            data-testid="jira-reread"
          >
            {t('jira.panel.reread')}
          </Button>
        </div>
        <JiraFrame label={t('jira.panel.source.summary')}>
          <JiraPlain text={issue.summary} className="text-base font-semibold text-fg" />
        </JiraFrame>
        <dl className="grid min-w-0 grid-cols-2 gap-3 @lg:grid-cols-3" data-testid="jira-facts">
          <Fact label={t('jira.panel.source.status')}>
            {issue.status === null ? (
              <span className="text-fg-muted">{t('jira.panel.source.unknown')}</span>
            ) : (
              <JiraPlain text={issue.status} />
            )}
          </Fact>
          <Fact label={t('jira.panel.source.type')}>
            {issue.issueType === null ? (
              <span className="text-fg-muted">{t('jira.panel.source.unknown')}</span>
            ) : (
              <JiraPlain text={issue.issueType} />
            )}
          </Fact>
          <Fact label={t('jira.panel.source.priority')}>
            {issue.priority === null ? (
              <span className="text-fg-muted">{t('jira.panel.source.unknown')}</span>
            ) : (
              <JiraPlain text={issue.priority} />
            )}
          </Fact>
          {issue.project === null ? null : (
            <Fact label={t('jira.panel.source.project')}>
              <span data-testid="jira-project">
                <JiraPlain text={issue.project.name} />{' '}
                <span className="font-mono text-xs text-fg-muted">{issue.project.key}</span>
              </span>
            </Fact>
          )}
          <Fact label={t('jira.panel.source.resolution')}>
            <span data-testid="jira-resolution">
              {issue.resolution === null ? (
                <span className="text-fg-muted">{t('jira.panel.source.unresolved')}</span>
              ) : (
                <>
                  <JiraPlain text={issue.resolution.name} />
                  {issue.resolutionDate === null ? null : (
                    <span className="block text-xs text-fg-muted">
                      <JiraDate value={issue.resolutionDate} />
                    </span>
                  )}
                </>
              )}
            </span>
          </Fact>
          {issue.parent === null ? null : (
            <Fact
              label={t(issue.parent.isEpic ? 'jira.panel.source.epic' : 'jira.panel.source.parent')}
            >
              <ParentRef parent={issue.parent} connectionId={shown.connectionId} />
            </Fact>
          )}
          <Fact label={t('jira.panel.source.site')}>
            <span className="font-mono text-xs break-all" data-testid="jira-site">
              {site ?? t('jira.panel.source.unknown')}
            </span>
            {issueUrl === undefined ? null : (
              <a
                href={issueUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="block text-xs text-running underline underline-offset-2"
              >
                {t('jira.panel.source.open')}
              </a>
            )}
          </Fact>
          {contentPolicy === null ? null : (
            <Fact label={t('jira.contentPolicy.label')}>
              <span data-testid="jira-content-policy" data-policy={contentPolicy}>
                {t(`jira.contentPolicy.${contentPolicy}`)}
              </span>
            </Fact>
          )}
          <Fact label={t('jira.panel.source.readAt')}>
            <time dateTime={shown.readAt} data-testid="jira-read-at">
              {formatDateTime(shown.readAt)}
            </time>
          </Fact>
          <Fact label={t('jira.panel.source.updated')}>
            <span data-testid="jira-updated">
              <JiraDate value={shown.jiraUpdated} />
            </span>
          </Fact>
          <Fact label={t('jira.panel.source.created')}>
            <JiraDate value={issue.created} />
          </Fact>
          {(['labels', 'components', 'fixVersions'] as const).map((name) =>
            issue[name].length === 0 ? null : (
              <Fact key={name} label={t(`jira.panel.source.${name}`)}>
                <JiraPlain text={issue[name].join(', ')} />
              </Fact>
            ),
          )}
        </dl>
        <Counts read={shown} />
        {issue.redactions === 0 ? null : (
          <p className="text-xs text-fg-muted" data-testid="jira-redactions">
            {t('jira.panel.redactions', { n: issue.redactions })}
          </p>
        )}
        {issue.truncated ? (
          <p className="text-xs text-fg-muted">{t('jira.panel.truncated')}</p>
        ) : null}
      </header>

      {contentPolicy === 'local_only' ? (
        <Notice tone="info" testId="jira-local-only">
          {t('jira.contentPolicy.localOnlyNote')}
        </Notice>
      ) : null}
      {rereadError === null ? null : (
        <FailureNote error={rereadError} onRetry={reread} testId="jira-reread-failure" />
      )}
      {history.isError ? (
        <FailureNote error={history.error} onRetry={() => void history.refetch()} />
      ) : null}

      {newer !== null ? (
        <Notice
          tone="warning"
          testId="jira-updated-notice"
          actions={
            <>
              <Button
                size="sm"
                data-testid="jira-show-diff"
                onClick={() => setDiff({ from: shown.id, to: newer.id })}
              >
                {t('jira.panel.changed.showDiff')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                data-testid="jira-show-latest"
                onClick={() => {
                  setPickedReadId(newer.id);
                  setDiff(null);
                }}
              >
                {t('jira.panel.changed.showLatest')}
              </Button>
            </>
          }
        >
          <p className="font-medium text-fg">{t('jira.panel.changed.title')}</p>
          <p>
            {t('jira.panel.changed.body', { at: formatDateTime(newer.readAt) })}{' '}
            {source.via === 'run' ? t('jira.panel.changed.snapshotKept') : null}
          </p>
        </Notice>
      ) : shown.changedSincePrevious && shown.previousReadId !== null ? (
        <Notice
          tone="warning"
          testId="jira-changed-notice"
          actions={
            <Button
              size="sm"
              data-testid="jira-show-diff"
              onClick={() => setDiff({ from: shown.previousReadId!, to: shown.id })}
            >
              {t('jira.panel.changed.showDiff')}
            </Button>
          }
        >
          <p className="font-medium text-fg">{t('jira.panel.changed.title')}</p>
          <p>{t('jira.panel.changed.sincePrevious')}</p>
        </Notice>
      ) : null}
      {diff === null ? null : (
        <JiraDiffView fromId={diff.from} toId={diff.to} onClose={() => setDiff(null)} />
      )}
      {shown.focusChangedFrom === null ? null : (
        <Notice tone="info" testId="jira-panel-focus-changed">
          {t('jira.panel.focusChanged', { from: shown.focusChangedFrom, to: shown.issueKey })}
        </Notice>
      )}

      <Section title={t('jira.panel.description.title')}>
        <p className="text-xs text-fg-muted">
          {t(`jira.panel.description.format.${issue.descriptionFormat}`)}{' '}
          {issue.descriptionMarkdown.trim() === '' ? null : t('jira.panel.description.markdown')}
        </p>
        <div
          data-testid="jira-description"
          data-form={issue.descriptionMarkdown.trim() === '' ? 'plain' : 'markdown'}
        >
          <JiraText text={descriptionText(issue)} label={t('jira.panel.description.title')} />
        </div>
      </Section>
      <CustomFieldsSection fields={issue.customFields} />

      <EnvironmentSection environment={shown.environment} />

      <Section title={t('jira.panel.coverage.title')}>
        {runs.length > 1 && source.via !== 'run' ? (
          <Select
            aria-label={t('jira.panel.coverage.run')}
            value={runId ?? ''}
            onValueChange={setPickedRunId}
            options={runs.map((run) => ({
              value: run.runId,
              label: t('jira.panel.coverage.runOption', { at: formatDateTime(run.linkedAt) }),
            }))}
          />
        ) : null}
        {linkQuery.isError ? (
          <FailureNote error={linkQuery.error} onRetry={() => void linkQuery.refetch()} />
        ) : coverage === null ? (
          <p className="text-sm text-fg-muted" data-testid="jira-coverage-none">
            {t(total === 0 ? 'jira.panel.coverage.noCriteria' : 'jira.panel.coverage.noRun')}
          </p>
        ) : coverage.percent === null ? (
          <p className="text-sm text-fg-muted" data-testid="jira-coverage-none">
            {t('jira.panel.coverage.noCriteria')}
          </p>
        ) : (
          <p className="text-sm text-fg-body" data-testid="jira-coverage">
            {t('jira.panel.coverage.value', {
              verified: coverage.verified,
              total: coverage.total,
              percent: coverage.percent,
            })}
          </p>
        )}
        {link !== null && link.snapshot.id !== shown.id ? (
          <p className="text-xs text-fg-muted">
            {t('jira.panel.coverage.otherRead', { at: formatDateTime(link.snapshot.readAt) })}
          </p>
        ) : null}
      </Section>

      <ScopeSection analysis={analysis} />
      <RiskSection analysis={analysis} />
      <CriteriaSection groups={groups} traces={traces} lookup={lookup} />
      <QuestionsSection
        questions={questions}
        answers={context?.answers ?? []}
        answerable={context !== null ? conversationId : null}
      />
      <PlanSection
        conversationId={conversationId}
        link={plan}
        loaded={drafts.loaded}
        failed={drafts.error !== null}
        criterionIds={[...groups.explicit, ...groups.ai_suggested, ...groups.assumption].map(
          (item) => item.id,
        )}
      />
      <RegressionCandidates
        issueKey={shown.issueKey}
        connectionId={shown.connectionId}
        conversationId={conversationId}
      />
      <AttachmentsSection read={shown} />
      <RelatedSection
        read={{
          connectionId: shown.connectionId,
          issueKey: shown.issueKey,
          relatedKeys: issue.relatedKeys,
        }}
        onLoaded={setRelated}
      />
      <HistorySection
        items={items}
        shownId={shown.id}
        onShow={(readId) => {
          setPickedReadId(readId);
          setDiff(null);
        }}
        onCompare={(readId) => {
          const other = items.find((item) => item.id === readId);
          if (other === undefined) return;
          // Always older → newer, whichever of the two is on screen.
          setDiff(
            other.readAt < shown.readAt
              ? { from: other.id, to: shown.id }
              : { from: shown.id, to: other.id },
          );
        }}
      />
    </div>
  );
}
