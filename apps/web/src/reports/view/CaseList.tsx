import {
  countReportStatuses,
  groupByPlatform,
  reportTestTypes,
  type RunReport,
} from '@studio/contracts';
import { ChevronDown, Search } from 'lucide-react';
import { useState } from 'react';
import { Button, Input } from '../../ds';
import { t } from '../../i18n';
import { cx } from '../../lib/cx';
import { CaseRow } from './CaseRow';
import {
  CASE_STATUS,
  EVERY_CASE,
  isNarrowed,
  matchesFilter,
  platformLabel,
  statusLabel,
  typeLabel,
  type CaseFilter,
} from './model';

/** With more tests than this the list can also be searched. */
export const SEARCH_FROM = 41;

interface Option<T> {
  value: T;
  label: string;
  count: number;
}

/** One filter: "Tümü" and the values the run has. */
function Pills<T extends string | null>({
  name,
  label,
  total,
  options,
  value,
  onChange,
}: {
  name: string;
  label: string;
  total: number;
  options: readonly Option<T>[];
  value: T | undefined;
  onChange(value: T | undefined): void;
}) {
  const all: Option<T | undefined>[] = [
    { value: undefined, label: t('report.view.all'), count: total },
    ...options,
  ];
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5" role="group" aria-label={label}>
      <span className="w-full text-xs font-medium text-fg-secondary @xl:w-16">{label}</span>
      {all.map((option) => (
        <button
          key={option.value ?? (option.value === null ? '-' : '*')}
          type="button"
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
          data-testid={`report-filter-${name}-${option.value ?? (option.value === null ? 'none' : 'all')}`}
          className="inline-flex h-8 items-center gap-1 rounded-full border border-line bg-panel px-3 text-sm font-medium text-fg-secondary transition-colors motion-fast hover:border-line-strong hover:text-fg aria-pressed:border-fg-secondary aria-pressed:text-fg pointer-coarse:h-10"
        >
          <span>{option.label}</span> <span className="tabular-nums">{option.count}</span>
        </button>
      ))}
    </div>
  );
}

/**
 * The run's tests by platform. Groups start closed when there are several (the bars above say
 * where to look); a filter or a search opens the ones it leaves. K-396: a lone group made only of
 * the tests one environment cause kept from running starts closed too (the line at the top of the
 * report says it once); it opens by hand like any other.
 */
export function CaseList({
  report,
  filter,
  onFilter,
  onOpenRecord,
}: {
  report: RunReport;
  filter: CaseFilter;
  onFilter(filter: CaseFilter): void;
  onOpenRecord?: ((caseId: string) => void) | undefined;
}) {
  const { cases, evidence } = report;
  const { final } = report.technical;
  const groups = groupByPlatform(cases);
  const single = groups.length === 1;
  const narrowed = isNarrowed(filter);
  // What the person opened or closed by hand, kept apart for the whole list and a narrowed one.
  const [groupOpen, setGroupOpen] = useState<Readonly<Record<string, boolean>>>({});
  const [rowOpen, setRowOpen] = useState<ReadonlySet<string>>(new Set());
  const keyOf = (platform: string | null) => `${narrowed ? 'narrowed' : 'all'}:${platform ?? ''}`;
  const affected = new Set(report.environmentIssue?.caseIds ?? []);
  const onlyAffected = affected.size > 0 && cases.every((item) => affected.has(item.id));
  const isOpen = (platform: string | null) =>
    groupOpen[keyOf(platform)] ?? (narrowed || (single && !onlyAffected));

  const shown = groups
    .map((group) => ({ ...group, left: group.cases.filter((item) => matchesFilter(item, filter)) }))
    .filter((group) => group.left.length > 0);
  // Where there is one group (already open), the tests are what is left to open.
  const allOpen = single
    ? shown.length > 0 && shown[0]!.left.every((item) => rowOpen.has(item.id))
    : shown.length > 0 && shown.every((group) => isOpen(group.platform));
  const toggleAll = () => {
    if (!single) {
      setGroupOpen({
        ...groupOpen,
        ...Object.fromEntries(shown.map((group) => [keyOf(group.platform), !allOpen])),
      });
      return;
    }
    const next = new Set(rowOpen);
    for (const item of shown[0]?.left ?? []) {
      if (allOpen) next.delete(item.id);
      else next.add(item.id);
    }
    setRowOpen(next);
    if (!allOpen) setGroupOpen({ ...groupOpen, [keyOf(groups[0]!.platform)]: true });
  };
  const toggleRow = (id: string) => {
    const next = new Set(rowOpen);
    if (!next.delete(id)) next.add(id);
    setRowOpen(next);
  };

  const statuses = countReportStatuses(cases).map((item) => ({
    value: item.status,
    label: statusLabel(item.status, final),
    count: item.count,
  }));
  const platforms = groups.map((group) => ({
    value: group.platform,
    label: platformLabel(group.platform),
    count: group.cases.length,
  }));
  const typed = reportTestTypes(cases);
  const untyped = cases.filter((item) => item.testType === undefined).length;
  const types: Option<string | null>[] = [
    ...typed.map(({ type, count }) => ({ value: type, label: typeLabel(type), count })),
    ...(typed.length > 0 && untyped > 0
      ? [{ value: null, label: typeLabel(null), count: untyped }]
      : []),
  ];
  // A choice between one value is none.
  const pills = [
    statuses.length > 1 ? (
      <Pills
        key="status"
        name="status"
        label={t('report.view.filter.status')}
        total={cases.length}
        options={statuses}
        value={filter.status}
        onChange={(status) => onFilter({ ...filter, status })}
      />
    ) : null,
    platforms.length > 1 ? (
      <Pills
        key="platform"
        name="platform"
        label={t('report.view.filter.platform')}
        total={cases.length}
        options={platforms}
        value={filter.platform}
        onChange={(platform) => onFilter({ ...filter, platform })}
      />
    ) : null,
    types.length > 1 ? (
      <Pills
        key="type"
        name="type"
        label={t('report.view.filter.type')}
        total={cases.length}
        options={types}
        value={filter.type}
        onChange={(type) => onFilter({ ...filter, type })}
      />
    ) : null,
  ].filter((item) => item !== null);

  return (
    <section
      aria-labelledby="report-tests-title"
      className="flex min-w-0 flex-col gap-3"
      data-testid="report-tests"
      data-shown={shown.reduce((sum, group) => sum + group.left.length, 0)}
      data-total={cases.length}
    >
      <h2 id="report-tests-title" className="text-lg font-semibold text-fg">
        {t('report.view.tests')}
      </h2>
      {cases.length === 0 ? (
        <p className="text-sm text-fg-muted" data-testid="report-tests-none">
          {t(final ? 'report.view.none' : 'report.view.noneLive')}
        </p>
      ) : (
        <>
          <div className="flex min-w-0 flex-col gap-2">
            {pills.slice(0, -1)}
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {pills.at(-1)}
              {cases.length >= SEARCH_FROM ? (
                <Input
                  type="search"
                  aria-label={t('report.view.search')}
                  placeholder={t('report.view.search')}
                  leading={<Search aria-hidden="true" />}
                  value={filter.text}
                  onChange={(event) => onFilter({ ...filter, text: event.target.value })}
                  className="w-72 max-w-full"
                  data-testid="report-search"
                />
              ) : null}
              <Button
                onClick={toggleAll}
                disabled={shown.length === 0}
                data-testid="report-open-all"
              >
                {t(allOpen ? 'report.view.closeAll' : 'report.view.openAll')}
              </Button>
              {narrowed ? (
                <Button
                  variant="ghost"
                  onClick={() => onFilter(EVERY_CASE)}
                  data-testid="report-filter-clear"
                >
                  {t('report.view.clear')}
                </Button>
              ) : null}
            </div>
          </div>
          {shown.length === 0 ? (
            <p
              className="rounded-lg border border-line bg-panel px-5 py-6 text-sm text-fg-secondary"
              role="status"
              data-testid="report-tests-no-match"
            >
              {t('report.view.noMatch')}
            </p>
          ) : (
            <div className="min-w-0 divide-y divide-line overflow-hidden rounded-lg border border-line bg-panel">
              {shown.map((group) => {
                const open = isOpen(group.platform);
                const id = `report-group-${group.platform ?? 'none'}`;
                const failed = group.counts.find((item) => item.status === 'failed')?.count ?? 0;
                return (
                  <section key={id} aria-labelledby={`${id}-title`} data-testid={id}>
                    <h3>
                      <button
                        type="button"
                        className="flex min-h-14 w-full items-center gap-3 px-4 py-2 text-left transition-colors motion-fast hover:bg-hover @xl:px-5"
                        aria-expanded={open}
                        aria-controls={open ? `${id}-tests` : undefined}
                        onClick={() =>
                          setGroupOpen({ ...groupOpen, [keyOf(group.platform)]: !open })
                        }
                      >
                        <span className="min-w-0 flex-1">
                          <span id={`${id}-title`} className="text-md font-semibold text-fg">
                            {single && group.platform === null
                              ? t('report.view.allTests')
                              : platformLabel(group.platform)}
                          </span>
                          {failed > 0 ? (
                            <span className="ml-3 text-sm font-medium text-failure">
                              {failed} {t(CASE_STATUS.failed.labelKey).toLocaleLowerCase('tr-TR')}
                            </span>
                          ) : null}
                        </span>
                        <span className="shrink-0 text-sm text-fg-secondary tabular-nums">
                          {group.left.length === group.cases.length
                            ? t('report.view.testCount', { count: group.cases.length })
                            : t('report.view.shownCount', {
                                shown: group.left.length,
                                count: group.cases.length,
                              })}
                        </span>
                        <ChevronDown
                          className={cx(
                            'size-4 shrink-0 text-fg-muted transition-transform motion-fast',
                            open && 'rotate-180',
                          )}
                          aria-hidden="true"
                        />
                      </button>
                    </h3>
                    {open ? (
                      <ul
                        id={`${id}-tests`}
                        className="min-w-0 divide-y divide-line-subtle border-t border-line bg-canvas/40"
                      >
                        {group.left.map((item) => (
                          <CaseRow
                            key={item.id}
                            item={item}
                            evidence={evidence}
                            final={final}
                            open={rowOpen.has(item.id)}
                            onToggle={() => toggleRow(item.id)}
                            onOpenRecord={onOpenRecord}
                          />
                        ))}
                      </ul>
                    ) : null}
                  </section>
                );
              })}
            </div>
          )}
        </>
      )}
    </section>
  );
}
