import type {
  KnowledgeDocumentRef,
  KnowledgeRunListResponse,
  KnowledgeSource,
  KnowledgeSourceListResponse,
  KnowledgeSyncPlan,
  KnowledgeSyncRun,
} from '@studio/contracts';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { FileText } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Notice } from '../../agents/parts';
import { isKnowledgeDisabled, knowledgeApi, profileRefusalReason } from '../../api/knowledge';
import {
  applyKnowledgeProfile,
  dropKnowledgeDocumentContent,
  knowledgeKeys,
  rereadKnowledge,
  useKnowledgeDocumentContent,
  useKnowledgeDocuments,
  useKnowledgeHealth,
  useKnowledgeRuns,
  useKnowledgeSources,
} from '../../api/knowledgeQueries';
import { queryClient } from '../../api/queries';
import { readFailureLine } from '../../api/readFailure';
import { isOnline } from '../../connection/machine';
import { SharedReadOnlyNote } from '../../deploy/RoleNotes';
import { useMayWriteShared } from '../../deploy/useDeploymentFacts';
import { useConnection } from '../../connection/monitor';
import { Panel, Skeleton, toast } from '../../ds';
import { t } from '../../i18n';
import { AddSourceDialog } from '../../knowledge/AddSourceDialog';
import { DocumentPreview, DocumentTable } from '../../knowledge/DocumentTable';
import { EditSourceDialog } from '../../knowledge/EditSourceDialog';
import { ProfileCard } from '../../knowledge/HindsightBadge';
import { ImportPreviewPanel, type ImportStart } from '../../knowledge/ImportPreviewPanel';
import { KnowledgeError, KnowledgeScreen } from '../../knowledge/KnowledgeScreen';
import { MarkdownImportPanel } from '../../knowledge/MarkdownImportPanel';
import { KnowledgeOverview } from '../../knowledge/Overview';
import { QuietEmpty } from '../../knowledge/parts';
import { DocumentSourcePicker, KnowledgeInstallPanel, RunErrors } from '../../knowledge/Sections';
import { SyncHistory, SyncProgressPanel } from '../../knowledge/SyncProgressPanel';
import { useKnowledgeGatewayStatus } from '../../api/knowledgeGateway';
import { knowledgeTabOf, knowledgeTabSearch, type KnowledgeTab } from '../../knowledge/tabs';
import type { KnowledgeScreenState } from '../../knowledge/types';
import {
  GatewayOverviewSection,
  KnowledgeExplorerSection,
  KnowledgeGatewaySettingsSection,
} from './GatewaySections';

const isActive = (run: KnowledgeSyncRun) => run.status === 'running' || run.status === 'cancelling';

/** A write's answer goes into the list at once; the event that follows reads it again. */
function applySource(source: KnowledgeSource): void {
  queryClient.setQueryData<KnowledgeSourceListResponse>(knowledgeKeys.sources, (current) =>
    current === undefined
      ? current
      : {
          ...current,
          items: current.items.some((item) => item.id === source.id)
            ? current.items.map((item) => (item.id === source.id ? source : item))
            : [...current.items, source],
        },
  );
  rereadKnowledge(knowledgeKeys.sources);
}

function applyRun(run: KnowledgeSyncRun): void {
  queryClient.setQueryData<KnowledgeRunListResponse>(knowledgeKeys.runs, (current) =>
    current === undefined
      ? current
      : {
          items: current.items.some((item) => item.id === run.id)
            ? current.items.map((item) => (item.id === run.id ? run : item))
            : [run, ...current.items],
        },
  );
  rereadKnowledge(knowledgeKeys.runs);
  rereadKnowledge(knowledgeKeys.sources);
}

/** A refusal about the profile is told in the server's own words; the rest the shared way. */
const failureText = (title: string, cause: unknown) =>
  profileRefusalReason(cause) ?? `${title}\n${readFailureLine(cause)}`;

/**
 * FAZ 7.3: /knowledge. Owns the reads and the writes; `knowledge/*` draws them. FAZ 7.4 first
 * step: the sections are tabs, named in the address (`?tab=`, see `knowledge/tabs.ts`).
 *
 * With the module off (`health.enabled: false`) nothing else is asked for and the screen says
 * so. Nothing is imported without a preview and "Aktar"; a document's text is read only when
 * its preview is opened and is dropped when it closes or its section is left (#249).
 */
export default function KnowledgePage() {
  // The section is in the address, read and written the way /runs keeps its filter: each change
  // is its own history entry, so back and forward step through the sections.
  const tab = useRouterState({
    select: (state) => knowledgeTabOf((state.location.search as { tab?: unknown }).tab),
  });
  const navigate = useNavigate();
  const changeTab = useCallback(
    (next: KnowledgeTab) =>
      void navigate({ to: '/knowledge', search: knowledgeTabSearch(next) as never }),
    [navigate],
  );
  const online = useConnection(isOnline);
  // K-429: a Test mühendisi reads the page and searches; sources, documents, syncs, the profile
  // and the settings are changed by an administrator, so their controls are not drawn.
  const mayWrite = useMayWriteShared();
  const health = useKnowledgeHealth();
  const enabled = health.data?.enabled === true;
  const sources = useKnowledgeSources(enabled);
  const runs = useKnowledgeRuns(enabled);
  // The status every knowledge screen shares (one query): are banks attached by configuration?
  // The overview and the explorer read it themselves; here it is asked for only in the sources
  // section (its empty state needs it) and otherwise taken from what they read.
  const gatewayStatus = useKnowledgeGatewayStatus(enabled && tab === 'sources');
  const attachedBanks =
    gatewayStatus.data?.banks.some((bank) => bank.origin === 'attached') === true;

  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [busySource, setBusySource] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState<string | null>(null);
  const [plan, setPlan] = useState<KnowledgeSyncPlan | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<{ title: string; text: string } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [trackedRun, setTrackedRun] = useState<string | null>(null);
  const [runBusy, setRunBusy] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [declaring, setDeclaring] = useState(false);
  const [declareError, setDeclareError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [openDocument, setOpenDocument] = useState<KnowledgeDocumentRef | null>(null);
  const [busyDocument, setBusyDocument] = useState<string | null>(null);
  const [documentError, setDocumentError] = useState<string | null>(null);

  const list = sources.data;
  // The documents section lists one source: the one picked (or opened from its card), else the
  // first. Outside that section no source is picked by default and no list is read.
  const selectedSource =
    list?.items.find((item) => item.id === selected) ??
    (tab === 'documents' ? (list?.items[0] ?? null) : null);
  const editingSource = list?.items.find((item) => item.id === editing) ?? null;
  const documents = useKnowledgeDocuments(enabled && selectedSource ? selectedSource.id : null);
  // Only the documents section shows a document's text, so only there is it read.
  const content = useKnowledgeDocumentContent(tab === 'documents' ? openDocument : null);

  const closeDocument = useCallback(() => {
    setOpenDocument(null);
    dropKnowledgeDocumentContent();
  }, []);
  // Leaving the page closes the preview: no document text outlives the screen that asked for it.
  useEffect(() => () => dropKnowledgeDocumentContent(), []);
  // So does leaving its section (a tab, the back button, the sidebar link to the bare page).
  useEffect(() => {
    if (tab !== 'documents') closeDocument();
  }, [tab, closeDocument]);

  const sourceName = useCallback(
    (sourceId: string) => list?.items.find((item) => item.id === sourceId)?.name ?? null,
    [list],
  );

  const runItems = useMemo(() => runs.data?.items ?? [], [runs.data]);
  const shownRun =
    runItems.find((run) => run.id === trackedRun) ??
    runItems.find(isActive) ??
    runItems.find((run) => run.resumable) ??
    null;

  const state: KnowledgeScreenState = useMemo(() => {
    if (health.data?.enabled === false || isKnowledgeDisabled(sources.error))
      return { kind: 'disabled' };
    if (health.data === undefined)
      return health.isError ? { kind: 'error', error: health.error } : { kind: 'loading' };
    if (list === undefined)
      return sources.isError ? { kind: 'error', error: sources.error } : { kind: 'loading' };
    return { kind: 'ready', list, health: health.data };
  }, [health.data, health.isError, health.error, sources.isError, sources.error, list]);

  async function preview(sourceId: string) {
    if (previewing !== null) return;
    setPreviewing(sourceId);
    setActionError(null);
    setStartError(null);
    setPlan(null);
    try {
      setPlan(await knowledgeApi.sources.preview(sourceId));
    } catch (cause) {
      setActionError(failureText(t('knowledge.preview.loadError'), cause));
    } finally {
      setPreviewing(null);
    }
  }

  async function start({ allowMassDelete }: ImportStart) {
    if (plan === null || starting) return;
    setStarting(true);
    setStartError(null);
    try {
      const run = await knowledgeApi.sources.sync(plan.sourceId, {
        maxDocs: plan.maxDocs,
        ...(allowMassDelete ? { allowMassDelete } : {}),
      });
      setTrackedRun(run.id);
      setRunError(null);
      applyRun(run);
      setPlan(null);
    } catch (cause) {
      const refusal = profileRefusalReason(cause);
      setStartError(
        refusal !== null
          ? { title: t('knowledge.preview.refusedTitle'), text: refusal }
          : { title: t('knowledge.preview.startFailed'), text: readFailureLine(cause) },
      );
      // A refusal means what the preview was made from has changed: read both again.
      rereadKnowledge(knowledgeKeys.health);
      rereadKnowledge(knowledgeKeys.runs);
    } finally {
      setStarting(false);
    }
  }

  async function changeEnabled(sourceId: string, enabled: boolean) {
    if (busySource !== null) return;
    setBusySource(sourceId);
    setActionError(null);
    try {
      applySource(await knowledgeApi.sources.update(sourceId, { enabled }));
      // A preview made while the source was on (or off) no longer says what "Aktar" would do.
      if (plan?.sourceId === sourceId) setPlan(null);
    } catch (cause) {
      setActionError(failureText(t('knowledge.sources.enabledFailed'), cause));
    } finally {
      setBusySource(null);
    }
  }

  async function removeSource(sourceId: string) {
    if (busySource !== null) return;
    setBusySource(sourceId);
    setActionError(null);
    try {
      const { run } = await knowledgeApi.sources.remove(sourceId);
      if (plan?.sourceId === sourceId) setPlan(null);
      if (selected === sourceId) {
        closeDocument();
        setSelected(null);
      }
      setTrackedRun(run.id);
      applyRun(run);
      toast({ title: t('knowledge.sources.removed'), tone: 'success' });
    } catch (cause) {
      setActionError(failureText(t('knowledge.sources.removeFailed'), cause));
    } finally {
      setBusySource(null);
    }
  }

  async function runAction(kind: 'cancel' | 'resume', runId: string) {
    if (runBusy) return;
    setRunBusy(true);
    setRunError(null);
    try {
      const run =
        kind === 'cancel'
          ? await knowledgeApi.runs.cancel(runId)
          : await knowledgeApi.runs.resume(runId);
      setTrackedRun(run.id);
      applyRun(run);
    } catch (cause) {
      setRunError(failureText(t(`knowledge.sync.${kind}Failed`), cause));
      rereadKnowledge(knowledgeKeys.runs);
      if (profileRefusalReason(cause) !== null) rereadKnowledge(knowledgeKeys.health);
    } finally {
      setRunBusy(false);
    }
  }

  async function declare(declared: 'local' | 'subscription') {
    if (declaring) return;
    setDeclaring(true);
    setDeclareError(null);
    try {
      applyKnowledgeProfile(await knowledgeApi.setProfile(declared));
      // What may be imported depends on the profile: a preview made before is stale.
      setPlan(null);
      setStartError(null);
    } catch (cause) {
      setDeclareError(failureText(t('knowledge.hindsight.declareFailed'), cause));
    } finally {
      setDeclaring(false);
    }
  }

  async function documentAction(kind: 'remove' | 'include', documentId: string) {
    if (selectedSource === null || busyDocument !== null) return;
    const ref = { sourceId: selectedSource.id, documentId };
    setBusyDocument(documentId);
    setDocumentError(null);
    try {
      await (kind === 'remove'
        ? knowledgeApi.documents.remove(ref)
        : knowledgeApi.documents.include(ref));
      if (kind === 'remove' && openDocument?.documentId === documentId) closeDocument();
      // The server announces neither: the list and the source's count are read again here.
      rereadKnowledge(knowledgeKeys.documentsOf(ref.sourceId));
      rereadKnowledge(knowledgeKeys.sources);
    } catch (cause) {
      setDocumentError(
        failureText(
          t(
            kind === 'remove'
              ? 'knowledge.documents.deleteFailed'
              : 'knowledge.documents.includeFailed',
          ),
          cause,
        ),
      );
    } finally {
      setBusyDocument(null);
    }
  }

  function pickDocuments(sourceId: string) {
    if (sourceId !== selectedSource?.id) closeDocument();
    setDocumentError(null);
    setSelected(sourceId);
  }

  /** "Belgeler" on a source card: that source's documents, in their section. */
  function showDocuments(sourceId: string) {
    pickDocuments(sourceId);
    changeTab('documents');
  }

  const documentItems = useMemo(
    () => documents.data?.pages.flatMap((page) => page.items) ?? [],
    [documents.data],
  );
  const planSource = plan ? (list?.items.find((item) => item.id === plan.sourceId) ?? null) : null;

  const documentsSection =
    list === undefined ? null : selectedSource === null ? (
      <Panel flush title={t('knowledge.documents.title')} data-testid="knowledge-documents-none">
        <QuietEmpty icon={<FileText />}>{t('knowledge.documents.noSources')}</QuietEmpty>
      </Panel>
    ) : (
      <>
        <DocumentSourcePicker
          sources={list.items}
          value={selectedSource.id}
          onChange={pickDocuments}
        />
        {documents.isError && documents.data === undefined ? (
          <KnowledgeError error={documents.error} onRetry={() => void documents.refetch()} />
        ) : documents.data === undefined ? (
          <Panel
            title={t('knowledge.documents.title')}
            kicker={selectedSource.name}
            aria-busy="true"
            data-testid="knowledge-documents-loading"
          >
            <div role="status" aria-label={t('knowledge.documents.loading')}>
              <Skeleton className="h-3 w-80 max-w-full" />
            </div>
          </Panel>
        ) : (
          <>
            <DocumentTable
              documents={documentItems}
              sourceName={selectedSource.name}
              onPreview={(documentId) =>
                setOpenDocument({ sourceId: selectedSource.id, documentId })
              }
              {...(mayWrite
                ? {
                    onDelete: (documentId: string) => void documentAction('remove', documentId),
                    onInclude: (documentId: string) => void documentAction('include', documentId),
                  }
                : {})}
              busyId={busyDocument}
              onLoadMore={documents.hasNextPage ? () => void documents.fetchNextPage() : undefined}
              loadingMore={documents.isFetchingNextPage}
              actionError={documentError}
            />
            {openDocument !== null ? (
              <DocumentPreview
                documentId={openDocument.documentId}
                content={content.data ?? null}
                error={content.isError ? content.error : null}
                onClose={closeDocument}
              />
            ) : null}
          </>
        )}
      </>
    );

  const runsFailed = runs.isError && runs.data === undefined;
  const historySection = runsFailed ? (
    <KnowledgeError error={runs.error} onRetry={() => void runs.refetch()} />
  ) : runs.data === undefined ? (
    <Panel
      title={t('knowledge.sync.history.title')}
      aria-busy="true"
      data-testid="knowledge-history-loading"
    >
      <Skeleton className="h-3 w-80 max-w-full" />
    </Panel>
  ) : (
    <>
      <SyncHistory runs={runItems} sourceName={sourceName} />
      <RunErrors runs={runItems} sourceName={sourceName} />
    </>
  );

  return (
    <>
      <KnowledgeScreen
        state={state}
        tab={tab}
        onTabChange={changeTab}
        onRetry={() => void (health.data === undefined ? health.refetch() : sources.refetch())}
        note={mayWrite ? undefined : <SharedReadOnlyNote />}
        onShowDocuments={showDocuments}
        {...(mayWrite
          ? {
              onAddSource: () => setAdding(true),
              onPreview: (sourceId: string) => void preview(sourceId),
              onEdit: (sourceId: string) => {
                setActionError(null);
                setEditing(sourceId);
              },
              onEnabledChange: (sourceId: string, enabled: boolean) =>
                void changeEnabled(sourceId, enabled),
              onRemove: (sourceId: string) => void removeSource(sourceId),
            }
          : {})}
        busyId={busySource}
        previewingId={previewing}
        disabled={!online}
        attachedBanks={attachedBanks}
        healthCard={
          // K-467: on a wide page the two status cards stand side by side (the gateway's has
          // more to say, so it is the wider one) and the banks take the row under them.
          <div className="grid grid-cols-1 gap-4 @5xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
            <ProfileCard
              health={health.data ?? null}
              onRecheck={() => void health.refetch()}
              rechecking={health.isFetching}
            />
            <GatewayOverviewSection />
          </div>
        }
        overview={
          list === undefined ? null : (
            <KnowledgeOverview
              sources={list.items}
              activeRun={runs.data === undefined ? undefined : (runItems.find(isActive) ?? null)}
              runsFailed={runsFailed}
              sourceName={sourceName}
              onOpenSources={() => changeTab('sources')}
            />
          )
        }
        documents={documentsSection}
        history={historySection}
        explorer={
          list === undefined ? null : (
            <KnowledgeExplorerSection
              sources={list.items}
              onOpenSettings={() => changeTab('settings')}
            />
          )
        }
        settings={
          <>
            <ProfileCard
              health={health.data ?? null}
              {...(mayWrite
                ? { onDeclare: (declared: 'local' | 'subscription') => void declare(declared) }
                : {})}
              declaring={declaring}
              declareError={declareError}
              onRecheck={() => void health.refetch()}
              rechecking={health.isFetching}
            />
            {list === undefined ? null : (
              <KnowledgeGatewaySettingsSection sources={list.items} readOnly={!mayWrite} />
            )}
            {list === undefined ? null : <KnowledgeInstallPanel list={list} />}
          </>
        }
      >
        {actionError ? (
          <Notice tone="failure" testId="knowledge-action-error">
            <span className="whitespace-pre-line">{actionError}</span>
          </Notice>
        ) : null}
        {previewing !== null ? (
          <Panel
            title={t('knowledge.preview.title')}
            aria-busy="true"
            data-testid="knowledge-preview-loading"
          >
            <div
              className="flex flex-col gap-3"
              role="status"
              aria-label={t('knowledge.preview.loading')}
            >
              <Skeleton className="h-3 w-80 max-w-full" />
              <Skeleton className="h-3 w-64 max-w-full" />
            </div>
          </Panel>
        ) : null}
        {plan !== null ? (
          <>
            <ImportPreviewPanel
              key={plan.createdAt}
              plan={plan}
              sourceName={planSource?.name ?? t('knowledge.sync.sourceRemoved')}
              onConfirm={(start_) => void start(start_)}
              onCancel={() => {
                setPlan(null);
                setStartError(null);
              }}
              busy={starting}
              disabled={!online}
              startError={startError}
            />
            {plan.kind === 'markdown' || plan.kind === 'git' ? (
              <MarkdownImportPanel plan={plan} />
            ) : null}
          </>
        ) : null}
        {runsFailed ? (
          <KnowledgeError error={runs.error} onRetry={() => void runs.refetch()} />
        ) : (
          <SyncProgressPanel
            run={shownRun}
            sourceName={sourceName}
            {...(mayWrite
              ? {
                  onCancel: (runId: string) => void runAction('cancel', runId),
                  onResume: (runId: string) => void runAction('resume', runId),
                }
              : {})}
            busy={runBusy}
            actionError={runError}
          />
        )}
      </KnowledgeScreen>
      {mayWrite && adding && list !== undefined ? (
        <AddSourceDialog
          list={list}
          codeExternal={health.data?.codePolicy?.external === true}
          onClose={() => setAdding(false)}
          onCreated={(source) => {
            applySource(source);
            // A new source is acted on (preview, "Aktar") in the sources section.
            changeTab('sources');
            toast({ title: t('knowledge.add.saved'), tone: 'success' });
          }}
        />
      ) : null}
      {mayWrite && editingSource !== null && list !== undefined ? (
        <EditSourceDialog
          key={editingSource.id}
          source={editingSource}
          bankPrefix={list.bankPrefix}
          codeExternal={health.data?.codePolicy?.external === true}
          onClose={() => setEditing(null)}
          onSaved={(source) => {
            applySource(source);
            // The preview on screen was made with the old settings.
            if (plan?.sourceId === source.id) setPlan(null);
            toast({ title: t('knowledge.edit.saved'), tone: 'success' });
          }}
        />
      ) : null}
    </>
  );
}
