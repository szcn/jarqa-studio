import { Outlet, useLocation } from '@tanstack/react-router';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { Button, ErrorState, Skeleton } from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { MEDIA_LG, MEDIA_MD, useMediaQuery, useModShortcut } from '../lib/hooks';
import { sidebarCollapsedSync, useSynced } from '../sync/resources';
import { startProductConversationWorkspace } from '../workspace/layoutScopeProduct';
import {
  onConversationReveal,
  onPanelReveal,
  useWorkspace,
  workspaceForPath,
} from '../workspace/store';
import { WorkspaceSplit, type NarrowView } from '../workspace/WorkspaceSplit';
import { ApiClientError } from '../api/client';
import { IdentityRequired } from '../deploy/IdentityRequired';
import { embedded } from '../embed/host';
import { useHost } from '../embed/useHost';
import { useDeploymentFacts } from '../deploy/useDeploymentFacts';
import { ErrorBoundary } from './ErrorBoundary';
import { LogoMark, Wordmark } from './Logo';
import { MOBILE_MENU_ID, MobileStrip } from './MobileStrip';
import { selectConversation, useChat } from '../chat/store';
import { conversationIdForPath, navItemForPath } from './navigation';
import { OfflineBanner } from './OfflineBanner';
import { Sidebar } from './Sidebar';
import { useItemTitle } from './itemTitle';
import {
  WorkspaceToggleButton,
  WorkspaceToggleProvider,
  type WorkspaceToggleState,
} from './WorkspaceToggle';

// The navigation drawer exists only below the `md` breakpoint; its dialog code loads there.
const Drawer = lazy(() => import('../ds/Dialog').then((module) => ({ default: module.Drawer })));

function PageSkeleton() {
  return (
    <div
      className="mx-auto flex w-full max-w-(--layout-page-w) flex-col gap-3 px-4 py-8 @2xl:px-8 @2xl:py-10"
      role="status"
      aria-label={t('common.loading')}
    >
      <Skeleton className="h-4 w-40" />
      <Skeleton className="h-3 w-full max-w-md" />
      <Skeleton className="h-3 w-full max-w-sm" />
    </div>
  );
}

export function AppShell() {
  /**
   * K-451: THE layout decision of the shell. True: the desktop layout (the sidebar rail with
   * the logo, the collapse button, the person and the connection; no bar at the top). False:
   * the narrow layout (a thin strip at the top with the menu button and the page's name; the
   * navigation in a drawer). Everything in the shell that differs between the two reads this
   * one variable and nothing else. K-437: in another application's frame there is no room for a
   * second navigation column, so the frame always gets the narrow layout.
   */
  const isDesktop = useMediaQuery(MEDIA_MD) && !embedded;
  const isWide = useMediaQuery(MEDIA_LG);
  const collapsed = useSynced(sidebarCollapsedSync).value;
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const pathname = useLocation({ select: (location) => location.pathname });
  const address = useLocation({ select: (location) => location.href });
  const navItem = navItemForPath(pathname);
  // A conversation has a title of its own (the fallback until it has loaded).
  const conversationId = conversationIdForPath(pathname);
  const conversationTitle = useChat(
    (state) => selectConversation(conversationId)(state)?.title ?? null,
  );
  const pageTitle =
    conversationId !== null
      ? conversationTitle || t('chat.title')
      : navItem
        ? (navItem.title?.() ?? navItem.label())
        : t('notFound.title');

  // The workspace belongs to Skill Mode: other pages have no pane, no toggle and no shortcut.
  const workspaceStore = workspaceForPath(pathname);
  const splitOpen = useStore(
    workspaceStore ?? useWorkspace,
    (state) => state.layout.mode === 'split' && !state.layout.workspaceCollapsed,
  );
  /**
   * Below 1024px one view is on screen at a time: the page, the main panel or the timeline.
   * Which one is a fact about this visit only: a layout saved on a wide screen must not cover
   * a phone on load, and no event ever changes the view by itself.
   */
  const [narrowView, setNarrowView] = useState<NarrowView>('chat');
  const workspaceToggle = useRef<HTMLButtonElement>(null);
  const workspaceVisible = workspaceStore !== null && (isWide ? splitOpen : narrowView !== 'chat');

  // The Skill Mode workspace is the conversation's: it follows the conversation on screen.
  useEffect(() => startProductConversationWorkspace(), []);

  const toggleSidebar = useCallback(() => {
    if (isDesktop) sidebarCollapsedSync.set(!sidebarCollapsedSync.value);
    else setMobileMenuOpen((open) => !open);
  }, [isDesktop]);
  const toggleWorkspace = useCallback(() => {
    if (!workspaceStore) return;
    if (!window.matchMedia(MEDIA_LG).matches) {
      setNarrowView((view) => (view === 'chat' ? 'panel' : 'chat'));
      return;
    }
    const { layout, setWorkspaceOpen } = workspaceStore.getState();
    setWorkspaceOpen(!(layout.mode === 'split' && !layout.workspaceCollapsed));
  }, [workspaceStore]);
  const closeLayer = useCallback(() => {
    setNarrowView('chat');
    workspaceToggle.current?.focus();
  }, []);
  /** One toggle per screen: beside the page's heading, or (a layer) in the view row above it. */
  const workspaceState = useMemo(
    (): WorkspaceToggleState | null =>
      workspaceStore === null
        ? null
        : {
            visible: workspaceVisible,
            onToggle: toggleWorkspace,
            toggleRef: workspaceToggle,
            inPage: isWide,
          },
    [workspaceStore, workspaceVisible, toggleWorkspace, isWide],
  );
  useModShortcut('b', toggleSidebar);
  useModShortcut('j', toggleWorkspace, workspaceStore !== null);

  useEffect(() => {
    if (isDesktop) setMobileMenuOpen(false);
  }, [isDesktop]);
  useEffect(() => {
    // Leaving the page or widening the window goes back to the page; nothing reopens on its own.
    setNarrowView('chat');
  }, [pathname, isWide]);

  // A panel the user asked for ("open in workspace") is shown, also where the workspace is a layer.
  useEffect(
    () =>
      onPanelReveal((store) => {
        if (store === workspaceStore && !window.matchMedia(MEDIA_LG).matches) {
          setNarrowView('panel');
        }
      }),
    [workspaceStore],
  );
  // The workspace points at something in the conversation (an open question): show the page.
  useEffect(() => onConversationReveal(() => setNarrowView('chat')), []);

  // B71-16: a conversation is named by its title, a detail page by its item and its list.
  const item = useItemTitle((state) => state.item);
  const documentTitle =
    conversationId !== null
      ? // K-450: a conversation is no longer "Skill Mode" in the navigation; its tab title is
        // its own, and the app's name until it has one (as before).
        conversationTitle
        ? t('app.pageTitle', { page: conversationTitle })
        : t('app.name')
      : navItem?.to === '/'
        ? t('app.name')
        : item !== null
          ? t('app.itemTitle', { item, page: pageTitle })
          : t('app.pageTitle', { page: pageTitle });
  useEffect(() => {
    document.title = documentTitle;
  }, [documentTitle]);
  useHost(address, documentTitle);

  // FAZ 10: in a pod the SSO proxy sets an identity header; without it every /api call answers
  // 401 `identity_required`, so there is nothing to show but how to sign in. In the local install
  // /api/me always answers 200, so this never triggers. The signed-in person shows at the foot of
  // the sidebar.
  const deploymentFacts = useDeploymentFacts();
  const identityUser = deploymentFacts.data?.identity.user ?? null;
  if (
    deploymentFacts.error instanceof ApiClientError &&
    deploymentFacts.error.serverCode === 'identity_required'
  ) {
    return <IdentityRequired />;
  }

  return (
    <div className="flex h-full min-w-0 flex-col bg-canvas">
      <a
        href="#main"
        className="sr-only focus-visible:not-sr-only focus-visible:fixed focus-visible:top-2 focus-visible:left-2 focus-visible:z-toast focus-visible:rounded-sm focus-visible:border focus-visible:border-line-strong focus-visible:bg-raised focus-visible:px-3 focus-visible:py-1.5 focus-visible:text-sm focus-visible:text-fg"
      >
        {t('app.skipToContent')}
      </a>

      {/* K-451: no bar at the top of the desktop layout; the narrow one keeps a thin strip. */}
      {isDesktop ? null : (
        <MobileStrip
          title={pageTitle}
          onOpenMenu={() => setMobileMenuOpen(true)}
          menuOpen={mobileMenuOpen}
        />
      )}

      <div className="flex min-h-0 flex-1">
        {isDesktop ? (
          <aside
            className={cx(
              'flex shrink-0 flex-col border-r border-line bg-panel transition-[width] motion-slow',
              collapsed ? 'w-(--layout-sidebar-w-collapsed)' : 'w-(--layout-sidebar-w)',
            )}
          >
            <Sidebar collapsed={collapsed} person rail={{ onToggle: toggleSidebar }} />
          </aside>
        ) : (
          <Suspense fallback={null}>
            <Drawer
              id={MOBILE_MENU_ID}
              open={mobileMenuOpen}
              onOpenChange={setMobileMenuOpen}
              title={t('nav.menuTitle')}
              closeLabel={t('common.close')}
              header={
                <span className="flex items-center gap-2.5 pl-1.5">
                  <LogoMark />
                  <Wordmark />
                </span>
              }
            >
              {/* K-450: the drawer's foot shows the person (with the role and the connection).
                  Nothing without an identity: the strip already says the connection state. */}
              <Sidebar
                collapsed={false}
                onNavigate={() => setMobileMenuOpen(false)}
                person={identityUser !== null}
              />
            </Drawer>
          </Suspense>
        )}

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <OfflineBanner />
          {/* The landmark holds the page and its workspace, divider included. */}
          <main id="main" tabIndex={-1} className="flex min-h-0 min-w-0 flex-1 outline-none">
            <WorkspaceSplit
              store={workspaceStore}
              view={narrowView}
              onViewChange={setNarrowView}
              onCloseLayer={closeLayer}
              toggle={
                workspaceState !== null && !workspaceState.inPage ? (
                  <WorkspaceToggleButton state={workspaceState} />
                ) : null
              }
            >
              <div
                data-testid="page-scroll"
                className="@container h-full overflow-x-hidden overflow-y-auto"
              >
                <ErrorBoundary
                  resetKey={pathname}
                  fallback={(error, reset) => (
                    <div className="flex min-h-full items-center justify-center p-6">
                      <ErrorState
                        title={t('errors.boundaryTitle')}
                        description={t('errors.boundaryBody')}
                        detail={error.message}
                        actions={<Button onClick={reset}>{t('errors.tryAgain')}</Button>}
                      />
                    </div>
                  )}
                >
                  <WorkspaceToggleProvider value={workspaceState}>
                    <Suspense fallback={<PageSkeleton />}>
                      <Outlet />
                    </Suspense>
                  </WorkspaceToggleProvider>
                </ErrorBoundary>
              </div>
            </WorkspaceSplit>
          </main>
        </div>
      </div>
    </div>
  );
}
