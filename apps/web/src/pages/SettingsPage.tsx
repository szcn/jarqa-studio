import { DEFAULT_WORKSPACE_LAYOUT } from '@studio/contracts';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { version as appVersion } from '../../package.json';
import { api, ApiClientError } from '../api/client';
import { queryClient, ServerFactsProvider, useDeployment, useServerFacts } from '../api/queries';
import { Button, Dialog, Panel, Select, toast } from '../ds';
import { useConnection } from '../connection/monitor';
import { AndroidDeviceSettings } from './AndroidDeviceSettings';
import { ClaudeAccountSettings } from './ClaudeAccountSettings';
import { DeviceBridgeSettings } from './DeviceBridgeSettings';
import { AdminKeySettings } from './AdminKeySettings';
import { McpKeySettings } from './McpKeySettings';
import { TestAppSettings } from './TestAppSettings';
import { GuardsSetting } from './GuardsSetting';
import { t, type MessageKey } from '../i18n';
import { formatNumber, mod } from '../lib/format';
import { draftSync, sidebarCollapsedSync, useSynced, workspaceLayoutSync } from '../sync/resources';
import type { SyncStatus } from '../sync/syncedValue';
import { resetWorkspaceLayouts } from '../workspace/resetLayouts';
import { useWorkspace } from '../workspace/store';
import { Fact, FactList, PageFrame, PageSections, SettingRow } from './PageFrame';

const syncKey: Record<SyncStatus, MessageKey> = {
  idle: 'settings.syncIdle',
  pending: 'settings.syncPending',
  synced: 'settings.syncSynced',
  local: 'settings.syncLocal',
};

/** Worst state wins: anything local-only makes the whole summary "local". */
function combineSync(statuses: SyncStatus[]): SyncStatus {
  for (const status of ['local', 'pending', 'synced'] as const) {
    if (statuses.includes(status)) return status;
  }
  return 'idle';
}

const LAYOUTS_KEY = ['workspace-layouts'] as const;

/** Why the reset failed, in one line: the server's own words, or that it could not be reached. */
function resetFailure(error: unknown): string {
  if (error instanceof ApiClientError && !error.isUnreachable) return error.message;
  return t('settings.resetLayoutUnreachable');
}

/**
 * B71-02: "Düzeni sıfırla" resets what the server stores (`GET/DELETE /api/workspace-layouts`):
 * the user-wide layout and every conversation's layout. It is offered when the server holds a
 * layout that differs from the default, or the workspace on screen is not the default yet
 * (a change still on its way). The success toast comes only after the server has answered.
 */
function useLayoutReset(online: boolean) {
  const layout = useWorkspace((state) => state.layout);
  const summary = useQuery(
    {
      queryKey: LAYOUTS_KEY,
      queryFn: api.workspaceLayouts,
      enabled: online,
      retry: false,
      staleTime: 0,
    },
    queryClient,
  );
  const [busy, setBusy] = useState(false);
  const onScreen = JSON.stringify(layout) !== JSON.stringify(DEFAULT_WORKSPACE_LAYOUT);
  const stored =
    summary.data === undefined
      ? 0
      : summary.data.conversationsCustomised + (summary.data.globalCustomised ? 1 : 0);
  // Until the server has answered only the workspace on screen is known.
  const nothing = !onScreen && stored === 0;

  const reset = async () => {
    setBusy(true);
    try {
      await resetWorkspaceLayouts();
      toast({ tone: 'success', title: t('settings.resetLayoutDone') });
    } catch (error) {
      toast({
        tone: 'failure',
        title: t('settings.resetLayoutFailed'),
        description: resetFailure(error),
      });
    } finally {
      setBusy(false);
      void summary.refetch();
    }
  };

  return {
    /** Null while the server's answer is not in (offline, loading, failed). */
    conversations: summary.data?.conversationsCustomised ?? null,
    nothing,
    busy,
    reset,
  };
}

function SettingsPageContent() {
  const sidebar = useSynced(sidebarCollapsedSync);
  const layoutSync = useSynced(workspaceLayoutSync);
  const draft = useSynced(draftSync);
  const { health, meta, online } = useServerFacts();
  const deployment = useDeployment();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const layoutReset = useLayoutReset(online);
  const draftLength = draft.value.length;
  const serverVersion = health?.version ?? meta.data?.version;
  // FAZ 10: a pod requires each person's own Claude token; the local install has no personal
  // account (the three endpoints answer 404), so the section is shown only when it is required.
  const facts = deployment.query.data;
  // K-429: a Test mühendisi keeps what is their own (Claude account, MCP key, their computer's
  // devices, view preferences); what the installation shares is not offered.
  const mayWriteShared = facts?.capabilities.sharedWrite !== false;
  const claudeAccount =
    facts?.provider.tokenRequired && facts.provider.account ? facts.provider.account : null;
  // K-330: the guards state used to sit in the top bar; it now lives here only, below the
  // settings a person changes (on a 390 px screen it must not push them under the fold). Shown whenever the
  // server has said (`GET /api/health` → `policy.guards`); nothing while unknown/offline.
  const guards = useConnection((state) => state.serverGuards);

  return (
    <PageFrame title={t('settings.title')} description={t('settings.body')}>
      <PageSections label={t('settings.sections')}>
        {claudeAccount ? (
          <ClaudeAccountSettings
            account={claudeAccount}
            onChanged={() => void deployment.reload()}
          />
        ) : null}
        {/* K-371: only where a person is signed in (a shared installation); it hides itself when
          the server says no key can be issued here. */}
        {facts?.identity.present ? <McpKeySettings /> : null}
        {/* K-379: the person's own computer and its devices; hides itself where the server offers
          no device bridge. */}
        {facts?.identity.present ? <DeviceBridgeSettings /> : null}
        {/* K-391: the installation's test apps, shared by everybody; right below the device
          bridge, which installs them. Hides itself where the server offers no device bridge. */}
        <TestAppSettings />
        {/* K-375: an administrator's keys; hides itself for anybody else. */}
        {facts?.identity.user?.admin === true ? <AdminKeySettings /> : null}
        {/* K-372: hides itself unless the server can connect a device over the network.
          K-429: the shared device is an administrator's to connect and disconnect. */}
        {mayWriteShared ? <AndroidDeviceSettings /> : null}

        <Panel flush title={t('settings.appearance')}>
          <SettingRow
            titleId="setting-sidebar"
            title={t('settings.sidebarTitle')}
            description={t('settings.sidebarBody', { shortcut: mod('B') })}
            control={
              <Select
                aria-labelledby="setting-sidebar"
                data-testid="setting-sidebar-select"
                value={sidebar.value ? 'collapsed' : 'expanded'}
                onValueChange={(next) => sidebarCollapsedSync.set(next === 'collapsed')}
                options={[
                  { value: 'expanded', label: t('settings.sidebarExpanded') },
                  { value: 'collapsed', label: t('settings.sidebarCollapsed') },
                ]}
              />
            }
          />
        </Panel>

        {/* K-429: the reset deletes everybody's stored layouts: an administrator's. */}
        {mayWriteShared ? (
          <Panel flush title={t('settings.workspace')}>
            <SettingRow
              title={t('settings.resetLayoutTitle')}
              description={
                !online
                  ? t('settings.resetLayoutOffline')
                  : layoutReset.nothing
                    ? t('settings.layoutIsDefault')
                    : layoutReset.conversations !== null && layoutReset.conversations > 0
                      ? t('settings.resetLayoutBodyCount', { count: layoutReset.conversations })
                      : t('settings.resetLayoutBody')
              }
              control={
                <Button
                  disabled={!online || layoutReset.nothing}
                  loading={layoutReset.busy}
                  data-testid="setting-reset-layout"
                  onClick={() => void layoutReset.reset()}
                >
                  {t('settings.resetLayoutAction')}
                </Button>
              }
            />
          </Panel>
        ) : null}

        <Panel flush title={t('settings.draft')}>
          <SettingRow
            title={t('settings.clearDraftTitle')}
            description={
              draftLength === 0
                ? t('settings.clearDraftEmpty')
                : t('settings.clearDraftBody', { count: formatNumber(draftLength) })
            }
            control={
              <Button
                variant="danger"
                disabled={draftLength === 0}
                data-testid="setting-clear-draft"
                onClick={() => setConfirmOpen(true)}
              >
                {t('settings.clearDraftAction')}
              </Button>
            }
          />
        </Panel>

        <GuardsSetting guards={guards} />

        <Panel flush title={t('settings.about')}>
          <FactList>
            <Fact label={t('settings.appVersion')} mono>
              {appVersion}
            </Fact>
            <Fact label={t('settings.serverVersion')} mono={serverVersion !== undefined}>
              {serverVersion ?? (online ? t('common.loading') : t('settings.serverUnknown'))}
            </Fact>
            <Fact label={t('settings.language')}>{t('settings.languageValue')}</Fact>
            <Fact label={t('settings.syncState')}>
              <span data-testid="setting-sync-state">
                {t(syncKey[combineSync([sidebar.status, layoutSync.status])])}
              </span>
            </Fact>
          </FactList>
        </Panel>
      </PageSections>

      <Dialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={t('settings.clearDraftConfirmTitle')}
        description={t('settings.clearDraftConfirmBody', { count: formatNumber(draftLength) })}
        closeLabel={t('common.close')}
        footer={
          <>
            <Button onClick={() => setConfirmOpen(false)}>{t('common.cancel')}</Button>
            <Button
              variant="danger"
              data-testid="setting-clear-draft-confirm"
              onClick={() => {
                draftSync.set('');
                setConfirmOpen(false);
                toast({ tone: 'success', title: t('settings.clearDraftDone') });
              }}
            >
              {t('settings.clearDraftConfirm')}
            </Button>
          </>
        }
      />
    </PageFrame>
  );
}

export default function SettingsPage() {
  return (
    <ServerFactsProvider>
      <SettingsPageContent />
    </ServerFactsProvider>
  );
}
