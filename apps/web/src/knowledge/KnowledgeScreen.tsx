import { Library, PowerOff } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Notice } from '../agents/parts';
import { readFailureText } from '../api/readFailure';
import {
  Button,
  EmptyState,
  ErrorState,
  Panel,
  Skeleton,
  Tab,
  TabList,
  TabPanel,
  Tabs,
} from '../ds';
import { t } from '../i18n';
import { PageFrame, PageSections } from '../pages/PageFrame';
import { HindsightBadge } from './HindsightBadge';
import { SourceList, type SourceActions } from './SourceList';
import { DEFAULT_KNOWLEDGE_TAB, KNOWLEDGE_TABS, knowledgeTabOf, type KnowledgeTab } from './tabs';
import type { KnowledgeScreenState } from './types';

const section = 'flex flex-col gap-4';

export function KnowledgeLoading() {
  return (
    <Panel flush aria-busy="true" data-testid="knowledge-loading">
      <div className="flex flex-col gap-3 p-4" role="status" aria-label={t('knowledge.loading')}>
        <Skeleton className="h-4 w-48" />
        <Skeleton className="h-3 w-80 max-w-full" />
        <Skeleton className="h-3 w-64 max-w-full" />
      </div>
    </Panel>
  );
}

/** A failed read, told the way every screen tells it (`readFailureText`, B71-08). */
export function KnowledgeError({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const failure = readFailureText(error);
  return (
    <Panel data-testid="knowledge-error">
      <ErrorState
        compact
        title={t('knowledge.loadError')}
        description={failure.summary}
        detail={failure.detail ?? undefined}
        actions={
          onRetry ? (
            <Button size="sm" onClick={onRetry} data-testid="knowledge-retry">
              {t('common.retry')}
            </Button>
          ) : undefined
        }
      />
    </Panel>
  );
}

/**
 * The module is off on this install (`STUDIO_KNOWLEDGE_ENABLED`). Said as what it is: nothing
 * failed and nothing is missing, so it is neither the error state nor the empty list.
 */
export function KnowledgeDisabled() {
  return (
    <div
      className="flex justify-center rounded-md border border-line bg-panel px-4 py-10"
      role="status"
      data-testid="knowledge-disabled"
    >
      <EmptyState
        icon={<PowerOff aria-hidden="true" />}
        title={t('knowledge.disabled.title')}
        description={t('knowledge.disabled.body')}
      />
    </div>
  );
}

/**
 * No source of this Studio's own. With banks attached by configuration that is not "no
 * knowledge": the text says where the knowledge comes from (`attached`).
 */
export function KnowledgeEmpty({
  onAddSource,
  attached,
}: {
  onAddSource?: () => void;
  attached?: boolean;
}) {
  return (
    <div
      className="flex justify-center rounded-md border border-line bg-panel px-4 py-10"
      data-testid="knowledge-empty"
      data-attached={attached ? 'true' : 'false'}
    >
      <EmptyState
        icon={<Library aria-hidden="true" />}
        title={t('knowledge.emptyTitle')}
        description={t(attached ? 'knowledge.overview.emptyAttached' : 'knowledge.emptyBody')}
        actions={
          onAddSource ? (
            <Button variant="primary" onClick={onAddSource} data-testid="knowledge-add-source">
              {t('knowledge.addSource')}
            </Button>
          ) : undefined
        }
      />
    </div>
  );
}

export interface KnowledgeScreenProps extends SourceActions {
  state: KnowledgeScreenState;
  onRetry?: () => void;
  onAddSource?: () => void;
  /** The section on screen; uncontrolled (starting on the overview) when left out. */
  tab?: KnowledgeTab;
  onTabChange?: (tab: KnowledgeTab) => void;
  /** Banks are attached by configuration: an empty source list is not "no knowledge". */
  attachedBanks?: boolean;
  /** K-429: one line above the sections (a Test mühendisi reads, an administrator changes). */
  note?: ReactNode;
  /** The health and profile card, on top of the overview; ready only. */
  healthCard?: ReactNode;
  /** The overview's panels (totals, last sync, run in progress) when there are sources. */
  overview?: ReactNode;
  /** Panels under the source list (preview, sync progress); ready only. */
  children?: ReactNode;
  /** The documents section (source picker, table, preview). */
  documents?: ReactNode;
  /** The sync history section (runs and their errors). */
  history?: ReactNode;
  /** The Knowledge Explorer section (search, results, synthesis, document). */
  explorer?: ReactNode;
  /** The settings section (profile declaration, knowledge default and privacy, install). */
  settings?: ReactNode;
}

/**
 * FAZ 7.3 / 7.4 first step: the /knowledge screen as a pure view. It reads nothing: the page
 * that owns the queries hands it a state (loading, error, module off, ready), the handlers and
 * what each section draws. The sections are tabs (arrow keys move, Home/End jump); only the
 * section on screen is mounted. FAZ 7.4: the Knowledge Explorer and the gateway settings are
 * the page's sections too (`explorer`, `settings`).
 */
export function KnowledgeScreen({
  state,
  onRetry,
  onAddSource,
  tab: controlledTab,
  onTabChange,
  attachedBanks,
  note,
  healthCard,
  overview,
  children,
  documents,
  history,
  explorer,
  settings,
  ...actions
}: KnowledgeScreenProps) {
  const [ownTab, setOwnTab] = useState<KnowledgeTab>(DEFAULT_KNOWLEDGE_TAB);
  const tab = controlledTab ?? ownTab;
  const setTab = (next: KnowledgeTab) => {
    setOwnTab(next);
    onTabChange?.(next);
  };
  return (
    <PageFrame
      title={t('knowledge.title')}
      description={t('knowledge.description')}
      meta={state.kind === 'ready' ? <HindsightBadge health={state.health} /> : undefined}
    >
      <div className="flex flex-col gap-4" data-testid="knowledge-page" data-state={state.kind}>
        {state.kind === 'loading' ? (
          <KnowledgeLoading />
        ) : state.kind === 'error' ? (
          <KnowledgeError error={state.error} onRetry={onRetry} />
        ) : state.kind === 'disabled' ? (
          <KnowledgeDisabled />
        ) : (
          <>
            {state.health?.status === 'down' ? (
              <Notice tone="warning" testId="knowledge-hindsight-down">
                {t('knowledge.hindsight.downNote')}
              </Notice>
            ) : null}
            {note}
            <Tabs
              value={tab}
              onValueChange={(value) => setTab(knowledgeTabOf(value))}
              className="flex min-w-0 flex-col gap-4"
              data-testid="knowledge-tabs"
              data-tab={tab}
            >
              <div className="overflow-x-auto border-b border-line-subtle">
                <TabList className="h-9" aria-label={t('knowledge.tabs.label')}>
                  {KNOWLEDGE_TABS.map((id) => (
                    <Tab key={id} value={id} data-testid={`knowledge-tab-${id}`}>
                      {t(`knowledge.tabs.${id}`)}
                      {id === 'sources' ? (
                        <span className="font-mono text-2xs text-fg-muted">
                          {state.list.items.length}
                        </span>
                      ) : null}
                    </Tab>
                  ))}
                </TabList>
              </div>
              <TabPanel value="overview" className={section} data-testid="knowledge-panel-overview">
                {healthCard}
                {state.list.items.length === 0 ? (
                  <KnowledgeEmpty onAddSource={onAddSource} attached={attachedBanks} />
                ) : (
                  overview
                )}
              </TabPanel>
              <TabPanel value="sources" className={section} data-testid="knowledge-panel-sources">
                {state.list.items.length === 0 ? (
                  <KnowledgeEmpty onAddSource={onAddSource} attached={attachedBanks} />
                ) : (
                  <SourceList sources={state.list.items} onAddSource={onAddSource} {...actions} />
                )}
                {children}
              </TabPanel>
              <TabPanel
                value="documents"
                className={section}
                data-testid="knowledge-panel-documents"
              >
                {documents}
              </TabPanel>
              <TabPanel value="history" className={section} data-testid="knowledge-panel-history">
                {history}
              </TabPanel>
              <TabPanel value="explorer" className={section} data-testid="knowledge-panel-explorer">
                {explorer}
              </TabPanel>
              {/* K-467: a page of panels, as /settings: the reading column, and on a wide page
                  the names of its sections beside it. */}
              <TabPanel value="settings" data-testid="knowledge-panel-settings">
                <PageSections label={t('knowledge.settings.sectionsLabel')}>
                  {settings}
                </PageSections>
              </TabPanel>
            </Tabs>
          </>
        )}
      </div>
    </PageFrame>
  );
}
