import type {
  KnowledgeSource,
  KnowledgeSourceListResponse,
  KnowledgeSyncRun,
} from '@studio/contracts';
import { Panel, Select } from '../ds';
import { t } from '../i18n';
import { formatDateTime, formatNumber } from '../lib/format';
import { PageToolbar } from '../pages/PageFrame';
import { errorCodeText, SYNC_STATE } from './labels';
import { SyncErrorList, type SourceNameOf } from './SyncProgressPanel';

function Roots({ label, roots, testId }: { label: string; roots: string[]; testId: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="min-w-0 text-sm text-fg" data-testid={testId} data-count={roots.length}>
        {roots.length === 0 ? (
          <span className="text-fg-secondary">{t('knowledge.settings.noRoots')}</span>
        ) : (
          <ul className="flex flex-col gap-0.5">
            {roots.map((root) => (
              <li key={root} className="font-mono text-xs break-all">
                {root}
              </li>
            ))}
          </ul>
        )}
      </dd>
    </div>
  );
}

/** What this install allows, as the source list says it (read-only: the server's environment). */
export function KnowledgeInstallPanel({ list }: { list: KnowledgeSourceListResponse }) {
  return (
    <Panel title={t('knowledge.settings.installTitle')} data-testid="knowledge-settings-install">
      <div className="flex flex-col gap-4">
        <dl className="grid grid-cols-1 gap-x-6 gap-y-3 @2xl:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-0.5">
            <dt className="text-xs text-fg-muted">{t('knowledge.settings.bankPrefix')}</dt>
            <dd className="font-mono text-xs text-fg" data-testid="knowledge-settings-bank-prefix">
              {list.bankPrefix}
            </dd>
          </div>
          <Roots
            label={t('knowledge.settings.roots')}
            roots={list.roots}
            testId="knowledge-settings-roots"
          />
          <Roots
            label={t('knowledge.settings.dumpRoots')}
            roots={list.dumpRoots}
            testId="knowledge-settings-dump-roots"
          />
          <Roots
            label={t('knowledge.settings.gitRoots')}
            roots={list.gitRoots}
            testId="knowledge-settings-git-roots"
          />
        </dl>
        <p className="text-xs text-pretty text-fg-muted">{t('knowledge.settings.installNote')}</p>
      </div>
    </Panel>
  );
}

/**
 * The errors of every listed run that has any, newest first; the first one open. A run's errors
 * are codes and document ids only (no message, so no document text), worded by `SyncErrorList`.
 */
export function RunErrors({
  runs,
  sourceName,
}: {
  runs: KnowledgeSyncRun[];
  sourceName: SourceNameOf;
}) {
  const failed = runs.filter((run) => run.errors.length > 0 || run.failure !== null);
  return (
    <Panel
      flush
      title={t('knowledge.sync.runErrors.title')}
      data-testid="knowledge-run-errors"
      data-count={failed.length}
    >
      {failed.length === 0 ? (
        <p className="p-4 text-sm text-fg-secondary" data-testid="knowledge-run-errors-empty">
          {t('knowledge.sync.runErrors.empty')}
        </p>
      ) : (
        <ul aria-label={t('knowledge.sync.runErrors.listLabel')}>
          {failed.map((run, index) => (
            <li
              key={run.id}
              className="border-b border-line-subtle last:border-b-0"
              data-testid="knowledge-run-errors-run"
              data-run-id={run.id}
            >
              <details open={index === 0} className="group">
                <summary className="cursor-pointer px-4 py-2.5 text-sm text-fg focus-visible:-outline-offset-2">
                  {t('knowledge.sync.runErrors.summary', {
                    source: sourceName(run.sourceId) ?? t('knowledge.sync.sourceRemoved'),
                    state: t(SYNC_STATE[run.status].labelKey),
                    count: `${formatNumber(run.errors.length)}${run.errorsTruncated ? '+' : ''}`,
                  })}{' '}
                  <time dateTime={run.startedAt} className="text-xs text-fg-secondary">
                    {formatDateTime(run.startedAt)}
                  </time>
                </summary>
                <div className="flex flex-col gap-2 px-4 pb-3">
                  {run.failure !== null ? (
                    <p className="text-sm text-failure" data-testid="knowledge-run-errors-failure">
                      {t('knowledge.sync.failure', { text: errorCodeText(run.failure) })}
                    </p>
                  ) : null}
                  <SyncErrorList errors={run.errors} truncated={run.errorsTruncated} />
                </div>
              </details>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

/** Which source's documents are listed (the list endpoint is per source). */
export function DocumentSourcePicker({
  sources,
  value,
  onChange,
}: {
  sources: readonly KnowledgeSource[];
  value: string;
  onChange(sourceId: string): void;
}) {
  // K-467: the row above the list, as on every list page: what is chosen is said inside the
  // select ("Kaynak  …"), and the same word stays its accessible name.
  return (
    <PageToolbar>
      <Select
        value={value}
        onValueChange={onChange}
        options={sources.map((source) => ({ value: source.id, label: source.name }))}
        aria-label={t('knowledge.documents.sourcePicker')}
        prefix={t('knowledge.documents.sourcePicker')}
        className="h-9 max-w-full pointer-coarse:h-10"
        data-testid="knowledge-documents-source"
      />
    </PageToolbar>
  );
}
