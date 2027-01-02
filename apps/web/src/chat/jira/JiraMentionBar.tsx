import { messageText, type JiraIssueMention, type JiraRejectedUrl } from '@studio/contracts';
import { ShieldAlert, Ticket, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button, IconButton, Spinner } from '../../ds';
import { t, type MessageKey } from '../../i18n';
import { cx } from '../../lib/cx';
import { useChat } from '../store';
import { siteHost } from './detect';
import { useJiraChat, wantJiraFocus } from './store';
import { useJiraMentions, type JiraMentionsOptions } from './useJiraMentions';
import { brandCase } from '../../lib/brandCase';

const REJECTED: Record<JiraRejectedUrl['reason'], MessageKey> = {
  unknown_site: 'jira.chat.mention.rejected.unknown_site',
  insecure_scheme: 'jira.chat.mention.rejected.insecure_scheme',
  userinfo: 'jira.chat.mention.rejected.userinfo',
  not_an_issue_url: 'jira.chat.mention.rejected.not_an_issue_url',
};

/** Was `text` sent in this conversation: it waits to be confirmed, or it is the last user message. */
function wasSentIn(conversationId: string | null) {
  return (text: string): boolean => {
    const state = useChat.getState();
    const wanted = text.trim();
    if (state.pending[conversationId ?? '']?.text.trim() === wanted) return true;
    for (let index = state.messageIds.length - 1; index >= 0; index -= 1) {
      const message = state.messages[state.messageIds[index]!];
      if (message?.role !== 'user') continue;
      return message.conversationId === conversationId && messageText(message).trim() === wanted;
    }
    return false;
  };
}

/**
 * The radio a key moves the choice to (`ArrowRight` / `ArrowDown` forward, `ArrowLeft` /
 * `ArrowUp` back, both wrapping; `Home`, `End`); null for any other key. With nothing chosen
 * yet, forward starts at the first and back at the last.
 */
export function nextRadio(ids: readonly string[], current: string | null, key: string) {
  if (ids.length === 0) return null;
  const at = current === null ? -1 : ids.indexOf(current);
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return ids[(at + 1) % ids.length]!;
    case 'ArrowLeft':
    case 'ArrowUp':
      return ids[at <= 0 ? ids.length - 1 : at - 1]!;
    case 'Home':
      return ids[0]!;
    case 'End':
      return ids[ids.length - 1]!;
    default:
      return null;
  }
}

function Mention({
  mention,
  conversationId,
  onRead,
}: {
  mention: JiraIssueMention;
  conversationId: string | null;
  onRead(): void;
}) {
  /** The site picked for an ambiguous key. Nothing is guessed: no default. */
  const [picked, setPicked] = useState<string | null>(null);
  const ambiguous = mention.status === 'ambiguous';
  const connectionId = ambiguous ? picked : mention.connectionId;
  const site = mention.candidates.find((candidate) => candidate.connectionId === connectionId);
  const canRead = !ambiguous || picked !== null;

  function read() {
    if (conversationId === null || !canRead) return;
    const attemptId = useJiraChat
      .getState()
      .read({ conversationId, issueKey: mention.key, connectionId });
    // This button goes away with the mention: the focus follows the read to its card.
    wantJiraFocus(attemptId);
    onRead();
  }

  return (
    <li
      data-testid="jira-mention"
      data-key={mention.key}
      data-status={mention.status}
      className="flex flex-col gap-1.5"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <Ticket className="size-3.5 shrink-0 text-fg-secondary" aria-hidden="true" />
        <span className="font-mono font-medium text-fg">{mention.key}</span>
        {mention.status === 'resolved' && site ? (
          <span className="min-w-0 truncate" data-testid="jira-mention-site">
            {t('jira.chat.mention.resolved', { site: site.label, host: siteHost(site.baseUrl) })}
          </span>
        ) : null}
        {ambiguous ? (
          <span className="text-warning" data-testid="jira-mention-ambiguous">
            {t('jira.chat.mention.ambiguous')}
          </span>
        ) : null}
        {conversationId !== null ? (
          <Button
            size="sm"
            className="ml-auto shrink-0 pointer-coarse:h-10"
            disabled={!canRead}
            onClick={read}
            aria-label={t('jira.chat.mention.readNamed', { key: mention.key })}
            data-testid="jira-mention-read"
          >
            {t('jira.chat.mention.read')}
          </Button>
        ) : null}
      </div>
      {ambiguous ? (
        <div
          role="radiogroup"
          aria-label={t('jira.chat.mention.chooseSite', { key: mention.key })}
          className="flex flex-wrap gap-1.5 pl-5.5"
          data-testid="jira-mention-sites"
          onKeyDown={(event) => {
            // #148: the radio group pattern. One stop in the tab order; the arrows move the
            // choice (and the focus) to the next or previous site, Home / End to the ends.
            const ids = mention.candidates.map((candidate) => candidate.connectionId);
            // From the focused site (it may not be the chosen one yet).
            const from =
              (event.target as HTMLElement)
                .closest('[data-connection-id]')
                ?.getAttribute('data-connection-id') ?? picked;
            const next = nextRadio(ids, from, event.key);
            if (next === null) return;
            event.preventDefault();
            setPicked(next);
            event.currentTarget
              .querySelector<HTMLButtonElement>(`[data-connection-id="${CSS.escape(next)}"]`)
              ?.focus();
          }}
        >
          {mention.candidates.map((candidate, index) => {
            const checked = picked === candidate.connectionId;
            // Nothing picked yet (nothing is guessed): the first site is the group's tab stop.
            const stop = picked === null ? index === 0 : checked;
            return (
              <button
                key={candidate.connectionId}
                type="button"
                role="radio"
                aria-checked={checked}
                tabIndex={stop ? 0 : -1}
                onClick={() => setPicked(candidate.connectionId)}
                data-testid="jira-mention-site-option"
                data-connection-id={candidate.connectionId}
                className={cx(
                  'flex h-7 max-w-full items-center gap-1.5 rounded-sm border px-2 text-xs transition-colors motion-fast pointer-coarse:h-10',
                  checked
                    ? 'border-line-strong bg-raised text-fg'
                    : 'border-line bg-panel text-fg-secondary hover:bg-hover hover:text-fg',
                )}
              >
                <span
                  aria-hidden="true"
                  className={cx(
                    'size-2 shrink-0 rounded-full border',
                    checked ? 'border-fg bg-fg' : 'border-line-strong',
                  )}
                />
                <span className="truncate">{candidate.label}</span>
                <span className="truncate font-mono text-fg-muted">
                  {siteHost(candidate.baseUrl)}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
    </li>
  );
}

export interface JiraMentionBarProps {
  /** The open conversation; null on the new-conversation screen (recognised, not readable yet). */
  conversationId: string | null;
  /** The composer's text. */
  text: string;
  /** Tests only. */
  options?: Pick<JiraMentionsOptions, 'api' | 'pauseMs' | 'hasSites'>;
}

/**
 * Above the composer: the Jira issues the text names, as the server recognised them. A key of
 * one registered site can be read into the conversation; a key that fits several sites asks
 * which one (nothing is guessed); an address of a site that is not registered is refused out
 * loud: no credential is ever sent there. Nothing is read until the user asks for it, and
 * nothing is shown at all while no Jira site is registered.
 */
export function JiraMentionBar({ conversationId, text, options }: JiraMentionBarProps) {
  const state = useJiraMentions(text, {
    ...options,
    scope: conversationId,
    wasSent: wasSentIn(conversationId),
  });
  /** Keys read from this bar and the text the bar was closed for. */
  const [done, setDone] = useState<{ text: string; keys: string[]; closed: boolean }>({
    text: '',
    keys: [],
    closed: false,
  });
  useEffect(() => {
    setDone((current) =>
      current.text === state.text ? current : { text: state.text, keys: [], closed: false },
    );
  }, [state.text]);

  if (state.status === 'failed' && !done.closed) {
    return (
      <p
        role="status"
        data-testid="jira-mentions-failed"
        className="mb-2 px-1 text-xs text-fg-muted"
      >
        {t('jira.chat.mention.checkFailed')}
      </p>
    );
  }
  const fresh = done.text === state.text ? done : { text: state.text, keys: [], closed: false };
  // Without a registered Jira site a key-shaped word ("UTF-8", "E2E-8") is just a word: the
  // server answers `no_site`, and nothing is said about Jira to somebody who does not use it.
  const mentions = state.result?.mentions.filter(
    (mention) => mention.status !== 'no_site' && !fresh.keys.includes(mention.key),
  );
  const rejected = state.result?.rejected ?? [];
  if (fresh.closed || mentions === undefined || mentions.length + rejected.length === 0)
    return null;

  return (
    <section
      aria-label={t('jira.chat.mention.region')}
      data-testid="jira-mentions"
      data-sent={state.sent ? 'true' : 'false'}
      className="mb-2 flex flex-col gap-2 rounded-md border border-line bg-panel px-3 py-2 text-xs text-fg-secondary"
    >
      <div className="flex items-center gap-2">
        <span className="kicker">
          {brandCase(t(state.sent ? 'jira.chat.mention.fromSent' : 'jira.chat.mention.label'))}
        </span>
        {state.status === 'checking' ? (
          <span role="status" className="flex items-center">
            <Spinner className="size-3" />
            <span className="sr-only">{t('jira.chat.mention.checking')}</span>
          </span>
        ) : null}
        <IconButton
          size="sm"
          label={t('jira.chat.mention.dismiss')}
          className="-mr-1.5 ml-auto pointer-coarse:size-10"
          onClick={() => setDone({ ...fresh, closed: true })}
          data-testid="jira-mentions-dismiss"
        >
          <X aria-hidden="true" />
        </IconButton>
      </div>
      {mentions.length > 0 ? (
        <ul className="flex flex-col gap-2">
          {mentions.map((mention) => (
            <Mention
              key={mention.key}
              mention={mention}
              conversationId={conversationId}
              onRead={() => setDone({ ...fresh, keys: [...fresh.keys, mention.key] })}
            />
          ))}
        </ul>
      ) : null}
      {conversationId === null && mentions.length > 0 ? (
        <p className="text-fg-muted" data-testid="jira-mention-needs-conversation">
          {t('jira.chat.mention.readNeedsConversation')}
        </p>
      ) : null}
      {rejected.map((entry, index) => (
        <p
          key={`${entry.host}:${entry.reason}:${index}`}
          role="alert"
          data-testid="jira-mention-rejected"
          data-reason={entry.reason}
          className="flex min-w-0 items-start gap-2 text-warning"
        >
          <ShieldAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">
            {t(REJECTED[entry.reason], { host: entry.host })}
          </span>
        </p>
      ))}
    </section>
  );
}
