import type { JiraCriterion, JiraIssueDiff } from '@studio/contracts';
import { useJiraDiff } from '../../../api/jiraQueries';
import { Badge, Button, Skeleton } from '../../../ds';
import { t } from '../../../i18n';
import { FailureNote, JiraDate, JiraFrame, JiraPlain } from './parts';

/**
 * What changed between two stored reads of the same issue: field by field (before / after) and
 * criterion by criterion (added / removed, by stable id). Both reads are immutable copies on
 * the server; the diff is the server's (`GET /api/jira/reads/:id/diff?against=`). Added and
 * removed are named in words, never by colour alone.
 */

function Side({ label, text }: { label: string; text: string | null }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="kicker text-fg-muted">{label}</span>
      {text === null || text === '' ? (
        <span className="text-sm text-fg-muted">{t('jira.panel.diff.empty')}</span>
      ) : (
        <JiraPlain text={text} className="max-h-56 overflow-y-auto text-sm" />
      )}
    </div>
  );
}

function CriteriaChange({
  items,
  kind,
}: {
  items: readonly JiraCriterion[];
  kind: 'added' | 'removed';
}) {
  if (items.length === 0) return null;
  return (
    <ul
      aria-label={t(`jira.panel.diff.criteria.${kind}`)}
      data-testid={`jira-diff-criteria-${kind}`}
      className="flex min-w-0 flex-col gap-1.5"
    >
      {items.map((criterion) => (
        <li key={criterion.id} className="flex min-w-0 flex-wrap items-start gap-2">
          <Badge tone={kind === 'added' ? 'success' : 'failure'}>
            {t(`jira.panel.diff.criteria.${kind}`)}
          </Badge>
          <span className="font-mono text-xs text-fg-muted">{criterion.id}</span>
          <JiraPlain text={criterion.text} className="basis-full text-sm" />
        </li>
      ))}
    </ul>
  );
}

export function DiffBody({ diff }: { diff: JiraIssueDiff }) {
  const criteriaChanged = diff.criteria.added.length + diff.criteria.removed.length > 0;
  return (
    <div
      className="flex min-w-0 flex-col gap-3"
      data-testid="jira-diff"
      data-changed={diff.changed ? 'true' : 'false'}
    >
      <p className="text-xs text-fg-muted">
        {t('jira.panel.diff.updated')} <JiraDate value={diff.fromUpdated} /> →{' '}
        <JiraDate value={diff.toUpdated} />
      </p>
      {!diff.changed ? (
        <p className="text-sm text-fg-body" data-testid="jira-diff-same">
          {t('jira.panel.diff.same')}
        </p>
      ) : (
        <JiraFrame label={t('jira.panel.diff.frame')}>
          {diff.fields.length === 0 ? null : (
            <ul className="flex min-w-0 flex-col gap-3" aria-label={t('jira.panel.diff.fields')}>
              {diff.fields.map((change) => (
                <li
                  key={change.field}
                  data-testid={`jira-diff-field-${change.field}`}
                  className="flex min-w-0 flex-col gap-1.5 border-b border-line-subtle pb-3 last:border-b-0 last:pb-0"
                >
                  <span className="font-mono text-xs text-fg-secondary">{change.field}</span>
                  <div className="grid min-w-0 grid-cols-1 gap-3 @lg:grid-cols-2">
                    <Side label={t('jira.panel.diff.before')} text={change.before} />
                    <Side label={t('jira.panel.diff.after')} text={change.after} />
                  </div>
                </li>
              ))}
            </ul>
          )}
          {criteriaChanged ? (
            <div className="flex min-w-0 flex-col gap-2 border-t border-line-subtle pt-3 first:border-t-0 first:pt-0">
              <CriteriaChange items={diff.criteria.added} kind="added" />
              <CriteriaChange items={diff.criteria.removed} kind="removed" />
            </div>
          ) : null}
          <p className="text-xs text-fg-muted">
            {t('jira.panel.diff.unchanged', { n: diff.criteria.unchangedIds.length })}
          </p>
        </JiraFrame>
      )}
    </div>
  );
}

/** The diff from read `fromId` to read `toId`, read from the server when it is opened. */
export function JiraDiffView({
  fromId,
  toId,
  onClose,
}: {
  fromId: string;
  toId: string;
  onClose: () => void;
}) {
  const diff = useJiraDiff(fromId, toId);
  return (
    <section
      aria-label={t('jira.panel.diff.title')}
      className="flex min-w-0 flex-col gap-2 rounded-sm border border-line bg-panel p-3"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <h4 className="text-sm font-medium text-fg">{t('jira.panel.diff.title')}</h4>
        <Button size="sm" variant="ghost" onClick={onClose}>
          {t('jira.panel.diff.close')}
        </Button>
      </div>
      {diff.data !== undefined ? (
        <DiffBody diff={diff.data} />
      ) : diff.isError ? (
        <FailureNote error={diff.error} onRetry={() => void diff.refetch()} />
      ) : (
        <Skeleton className="h-16 w-full" />
      )}
    </section>
  );
}
