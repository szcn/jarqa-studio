import {
  KnowledgeSourceKind,
  type KnowledgeSource,
  type KnowledgeSyncRun,
} from '@studio/contracts';
import type { ReactNode } from 'react';
import { Badge, Button, Panel, Skeleton, StatusIndicator } from '../ds';
import { t } from '../i18n';
import { formatDateTime, formatNumber } from '../lib/format';
import { cell, head, SOURCE_KIND, SOURCE_STATUS, SYNC_STATE } from './labels';
import type { SourceNameOf } from './SyncProgressPanel';

// K-467: these tables stand inside a padded panel, so their outer cells start on its edge.
const edgeHead = `${head} first:pl-0 last:pr-0`;
const edgeCell = `${cell} first:pl-0 last:pr-0`;

interface Tally {
  sources: number;
  documents: number;
}

export interface KnowledgeTotals extends Tally {
  enabled: number;
  /** Sources whose last run failed or was interrupted (`status: 'error'`). */
  failing: number;
  /** Only the kinds that have a source, in the contract's order. */
  byKind: ({ kind: KnowledgeSourceKind } & Tally)[];
  /** Every bank a source writes to, by name. */
  byBank: ({ bank: string } & Tally)[];
}

/**
 * The overview's numbers, from the source list as the server sent it: `documentCount` is the
 * count in the source's bank (the status table). Nothing is estimated or read elsewhere.
 */
export function knowledgeTotals(sources: readonly KnowledgeSource[]): KnowledgeTotals {
  const kinds = new Map<KnowledgeSourceKind, Tally>();
  const banks = new Map<string, Tally>();
  const add = <K,>(map: Map<K, Tally>, key: K, source: KnowledgeSource) => {
    const tally = map.get(key) ?? { sources: 0, documents: 0 };
    map.set(key, { sources: tally.sources + 1, documents: tally.documents + source.documentCount });
  };
  for (const source of sources) {
    add(kinds, source.kind, source);
    add(banks, source.bank, source);
  }
  return {
    sources: sources.length,
    enabled: sources.filter((source) => source.enabled).length,
    documents: sources.reduce((sum, source) => sum + source.documentCount, 0),
    failing: sources.filter((source) => source.status === 'error').length,
    byKind: KnowledgeSourceKind.options.flatMap((kind) => {
      const tally = kinds.get(kind);
      return tally ? [{ kind, ...tally }] : [];
    }),
    byBank: [...banks.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([bank, tally]) => ({ bank, ...tally })),
  };
}

function Figure({
  label,
  testId,
  children,
}: {
  label: string;
  testId: string;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="text-sm font-medium text-fg" data-testid={testId}>
        {children}
      </dd>
    </div>
  );
}

function TallyTable({
  title,
  testId,
  rows,
}: {
  title: string;
  testId: string;
  rows: {
    key: string;
    label: ReactNode;
    mono?: boolean;
    attr: Record<string, string>;
    tally: Tally;
  }[];
}) {
  return (
    <div className="min-w-0 overflow-x-auto">
      <table className="w-full border-collapse text-left text-sm" data-testid={testId}>
        <caption className="sr-only">{title}</caption>
        <thead>
          <tr className="border-b border-line">
            <th scope="col" className={edgeHead}>
              {title}
            </th>
            <th scope="col" className={`${edgeHead} text-right`}>
              {t('knowledge.overview.sourceCount')}
            </th>
            <th scope="col" className={`${edgeHead} text-right`}>
              {t('knowledge.overview.documentCount')}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr
              key={row.key}
              className="border-b border-line-subtle transition-colors motion-fast last:border-b-0 hover:bg-hover"
              data-sources={row.tally.sources}
              data-documents={row.tally.documents}
              {...row.attr}
            >
              <th
                scope="row"
                className={`${edgeCell} font-normal break-all text-fg ${row.mono ? 'font-mono text-xs' : ''}`}
              >
                {row.label}
              </th>
              <td className={`${edgeCell} text-right font-mono text-xs text-fg`}>
                {formatNumber(row.tally.sources)}
              </td>
              <td className={`${edgeCell} text-right font-mono text-xs text-fg`}>
                {formatNumber(row.tally.documents)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export interface KnowledgeOverviewProps {
  sources: readonly KnowledgeSource[];
  /** The run in progress; null when none; undefined while the runs are not read. */
  activeRun: KnowledgeSyncRun | null | undefined;
  /** The runs could not be read (so whether one is in progress is not known). */
  runsFailed?: boolean;
  sourceName: SourceNameOf;
  /** Goes to the sources section (where the sync is followed and stopped). */
  onOpenSources?(): void;
}

/**
 * The overview's own panels (the health card and the empty state are the screen's): totals by
 * kind and bank, the last sync of every source, and the run in progress. Read-only: every
 * action stays in its section.
 */
export function KnowledgeOverview({
  sources,
  activeRun,
  runsFailed,
  sourceName,
  onOpenSources,
}: KnowledgeOverviewProps) {
  const totals = knowledgeTotals(sources);
  const openSources = onOpenSources ? (
    <Button
      size="sm"
      variant="ghost"
      onClick={onOpenSources}
      data-testid="knowledge-overview-open-sources"
    >
      {t('knowledge.overview.manageSources')}
    </Button>
  ) : undefined;
  return (
    <>
      <Panel
        title={t('knowledge.overview.activeTitle')}
        data-testid="knowledge-overview-run"
        data-state={
          activeRun === undefined
            ? runsFailed
              ? 'unread'
              : 'loading'
            : (activeRun?.status ?? 'none')
        }
        aria-busy={activeRun === undefined && !runsFailed ? 'true' : undefined}
      >
        {activeRun === undefined ? (
          runsFailed ? (
            <p className="text-sm text-fg-secondary" data-testid="knowledge-overview-run-unread">
              {t('knowledge.overview.activeUnread')}
            </p>
          ) : (
            <Skeleton className="h-3 w-64 max-w-full" />
          )
        ) : activeRun === null ? (
          <p className="text-sm text-fg-secondary" data-testid="knowledge-overview-run-none">
            {t('knowledge.overview.activeNone')}
          </p>
        ) : (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <span className="text-sm font-medium break-words text-fg">
              {sourceName(activeRun.sourceId) ?? t('knowledge.sync.sourceRemoved')}
            </span>
            {activeRun.mode === 'purge' ? (
              <Badge tone="warning">{t('knowledge.sync.mode.purge')}</Badge>
            ) : null}
            <StatusIndicator
              tone={SYNC_STATE[activeRun.status].tone}
              label={t(SYNC_STATE[activeRun.status].labelKey)}
              pulse
            />
            <span
              className="font-mono text-xs text-fg"
              data-testid="knowledge-overview-run-progress"
              data-done={activeRun.progress.done}
              data-total={activeRun.progress.total}
            >
              {t('knowledge.sync.progressOf', {
                done: formatNumber(activeRun.progress.done),
                total: formatNumber(activeRun.progress.total),
              })}
            </span>
            {onOpenSources ? (
              <Button
                size="sm"
                className="ml-auto"
                onClick={onOpenSources}
                data-testid="knowledge-overview-follow"
              >
                {t('knowledge.overview.openSources')}
              </Button>
            ) : null}
          </div>
        )}
      </Panel>

      <Panel
        title={t('knowledge.overview.totalsTitle')}
        data-testid="knowledge-overview-totals"
        actions={openSources}
      >
        <div className="flex flex-col gap-4">
          <dl className="grid grid-cols-2 gap-x-6 gap-y-2 @2xl:grid-cols-3">
            <Figure label={t('knowledge.overview.sources')} testId="knowledge-overview-sources">
              {t('knowledge.overview.sourcesValue', {
                count: formatNumber(totals.sources),
                enabled: formatNumber(totals.enabled),
              })}
            </Figure>
            <Figure label={t('knowledge.overview.documents')} testId="knowledge-overview-documents">
              {formatNumber(totals.documents)}
            </Figure>
            <Figure label={t('knowledge.overview.failing')} testId="knowledge-overview-failing">
              <span className={totals.failing > 0 ? 'text-failure' : undefined}>
                {formatNumber(totals.failing)}
              </span>
            </Figure>
          </dl>
          <div className="grid grid-cols-1 gap-4 @2xl:grid-cols-2">
            <TallyTable
              title={t('knowledge.overview.byKind')}
              testId="knowledge-overview-kinds"
              rows={totals.byKind.map(({ kind, ...tally }) => ({
                key: kind,
                label: t(SOURCE_KIND[kind].labelKey),
                attr: { 'data-kind': kind },
                tally,
              }))}
            />
            <TallyTable
              title={t('knowledge.overview.byBank')}
              testId="knowledge-overview-banks"
              rows={totals.byBank.map(({ bank, ...tally }) => ({
                key: bank,
                label: bank,
                mono: true,
                attr: { 'data-bank': bank },
                tally,
              }))}
            />
          </div>
          <p className="text-xs text-fg-muted">{t('knowledge.overview.totalsNote')}</p>
        </div>
      </Panel>

      <Panel
        flush
        title={t('knowledge.overview.lastSyncTitle')}
        data-testid="knowledge-overview-last-sync"
      >
        <ul aria-label={t('knowledge.overview.lastSyncListLabel')}>
          {sources.map((source) => {
            const status = SOURCE_STATUS[source.status];
            return (
              <li
                key={source.id}
                className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line-subtle px-4 py-2.5 last:border-b-0"
                data-testid="knowledge-overview-source"
                data-source-id={source.id}
                data-status={source.status}
              >
                {/* A name can come from Jira or Confluence: plain text. */}
                <span className="min-w-0 text-sm break-words text-fg">{source.name}</span>
                <StatusIndicator
                  tone={status.tone}
                  label={t(status.labelKey)}
                  pulse={source.status === 'syncing'}
                />
                <span className="ml-auto flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-fg-secondary">
                  {source.lastRun !== null && source.lastRun.status !== 'completed' ? (
                    <span
                      data-testid="knowledge-overview-last-run"
                      data-state={source.lastRun.status}
                    >
                      {t('knowledge.overview.lastRun', {
                        state: t(SYNC_STATE[source.lastRun.status].labelKey),
                      })}
                    </span>
                  ) : null}
                  {source.lastSyncAt === null ? (
                    <span data-testid="knowledge-overview-synced">
                      {t('knowledge.sources.neverSynced')}
                    </span>
                  ) : (
                    <time dateTime={source.lastSyncAt} data-testid="knowledge-overview-synced">
                      {formatDateTime(source.lastSyncAt)}
                    </time>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      </Panel>
    </>
  );
}
