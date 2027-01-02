import { Link, useNavigate, useParams, useRouter } from '@tanstack/react-router';
import { MessageSquareOff, SquarePen, Ticket } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { ServerFactsProvider } from '../api/queries';
import { ChatComposer } from '../chat/ChatComposer';
import { ChatHeading } from '../chat/ChatHeading';
import { ConnectionPills } from '../chat/ConnectionPills';
import { MessageList } from '../chat/MessageList';
import { QuestionDock, QuestionDockProvider } from '../chat/questionDock';
import { WorkingNow } from '../chat/WorkingNow';
import { useChat } from '../chat/store';
import { useDraft } from '../chat/useDraft';
import type { ComposerHandle } from '../composer/Composer';
import { otherQuickActions, primaryQuickActions, quickActions } from '../composer/quickActions';
import { Button, buttonClass, EmptyState, ErrorState } from '../ds';
import { t } from '../i18n';
import { brandCase } from '../lib/brandCase';
import { cx } from '../lib/cx';
import { MEDIA_FINE_POINTER } from '../lib/hooks';
import { WorkspaceToggle } from '../shell/WorkspaceToggle';

/**
 * A block that folds away without being unmounted: the landing page's heading and quick
 * starts fade and collapse when the first message opens a conversation, so the composer
 * between them slides to the bottom instead of jumping. Folded content is inert.
 */
function Fold({ open, children }: { open: boolean; children: React.ReactNode }) {
  return (
    <div
      inert={!open}
      aria-hidden={open ? undefined : true}
      className={cx(
        'grid shrink-0 transition-[grid-template-rows,opacity] motion-slow',
        open ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0',
      )}
    >
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  );
}

/**
 * Skill Mode: the landing page (`/`) and every conversation (`/c/<id>`) are this one view.
 * The composer is the same element on both; sending the first message turns the landing page
 * into the conversation without a reload, and focus stays where it was.
 */
function ChatScreen() {
  const { conversationId: routeId } = useParams({ strict: false });
  const navigate = useNavigate();
  const router = useRouter();
  // What is on screen follows the store, which follows the address (effect below). A new
  // conversation is open in the store the moment its first send is accepted.
  const activeId = useChat((state) => state.activeId);
  const detailStatus = useChat((state) => state.detail.status);
  const detailError = useChat((state) => state.detail.error);
  const title = useChat((state) =>
    state.activeId === null ? null : (state.conversations[state.activeId]?.title ?? null),
  );
  // K-374: an administrator looking at somebody else's conversation reads it; they do not write.
  const owner = useChat((state) =>
    state.activeId === null ? undefined : state.conversations[state.activeId]?.owner,
  );
  const draft = useDraft(activeId);
  const composer = useRef<ComposerHandle>(null);
  const templates = useMemo(() => quickActions.map((action) => t(action.templateKey)), []);
  // Mouse and keyboard users start typing at once; on touch the keyboard stays down until asked.
  const finePointer = useMemo(() => window.matchMedia(MEDIA_FINE_POINTER).matches, []);

  useEffect(() => {
    void useChat.getState().openConversation(routeId ?? null);
    if (finePointer) composer.current?.focus();
  }, [routeId, finePointer]);

  // Typing with nothing focused goes to the composer: focusing during keydown is enough for
  // the browser to deliver the character to the text area.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key.length !== 1 || event.key === ' ' || event.isComposing) return;
      const active = document.activeElement;
      if (active && active !== document.body && active.id !== 'main') return;
      if (document.querySelector('[role="dialog"],[role="menu"],[role="listbox"]')) return;
      composer.current?.focus();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  /** The first message was accepted: the address becomes the conversation's, in place. */
  const onOpened = useCallback(
    (conversationId: string) => {
      // The user may have left for another page while the send was on its way.
      if (router.state.location.pathname !== '/') return;
      void navigate({ to: '/c/$conversationId', params: { conversationId }, replace: true });
    },
    [navigate, router],
  );

  const retryPending = useCallback(async () => {
    const result = await useChat.getState().retrySend(activeId);
    if (result.ok && activeId === null) onOpened(result.conversationId);
  }, [activeId, onOpened]);

  const discardPending = useCallback(() => {
    const text = useChat.getState().discardSend(activeId);
    if (text === null) return;
    // Whatever was typed meanwhile stays; the discarded message goes in front of it.
    draft.set(draft.value === '' ? text : `${text}\n\n${draft.value}`);
    composer.current?.focus();
  }, [activeId, draft]);

  const welcome = activeId === null;
  const WelcomeHeading = welcome ? 'h1' : 'div';
  const unavailable = !welcome && (detailStatus === 'not_found' || detailStatus === 'error');

  if (unavailable) {
    return (
      <div
        className="flex min-h-full items-center justify-center p-6"
        data-testid="chat-unavailable"
      >
        {detailStatus === 'not_found' ? (
          <EmptyState
            headingLevel={1}
            icon={<MessageSquareOff aria-hidden="true" />}
            title={t('chat.notFoundTitle')}
            description={t('chat.notFoundBody')}
            actions={
              <Link to="/" className={buttonClass('secondary')} data-testid="chat-not-found-new">
                <SquarePen className="size-3.5" aria-hidden="true" />
                {t('chat.newChat')}
              </Link>
            }
          />
        ) : (
          <ErrorState
            headingLevel={1}
            title={t('chat.loadErrorTitle')}
            description={detailError ? t(detailError.key, detailError.params) : undefined}
            detail={detailError?.detail ?? undefined}
            actions={
              <Button onClick={() => void useChat.getState().openConversation(activeId)}>
                {t('common.retry')}
              </Button>
            }
          />
        )}
      </div>
    );
  }

  return (
    <div
      // Konuşmada yalnız iç mesaj listesi kayar: kabı viewport'a kilitle ve taşmayı
      // page-scroll'a sızdırma (yoksa çift kaydırma olur, kaydırınca composer'la birlikte
      // tüm sohbet yukarı gider). Karşılama sayfası page-scroll ile kayar, o yüzden min-h-full.
      className={cx('flex flex-col', welcome ? 'min-h-full' : 'h-full min-h-0 overflow-hidden')}
      data-testid="chat-screen"
      data-mode={welcome ? 'welcome' : 'conversation'}
    >
      {/* #100, K-451: an open conversation is the page; its title is the page's visible heading,
          with the workspace button (⌘J) at its right. */}
      {welcome ? null : (
        <ChatHeading conversationId={activeId} title={title?.trim() ? title : t('chat.untitled')} />
      )}
      {/* K-452 (design 11b): the new-chat screen. A mono line, the large heading, then the
          composer's card; the workspace button (⌘J) at the right of the heading. */}
      <Fold open={welcome}>
        <header className="mx-auto flex w-full max-w-(--layout-content-w) items-start gap-3 px-4 pt-4 pb-4 @2xl:px-6 @2xl:pt-[clamp(3rem,16vh,9rem)] @2xl:pb-5">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <p className="kicker" data-testid="new-chat-kicker">
              <span lang="en">{t('skillMode.kicker')}</span> · {t('skillMode.kickerNew')}
            </p>
            {/* Folded away inside a conversation, it is not a heading: that page's h1 is its title. */}
            <WelcomeHeading className="text-lg font-semibold tracking-tight text-balance text-fg @2xl:text-xl">
              {t('skillMode.heading')}
            </WelcomeHeading>
            <p className="text-base text-pretty text-fg-secondary">{t('skillMode.subheading')}</p>
          </div>
          {welcome ? <WorkspaceToggle /> : null}
        </header>
      </Fold>

      {/* K-451: an open question is docked above the composer; without a composer (somebody
          else's conversation) it stays a card in the flow. */}
      <QuestionDockProvider
        enabled={!welcome && !owner}
        conversationId={activeId}
        ready={detailStatus === 'ready'}
      >
        <MessageList
          conversationId={activeId}
          onRetryPending={() => void retryPending()}
          onDiscardPending={discardPending}
          className={cx('transition-[flex-grow] motion-slow', welcome ? 'grow-0' : 'grow basis-0')}
        />

        <div
          className={cx(
            'mx-auto w-full max-w-(--layout-content-w) shrink-0 px-4 @2xl:px-6',
            !welcome && 'pb-4',
          )}
        >
          {owner ? (
            <p
              role="note"
              data-testid="chat-read-only"
              className="rounded-md border border-line bg-raised px-3 py-2 text-sm text-pretty text-fg-secondary"
            >
              {t('chat.readOnly', { name: owner.name })}
            </p>
          ) : (
            <ChatComposer
              ref={composer}
              conversationId={activeId}
              draft={draft}
              onOpened={onOpened}
              templates={templates}
              autoFocus={finePointer}
              footer={
                welcome ? (
                  <Button
                    size="sm"
                    onClick={() => composer.current?.applyTemplate(t('quickActions.jira.template'))}
                    data-testid="composer-add-jira"
                  >
                    <Ticket className="size-3.5" aria-hidden="true" />
                    {t('skillMode.addJira')}
                  </Button>
                ) : undefined
              }
              above={welcome ? null : <QuestionDock />}
            />
          )}
        </div>
      </QuestionDockProvider>

      <Fold open={welcome}>
        {welcome ? <WorkingNow /> : null}
        <section
          aria-labelledby="quick-start-heading"
          className="mx-auto w-full max-w-(--layout-content-w) px-4 pt-5 @2xl:px-6 @2xl:pt-6"
        >
          <h2 id="quick-start-heading" className="kicker mb-2 px-1">
            {brandCase(t('skillMode.quickStart'))}
          </h2>
          <ul
            className="grid grid-cols-1 gap-2 @2xl:grid-cols-3 @2xl:gap-3"
            data-testid="quick-starts"
          >
            {primaryQuickActions.map((action) => {
              const Icon = action.icon;
              return (
                <li key={action.id} className="flex min-w-0">
                  <button
                    type="button"
                    data-testid={`quick-action-${action.id}`}
                    onClick={() => composer.current?.applyTemplate(t(action.templateKey))}
                    className="group flex w-full flex-col gap-1 rounded-md border border-line bg-panel px-3.5 py-2.5 text-left @2xl:py-3 transition-colors motion-fast hover:border-line-strong hover:bg-hover active:bg-raised"
                  >
                    <span className="flex min-w-0 items-center gap-2 text-sm font-semibold text-fg">
                      <Icon className="size-4 shrink-0 text-fg-muted" aria-hidden="true" />
                      <span className="min-w-0 text-balance" data-testid="quick-start-label">
                        {t(action.labelKey)}
                      </span>
                    </span>
                    {action.descriptionKey ? (
                      <span className="text-sm text-pretty text-fg-secondary">
                        {t(action.descriptionKey)}
                      </span>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
          {/* The five starts that were here before K-452: quieter, nothing lost. */}
          <h3
            id="other-starts-heading"
            className="mt-3 mb-1.5 px-1 text-xs text-fg-secondary @2xl:mt-4"
          >
            {t('skillMode.otherStarts')}
          </h3>
          <ul
            aria-labelledby="other-starts-heading"
            className="flex flex-wrap gap-1.5"
            data-testid="other-starts"
          >
            {otherQuickActions.map((action) => {
              const Icon = action.icon;
              return (
                <li key={action.id} className="flex min-w-0">
                  <button
                    type="button"
                    data-testid={`quick-action-${action.id}`}
                    onClick={() => composer.current?.applyTemplate(t(action.templateKey))}
                    className="group inline-flex min-h-7 items-center gap-1.5 rounded-sm border border-line-subtle px-2 py-0.5 text-left text-xs text-fg-secondary transition-colors motion-fast hover:border-line-strong hover:bg-hover hover:text-fg active:bg-raised pointer-coarse:min-h-10"
                  >
                    {/* On a phone the icons would push the five onto a third row. */}
                    <Icon
                      className="hidden size-3.5 shrink-0 text-fg-muted @2xl:block"
                      aria-hidden="true"
                    />
                    <span className="min-w-0" data-testid="quick-start-label">
                      {t(action.labelKey)}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
        {welcome ? <ConnectionPills /> : null}
        <div className="h-10 shrink-0" />
      </Fold>
    </div>
  );
}

export default function SkillModePage() {
  return (
    <ServerFactsProvider>
      <ChatScreen />
    </ServerFactsProvider>
  );
}
