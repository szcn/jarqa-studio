import { RunState, type TestRunFacets } from '@studio/contracts';
import { SlidersHorizontal } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Button, Input, SearchField, Select, type SelectOption } from '../../ds';
import { t } from '../../i18n';
import { cx } from '../../lib/cx';
import { RESULT_ORDER, TEST_RESULT } from '../status';
import {
  activeFilterCount,
  EMPTY_FILTER,
  isRangeInverted,
  RESULT_VALUES,
  type PhaseFilter,
  type ResultValue,
  type RunListFilter,
} from './filters';
import { JiraKeyFilter } from './JiraKeyFilter';

/** How long typing rests before the search goes to the address. */
export const SEARCH_DEBOUNCE_MS = 300;

/** "No choice" in a select of ids; no agent, skill or environment id can be `*`. */
const ANY = '*';

/**
 * The height of a control in the tool section, and a select that fills its cell of the grid. A
 * long option (a skill name with its count) is cut inside the select, not drawn over its arrow.
 */
const TOOL_HEIGHT = 'h-9 pointer-coarse:h-10';
const TOOL_SELECT = cx(TOOL_HEIGHT, 'w-full min-w-0 [&>span:first-child>span:last-child]:truncate');

/** The name of a field, written inside the field in front of its value (as a select's prefix). */
function InsideLabel({ htmlFor, children }: { htmlFor: string; children: string }) {
  return (
    <label htmlFor={htmlFor} className="text-xs whitespace-nowrap text-fg-muted">
      {children}
    </label>
  );
}

/**
 * Options of an id filter, each with the number of runs the server counted for it. A value
 * that came with the address but is in no recorded run is still listed (marked as such): the
 * control must show what the link asked for.
 */
function idOptions(
  all: string,
  known: readonly { id: string; name: string; count: number }[] | null,
  selected: string | null,
): SelectOption<string>[] {
  const options = [
    { value: ANY, label: all },
    ...(known ?? []).map((entry) => ({
      value: entry.id,
      label: t('runs.filter.optionCount', { name: entry.name, count: entry.count }),
    })),
  ];
  if (selected !== null && !(known ?? []).some((entry) => entry.id === selected))
    options.push({
      value: selected,
      label: known === null ? selected : t('runs.filter.unknownOption', { value: selected }),
    });
  return options;
}

/**
 * One choice drawn as a chip (the pill of `ds/Chip`). It stays a checkbox: the box itself is
 * not hidden away but laid over the whole pill without its own drawing, so a click, a tap and
 * the focus ring all belong to the real control.
 */
const CHOICE =
  'relative inline-flex h-7 items-center rounded-full border border-line px-2.5 text-xs font-semibold whitespace-nowrap text-fg-secondary transition-colors motion-fast ' +
  'hover:bg-hover hover:text-fg has-checked:border-line-strong has-checked:bg-raised has-checked:text-fg pointer-coarse:h-9';

/** Several values of one filter, any of which may match: a group of checkboxes. */
function Choices<T extends string>({
  legend,
  values,
  selected,
  label,
  onChange,
  testId,
}: {
  legend: string;
  values: readonly T[];
  selected: readonly T[];
  label(value: T): string;
  onChange(next: T[]): void;
  testId: string;
}) {
  return (
    <fieldset className="col-span-full min-w-0" data-testid={testId}>
      <legend className="mb-1.5 text-xs text-fg-muted">{legend}</legend>
      <div className="flex flex-wrap gap-1.5">
        {values.map((value) => (
          <label key={value} className={CHOICE}>
            <input
              type="checkbox"
              className="absolute inset-0 cursor-pointer appearance-none rounded-full"
              checked={selected.includes(value)}
              onChange={(event) =>
                onChange(
                  values.filter((item) =>
                    item === value ? event.target.checked : selected.includes(item),
                  ),
                )
              }
              data-value={value}
            />
            {label(value)}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

const RESULT_CHOICES: readonly ResultValue[] = [...RESULT_ORDER, 'none'];

export function RunListFilters({
  filter,
  facets,
  onChange,
}: {
  filter: RunListFilter;
  /** The server's filter options; null while they are not read. */
  facets: TestRunFacets | null;
  onChange(next: RunListFilter, options?: { replace?: boolean }): void;
}) {
  // The search box is typed into locally and reaches the address once typing rests.
  const [text, setText] = useState(filter.q);
  const settled = useRef(filter.q);
  const latest = useRef({ filter, onChange });
  latest.current = { filter, onChange };

  // The address changed from outside (back, forward, a link, "clear"): show its text.
  useEffect(() => {
    if (filter.q === settled.current) return;
    settled.current = filter.q;
    setText(filter.q);
  }, [filter.q]);

  useEffect(() => {
    if (text === settled.current) return;
    const timer = setTimeout(() => {
      settled.current = text.trim() === '' ? '' : text;
      latest.current.onChange({ ...latest.current.filter, q: text }, { replace: true });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text]);

  // A choice also carries the text typed so far, so nothing typed is lost to the debounce.
  const set = (patch: Partial<RunListFilter>) => {
    settled.current = text.trim() === '' ? '' : text;
    onChange({ ...filter, q: text, ...patch });
  };
  const clear = () => {
    settled.current = '';
    setText('');
    onChange(EMPTY_FILTER);
  };

  const phaseOptions: SelectOption<PhaseFilter | typeof ANY>[] = [
    { value: ANY, label: t('runs.filter.phase.all') },
    { value: 'live', label: t('runs.filter.phase.live') },
    { value: 'ended', label: t('runs.filter.phase.ended') },
  ];
  const active = activeFilterCount({ ...filter, q: text });
  // The filters behind the button: the two dates, the Jira key and the two groups of choices.
  const foldActive = activeFilterCount({
    ...EMPTY_FILTER,
    from: filter.from,
    to: filter.to,
    jira: filter.jira,
    state: filter.state,
    result: filter.result,
  });
  const selectActive =
    filter.phase !== null ||
    filter.environmentId !== null ||
    filter.agentId !== null ||
    filter.skill !== null;
  // Closed until asked for, so the list starts high on the page. A filter that is set is never
  // out of sight on arrival: the block opens with the page, and again whenever its filters
  // change to something set while it is closed, which only a link or the address can do (a
  // Jira key chosen in a row, back and forward). Closed by hand it stays closed until then.
  const [open, setOpen] = useState(foldActive > 0);
  const foldValues = [
    filter.from,
    filter.to,
    filter.jira,
    filter.state.join(),
    filter.result.join(),
  ].join('|');
  const foldSeen = useRef(foldValues);
  useEffect(() => {
    if (foldSeen.current === foldValues) return;
    foldSeen.current = foldValues;
    if (foldActive > 0) setOpen(true);
  }, [foldValues, foldActive]);
  const fieldsId = useId();
  const fromId = useId();
  const toId = useId();
  const inverted = isRangeInverted(filter);

  return (
    // One grid for the whole tool section: the search box over two columns with the button
    // beside it, the four selects as the one row that is always there (from the container
    // width of 48rem on), and the folding block below them on the same columns.
    <section
      aria-label={t('runs.filter.groupLabel')}
      className="grid grid-cols-1 gap-x-2 gap-y-3 @md:grid-cols-2 @3xl:grid-cols-4"
      data-testid="runs-filters"
    >
      <div className="min-w-0 @md:col-span-2">
        <SearchField
          role="searchbox"
          value={text}
          onValueChange={setText}
          aria-label={t('runs.filter.searchLabel')}
          placeholder={t('runs.filter.searchPlaceholder')}
          hint={t('runs.filter.searchHint')}
          clearLabel={t('runs.filter.clearSearch')}
          clearTestId="runs-search-clear"
          onClear={() => {
            settled.current = '';
            setText('');
            onChange({ ...filter, q: '' });
          }}
          maxLength={200}
          autoComplete="off"
          data-testid="runs-search"
        />
      </div>

      <div className="flex min-w-0">
        <Button
          className={TOOL_HEIGHT}
          icon={<SlidersHorizontal className="size-3.5" aria-hidden="true" />}
          aria-expanded={open}
          aria-controls={fieldsId}
          onClick={() => setOpen((value) => !value)}
          data-testid="runs-filters-toggle"
        >
          {t(open ? 'runs.filter.hide' : 'runs.filter.show')}
          {foldActive > 0 ? (
            // How many of the filters behind the button are set (not the selects beside it, which
            // are in sight anyway); read out as a phrase, as the count of a chip is.
            <>
              <span
                aria-hidden="true"
                className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-raised px-1 font-mono text-2xs font-normal text-fg"
                data-testid="runs-filters-toggle-count"
              >
                {foldActive}
              </span>
              <span className="sr-only">
                , {t('runs.filter.foldActive', { count: foldActive })}
              </span>
            </>
          ) : null}
        </Button>
      </div>

      <div id={fieldsId} className="contents">
        {/* A narrow page has no room for a row of four: there the selects fold away too,
            unless one of them is set. */}
        <div
          className={cx(
            'col-span-full grid-cols-1 gap-2 @md:grid-cols-2 @3xl:grid-cols-4',
            open || selectActive ? 'grid' : 'hidden @3xl:grid',
          )}
        >
          <Select
            value={filter.phase ?? ANY}
            onValueChange={(value) => set({ phase: value === ANY ? null : value })}
            options={phaseOptions}
            prefix={t('runs.filter.phaseLabel')}
            aria-label={t('runs.filter.phaseLabel')}
            className={TOOL_SELECT}
            data-testid="runs-filter-phase"
          />
          <Select
            value={filter.environmentId ?? ANY}
            onValueChange={(value) => set({ environmentId: value === ANY ? null : value })}
            options={idOptions(
              t('runs.filter.environmentAll'),
              facets?.environments ?? null,
              filter.environmentId,
            )}
            prefix={t('runs.filter.environmentLabel')}
            aria-label={t('runs.filter.environmentLabel')}
            className={TOOL_SELECT}
            data-testid="runs-filter-environment"
          />
          <Select
            value={filter.agentId ?? ANY}
            onValueChange={(value) => set({ agentId: value === ANY ? null : value })}
            options={idOptions(t('runs.filter.agentAll'), facets?.agents ?? null, filter.agentId)}
            prefix={t('runs.filter.agentLabel')}
            aria-label={t('runs.filter.agentLabel')}
            className={TOOL_SELECT}
            data-testid="runs-filter-agent"
          />
          <Select
            value={filter.skill ?? ANY}
            onValueChange={(value) => set({ skill: value === ANY ? null : value })}
            options={idOptions(
              t('runs.filter.skillAll'),
              facets?.skills.map((skill) => ({ ...skill, id: skill.name })) ?? null,
              filter.skill,
            )}
            prefix={t('runs.filter.skillLabel')}
            aria-label={t('runs.filter.skillLabel')}
            className={TOOL_SELECT}
            data-testid="runs-filter-skill"
          />
        </div>

        <div
          className={cx(
            'col-span-full grid-cols-1 gap-x-2 gap-y-3 @md:grid-cols-2 @3xl:grid-cols-4',
            open ? 'grid' : 'hidden',
          )}
        >
          <Input
            type="date"
            id={fromId}
            leading={<InsideLabel htmlFor={fromId}>{t('runs.filter.fromLabel')}</InsideLabel>}
            value={filter.from ?? ''}
            max={filter.to ?? undefined}
            onChange={(event) =>
              set({ from: event.target.value === '' ? null : event.target.value })
            }
            className={TOOL_HEIGHT}
            data-testid="runs-filter-from"
          />
          <Input
            type="date"
            id={toId}
            leading={<InsideLabel htmlFor={toId}>{t('runs.filter.toLabel')}</InsideLabel>}
            value={filter.to ?? ''}
            min={filter.from ?? undefined}
            error={inverted ? t('runs.filter.rangeInverted') : undefined}
            onChange={(event) => set({ to: event.target.value === '' ? null : event.target.value })}
            className={TOOL_HEIGHT}
            data-testid="runs-filter-to"
          />
          {/* FAZ 7: runs linked to a Jira issue carry its key; the filter matches it exactly. */}
          <div className="min-w-0 @md:col-span-2">
            <JiraKeyFilter value={filter.jira} onCommit={(jira) => set({ jira })} />
          </div>
          <Choices
            legend={t('runs.filter.stateLabel')}
            values={RunState.options}
            selected={filter.state}
            label={(value) => t(`run.state.${value}`)}
            onChange={(state) => set({ state })}
            testId="runs-filter-state"
          />
          <Choices
            legend={t('runs.filter.resultLabel')}
            values={RESULT_CHOICES}
            selected={filter.result}
            label={(value) =>
              value === 'none' ? t('runs.filter.resultNone') : t(TEST_RESULT[value].labelKey)
            }
            onChange={(result) =>
              set({ result: RESULT_VALUES.filter((value) => result.includes(value)) })
            }
            testId="runs-filter-result"
          />
        </div>
      </div>

      {active > 0 ? (
        // Last in the document as before; beside the button on a wide page, where the first
        // row has a free cell, so a set filter does not push the list down.
        <div className="col-span-full flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 @3xl:col-span-1 @3xl:col-start-4 @3xl:row-start-1 @3xl:min-h-9 @3xl:self-start @3xl:justify-end">
          <span className="text-xs text-fg-secondary" data-testid="runs-filter-active">
            {t('runs.filter.active', { count: active })}
          </span>
          <Button
            size="sm"
            className="pointer-coarse:h-10"
            onClick={clear}
            data-testid="runs-filter-clear"
          >
            {t('runs.clearFilter')}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
