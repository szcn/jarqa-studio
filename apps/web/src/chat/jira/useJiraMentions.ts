import type { JiraResolveResponse } from '@studio/contracts';
import { useEffect, useRef, useState } from 'react';
import { jiraApi, type JiraApi } from '../../api/jira';
import { jiraKeys } from '../../api/jiraQueries';
import { queryClient } from '../../api/queries';
import { mayMentionJira, RESOLVE_PAUSE_MS, RESOLVE_TEXT_MAX } from './detect';

export interface JiraMentionsState {
  /** `checking`: the server is being asked. `failed`: it did not answer (nothing is known). */
  status: 'idle' | 'checking' | 'ready' | 'failed';
  /** What the server recognised; null when there is nothing to show. */
  result: JiraResolveResponse | null;
  /** The text these mentions are from. */
  text: string;
  /** That text was sent: the composer is empty and the mentions belong to the last message. */
  sent: boolean;
}

const IDLE: JiraMentionsState = { status: 'idle', result: null, text: '', sent: false };

/** How long the answer "is any Jira site registered" is believed without asking again. */
const SITES_FRESH_MS = 30_000;

/**
 * Is any Jira site registered? Read through the app's cache (the Connections page and
 * `jira.connection.changed` keep that entry current), so typing asks at most now and then.
 */
async function anySiteRegistered(): Promise<boolean> {
  const list = await queryClient.fetchQuery({
    queryKey: jiraKeys.connectionList,
    queryFn: ({ signal }) => jiraApi.connections.list({ signal }),
    staleTime: SITES_FRESH_MS,
    retry: false,
  });
  return list.items.length > 0;
}

export interface JiraMentionsOptions {
  api?: Pick<JiraApi, 'resolve'>;
  /** Is any Jira site registered? Without one nothing is recognised and nothing is asked. */
  hasSites?(): Promise<boolean>;
  pauseMs?: number;
  /** Was this text sent as a message (and not simply cleared)? */
  wasSent?(text: string): boolean;
  /** A change of this value starts over (another conversation's composer). */
  scope?: string | null;
}

/**
 * Recognises Jira keys and issue addresses in the composer's text (`POST /api/jira/resolve`;
 * the server asks nobody, it only compares with the registered sites). Kept light:
 *  - never while typing: only once the text has rested for `pauseMs`;
 *  - never for a text that cannot name an issue (`mayMentionJira`);
 *  - never while no Jira site is registered: then a key-shaped word is just a word, and the
 *    composer sends nothing but its draft (the list of sites is a cached read);
 *  - a text that was sent before it rested is looked at once, at that moment, so what the
 *    message named is still offered after the composer has been emptied;
 *  - the first message of a new conversation keeps what it named when the conversation opens
 *    (`scope` goes from null to its id): there it becomes readable.
 * A newer look replaces an older one; an answer for a text that is gone is dropped.
 */
export function useJiraMentions(
  text: string,
  options: JiraMentionsOptions = {},
): JiraMentionsState {
  const {
    api = jiraApi,
    hasSites = anySiteRegistered,
    pauseMs = RESOLVE_PAUSE_MS,
    wasSent,
    scope = null,
  } = options;
  const [state, setState] = useState<JiraMentionsState>(IDLE);
  /** The text of the answer on screen or on its way. */
  const asked = useRef<string | null>(null);
  const previous = useRef({ text: '', scope });
  const request = useRef<AbortController | null>(null);
  const sentCheck = useRef(wasSent);
  sentCheck.current = wasSent;

  useEffect(() => {
    const before = previous.current;
    previous.current = { text, scope };

    const drop = () => {
      // Only when something was asked: otherwise the state is IDLE already, and setting it again
      // still schedules an update for every key. React stops after 50 updates that follow each
      // other without a pause (error #185) and the key that hits the limit is lost (#633).
      const had = asked.current !== null;
      request.current?.abort();
      request.current = null;
      asked.current = null;
      if (had) setState(IDLE);
    };
    const ask = (input: string, sent: boolean) => {
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      asked.current = input;
      setState((current) => ({ ...current, status: 'checking', sent }));
      const look = async () =>
        (await hasSites())
          ? api.resolve(input.slice(0, RESOLVE_TEXT_MAX), { signal: controller.signal })
          : null;
      look().then(
        (result) => {
          if (controller.signal.aborted) return;
          const empty =
            result === null || (result.mentions.length === 0 && result.rejected.length === 0);
          setState((current) => ({
            status: 'ready',
            result: empty ? null : result,
            text: input,
            sent: current.sent,
          }));
        },
        () => {
          if (controller.signal.aborted) return;
          setState((current) => ({
            status: 'failed',
            result: null,
            text: input,
            sent: current.sent,
          }));
        },
      );
    };

    if (before.scope !== scope) {
      // The first message opened this conversation (new-conversation screen → its address):
      // what it named moves with it, now readable. Any other change of scope starts over.
      const carried =
        before.scope === null && text.trim() === ''
          ? before.text.trim() !== ''
            ? before.text
            : asked.current
          : null;
      if (carried !== null && mayMentionJira(carried) && (sentCheck.current?.(carried) ?? false)) {
        if (asked.current === carried) setState((current) => ({ ...current, sent: true }));
        else ask(carried, true);
        return;
      }
      drop();
      // The other conversation's draft is looked at like a text that was just typed.
    }
    if (text.trim() === '') {
      const sameScope = before.scope === scope;
      const sent =
        sameScope && before.text.trim() !== '' && (sentCheck.current?.(before.text) ?? false);
      if (!sent) {
        // Cleared, not sent: nothing was said. What a sent message named stays until then.
        if (!sameScope || before.text.trim() !== '') drop();
        return;
      }
      if (!mayMentionJira(before.text)) return drop();
      if (asked.current === before.text) setState((current) => ({ ...current, sent: true }));
      else ask(before.text, true);
      return;
    }
    if (!mayMentionJira(text)) return drop();
    if (asked.current === text) return;
    const timer = setTimeout(() => ask(text, false), pauseMs);
    return () => clearTimeout(timer);
  }, [text, scope, api, hasSites, pauseMs]);

  useEffect(() => () => request.current?.abort(), []);

  return state;
}
