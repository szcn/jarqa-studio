import { Link } from '@tanstack/react-router';
import { CirclePlay, SearchX } from 'lucide-react';
import { Notice } from '../../agents/parts';
import { isOnline } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { Button, EmptyState, ErrorState, Panel, Skeleton } from '../../ds';
import { readFailureText } from '../../api/readFailure';
import { t } from '../../i18n';
import { activeFilterCount, EMPTY_FILTER } from '../../runs/list/filters';
import { RunListFilters } from '../../runs/list/RunListFilters';
import { RunRow } from '../../runs/list/RunRow';
import { useRunList, useRunListFilter } from '../../runs/list/useRunList';
import { PageFrame } from '../PageFrame';

/**
 * `/runs`: the run history. Search and filters live in the address (a link opens the same
 * list; back and forward step through the filters), the rows come page by page, and a new run
 * or a state change arrives through `run.created` / `run.state` (`startRunSync`) without
 * polling. A run that is still going opens on the live run screen, an ended run on its report.
 * The server searches, filters, pages and counts; only what it returned is listed.
 */
export default function RunsPage() {
  const online = useConnection(isOnline);
  const { filter, setFilter } = useRunListFilter();
  const list = useRunList(filter);
  const filtered = activeFilterCount(filter) > 0;
  const items = list.items ?? [];
  // Without a single run there is nothing to narrow; a filter that came with the address is
  // still shown so it can be seen and cleared.
  const showFilters = filtered || (list.items !== null && !list.isEmpty);

  return (
    <PageFrame title={t('runs.title')} description={t('runs.description')}>
      <div className="flex flex-col gap-4" data-testid="runs-page">
        {showFilters ? (
          <RunListFilters filter={filter} facets={list.facets} onChange={setFilter} />
        ) : null}

        {!online && list.items === null ? (
          <Notice tone="warning" testId="runs-offline">
            {t('runs.offline')}
          </Notice>
        ) : list.isPending ? (
          <Panel flush aria-busy="true" data-testid="runs-loading">
            <div className="flex flex-col gap-3 p-4" role="status" aria-label={t('runs.loading')}>
              <Skeleton className="h-4 w-48" />
              <Skeleton className="h-3 w-80 max-w-full" />
              <Skeleton className="h-3 w-64 max-w-full" />
            </div>
          </Panel>
        ) : list.isError && list.items === null ? (
          <Panel data-testid="runs-error">
            <ErrorState
              compact
              title={t('runs.loadError')}
              description={readFailureText(list.error).summary}
              detail={readFailureText(list.error).detail ?? undefined}
              actions={
                <Button size="sm" onClick={() => void list.refetch()}>
                  {t('common.retry')}
                </Button>
              }
            />
          </Panel>
        ) : list.isEmpty ? (
          <div
            className="flex justify-center rounded-md border border-line bg-panel px-4 py-10"
            data-testid="runs-empty"
          >
            <EmptyState
              icon={<CirclePlay aria-hidden="true" />}
              title={t('runs.emptyTitle')}
              description={t('runs.emptyBody')}
              actions={
                <Link to="/" className="text-sm text-brand-text underline underline-offset-2">
                  {t('common.backToSkillMode')}
                </Link>
              }
            />
          </div>
        ) : items.length === 0 ? (
          <div
            className="flex justify-center rounded-md border border-line bg-panel px-4 py-10"
            data-testid="runs-empty-filter"
          >
            <EmptyState
              icon={<SearchX aria-hidden="true" />}
              title={t('runs.emptyFilterTitle')}
              description={t('runs.emptyFilterBody')}
              actions={
                <Button
                  size="sm"
                  onClick={() => setFilter(EMPTY_FILTER)}
                  data-testid="runs-empty-clear"
                >
                  {t('runs.clearFilter')}
                </Button>
              }
            />
          </div>
        ) : (
          <>
            {online ? null : (
              <Notice tone="warning" testId="runs-offline">
                {t('runs.list.offlineStale')}
              </Notice>
            )}
            <Panel flush aria-busy={list.settling ? 'true' : undefined}>
              <ul data-testid="run-list" aria-label={t('runs.listLabel')}>
                {items.map((run) => (
                  <RunRow key={run.id} run={run} online={online} />
                ))}
              </ul>
            </Panel>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <p
                className="text-xs text-fg-secondary"
                role="status"
                data-testid="runs-shown"
                data-shown={items.length}
                data-total={list.total ?? ''}
              >
                {list.total === null
                  ? t(list.hasMore ? 'runs.list.shownMore' : 'runs.list.shown', {
                      count: items.length,
                    })
                  : t('runs.list.shownOf', { count: items.length, total: list.total })}
              </p>
              {list.hasMore ? (
                <Button
                  size="sm"
                  onClick={list.loadMore}
                  loading={list.loadingMore}
                  disabled={!online}
                  data-testid="runs-more"
                >
                  {t('runs.list.more')}
                </Button>
              ) : null}
            </div>
            {list.moreFailed ? (
              <Notice tone="failure" testId="runs-more-error">
                {t('runs.list.moreError')}
              </Notice>
            ) : null}
          </>
        )}
      </div>
    </PageFrame>
  );
}
