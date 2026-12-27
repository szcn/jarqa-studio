import { RunState, type TestRunFacets } from '@studio/contracts';
import { Search, SlidersHorizontal, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Button, IconButton, Input, Select, type SelectOption } from '../../ds';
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

function Labeled({ label, children }: { label: string; children: (labelId: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span id={id} className="text-xs font-medium text-fg-secondary">
        {label}
      </span>
      {children(id)}
    </div>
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
    <fieldset className="flex min-w-0 flex-col gap-1.5" data-testid={testId}>
      <legend className="mb-1.5 text-xs font-medium text-fg-secondary">{legend}</legend>
      <div className="flex flex-wrap gap-x-4 gap-y-2">
        {values.map((value) => (
          <label key={value} className="inline-flex items-center gap-1.5 text-sm text-fg-body">
            <input
              type="checkbox"
              className="size-3.5 shrink-0 accent-brand"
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
  // On a narrow screen the controls would fill the first screen: they fold away there.
  const [open, setOpen] = useState(false);
  const fieldsId = useId();
  const inverted = isRangeInverted(filter);

  return (
    <section
      aria-label={t('runs.filter.groupLabel')}
      className="flex flex-col gap-3 rounded-md border border-line bg-panel p-4"
      data-testid="runs-filters"
    >
      <Input
        type="text"
        role="searchbox"
        value={text}
        onChange={(event) => setText(event.target.value)}
        aria-label={t('runs.filter.searchLabel')}
        placeholder={t('runs.filter.searchPlaceholder')}
        hint={t('runs.filter.searchHint')}
        leading={<Search aria-hidden="true" />}
        trailing={
          text === '' ? null : (
            <IconButton
              size="sm"
              variant="ghost"
              label={t('runs.filter.clearSearch')}
              onClick={() => {
                settled.current = '';
                setText('');
                onChange({ ...filter, q: '' });
              }}
              data-testid="runs-search-clear"
            >
              <X aria-hidden="true" />
            </IconButton>
          )
        }
        maxLength={200}
        autoComplete="off"
        data-testid="runs-search"
      />

      <div className="flex @md:hidden">
        <Button
          size="sm"
          icon={<SlidersHorizontal className="size-3.5" aria-hidden="true" />}
          aria-expanded={open}
          aria-controls={fieldsId}
          onClick={() => setOpen((value) => !value)}
          data-testid="runs-filters-toggle"
        >
          {t(open ? 'runs.filter.hide' : 'runs.filter.show')}
        </Button>
      </div>

      <div id={fieldsId} className={cx('flex-col gap-3 @md:flex', open ? 'flex' : 'hidden')}>
        <div className="grid grid-cols-1 gap-3 @md:grid-cols-2 @3xl:grid-cols-4">
          <Input
            type="date"
            label={t('runs.filter.fromLabel')}
            value={filter.from ?? ''}
            max={filter.to ?? undefined}
            onChange={(event) =>
              set({ from: event.target.value === '' ? null : event.target.value })
            }
            data-testid="runs-filter-from"
          />
          <Input
            type="date"
            label={t('runs.filter.toLabel')}
            value={filter.to ?? ''}
            min={filter.from ?? undefined}
            error={inverted ? t('runs.filter.rangeInverted') : undefined}
            onChange={(event) => set({ to: event.target.value === '' ? null : event.target.value })}
            data-testid="runs-filter-to"
          />
          <Labeled label={t('runs.filter.phaseLabel')}>
            {(labelId) => (
              <Select
                value={filter.phase ?? ANY}
                onValueChange={(value) => set({ phase: value === ANY ? null : value })}
                options={phaseOptions}
                aria-labelledby={labelId}
                className="w-full"
                data-testid="runs-filter-phase"
              />
            )}
          </Labeled>
          <Labeled label={t('runs.filter.environmentLabel')}>
            {(labelId) => (
              <Select
                value={filter.environmentId ?? ANY}
                onValueChange={(value) => set({ environmentId: value === ANY ? null : value })}
                options={idOptions(
                  t('runs.filter.environmentAll'),
                  facets?.environments ?? null,
                  filter.environmentId,
                )}
                aria-labelledby={labelId}
                className="w-full"
                data-testid="runs-filter-environment"
              />
            )}
          </Labeled>
          <Labeled label={t('runs.filter.agentLabel')}>
            {(labelId) => (
              <Select
                value={filter.agentId ?? ANY}
                onValueChange={(value) => set({ agentId: value === ANY ? null : value })}
                options={idOptions(
                  t('runs.filter.agentAll'),
                  facets?.agents ?? null,
                  filter.agentId,
                )}
                aria-labelledby={labelId}
                className="w-full"
                data-testid="runs-filter-agent"
              />
            )}
          </Labeled>
          <Labeled label={t('runs.filter.skillLabel')}>
            {(labelId) => (
              <Select
                value={filter.skill ?? ANY}
                onValueChange={(value) => set({ skill: value === ANY ? null : value })}
                options={idOptions(
                  t('runs.filter.skillAll'),
                  facets?.skills.map((skill) => ({ ...skill, id: skill.name })) ?? null,
                  filter.skill,
                )}
                aria-labelledby={labelId}
                className="w-full"
                data-testid="runs-filter-skill"
              />
            )}
          </Labeled>
          {/* FAZ 7: runs linked to a Jira issue carry its key; the filter matches it exactly. */}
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

      {active > 0 ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="text-xs text-fg-secondary" data-testid="runs-filter-active">
            {t('runs.filter.active', { count: active })}
          </span>
          <Button size="sm" onClick={clear} data-testid="runs-filter-clear">
            {t('runs.clearFilter')}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
