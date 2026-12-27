import { Popover } from '@base-ui/react/popover';
import type {
  ConversationKnowledge,
  KnowledgeLogicalArea,
  KnowledgePrivacyMode,
  UpdateConversationKnowledgeRequest,
} from '@studio/contracts';
import { FileCode2, Library, SlidersHorizontal } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { isKnowledgeDisabled } from '../api/knowledge';
import { saveConversationKnowledge, useConversationKnowledge } from '../api/knowledgeContext';
import { useKnowledgeBanks, useKnowledgeGatewayStatus } from '../api/knowledgeGateway';
import { useKnowledgeSources } from '../api/knowledgeQueries';
import { readFailureText, type ReadFailureText } from '../api/readFailure';
import { Button, IconButton, toast } from '../ds';
import { popupClass } from '../ds/popup';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { formatNumber } from '../lib/format';
import {
  AREAS,
  areaLabel,
  PRIVACY_MODES,
  privacyModeBody,
  privacyModeLabel,
} from '../workspace/panels/knowledge/labels';
import { openKnowledgePanel } from '../workspace/panels/knowledge/open';
import { PrivacyLine } from '../workspace/panels/knowledge/parts';
import { useWorkspace, type WorkspaceStoreApi } from '../workspace/store';

const triggerClass = cx(
  'inline-flex h-7 max-w-56 min-w-0 items-center gap-1.5 rounded-sm border border-line bg-panel pr-2 pl-2 text-xs text-fg',
  'transition-colors motion-fast hover:border-line-strong hover:bg-hover',
  'aria-disabled:cursor-not-allowed aria-disabled:border-line-subtle aria-disabled:bg-canvas aria-disabled:text-fg-muted',
  'pointer-coarse:h-10',
);

/**
 * B71-06: the composer is at most ~42rem wide; with the words the toolbar would take a second row
 * next to the key hints, and the row would jump when typing starts. The control is its icon (on:
 * coloured, the code-derived mark beside it); the name and state stay for screen readers and in
 * the `title`.
 */
const labelClass = 'sr-only';

const chipClass = (on: boolean) =>
  cx(
    'inline-flex min-h-6 items-center rounded-xs border px-1.5 py-0.5 text-xs transition-colors motion-fast',
    'disabled:cursor-not-allowed disabled:text-fg-muted',
    on
      ? 'border-line-strong bg-raised text-fg'
      : 'border-line bg-canvas text-fg-secondary hover:bg-hover hover:text-fg',
  );

/** A set chosen from known options; none chosen means "all permitted" (the list only narrows). */
function ChoiceChips<T extends string>({
  label,
  options,
  selected,
  name,
  disabled,
  onChange,
  testId,
}: {
  label: string;
  options: readonly T[];
  selected: readonly T[];
  name(value: T): string;
  disabled: boolean;
  onChange(next: T[]): void;
  testId: string;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-1.5" data-testid={testId}>
      {options.map((value) => {
        const on = selected.includes(value);
        return (
          <button
            key={value}
            type="button"
            aria-pressed={on}
            disabled={disabled}
            data-value={value}
            onClick={() =>
              onChange(on ? selected.filter((item) => item !== value) : [...selected, value])
            }
            className={chipClass(on)}
          >
            <span aria-hidden="true" className="mr-1 w-2 text-center">
              {on ? '✓' : '+'}
            </span>
            {name(value)}
          </button>
        );
      })}
    </div>
  );
}

export interface KnowledgeControlProps {
  /** The open conversation; null before the first message (nothing can be stored yet). */
  conversationId: string | null;
  /** Where "used sources" opens its panel; Skill Mode's workspace by default. */
  store?: WorkspaceStoreApi;
}

/**
 * Skill Mode "Şirket bilgisi" (FAZ 7.4 §5), next to the agent and model pickers: on/off for this
 * conversation, and behind the settings button the privacy mode, areas and sources, the mode in
 * force (with the code-derived mark), the banks (as agents see them in this conversation's mode,
 * `GET /gateway/banks?conversationId=`) and the sources used. Every change is the server's to
 * accept: it is sent as it is, the answer is what is shown, a refusal is said in its words.
 *
 * The gateway status (`GET /gateway/status`, the one knowledge read the server answers with the
 * module off) comes first: with `enabled: false` there is nothing to choose, the control is not
 * drawn and nothing else is asked. Until the status is known nothing is drawn either (no control
 * that would vanish again). A status that could not be read does not hide the control: the
 * conversation's own read then tells (its 409 `knowledge_disabled` still hides it).
 */
export function KnowledgeControl(props: KnowledgeControlProps) {
  const status = useKnowledgeGatewayStatus(true);
  if (status.data === undefined && !status.isError) return null;
  if (status.data?.enabled === false) return null;
  return <ConversationKnowledgeControl {...props} />;
}

function ConversationKnowledgeControl({
  conversationId,
  store = useWorkspace,
}: KnowledgeControlProps) {
  const query = useConversationKnowledge(conversationId);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<ReadFailureText | null>(null);
  const reasonId = useId();
  useEffect(() => setFailure(null), [conversationId]);

  // Defensive: the status said on, the module went off since (or the status could not be read).
  if (isKnowledgeDisabled(query.error)) return null;

  if (conversationId === null) {
    return (
      <span className="inline-flex shrink-0 items-center" data-testid="knowledge-control">
        <button
          type="button"
          aria-disabled="true"
          aria-describedby={reasonId}
          data-testid="knowledge-toggle"
          data-state="pending"
          title={t('knowledgeContext.control.label')}
          className={triggerClass}
        >
          <Library className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
          <span className={labelClass}>{t('knowledgeContext.control.label')}</span>
        </button>
        <span id={reasonId} className="sr-only">
          {t('knowledgeContext.control.noConversation')}
        </span>
      </span>
    );
  }

  const knowledge = query.data;
  if (knowledge === undefined) {
    const failed = query.isError;
    return (
      <span className="inline-flex shrink-0 items-center gap-1" data-testid="knowledge-control">
        <button
          type="button"
          aria-disabled={failed ? undefined : 'true'}
          aria-describedby={reasonId}
          data-testid="knowledge-toggle"
          data-state={failed ? 'error' : 'loading'}
          onClick={failed ? () => void query.refetch() : undefined}
          className={triggerClass}
        >
          <Library className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
          <span className={labelClass}>{t('knowledgeContext.control.label')}</span>
        </button>
        <span id={reasonId} className="sr-only" data-testid="knowledge-control-reason">
          {failed
            ? `${t('knowledgeContext.control.loadError')} ${readFailureText(query.error).summary}`
            : t('knowledgeContext.control.loading')}
        </span>
      </span>
    );
  }

  const save = async (body: UpdateConversationKnowledgeRequest) => {
    if (saving) return;
    setSaving(true);
    setFailure(null);
    try {
      await saveConversationKnowledge(conversationId, body);
    } catch (error) {
      setFailure(readFailureText(error));
    } finally {
      setSaving(false);
    }
  };

  const enabled = knowledge.settings.enabled;
  return (
    <span className="inline-flex shrink-0 items-center gap-1" data-testid="knowledge-control">
      <button
        type="button"
        aria-pressed={enabled}
        aria-busy={saving || undefined}
        aria-disabled={saving ? 'true' : undefined}
        data-testid="knowledge-toggle"
        data-state={enabled ? 'on' : 'off'}
        onClick={() => void save({ enabled: !enabled })}
        className={triggerClass}
        title={`${t('knowledgeContext.control.label')} · ${t(enabled ? 'knowledgeContext.state.on' : 'knowledgeContext.state.off')} — ${t(enabled ? 'knowledgeContext.control.turnOff' : 'knowledgeContext.control.turnOn')}`}
      >
        <Library
          className={cx('size-3.5 shrink-0', enabled ? 'text-ai' : 'text-fg-muted')}
          aria-hidden="true"
        />
        <span className={labelClass}>{t('knowledgeContext.control.label')}</span>
        <span className={cx('shrink-0 text-fg-muted', labelClass)}>
          · {t(enabled ? 'knowledgeContext.state.on' : 'knowledgeContext.state.off')}
        </span>
        {enabled && knowledge.privacy.codeDerivedActive ? (
          <FileCode2
            className="size-3.5 shrink-0 text-warning"
            aria-label={t('knowledgeContext.privacy.codeDerived')}
            data-testid="knowledge-code-derived-icon"
          />
        ) : null}
      </button>
      <Popover.Root>
        <Popover.Trigger
          render={
            <IconButton
              size="sm"
              label={t('knowledgeContext.control.settings')}
              tooltip={false}
              data-testid="knowledge-settings"
              className="pointer-coarse:size-10"
            >
              <SlidersHorizontal aria-hidden="true" />
            </IconButton>
          }
        />
        <Popover.Portal>
          <Popover.Positioner className="z-popup" sideOffset={4} align="start">
            <Popover.Popup
              className={cx(popupClass, 'w-[min(24rem,calc(100vw-2rem))] p-3')}
              data-testid="knowledge-settings-popup"
            >
              <KnowledgeSettingsForm
                knowledge={knowledge}
                saving={saving}
                failure={failure}
                onSave={(body) => void save(body)}
                onOpenPanel={() => {
                  const id = openKnowledgePanel(store, { conversationId });
                  if (id === null) toast({ tone: 'warning', title: t('chat.parts.panelLimit') });
                }}
              />
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
      {failure === null ? null : (
        <span role="alert" data-testid="knowledge-control-error" className="sr-only">
          {failure.summary}
        </span>
      )}
    </span>
  );
}

function KnowledgeSettingsForm({
  knowledge,
  saving,
  failure,
  onSave,
  onOpenPanel,
}: {
  knowledge: ConversationKnowledge;
  saving: boolean;
  failure: ReadFailureText | null;
  onSave(body: UpdateConversationKnowledgeRequest): void;
  onOpenPanel(): void;
}) {
  const { settings, overrides } = knowledge;
  const sources = useKnowledgeSources(true);
  // A mode just chosen, while it is being saved: the banks are previewed in it at once (K-242).
  const [previewMode, setPreviewMode] = useState<KnowledgePrivacyMode | null>(null);
  useEffect(() => {
    if (!saving) setPreviewMode(null);
  }, [saving]);
  const preview = previewMode !== null && previewMode !== knowledge.privacy.mode;
  // The banks in THIS conversation's mode in force (its own choice, a skill's, or the default),
  // named in the read: once the save is answered the preview's list is the one in force, so the
  // list does not go back to the old mode in between.
  const banks = useKnowledgeBanks(
    true,
    knowledge.conversationId,
    preview ? previewMode : knowledge.privacy.mode,
  );
  const modeName = useId();
  const used = knowledge.usedSources.length;

  return (
    <div className="flex flex-col gap-3 text-sm" data-testid="knowledge-settings-form">
      <div className="flex flex-col gap-1">
        <Popover.Title className="text-sm font-semibold text-fg">
          {t('knowledgeContext.control.title')}
        </Popover.Title>
        <Popover.Description className="text-xs text-fg-secondary">
          {t(
            knowledge.inherited
              ? 'knowledgeContext.control.inherited'
              : 'knowledgeContext.control.own',
          )}
        </Popover.Description>
        <PrivacyLine privacy={knowledge.privacy} />
      </div>

      <label className="flex items-center gap-2 text-sm text-fg">
        <input
          type="checkbox"
          checked={settings.enabled}
          disabled={saving}
          data-testid="knowledge-enabled-checkbox"
          onChange={(event) => onSave({ enabled: event.target.checked })}
        />
        {t('knowledgeContext.control.enabled')}
      </label>

      <fieldset className="flex flex-col gap-1.5" disabled={saving}>
        <legend className="mb-1 text-xs font-medium text-fg-secondary">
          {t('knowledgeContext.control.privacy')}
        </legend>
        {PRIVACY_MODES.map((mode: KnowledgePrivacyMode) => (
          <label key={mode} className="flex items-start gap-2">
            <input
              type="radio"
              name={modeName}
              value={mode}
              checked={settings.privacyMode === mode}
              data-testid={`knowledge-mode-${mode}`}
              onChange={() => {
                setPreviewMode(mode);
                onSave({ privacyMode: mode });
              }}
              className="mt-0.5"
            />
            <span className="flex min-w-0 flex-col">
              <span className="text-fg">
                {privacyModeLabel(mode)}
                {overrides.privacyMode === mode ? (
                  <span className="text-xs text-fg-muted">
                    {' '}
                    · {t('knowledgeContext.control.chosenHere')}
                  </span>
                ) : null}
              </span>
              <span className="text-xs text-fg-muted">{privacyModeBody(mode)}</span>
            </span>
          </label>
        ))}
      </fieldset>

      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-fg-secondary">
          {t('knowledgeContext.control.areas')}
        </span>
        <ChoiceChips<KnowledgeLogicalArea>
          label={t('knowledgeContext.control.areas')}
          options={AREAS}
          selected={settings.areas}
          name={areaLabel}
          disabled={saving}
          onChange={(areas) => onSave({ areas })}
          testId="knowledge-areas"
        />
        <span className="text-xs text-fg-muted">{t('knowledgeContext.control.narrowHint')}</span>
      </div>

      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-fg-secondary">
          {t('knowledgeContext.control.sources')}
        </span>
        {sources.data === undefined ? (
          <span className="text-xs text-fg-muted" data-testid="knowledge-sources-state">
            {sources.isError
              ? readFailureText(sources.error).summary
              : t('knowledgeContext.control.sourcesLoading')}
          </span>
        ) : sources.data.items.length === 0 ? (
          <span className="text-xs text-fg-muted">{t('knowledgeContext.control.noSources')}</span>
        ) : (
          <ChoiceChips<string>
            label={t('knowledgeContext.control.sources')}
            options={[
              ...sources.data.items.map((source) => source.id),
              // A chosen source the list no longer has stays visible (and can be dropped).
              ...settings.sourceIds.filter(
                (id) => !sources.data.items.some((source) => source.id === id),
              ),
            ]}
            selected={settings.sourceIds}
            name={(id) => {
              const source = sources.data.items.find((item) => item.id === id);
              if (source === undefined) return t('knowledgeContext.control.unknownSource', { id });
              return source.enabled
                ? source.name
                : t('knowledgeContext.control.sourceOff', { name: source.name });
            }}
            disabled={saving}
            onChange={(sourceIds) => onSave({ sourceIds })}
            testId="knowledge-sources"
          />
        )}
      </div>

      <div className="flex flex-col gap-1.5" data-testid="knowledge-banks-block">
        <span className="text-xs font-medium text-fg-secondary">
          {t('knowledgeContext.control.banks')}
        </span>
        {banks.data === undefined ? (
          <span className="text-xs text-fg-muted" data-testid="knowledge-banks-state">
            {banks.isError
              ? readFailureText(banks.error).summary
              : t('knowledgeContext.control.banksLoading')}
          </span>
        ) : banks.data.items.length === 0 && settings.banks.length === 0 ? (
          <span className="text-xs text-fg-muted">{t('knowledgeContext.control.noBanks')}</span>
        ) : (
          <>
            <ChoiceChips<string>
              label={t('knowledgeContext.control.banks')}
              options={[
                ...banks.data.items.map((bank) => bank.bank),
                // A chosen bank no longer permitted stays visible (and can be dropped).
                ...settings.banks.filter(
                  (id) => !banks.data.items.some((bank) => bank.bank === id),
                ),
              ]}
              selected={settings.banks}
              name={(id) => {
                const bank = banks.data.items.find((item) => item.bank === id);
                if (bank === undefined) return t('knowledgeContext.control.unknownSource', { id });
                if (!bank.active) return t('knowledgeContext.control.bankInactive', { bank: id });
                if (bank.agentAccess === 'denied')
                  return t('knowledgeContext.control.bankDenied', { bank: id });
                if (bank.agentAccess === 'code_derived_only')
                  return t('knowledgeContext.control.bankCodeOnly', { bank: id });
                return id;
              }}
              disabled={saving}
              onChange={(next) => onSave({ banks: next })}
              testId="knowledge-banks"
            />
            <span
              className="text-xs text-fg-muted"
              data-testid="knowledge-banks-mode"
              data-mode={banks.data.privacyMode}
              data-preview={preview ? 'true' : 'false'}
              aria-busy={banks.isPlaceholderData || undefined}
            >
              {t(
                preview
                  ? 'knowledgeContext.control.banksPreview'
                  : 'knowledgeContext.control.banksMode',
                { mode: privacyModeLabel(banks.data.privacyMode) },
              )}
            </span>
          </>
        )}
      </div>

      {failure === null ? null : (
        <div
          role="alert"
          data-testid="knowledge-settings-error"
          className="flex flex-col gap-1 rounded-sm border border-line bg-failure-soft px-2.5 py-1.5"
        >
          <span className="font-medium text-fg">
            {t('knowledgeContext.control.saveFailed')} {failure.summary}
          </span>
          {failure.detail === null ? null : (
            <span className="text-xs break-words whitespace-pre-wrap text-fg-secondary">
              {failure.detail}
            </span>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line-subtle pt-2">
        <Button size="sm" onClick={onOpenPanel} data-testid="knowledge-open-panel">
          {t('knowledgeContext.control.used', { n: formatNumber(used) })}
        </Button>
        {knowledge.inherited ? null : (
          <Button
            size="sm"
            disabled={saving}
            onClick={() => onSave({ inherit: true })}
            data-testid="knowledge-inherit"
          >
            {t('knowledgeContext.control.inherit')}
          </Button>
        )}
      </div>
    </div>
  );
}
