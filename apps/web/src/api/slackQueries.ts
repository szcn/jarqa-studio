/**
 * The queries over `slack.ts`. The tokens never pass through this cache: a write is folded in as
 * the overview the server answered with.
 */
import type { SlackOverview } from '@studio/contracts';
import { useQuery, type QueryClient } from '@tanstack/react-query';
import { isOnline } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { queryClient } from './queries';
import { slackApi } from './slack';

export const slackKeys = {
  all: ['slack'] as const,
  overview: ['slack', 'overview'] as const,
  manifest: ['slack', 'manifest'] as const,
};

/** While the connection is being opened the card asks again this often; otherwise it rests. */
export const SLACK_CONNECTING_POLL_MS = 2000;

/**
 * `GET /api/slack`. The connection's state changes on the server's side (Slack answers, drops,
 * comes back) and there is no event for it: the card asks again while it says "bağlanıyor", and
 * whenever the page is looked at again.
 */
export function useSlack() {
  const online = useConnection(isOnline);
  return useQuery(
    {
      queryKey: slackKeys.overview,
      queryFn: ({ signal }) => slackApi.overview({ signal }),
      enabled: online,
      retry: false,
      staleTime: 0,
      refetchInterval: (query) =>
        query.state.data?.state === 'connecting' ? SLACK_CONNECTING_POLL_MS : false,
    },
    queryClient,
  );
}

/** `GET /api/slack/manifest`: the same text for everybody, read when the steps are opened. */
export function useSlackManifest(enabled: boolean) {
  const online = useConnection(isOnline);
  return useQuery(
    {
      queryKey: slackKeys.manifest,
      queryFn: ({ signal }) => slackApi.manifest({ signal }),
      enabled: enabled && online,
      retry: false,
      staleTime: Infinity,
    },
    queryClient,
  );
}

/** Reads the overview again (a write failed, so what is stored now is not known). */
export const refreshSlack = (client: QueryClient = queryClient) =>
  void client.invalidateQueries({ queryKey: slackKeys.overview });

/**
 * Shows what a write answered at once. A read that is on its way (the poll, a look at the page
 * again) was answered before the write and would bring the old state back after it: it is given
 * up first (K-469). What the write answered is the newest the server said; the poll goes on by
 * itself while that says "bağlanıyor".
 */
export function applySlackOverview(overview: SlackOverview, client: QueryClient = queryClient) {
  void client.cancelQueries({ queryKey: slackKeys.overview });
  client.setQueryData<SlackOverview>(slackKeys.overview, overview);
}
