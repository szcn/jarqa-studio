import { Link } from '@tanstack/react-router';
import { ArrowRight } from 'lucide-react';
import { t } from '../i18n';
import { useChat, type ChatState } from './store';

/** More than this many working conversations at once: the table (`/chats`, "Sürüyor") has the rest. */
const SHOWN = 5;

/**
 * The person's own conversations whose answer is on its way, newest first. An administrator also
 * has other people's conversations in the store (`owner` is set only on those): not theirs.
 * One string per state, so the page is drawn again only when the set changes.
 */
const workingIds = (state: ChatState): string =>
  Object.values(state.conversations)
    .filter(
      (item) =>
        item.activeMessageId !== null && item.archivedAt === null && item.owner === undefined,
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, SHOWN)
    .map((item) => item.id)
    .join(' ');

function Row({ conversationId }: { conversationId: string }) {
  const title = useChat((state) => state.conversations[conversationId]?.title ?? '');
  return (
    <li className="min-w-0">
      <Link
        to="/c/$conversationId"
        params={{ conversationId }}
        data-testid="working-now-link"
        className="group flex min-h-10 min-w-0 items-center gap-2.5 px-3 py-1.5 text-sm text-fg-body transition-colors motion-fast hover:bg-hover hover:text-fg"
      >
        <span
          aria-hidden="true"
          className="size-1.5 shrink-0 rounded-full bg-ai animate-[ds-pulse_1.4s_ease-in-out_infinite]"
        />
        <span className="min-w-0 flex-1 truncate">{title.trim() || t('chat.untitled')}</span>
        <span className="flex shrink-0 items-center gap-1 text-fg-secondary group-hover:text-fg">
          {t('skillMode.watch')}
          <ArrowRight className="size-3.5" aria-hidden="true" />
        </span>
      </Link>
    </li>
  );
}

/**
 * K-430: what is working for this person right now, on the start page. A test that was started
 * from Claude (MCP) runs in a conversation of theirs; here is the way to it: the conversation
 * opens with the live screen beside it. Nothing is drawn while nothing works.
 */
export function WorkingNow() {
  const ids = useChat(workingIds);
  if (ids === '') return null;
  return (
    <section
      aria-labelledby="working-now-heading"
      className="mx-auto w-full max-w-(--layout-content-w) px-4 pt-6 @2xl:px-6"
      data-testid="working-now"
    >
      <h2 id="working-now-heading" className="kicker mb-2 px-1">
        {t('skillMode.workingNow')}
      </h2>
      <ul className="divide-y divide-line overflow-hidden rounded-md border border-line bg-panel">
        {ids.split(' ').map((id) => (
          <Row key={id} conversationId={id} />
        ))}
      </ul>
    </section>
  );
}
