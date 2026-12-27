import { describe, expect, it } from 'vitest';
import { apiError, call, json, withFetch } from '../test/fetch';
import { runScript, viewEvents } from '../test/viewmodel';
import { createEventLogApi } from './eventLog';

const apiWith = withFetch(createEventLogApi);

describe('event log api', () => {
  it('reads one page of a scope with a GET', async () => {
    const items = viewEvents(1, runScript({ steps: 1 }));
    const { api, fetch } = apiWith(() =>
      json({ items, lastSequence: 40, hasMore: false, resyncRequired: false }),
    );
    const page = await api.page('conversation', 'c 1', { after: 7 });
    expect(page.items).toEqual(items);
    expect(page).toMatchObject({ lastSequence: 40, hasMore: false, resyncRequired: false });
    expect(call(fetch).url).toBe('/api/event-log?scope=conversation&id=c+1&after=7&limit=500');
    expect(call(fetch).method).toBe('GET');
  });

  it('leaves out an event it cannot read instead of failing the page', async () => {
    const [first] = viewEvents(1, runScript({ steps: 0 }));
    const { api } = apiWith(() =>
      json({
        items: [first, { ...first, sequence: 2, id: 'ev-x', type: 'future.event', payload: {} }],
        lastSequence: 2,
        hasMore: true,
        resyncRequired: false,
      }),
    );
    const page = await api.page('run', 'run-1');
    expect(page.items).toEqual([first]);
    expect(page.hasMore).toBe(true);
  });

  it('throws an unknown scope id and a page that is not a page', async () => {
    await expect(
      apiWith(() => apiError(404, 'not_found')).api.page('run', 'x'),
    ).rejects.toMatchObject({ status: 404 });
    await expect(apiWith(() => json({ items: 'x' })).api.page('run', 'x')).rejects.toMatchObject({
      kind: 'invalid_response',
    });
  });
});
