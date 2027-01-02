import type { SlackOverview } from '@studio/contracts';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { slackConnected, slackOverview } from '../test/slack';
import { applySlackOverview, slackKeys } from './slackQueries';

describe('applySlackOverview (K-469)', () => {
  it('keeps what a write answered when a read that began before it arrives after it', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // The card's first read: both tokens stored, connected.
    client.setQueryData(slackKeys.overview, slackConnected());

    // A read is on its way (the 2 s poll, a look at the page again, the test's own refresh).
    let answer!: (value: SlackOverview) => void;
    const inFlight = client
      .fetchQuery({
        queryKey: slackKeys.overview,
        queryFn: () => new Promise<SlackOverview>((resolve) => (answer = resolve)),
        staleTime: 0,
      })
      .catch(() => undefined);
    await Promise.resolve();

    // The administrator removes the tokens; the answer of the write is shown at once.
    const removed = slackOverview({ allowedEmails: null });
    applySlackOverview(removed, client);
    expect(client.getQueryData<SlackOverview>(slackKeys.overview)).toEqual(removed);

    // The read the server answered BEFORE the removal arrives only now.
    answer(slackConnected());
    await inFlight;

    expect(client.getQueryData<SlackOverview>(slackKeys.overview)).toEqual(removed);
    expect(client.getQueryState(slackKeys.overview)?.fetchStatus).toBe('idle');
  });

  it('writes the answer when nothing is being read', () => {
    const client = new QueryClient();
    applySlackOverview(slackConnected(), client);
    expect(client.getQueryData<SlackOverview>(slackKeys.overview)?.state).toBe('connected');
  });
});
