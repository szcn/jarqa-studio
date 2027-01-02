import type {
  KnowledgeExploreRequest,
  KnowledgePrivacyMode,
  KnowledgeSettings,
  KnowledgeSource,
  UpdateKnowledgeSettingsRequest,
} from '@studio/contracts';
import { useCallback, useEffect, useState } from 'react';
import { isKnowledgeDisabled } from '../../api/knowledge';
import { saveSkillKnowledgeMode } from '../../api/knowledgeContext';
import {
  applyKnowledgeSettings,
  dropKnowledgeGatewayDocument,
  knowledgeGatewayApi,
  newKnowledgeQueryId,
  recallDeadlineMs,
  reflectDeadlineMs,
  useKnowledgeBankStates,
  useKnowledgeBanks,
  useKnowledgeExplore,
  useKnowledgeGatewayDocument,
  useKnowledgeGatewayStatus,
  useKnowledgeQueryStages,
  useKnowledgeReflect,
  useKnowledgeSettings,
  useKnowledgeSkillSettings,
  type KnowledgeGatewayDocumentRef,
} from '../../api/knowledgeGateway';
import { readFailureLine } from '../../api/readFailure';
import { isOnline } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { Panel, Skeleton, toast } from '../../ds';
import { t } from '../../i18n';
import { AttachedBanksPanel } from '../../knowledge/AttachedBanks';
import { KnowledgeExplorer } from '../../knowledge/Explorer';
import { GatewayStatusPanel } from '../../knowledge/GatewayStatus';
import { KnowledgeError } from '../../knowledge/KnowledgeScreen';
import {
  BankAccessPanel,
  PrivacySettingsForm,
  SkillPrivacyPanel,
} from '../../knowledge/PrivacySettings';

/**
 * FAZ 7.4: the gateway's sections of /knowledge, each mounted only while its tab is on screen
 * (so each reads only then). They own their reads and writes; `knowledge/*` draws them.
 */

/**
 * Overview: the gateway's status card and, where banks are attached by configuration, what they
 * really hold. The status is drawn as soon as it answers; the keyed check and the banks' counts
 * are their own read (the server asks Hindsight for them) and arrive after it.
 */
export function GatewayOverviewSection() {
  const status = useKnowledgeGatewayStatus(true);
  const reachable = status.data?.enabled === true && status.data.available;
  const states = useKnowledgeBankStates(reachable);
  // undefined: on its way; null: could not be read.
  const bankStates = states.data ?? (states.isError ? null : undefined);
  const attached = status.data?.banks.filter((bank) => bank.origin === 'attached').length ?? 0;
  return (
    <>
      <GatewayStatusPanel
        status={status.data}
        bankStates={bankStates}
        error={status.isError ? status.error : undefined}
        onRetry={() => {
          void status.refetch();
          if (reachable) void states.refetch();
        }}
        rechecking={status.isFetching || states.isFetching}
      />
      {reachable && attached > 0 ? (
        <AttachedBanksPanel count={attached} states={bankStates} className="col-span-full" />
      ) : null}
    </>
  );
}

/**
 * Bilgi gezgini. The search and the synthesis answers live in this section's state only while it
 * is mounted (`useKnowledgeAsk`); each can be cancelled, and a cancelled or replaced ask never
 * lands on screen. A real recall takes tens of seconds: the time passed is shown against the
 * server's limit. A document's text is read on "Belgeyi aç" and dropped on close and when the
 * section is left.
 */
export function KnowledgeExplorerSection({
  sources,
  onOpenSettings,
}: {
  sources: readonly KnowledgeSource[];
  onOpenSettings(): void;
}) {
  const online = useConnection(isOnline);
  const status = useKnowledgeGatewayStatus(true);
  const banks = useKnowledgeBanks(true);
  const explore = useKnowledgeExplore();
  const reflect = useKnowledgeReflect();
  const [request, setRequest] = useState<KnowledgeExploreRequest | null>(null);
  // K-241: each ask has its own id; the server publishes the query's real stages under it.
  const [queryId, setQueryId] = useState<string | null>(null);
  const stages = useKnowledgeQueryStages(queryId);
  const [openDocument, setOpenDocument] = useState<KnowledgeGatewayDocumentRef | null>(null);
  const document = useKnowledgeGatewayDocument(openDocument);
  const limits = status.data?.limits;

  const closeDocument = useCallback(() => {
    setOpenDocument(null);
    dropKnowledgeGatewayDocument();
  }, []);
  useEffect(() => () => dropKnowledgeGatewayDocument(), []);

  const searchError = explore.state.phase === 'error' ? explore.state.error : undefined;
  const reflectError = reflect.state.phase === 'error' ? reflect.state.error : undefined;
  const answer = explore.state.phase === 'success' ? explore.state.data : null;
  // K-423: what the banks that answered brought, while the search goes on or once it was stopped.
  const soFar = 'soFar' in explore.state ? explore.state.soFar : undefined;
  const knowledgeOff =
    status.data?.enabled === false ||
    status.data?.defaults.enabled === false ||
    isKnowledgeDisabled(status.error) ||
    isKnowledgeDisabled(searchError);

  function search(next: KnowledgeExploreRequest) {
    closeDocument();
    reflect.reset();
    setRequest(next);
    const id = newKnowledgeQueryId();
    setQueryId(id);
    explore.ask({ ...next, queryId: id }, { timeoutMs: recallDeadlineMs(limits) });
  }

  return (
    <KnowledgeExplorer
      status={status.data}
      statusFailed={status.isError && status.data === undefined && !knowledgeOff}
      knowledgeOff={knowledgeOff}
      sources={sources}
      banks={banks.data?.items ?? (banks.isError ? null : undefined)}
      onSearch={search}
      searching={explore.state.phase === 'pending'}
      searchStartedAt={explore.state.phase === 'pending' ? explore.state.startedAt : null}
      searchStages={stages}
      onCancelSearch={explore.cancel}
      searchCancelled={explore.state.phase === 'cancelled'}
      onRetrySearch={request === null ? undefined : () => search(request)}
      {...(limits ? { recallLimitMs: limits.recallTimeoutMs } : {})}
      result={(answer ?? soFar)?.recall ?? null}
      searchError={searchError}
      onReflect={(bank) => {
        if (request === null) return;
        reflect.ask(
          { query: request.question, bank, authorize: true },
          { timeoutMs: reflectDeadlineMs(limits) },
        );
      }}
      reflecting={reflect.state.phase === 'pending'}
      reflectStartedAt={reflect.state.phase === 'pending' ? reflect.state.startedAt : null}
      onCancelReflect={reflect.cancel}
      reflectCancelled={reflect.state.phase === 'cancelled'}
      {...(limits ? { reflectLimitMs: limits.reflectTimeoutMs } : {})}
      reflection={
        reflect.state.phase === 'success'
          ? reflect.state.data
          : reflect.state.phase === 'idle'
            ? (answer?.synthesis ?? null)
            : null
      }
      reflectError={reflectError}
      onOpenDocument={setOpenDocument}
      openDocument={openDocument}
      document={document.data ?? null}
      documentError={document.isError ? document.error : undefined}
      onCloseDocument={closeDocument}
      onOpenSettings={onOpenSettings}
      disabled={!online}
    />
  );
}

/**
 * Ayarlar (the gateway's part): the global default with the privacy mode, the banks' access in
 * the chosen mode, and the per-skill mode. A refusal is told in the server's words.
 */
export function KnowledgeGatewaySettingsSection({
  sources,
  readOnly = false,
}: {
  sources: readonly KnowledgeSource[];
  /** K-429: the settings are read; nothing that would save them is drawn. */
  readOnly?: boolean;
}) {
  const online = useConnection(isOnline);
  const settings = useKnowledgeSettings(true);
  // Every active skill, those that chose no mode with `null` (K-243).
  const skills = useKnowledgeSkillSettings(true);
  const [draft, setDraft] = useState<KnowledgeSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [busySkill, setBusySkill] = useState<string | null>(null);
  const [skillError, setSkillError] = useState<string | null>(null);

  const shown = draft ?? settings.data ?? null;
  const mode: KnowledgePrivacyMode | null = shown?.privacyMode ?? null;
  const savedMode = settings.data?.privacyMode ?? null;
  // The banks as agents see them in the mode the form shows: the saved default's, or a preview of
  // a mode chosen but not saved (K-242, `?privacyMode=`; the server stores nothing).
  const banks = useKnowledgeBanks(
    settings.data !== undefined,
    null,
    mode !== null && mode !== savedMode ? mode : null,
  );

  async function save(changes: UpdateKnowledgeSettingsRequest) {
    if (saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      applyKnowledgeSettings(await knowledgeGatewayApi.settings.update(changes));
      setDraft(null);
      toast({ title: t('knowledge.settings.saved'), tone: 'success' });
    } catch (cause) {
      setSaveError(`${t('knowledge.settings.saveFailed')}\n${readFailureLine(cause)}`);
    } finally {
      setSaving(false);
    }
  }

  async function changeSkill(skill: string, privacyMode: KnowledgePrivacyMode | null) {
    if (busySkill !== null) return;
    setBusySkill(skill);
    setSkillError(null);
    try {
      await saveSkillKnowledgeMode(skill, privacyMode);
    } catch (cause) {
      setSkillError(`${t('knowledge.settings.skillFailed')}\n${readFailureLine(cause)}`);
    } finally {
      setBusySkill(null);
    }
  }

  return (
    <>
      {settings.data === undefined || shown === null ? (
        settings.isError ? (
          <KnowledgeError error={settings.error} onRetry={() => void settings.refetch()} />
        ) : (
          <Panel
            title={t('knowledge.settings.defaultsTitle')}
            aria-busy="true"
            data-testid="knowledge-settings-loading"
          >
            <div role="status" aria-label={t('knowledge.settings.loading')}>
              <Skeleton className="h-3 w-80 max-w-full" />
            </div>
          </Panel>
        )
      ) : (
        <PrivacySettingsForm
          // A new answer from the server (saved here or elsewhere) starts the form again.
          key={JSON.stringify(settings.data)}
          settings={settings.data}
          draft={shown}
          onDraftChange={(next) => {
            setSaveError(null);
            setDraft(next);
          }}
          onSave={(changes) => void save(changes)}
          onReset={() => {
            setSaveError(null);
            setDraft(null);
          }}
          saving={saving}
          saveError={saveError}
          sources={sources}
          bankIds={banks.data?.items.map((bank) => bank.bank)}
          disabled={!online}
          readOnly={readOnly}
        />
      )}
      {mode !== null && savedMode !== null ? (
        <BankAccessPanel
          mode={mode}
          savedMode={savedMode}
          list={banks.data}
          loading={banks.isPlaceholderData}
          error={banks.isError ? banks.error : undefined}
        />
      ) : null}
      <SkillPrivacyPanel
        items={skills.data?.items}
        error={skills.isError ? skills.error : undefined}
        onChange={(skill, privacyMode) => void changeSkill(skill, privacyMode)}
        busySkill={busySkill}
        actionError={skillError}
        disabled={!online}
        readOnly={readOnly}
      />
    </>
  );
}
