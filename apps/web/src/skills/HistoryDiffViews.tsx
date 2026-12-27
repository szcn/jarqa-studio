import type { DefinitionRevision } from '@studio/contracts';
import { GitCompare, RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { useSkillDiff, useSkillRevision } from '../api/definitionQueries';
import { Badge, Button, CodeBlock, ErrorState, Select, Skeleton } from '../ds';
import { t } from '../i18n';
import { formatDateTime } from '../lib/format';
import { DiffView } from './DiffView';
import { textDiff } from './lineDiff';
import { ViewBlock } from './parts';

/** The unsaved preview as a side of the comparison. */
export const WORKING = 'working';
export interface Comparison {
  from: number;
  to: number | typeof WORKING;
}

function RevisionText({ name, revision }: { name: string; revision: number }) {
  const query = useSkillRevision(name, revision);
  if (query.isPending) return <Skeleton className="h-24 w-full" />;
  if (query.isError) return <ErrorState compact title={t('skills.history.loadFailed')} />;
  return (
    <CodeBlock
      code={query.data.markdown}
      label={t('skills.history.revisionFile', { n: revision })}
      copyLabel={t('common.copy')}
      copiedLabel={t('common.copied')}
    />
  );
}

export interface HistoryViewProps {
  name: string;
  revisions: readonly DefinitionRevision[];
  current: number;
  /** Rolling back writes the old text as a new revision. Absent: read-only skill. */
  onRollback?: (revision: number) => Promise<boolean>;
  /** Unsaved changes exist: rolling back would silently drop them, so it is not offered. */
  dirty: boolean;
  onCompare(revision: number): void;
}

export function HistoryView({
  name,
  revisions,
  current,
  onRollback,
  dirty,
  onCompare,
}: HistoryViewProps) {
  const [shown, setShown] = useState<number | null>(null);
  const [confirming, setConfirming] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const ordered = [...revisions].sort((a, b) => b.revision - a.revision);

  const rollback = async (revision: number) => {
    if (!onRollback) return;
    setBusy(true);
    try {
      if (await onRollback(revision)) setConfirming(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-4" data-testid="skill-view-history">
      <ViewBlock title={t('skills.history.title')} description={t('skills.history.body')}>
        {dirty && onRollback ? (
          <p className="text-sm text-warning" data-testid="history-dirty">
            {t('skills.history.dirty')}
          </p>
        ) : null}
        <ol className="flex flex-col divide-y divide-line-subtle rounded-sm border border-line-subtle">
          {ordered.map((item) => {
            const isCurrent = item.revision === current;
            return (
              <li
                key={item.revision}
                className="flex flex-col gap-2 px-3 py-2.5"
                data-testid={`revision-${item.revision}`}
              >
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <div className="min-w-0 flex-1 basis-56">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-fg">
                        {t('skills.history.revision', { n: item.revision })}
                      </span>
                      <span className="font-mono text-xs text-fg-secondary">v{item.version}</span>
                      {isCurrent ? (
                        <Badge tone="success">{t('skills.history.current')}</Badge>
                      ) : null}
                    </div>
                    <div className="text-xs text-fg-secondary">
                      {t(`skills.origin.${item.origin}`)} · {formatDateTime(item.createdAt)}
                    </div>
                    {item.note ? (
                      <p className="mt-0.5 text-sm break-words text-fg-body">{item.note}</p>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-expanded={shown === item.revision}
                      onClick={() => setShown(shown === item.revision ? null : item.revision)}
                    >
                      {shown === item.revision
                        ? t('skills.history.hide')
                        : t('skills.history.show')}
                    </Button>
                    {isCurrent ? null : (
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={<GitCompare className="size-3.5" aria-hidden="true" />}
                        onClick={() => onCompare(item.revision)}
                        data-testid={`compare-${item.revision}`}
                      >
                        {t('skills.history.compare')}
                      </Button>
                    )}
                    {isCurrent || !onRollback ? null : (
                      <Button
                        size="sm"
                        icon={<RotateCcw className="size-3.5" aria-hidden="true" />}
                        disabled={dirty || busy}
                        onClick={() => setConfirming(item.revision)}
                        data-testid={`rollback-${item.revision}`}
                      >
                        {t('skills.history.rollback')}
                      </Button>
                    )}
                  </div>
                </div>
                {confirming === item.revision ? (
                  <div
                    role="alertdialog"
                    aria-label={t('skills.history.rollbackTitle', { n: item.revision })}
                    className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-sm border border-line bg-warning-soft px-3 py-2"
                    data-testid="rollback-confirm"
                  >
                    <p className="min-w-0 flex-1 basis-64 text-sm text-pretty text-fg-body">
                      {t('skills.history.rollbackBody', { n: item.revision })}
                    </p>
                    <div className="flex gap-2">
                      <Button size="sm" onClick={() => setConfirming(null)} disabled={busy}>
                        {t('common.cancel')}
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        loading={busy}
                        onClick={() => void rollback(item.revision)}
                        data-testid="rollback-accept"
                      >
                        {t('skills.history.rollbackAccept')}
                      </Button>
                    </div>
                  </div>
                ) : null}
                {shown === item.revision ? (
                  <RevisionText name={name} revision={item.revision} />
                ) : null}
              </li>
            );
          })}
        </ol>
      </ViewBlock>
    </div>
  );
}

/** Unsaved preview against a saved revision: the revision text is read, the diff is local. */
function WorkingDiff({
  name,
  from,
  current,
  savedMarkdown,
  workingMarkdown,
}: {
  name: string;
  from: number;
  current: number;
  savedMarkdown: string;
  workingMarkdown: string;
}) {
  const isCurrent = from === current;
  const revision = useSkillRevision(isCurrent ? null : name, isCurrent ? null : from);
  if (!isCurrent && revision.isPending) return <Skeleton className="h-32 w-full" />;
  if (!isCurrent && revision.isError)
    return <ErrorState compact title={t('skills.diff.loadFailed')} />;
  const before = isCurrent ? savedMarkdown : (revision.data?.markdown ?? '');
  return (
    <DiffView
      diff={textDiff(before, workingMarkdown)}
      beforeLabel={t('skills.history.revision', { n: from })}
      afterLabel={t('skills.diff.working')}
    />
  );
}

function SavedDiff({ name, from, to }: { name: string; from: number; to: number }) {
  const query = useSkillDiff(name, from, to);
  if (query.isPending) return <Skeleton className="h-32 w-full" />;
  if (query.isError) return <ErrorState compact title={t('skills.diff.loadFailed')} />;
  return (
    <DiffView
      diff={query.data}
      beforeLabel={t('skills.history.revision', { n: from })}
      afterLabel={t('skills.history.revision', { n: to })}
    />
  );
}

export interface DiffTabProps {
  name: string;
  revisions: readonly DefinitionRevision[];
  current: number;
  savedMarkdown: string;
  workingMarkdown: string;
  comparison: Comparison;
  onComparisonChange(next: Comparison): void;
}

/** Diff view of a saved skill: any two revisions, or a revision against the unsaved preview. */
export function DiffTab({
  name,
  revisions,
  current,
  savedMarkdown,
  workingMarkdown,
  comparison,
  onComparisonChange,
}: DiffTabProps) {
  const dirty = workingMarkdown !== savedMarkdown;
  const options = [...revisions]
    .sort((a, b) => b.revision - a.revision)
    .map((item) => ({
      value: String(item.revision),
      label: `${t('skills.history.revision', { n: item.revision })} · v${item.version}`,
    }));
  const toOptions = dirty
    ? [{ value: WORKING, label: t('skills.diff.working') }, ...options]
    : options;
  const to = comparison.to === WORKING && !dirty ? current : comparison.to;

  return (
    <div className="flex flex-col gap-4" data-testid="skill-view-diff">
      <ViewBlock title={t('skills.diff.title')} description={t('skills.diff.body')}>
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex flex-col gap-1.5">
            <span id="skill-diff-from" className="text-xs font-medium text-fg-secondary">
              {t('skills.diff.before')}
            </span>
            <Select
              aria-labelledby="skill-diff-from"
              data-testid="diff-from"
              value={String(comparison.from)}
              options={options}
              onValueChange={(value) => onComparisonChange({ from: Number(value), to })}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <span id="skill-diff-to" className="text-xs font-medium text-fg-secondary">
              {t('skills.diff.after')}
            </span>
            <Select
              aria-labelledby="skill-diff-to"
              data-testid="diff-to"
              value={String(to)}
              options={toOptions}
              onValueChange={(value) =>
                onComparisonChange({
                  from: comparison.from,
                  to: value === WORKING ? WORKING : Number(value),
                })
              }
            />
          </div>
        </div>
        {to === WORKING ? (
          <WorkingDiff
            name={name}
            from={comparison.from}
            current={current}
            savedMarkdown={savedMarkdown}
            workingMarkdown={workingMarkdown}
          />
        ) : comparison.from === to ? (
          <p className="text-sm text-fg-secondary" data-testid="diff-same">
            {revisions.length < 2 ? t('skills.diff.single') : t('skills.diff.same')}
          </p>
        ) : (
          <SavedDiff name={name} from={comparison.from} to={to} />
        )}
      </ViewBlock>
    </div>
  );
}
