import type { AgentDetail, DefinitionRevision } from '@studio/contracts';
import { History } from 'lucide-react';
import { useId, useState } from 'react';
import { agentsApi } from '../api/agents';
import { useAgentDiff } from '../api/definitionQueries';
import { Badge, Button, listCard, Select, Skeleton, type SelectOption } from '../ds';
import { t } from '../i18n';
import { formatDateTime } from '../lib/format';
import { DiffView } from '../skills/DiffView';
import { describeFailure, type WriteFailure } from './model';
import { FailureNotice, InlineConfirm, Notice, Section } from './parts';

const revisionLabel = (revision: DefinitionRevision) =>
  t('agents.history.revisionLabel', { revision: revision.revision, version: revision.version });

function Compare({ detail }: { detail: AgentDetail }) {
  const revisions = detail.revisions;
  const newest = detail.agent.revision;
  const [from, setFrom] = useState(String(Math.max(1, newest - 1)));
  const [to, setTo] = useState(String(newest));
  const [seenNewest, setSeenNewest] = useState(newest);
  if (seenNewest !== newest) {
    // A new revision arrived: compare it with the one before.
    setSeenNewest(newest);
    setFrom(String(Math.max(1, newest - 1)));
    setTo(String(newest));
  }
  const fromLabelId = useId();
  const toLabelId = useId();
  const options: SelectOption<string>[] = [...revisions]
    .sort((a, b) => b.revision - a.revision)
    .map((revision) => ({ value: String(revision.revision), label: revisionLabel(revision) }));
  const same = from === to;
  const diff = useAgentDiff(detail.agent.id, same ? null : Number(from), same ? null : Number(to));
  const label = (value: string) => options.find((option) => option.value === value)?.label ?? value;

  return (
    <Section
      measure="page"
      title={t('agents.history.compareTitle')}
      description={t('agents.history.compareBody')}
    >
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex min-w-0 flex-col gap-1.5">
          <span id={fromLabelId} className="text-xs font-medium text-fg-secondary">
            {t('agents.history.from')}
          </span>
          <Select
            value={from}
            onValueChange={setFrom}
            options={options}
            aria-labelledby={fromLabelId}
            data-testid="agent-diff-from"
          />
        </div>
        <div className="flex min-w-0 flex-col gap-1.5">
          <span id={toLabelId} className="text-xs font-medium text-fg-secondary">
            {t('agents.history.to')}
          </span>
          <Select
            value={to}
            onValueChange={setTo}
            options={options}
            aria-labelledby={toLabelId}
            data-testid="agent-diff-to"
          />
        </div>
      </div>
      {same ? (
        <Notice testId="agent-diff-same">{t('agents.history.same')}</Notice>
      ) : diff.isPending ? (
        <div className="flex flex-col gap-2" aria-busy="true">
          <Skeleton className="h-4 w-64" />
          <Skeleton className="h-4 w-80 max-w-full" />
        </div>
      ) : diff.isError ? (
        <FailureNotice failure={describeFailure(diff.error)} testId="agent-diff-error" />
      ) : (
        <div data-testid="agent-diff">
          <DiffView diff={diff.data} beforeLabel={label(from)} afterLabel={label(to)} />
        </div>
      )}
    </Section>
  );
}

/** Revisions, the difference between any two of them, and going back to an older one. */
export function HistoryTab({
  detail,
  readOnly,
  unsaved,
  onRolledBack,
}: {
  detail: AgentDetail;
  readOnly: boolean;
  /** The editor holds unsaved changes; going back would drop them. */
  unsaved: boolean;
  onRolledBack(detail: AgentDetail): void;
}) {
  const [confirming, setConfirming] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const revisions = [...detail.revisions].sort((a, b) => b.revision - a.revision);

  async function rollback(revision: number) {
    setBusy(true);
    setFailure(null);
    try {
      onRolledBack(await agentsApi.rollback(detail.agent.id, revision));
      setConfirming(null);
    } catch (error) {
      setFailure(describeFailure(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-6" data-testid="agent-tab-history">
      <Section
        measure="column"
        title={t('agents.history.title')}
        description={t('agents.history.body')}
      >
        <ol className={listCard} data-testid="agent-revisions">
          {revisions.map((revision) => {
            const current = revision.revision === detail.agent.revision;
            return (
              <li
                key={revision.revision}
                className="flex flex-col gap-2.5 border-b border-line-subtle px-4 py-2.5 last:border-b-0"
                data-testid={`agent-revision-${revision.revision}`}
              >
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  <span className="text-sm font-medium text-fg">{revisionLabel(revision)}</span>
                  {current ? <Badge tone="success">{t('agents.history.current')}</Badge> : null}
                  <span className="text-xs text-fg-secondary">
                    {t(`agents.history.origin.${revision.origin}`)}
                  </span>
                  <time dateTime={revision.createdAt} className="text-xs text-fg-muted">
                    {formatDateTime(revision.createdAt)}
                  </time>
                  {current || readOnly ? null : (
                    <Button
                      size="sm"
                      className="ml-auto"
                      icon={<History className="size-3.5" aria-hidden="true" />}
                      disabled={confirming !== null}
                      onClick={() => {
                        setFailure(null);
                        setConfirming(revision.revision);
                      }}
                      data-testid="agent-rollback"
                    >
                      {t('agents.history.rollback')}
                    </Button>
                  )}
                </div>
                {revision.note ? (
                  <p className="text-sm text-pretty text-fg-secondary">{revision.note}</p>
                ) : null}
                {confirming === revision.revision ? (
                  <InlineConfirm
                    testId="agent-rollback-confirm"
                    busy={busy}
                    title={t('agents.history.rollbackTitle', { revision: revision.revision })}
                    body={t(
                      unsaved
                        ? 'agents.history.rollbackBodyUnsaved'
                        : 'agents.history.rollbackBody',
                    )}
                    confirmLabel={t('agents.history.rollback')}
                    onConfirm={() => void rollback(revision.revision)}
                    onCancel={() => setConfirming(null)}
                  />
                ) : null}
              </li>
            );
          })}
        </ol>
        {failure ? <FailureNotice failure={failure} testId="agent-rollback-error" /> : null}
      </Section>
      {revisions.length > 1 ? <Compare detail={detail} /> : null}
    </div>
  );
}
