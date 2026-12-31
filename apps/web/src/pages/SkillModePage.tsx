import { Link, useNavigate, useParams, useRouter } from '@tanstack/react-router';
import { MessageSquareOff, SquarePen } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { ServerFactsProvider } from '../api/queries';
import { ChatComposer } from '../chat/ChatComposer';
import { MessageList } from '../chat/MessageList';
import { WorkingNow } from '../chat/WorkingNow';
import { useChat } from '../chat/store';
import { useDraft } from '../chat/useDraft';
import type { ComposerHandle } from '../composer/Composer';
import { quickActions } from '../composer/quickActions';
import { Button, buttonClass, EmptyState, ErrorState } from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { MEDIA_FINE_POINTER } from '../lib/hooks';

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
      {/* #100: an open conversation is the page; its title is the page heading (screen readers). */}
      {welcome ? null : (
        <h1 className="sr-only" data-testid="chat-heading">
          {title?.trim() ? title : t('chat.untitled')}
        </h1>
      )}
      <Fold open={welcome}>
        <header className="mx-auto flex w-full max-w-(--layout-content-w) flex-col items-center gap-2 px-4 pt-[clamp(2.5rem,12vh,6rem)] pb-6 text-center @2xl:px-6 @2xl:pt-[clamp(6rem,22vh,16.25rem)]">
          <h1 className="text-xl font-semibold tracking-tight text-balance text-fg">
            {t('skillMode.heading')}
          </h1>
          <p className="text-base text-pretty text-fg-secondary">{t('skillMode.subheading')}</p>
        </header>
      </Fold>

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
          />
        )}
      </div>

      <Fold open={welcome}>
        {welcome ? <WorkingNow /> : null}
        <section
          aria-labelledby="quick-start-heading"
          className="mx-auto w-full max-w-(--layout-content-w) px-4 pt-6 pb-10 @2xl:px-6"
        >
          <h2 id="quick-start-heading" className="kicker mb-2 px-1">
            {t('skillMode.quickStart')}
          </h2>
          <ul className="grid grid-cols-1 gap-2 @min-[20rem]:grid-cols-2 @2xl:grid-cols-3">
            {quickActions.map((action) => {
              const Icon = action.icon;
              return (
                <li key={action.id} className="flex min-w-0">
                  <button
                    type="button"
                    data-testid={`quick-action-${action.id}`}
                    onClick={() => composer.current?.applyTemplate(t(action.templateKey))}
                    className="group flex min-h-10 w-full items-center gap-2.5 rounded-md border border-line bg-transparent px-3 py-1.5 text-left text-sm leading-4 text-fg-body transition-colors motion-fast hover:border-line-strong hover:bg-hover hover:text-fg active:bg-raised"
                  >
                    <Icon
                      className="size-4 shrink-0 text-fg-muted transition-colors motion-fast group-hover:text-fg-secondary"
                      aria-hidden="true"
                    />
                    {/* Narrow columns wrap the label onto two balanced lines instead of cutting it. */}
                    <span className="min-w-0 text-balance">{t(action.labelKey)}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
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
