import {
  DEFAULT_KNOWLEDGE_PRIVACY_MODE,
  type KnowledgeBankListResponse,
  type KnowledgeLogicalArea,
  type KnowledgePrivacyMode,
  type KnowledgeSettings,
  type KnowledgeSkillSetting,
  type KnowledgeSource,
  type UpdateKnowledgeSettingsRequest,
} from '@studio/contracts';
import { useId, useState, type ReactNode } from 'react';
import { readFailureText } from '../api/readFailure';
import { Badge, Button, Input, Panel, Select, Skeleton, StatusIndicator } from '../ds';
import { t } from '../i18n';
import { formatDateTime, formatNumber } from '../lib/format';
import { cx } from '../lib/cx';
import {
  AGENT_ACCESS,
  AREAS,
  BANK_ORIGIN,
  CONTENT_POLICY,
  PRIVACY_MODE,
  PRIVACY_MODES,
  radioLabel,
} from './labels';
import { stackAt3xl as stack } from './table';

const MAX_DOMAINS = 20;
const MAX_DOMAIN_LENGTH = 120;

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');

/**
 * What the form changed against the server's settings: only those fields go in the PUT (a
 * partial update; an empty result means there is nothing to save).
 */
export function settingsChanges(
  server: KnowledgeSettings,
  draft: KnowledgeSettings,
): UpdateKnowledgeSettingsRequest {
  return {
    ...(draft.enabled !== server.enabled ? { enabled: draft.enabled } : {}),
    ...(draft.privacyMode !== server.privacyMode ? { privacyMode: draft.privacyMode } : {}),
    ...(sameSet(draft.areas, server.areas) ? {} : { areas: draft.areas }),
    ...(sameSet(draft.domains, server.domains) ? {} : { domains: draft.domains }),
    ...(sameSet(draft.sourceIds, server.sourceIds) ? {} : { sourceIds: draft.sourceIds }),
    ...(sameSet(draft.banks, server.banks) ? {} : { banks: draft.banks }),
  };
}

/** `favorites, ilan ,` → `['favorites', 'ilan']` (duplicates dropped). */
export function parseDomains(text: string): string[] {
  return [
    ...new Set(
      text
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part !== ''),
    ),
  ];
}

function Checks<V extends string>({
  legend,
  options,
  value,
  onChange,
  testId,
  empty,
}: {
  legend: string;
  options: readonly { value: V; label: ReactNode; mono?: boolean }[];
  value: readonly V[];
  onChange(next: V[]): void;
  testId: string;
  empty?: string;
}) {
  return (
    <fieldset className="flex min-w-0 flex-col gap-1.5" data-testid={testId}>
      <legend className="mb-1 text-sm font-medium text-fg">{legend}</legend>
      {options.length === 0 ? (
        <p className="text-xs text-fg-muted">{empty}</p>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {options.map((option) => (
            <label
              key={option.value}
              className={`${radioLabel} ${option.mono ? 'font-mono text-xs' : ''}`}
            >
              <input
                type="checkbox"
                value={option.value}
                checked={value.includes(option.value)}
                onChange={(event) =>
                  onChange(
                    event.target.checked
                      ? [...value, option.value]
                      : value.filter((item) => item !== option.value),
                  )
                }
                className="size-3.5 shrink-0 accent-brand"
                data-testid={`${testId}-${option.value}`}
              />
              {option.label}
            </label>
          ))}
        </div>
      )}
      <p className="text-xs text-fg-muted">
        {value.length === 0 ? t('knowledge.settings.noneSelected') : null}
      </p>
    </fieldset>
  );
}

/** A small mark: code-derived knowledge may reach agents in this mode (K-222). */
export function CodeDerivedMark() {
  return (
    <span className="inline-flex" data-testid="knowledge-code-derived-active">
      <Badge tone="warning">{t('knowledge.settings.codeDerivedActive')}</Badge>
    </span>
  );
}

export interface PrivacySettingsFormProps {
  /** The settings as the server has them. */
  settings: KnowledgeSettings;
  /** What the form shows (the server's until the user changes something). */
  draft: KnowledgeSettings;
  onDraftChange(next: KnowledgeSettings): void;
  onSave(changes: UpdateKnowledgeSettingsRequest): void;
  onReset(): void;
  saving?: boolean;
  /** Why the last save was refused, in the server's words (`readFailureLine`). */
  saveError?: string | null;
  sources: readonly KnowledgeSource[];
  /** The permitted banks (any mode: the list of banks is the same); undefined while read. */
  bankIds: readonly string[] | undefined;
  disabled?: boolean;
  /** K-429: shown, not changed: every field is off and the save row is not drawn. */
  readOnly?: boolean;
}

/**
 * FAZ 7.4: the global knowledge default (`PUT /api/knowledge/settings`): Company Knowledge on or
 * off, the privacy mode (three modes; the contract's default is `company_and_code_derived`),
 * areas, domains, allowed sources and banks. An empty list means "every permitted one"; a list
 * never grants, it only narrows. Only what changed is sent.
 */
export function PrivacySettingsForm({
  settings,
  draft,
  onDraftChange,
  onSave,
  onReset,
  saving,
  saveError,
  sources,
  bankIds,
  disabled: unavailable,
  readOnly = false,
}: PrivacySettingsFormProps) {
  const disabled = unavailable || readOnly;
  const name = useId();
  const [domainText, setDomainText] = useState(draft.domains.join(', '));
  const domains = parseDomains(domainText);
  const domainError =
    domains.length > MAX_DOMAINS || domains.some((domain) => domain.length > MAX_DOMAIN_LENGTH)
      ? t('knowledge.settings.domainsTooMany')
      : undefined;
  const changes = settingsChanges(settings, draft);
  const dirty = Object.keys(changes).length > 0;
  const set = (patch: Partial<KnowledgeSettings>) => onDraftChange({ ...draft, ...patch });
  // Sources and banks the server still lists, plus any chosen one it no longer does (so it can
  // be taken out of the setting).
  const sourceOptions = [
    ...sources.map((source) => ({ value: source.id, label: source.name })),
    ...draft.sourceIds
      .filter((id) => !sources.some((source) => source.id === id))
      .map((id) => ({ value: id, label: id, mono: true })),
  ];
  const bankOptions = [...new Set([...(bankIds ?? []), ...draft.banks])].map((bank) => ({
    value: bank,
    label: bank,
    mono: true,
  }));

  return (
    <Panel
      title={t('knowledge.settings.defaultsTitle')}
      data-testid="knowledge-settings-defaults"
      data-mode={settings.privacyMode}
      data-dirty={dirty ? 'true' : 'false'}
    >
      <form
        className="flex flex-col gap-5"
        onSubmit={(event) => {
          event.preventDefault();
          if (dirty && !domainError && !saving) onSave(changes);
        }}
      >
        <p className="text-xs text-pretty text-fg-muted">{t('knowledge.settings.defaultsNote')}</p>
        <fieldset className="flex flex-col gap-1.5" disabled={disabled || saving}>
          <label className="flex items-center gap-2 text-sm text-fg">
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(event) => set({ enabled: event.target.checked })}
              className="size-3.5 shrink-0 accent-brand"
              data-testid="knowledge-settings-enabled"
            />
            {t('knowledge.settings.enabled')}
          </label>
          <p className="text-xs text-fg-muted">{t('knowledge.settings.enabledHint')}</p>
        </fieldset>

        <fieldset
          className="flex min-w-0 flex-col gap-2"
          disabled={disabled || saving}
          data-testid="knowledge-settings-privacy"
          data-value={draft.privacyMode}
        >
          <legend className="mb-1 flex items-center gap-2 text-sm font-medium text-fg">
            {t('knowledge.settings.privacyLegend')}
            {draft.privacyMode === 'company_and_code_derived' ? <CodeDerivedMark /> : null}
          </legend>
          {PRIVACY_MODES.map((mode) => (
            <label
              key={mode}
              className="flex cursor-pointer items-start gap-2 rounded-sm border border-line px-3 py-2 has-checked:border-line-strong has-checked:bg-raised"
            >
              <input
                type="radio"
                name={name}
                value={mode}
                checked={draft.privacyMode === mode}
                onChange={() => set({ privacyMode: mode })}
                className="mt-1 size-3.5 shrink-0 accent-brand"
                data-testid={`knowledge-settings-mode-${mode}`}
              />
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="text-sm text-fg">
                  {t(PRIVACY_MODE[mode].labelKey)}
                  {mode === DEFAULT_KNOWLEDGE_PRIVACY_MODE ? (
                    <span className="ml-2 text-xs text-fg-muted">
                      ({t('knowledge.settings.privacyDefault')})
                    </span>
                  ) : null}
                </span>
                <span className="text-xs text-pretty text-fg-secondary">
                  {t(PRIVACY_MODE[mode].descriptionKey)}
                </span>
              </span>
            </label>
          ))}
          {draft.privacyMode === 'company_and_code_derived' ? (
            <p
              // The note names a server setting, one long word: it may break inside it, or it
              // pushes the whole page sideways on a 320 px screen.
              className="text-xs text-pretty wrap-anywhere text-fg-muted"
              data-testid="knowledge-settings-strip-note"
            >
              {t('knowledge.settings.stripNote')}
            </p>
          ) : null}
        </fieldset>

        <fieldset className="contents" disabled={disabled || saving}>
          <Checks<KnowledgeLogicalArea>
            legend={t('knowledge.settings.areas')}
            options={AREAS.map((area) => ({ value: area, label: t(`knowledge.area.${area}`) }))}
            value={draft.areas}
            onChange={(areas) => set({ areas })}
            testId="knowledge-settings-areas"
          />
          <Input
            label={t('knowledge.settings.domains')}
            hint={t('knowledge.settings.domainsHint')}
            error={domainError}
            value={domainText}
            onChange={(event) => {
              setDomainText(event.target.value);
              set({ domains: parseDomains(event.target.value) });
            }}
            data-testid="knowledge-settings-domains"
          />
          <Checks
            legend={t('knowledge.settings.sources')}
            options={sourceOptions}
            value={draft.sourceIds}
            onChange={(sourceIds) => set({ sourceIds })}
            testId="knowledge-settings-sources"
            empty={t('knowledge.settings.noSources')}
          />
          {bankIds === undefined && draft.banks.length === 0 ? (
            <Skeleton className="h-3 w-64 max-w-full" />
          ) : (
            <Checks
              legend={t('knowledge.settings.banks')}
              options={bankOptions}
              value={draft.banks}
              onChange={(banks) => set({ banks })}
              testId="knowledge-settings-banks"
              empty={t('knowledge.settings.banksEmpty')}
            />
          )}
        </fieldset>

        {saveError ? (
          <p
            className="text-sm whitespace-pre-line text-failure"
            role="alert"
            data-testid="knowledge-settings-save-error"
          >
            {saveError}
          </p>
        ) : null}
        {readOnly ? null : (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              variant="primary"
              disabled={disabled || !dirty || domainError !== undefined}
              loading={saving}
              data-testid="knowledge-settings-save"
            >
              {t('knowledge.settings.save')}
            </Button>
            <Button
              variant="ghost"
              disabled={!dirty || saving}
              onClick={() => {
                setDomainText(settings.domains.join(', '));
                onReset();
              }}
              data-testid="knowledge-settings-reset"
            >
              {t('knowledge.settings.reset')}
            </Button>
          </div>
        )}
      </form>
    </Panel>
  );
}

function FailureLine({ title, error, testId }: { title: string; error: unknown; testId: string }) {
  const failure = readFailureText(error);
  return (
    <p className="text-sm whitespace-pre-line text-failure" role="alert" data-testid={testId}>
      {title}
      {'\n'}
      {failure.summary}
      {failure.detail ? `\n${failure.detail}` : ''}
    </p>
  );
}

export interface BankAccessPanelProps {
  /** The mode the form shows (saved or not). */
  mode: KnowledgePrivacyMode;
  /** The saved default mode: a `mode` other than this is a preview. */
  savedMode: KnowledgePrivacyMode;
  /**
   * The server's answer for `mode` (`GET /gateway/banks`, with `?privacyMode=` for a preview);
   * while the next is read the last one stays (`list.privacyMode` says whose it is).
   */
  list: KnowledgeBankListResponse | undefined;
  /** The list for `mode` is on its way (the last one is on screen meanwhile). */
  loading?: boolean;
  error?: unknown;
}

/**
 * How open every permitted bank is to agents in the mode the form shows, as the server answers
 * it. A mode chosen but not saved yet is a preview (K-242: the server stores nothing): the table
 * is that mode's, and it says so.
 */
export function BankAccessPanel({ mode, savedMode, list, loading, error }: BankAccessPanelProps) {
  const shown = list?.privacyMode ?? mode;
  const preview = mode !== savedMode;
  return (
    <Panel
      flush
      title={t('knowledge.settings.banksTitle')}
      kicker={t(PRIVACY_MODE[shown].labelKey)}
      data-testid="knowledge-settings-bank-access"
      data-mode={shown}
      data-preview={preview ? 'true' : 'false'}
      aria-busy={(list === undefined && !error) || loading ? 'true' : undefined}
    >
      <div className="flex flex-col gap-2">
        <p className="px-4 pt-3 text-xs text-pretty text-fg-muted">
          {t('knowledge.settings.banksNote')}
        </p>
        {preview ? (
          <p
            className="px-4 text-xs text-pretty text-warning"
            data-testid="knowledge-settings-banks-preview"
          >
            {t('knowledge.settings.banksPreview', {
              mode: t(PRIVACY_MODE[mode].labelKey),
            })}
          </p>
        ) : null}
        {list === undefined ? (
          error ? (
            <div className="px-4 pb-3">
              <FailureLine
                title={t('knowledge.settings.banksError')}
                error={error}
                testId="knowledge-settings-banks-error"
              />
            </div>
          ) : (
            <div
              className="px-4 pb-3"
              role="status"
              aria-label={t('knowledge.settings.banksLoading')}
            >
              <Skeleton className="h-3 w-80 max-w-full" />
            </div>
          )
        ) : list.items.length === 0 ? (
          <p
            className="px-4 pb-3 text-sm text-fg-secondary"
            data-testid="knowledge-settings-banks-empty"
          >
            {t('knowledge.settings.banksEmpty')}
          </p>
        ) : (
          <table className={cx(stack.table, 'border-t border-line-subtle')}>
            <caption className="sr-only">{t('knowledge.settings.banksTitle')}</caption>
            <thead className={stack.head}>
              <tr className={stack.headRow}>
                {(
                  [
                    'bankColumn',
                    'originColumn',
                    'policyColumn',
                    'accessColumn',
                    'documentsColumn',
                  ] as const
                ).map((column) => (
                  <th key={column} scope="col" className={stack.headCell}>
                    {t(`knowledge.settings.${column}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className={stack.body}>
              {list.items.map((bank) => {
                const access = AGENT_ACCESS[bank.agentAccess];
                return (
                  <tr
                    key={bank.bank}
                    className={stack.row}
                    data-testid="knowledge-settings-bank"
                    data-bank={bank.bank}
                    data-access={bank.agentAccess}
                    data-active={bank.active ? 'true' : 'false'}
                  >
                    <th
                      scope="row"
                      className={cx(
                        stack.cell,
                        stack.full,
                        'font-mono text-xs leading-5 font-normal break-all text-fg',
                      )}
                    >
                      {bank.bank}
                      {bank.active ? null : (
                        <span className="block font-sans text-fg-muted">
                          {t('knowledge.settings.inactive')}
                        </span>
                      )}
                    </th>
                    <td
                      className={cx(stack.cell, stack.label, 'text-xs leading-5 text-fg-secondary')}
                      data-label={t('knowledge.settings.originColumn')}
                    >
                      {t(BANK_ORIGIN[bank.origin].labelKey)}
                    </td>
                    <td
                      className={cx(stack.cell, stack.label, 'text-xs leading-5 text-fg-secondary')}
                      data-label={t('knowledge.settings.policyColumn')}
                    >
                      {t(CONTENT_POLICY[bank.contentPolicy].labelKey)}
                    </td>
                    <td
                      // The status does not wrap: below 24rem it takes the card's whole width.
                      className={cx(stack.cell, stack.label, 'col-span-full @sm:col-span-1')}
                      data-label={t('knowledge.settings.accessColumn')}
                    >
                      <StatusIndicator tone={access.tone} label={t(access.labelKey)} />
                    </td>
                    <td
                      className={cx(stack.cell, stack.label, 'font-mono text-xs leading-5 text-fg')}
                      data-label={t('knowledge.settings.documentsColumn')}
                    >
                      {bank.documentCount === null
                        ? t('knowledge.settings.unknownCount')
                        : formatNumber(bank.documentCount)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {list && list.attachedPatterns.length > 0 ? (
          <p
            className="px-4 pb-3 font-mono text-xs text-fg-muted"
            data-testid="knowledge-settings-attached"
          >
            {t('knowledge.settings.attachedPatterns', {
              patterns: list.attachedPatterns.join(', '),
            })}
          </p>
        ) : null}
      </div>
    </Panel>
  );
}

type SkillChoice = KnowledgePrivacyMode | 'none';

export interface SkillPrivacyPanelProps {
  /**
   * Every active skill and the mode it chose (`GET /skills`, K-243: `privacyMode: null` chooses
   * none); undefined while read.
   */
  items: readonly KnowledgeSkillSetting[] | undefined;
  error?: unknown;
  onChange(skill: string, privacyMode: KnowledgePrivacyMode | null): void;
  /** The skill whose PUT is on its way. */
  busySkill?: string | null;
  /** Why the last change was refused. */
  actionError?: string | null;
  disabled?: boolean;
  /** K-429: each skill's mode as text; no control that would change it. */
  readOnly?: boolean;
}

/** K-222: the privacy mode each skill chooses (`null`: none; the default applies). */
export function SkillPrivacyPanel({
  items,
  error,
  onChange,
  busySkill,
  actionError,
  disabled,
  readOnly = false,
}: SkillPrivacyPanelProps) {
  const rows =
    items === undefined ? undefined : [...items].sort((a, b) => a.skill.localeCompare(b.skill));
  const options: { value: SkillChoice; label: string }[] = [
    { value: 'none', label: t('knowledge.settings.skillNone') },
    ...PRIVACY_MODES.map((mode) => ({ value: mode, label: t(PRIVACY_MODE[mode].labelKey) })),
  ];
  return (
    <Panel
      flush
      title={t('knowledge.settings.skillsTitle')}
      data-testid="knowledge-settings-skills"
      aria-busy={items === undefined && !error ? 'true' : undefined}
    >
      <div className="flex flex-col gap-2">
        <p className="px-4 pt-3 text-xs text-pretty text-fg-muted">
          {t('knowledge.settings.skillsNote')}
        </p>
        {actionError ? (
          <p
            className="px-4 text-sm whitespace-pre-line text-failure"
            role="alert"
            data-testid="knowledge-settings-skill-error"
          >
            {actionError}
          </p>
        ) : null}
        {rows === undefined ? (
          <div className="px-4 pb-3">
            {error ? (
              <FailureLine
                title={t('knowledge.settings.skillsError')}
                error={error}
                testId="knowledge-settings-skills-error"
              />
            ) : (
              <div role="status" aria-label={t('knowledge.settings.skillsLoading')}>
                <Skeleton className="h-3 w-64 max-w-full" />
              </div>
            )}
          </div>
        ) : rows.length === 0 ? (
          <p
            className="px-4 pb-3 text-sm text-fg-secondary"
            data-testid="knowledge-settings-skills-empty"
          >
            {t('knowledge.settings.skillsEmpty')}
          </p>
        ) : (
          <ul>
            {rows.map((item) => (
              <li
                key={item.skill}
                className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-line-subtle px-4 py-2"
                data-testid="knowledge-settings-skill"
                data-skill={item.skill}
                data-mode={item.privacyMode ?? 'none'}
              >
                <span className="min-w-0 font-mono text-xs break-all text-fg">{item.skill}</span>
                {item.updatedAt === null ? null : (
                  <time dateTime={item.updatedAt} className="text-xs text-fg-muted">
                    {formatDateTime(item.updatedAt)}
                  </time>
                )}
                {readOnly ? (
                  <span
                    className="ml-auto text-sm text-fg-body"
                    data-testid="knowledge-settings-skill-mode-text"
                  >
                    {options.find((option) => option.value === (item.privacyMode ?? 'none'))?.label}
                  </span>
                ) : (
                  <Select<SkillChoice>
                    value={item.privacyMode ?? 'none'}
                    onValueChange={(value) => onChange(item.skill, value === 'none' ? null : value)}
                    options={options}
                    aria-label={t('knowledge.settings.skillLabel', { skill: item.skill })}
                    disabled={disabled || (busySkill !== null && busySkill !== undefined)}
                    className="ml-auto"
                    data-testid="knowledge-settings-skill-mode"
                  />
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Panel>
  );
}
