import type { ExecutionEvent, ExecutionEventInput } from '@studio/contracts';
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import {
  knowledgeDocument,
  knowledgeHealth,
  knowledgeList,
  knowledgeRun,
  RUN_ID,
  SOURCE_ID,
} from '../test/knowledge';
import { viewEvent } from '../test/viewmodel';
import { knowledgeApi } from './knowledge';
import {
  dropKnowledgeDocumentContent,
  knowledgeKeys,
  staleKnowledgeKeysForEvent,
  startKnowledgeSync,
  useKnowledgeDocumentContent,
  useKnowledgeDocuments,
  useKnowledgeHealth,
  useKnowledgeSources,
} from './knowledgeQueries';
import { queryClient } from './queries';

function fakeMonitor() {
  const listeners = {
    event: new Set<(event: ExecutionEvent) => void>(),
    sync: new Set<() => void>(),
    boot: new Set<() => void>(),
  };
  const subscribe =
    <T,>(set: Set<T>) =>
    (listener: T) => {
      set.add(listener);
      return () => void set.delete(listener);
    };
  return {
    listeners,
    monitor: {
      onEvent: subscribe(listeners.event),
      onSyncNeeded: subscribe(listeners.sync),
      onBootChanged: subscribe(listeners.boot),
    } as unknown as Parameters<typeof startKnowledgeSync>[0],
    emit: (value: ExecutionEvent) => listeners.event.forEach((listener) => listener(value)),
  };
}

const event = (input: ExecutionEventInput) => viewEvent(1, input);
const syncChanged = event({
  type: 'knowledge.sync.changed',
  payload: { runId: RUN_ID, sourceId: SOURCE_ID, status: 'running', done: 1, total: 3, failed: 0 },
});
/** An event of another family: only its type matters here. */
const OTHER_EVENT = {
  ...syncChanged,
  type: 'skill.changed',
  payload: {},
} as unknown as ExecutionEvent;
const REF = { sourceId: SOURCE_ID, documentId: 'markdown/favoriler/kurallar.md' };
const TEXT = {
  documentId: REF.documentId,
  bank: 'jqs-kb',
  text: 'parola: hunter2',
  truncated: false,
};
const online = () =>
  useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' });

beforeEach(online);
afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
  useConnection.setState(initialConnectionState);
});

describe('knowledge hooks', () => {
  it('reads health always, the sources only once the module is known to be on', async () => {
    vi.spyOn(knowledgeApi, 'health').mockResolvedValue(knowledgeHealth());
    const list = vi.spyOn(knowledgeApi.sources, 'list').mockResolvedValue(knowledgeList());
    const health = renderHook(() => useKnowledgeHealth());
    await waitFor(() => expect(health.result.current.data?.enabled).toBe(true));

    const sources = renderHook(
      ({ enabled }: { enabled: boolean }) => useKnowledgeSources(enabled),
      {
        initialProps: { enabled: false },
      },
    );
    expect(sources.result.current.fetchStatus).toBe('idle');
    expect(list).not.toHaveBeenCalled();
    sources.rerender({ enabled: true });
    await waitFor(() => expect(sources.result.current.data).toEqual(knowledgeList()));
  });

  it('pages the documents of a source with the last id of the page', async () => {
    const list = vi
      .spyOn(knowledgeApi.documents, 'list')
      .mockResolvedValueOnce({
        items: [knowledgeDocument()],
        next: 'markdown/favoriler/kurallar.md',
      })
      .mockResolvedValueOnce({
        items: [knowledgeDocument({ documentId: 'markdown/favoriler/z.md' })],
        next: null,
      });
    const { result } = renderHook(() => useKnowledgeDocuments(SOURCE_ID));
    await waitFor(() => expect(result.current.hasNextPage).toBe(true));
    expect(list.mock.calls[0]![0]).toEqual({ sourceId: SOURCE_ID, limit: 100 });
    await result.current.fetchNextPage();
    await waitFor(() => expect(result.current.data?.pages).toHaveLength(2));
    expect(list.mock.calls[1]![0]).toEqual({
      sourceId: SOURCE_ID,
      limit: 100,
      after: 'markdown/favoriler/kurallar.md',
    });
    expect(result.current.hasNextPage).toBe(false);
  });
});

describe('document text is read on demand and not kept (#249)', () => {
  it('reads nothing without an open preview, and forgets the text when the preview closes', async () => {
    const content = vi.spyOn(knowledgeApi.documents, 'content').mockResolvedValue(TEXT);
    const { result, rerender, unmount } = renderHook(
      ({ ref }: { ref: typeof REF | null }) => useKnowledgeDocumentContent(ref),
      { initialProps: { ref: null as typeof REF | null } },
    );
    expect(result.current.fetchStatus).toBe('idle');
    expect(content).not.toHaveBeenCalled();

    rerender({ ref: REF });
    await waitFor(() => expect(result.current.data).toEqual(TEXT));
    expect(content).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData(knowledgeKeys.contentOf(REF))).toEqual(TEXT);

    // Closed: no observer, gcTime 0. The text is gone from the cache, not merely stale.
    unmount();
    dropKnowledgeDocumentContent();
    await waitFor(() =>
      expect(queryClient.getQueryCache().findAll({ queryKey: knowledgeKeys.content })).toEqual([]),
    );
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain('hunter2');
  });

  it('is removed by gcTime alone once nothing shows it', async () => {
    vi.spyOn(knowledgeApi.documents, 'content').mockResolvedValue(TEXT);
    const { result, unmount } = renderHook(() => useKnowledgeDocumentContent(REF));
    await waitFor(() => expect(result.current.data).toEqual(TEXT));
    unmount();
    await waitFor(() =>
      expect(queryClient.getQueryCache().findAll({ queryKey: knowledgeKeys.content })).toEqual([]),
    );
  });

  it('is never re-read by an event, a reconnect or another server process', async () => {
    const content = vi.spyOn(knowledgeApi.documents, 'content').mockResolvedValue(TEXT);
    vi.spyOn(knowledgeApi.sources, 'list').mockResolvedValue(knowledgeList());
    const { listeners, monitor, emit } = fakeMonitor();
    const stop = startKnowledgeSync(monitor, queryClient);
    const { result } = renderHook(() => useKnowledgeDocumentContent(REF));
    await waitFor(() => expect(result.current.data).toEqual(TEXT));
    emit(syncChanged);
    listeners.sync.forEach((listener) => listener());
    listeners.boot.forEach((listener) => listener());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(content).toHaveBeenCalledTimes(1);
    stop();
  });
});

describe('knowledge.* events', () => {
  it('names what an event made stale: ids only, never document text', () => {
    expect(staleKnowledgeKeysForEvent(syncChanged)).toEqual([
      knowledgeKeys.runs,
      knowledgeKeys.sources,
      knowledgeKeys.documentsOf(SOURCE_ID),
    ]);
    expect(
      staleKnowledgeKeysForEvent(
        event({
          type: 'knowledge.source.changed',
          payload: { sourceId: SOURCE_ID, deleted: true },
        }),
      ),
    ).toEqual([knowledgeKeys.sources, knowledgeKeys.runs, knowledgeKeys.documentsOf(SOURCE_ID)]);
    expect(
      staleKnowledgeKeysForEvent(event({ type: 'knowledge.profile.changed', payload: {} })),
    ).toEqual([knowledgeKeys.health]);
    expect(staleKnowledgeKeysForEvent(OTHER_EVENT)).toEqual([]);
  });

  it('reads the runs and the sources again on a sync event', async () => {
    const runs = vi
      .spyOn(knowledgeApi.runs, 'list')
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValue({ items: [knowledgeRun()] });
    const { monitor, emit } = fakeMonitor();
    const stop = startKnowledgeSync(monitor, queryClient);
    const { useKnowledgeRuns } = await import('./knowledgeQueries');
    const { result } = renderHook(() => useKnowledgeRuns(true));
    await waitFor(() => expect(result.current.data).toEqual({ items: [] }));
    emit(syncChanged);
    await waitFor(() => expect(result.current.data).toEqual({ items: [knowledgeRun()] }));
    expect(runs).toHaveBeenCalledTimes(2);
    // An event of another family reads nothing again.
    emit(OTHER_EVENT);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runs).toHaveBeenCalledTimes(2);
    stop();
  });

  it('drops a read that is on its way before asking again, so an old answer cannot land last', async () => {
    // The first read hangs (it was started before the event); the second answers.
    const signals: AbortSignal[] = [];
    const list = vi.spyOn(knowledgeApi.sources, 'list').mockImplementation((read) => {
      signals.push(read!.signal!);
      if (signals.length === 1)
        return new Promise((_resolve, reject) => {
          read!.signal!.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        });
      return Promise.resolve(knowledgeList());
    });
    const { monitor, emit } = fakeMonitor();
    const stop = startKnowledgeSync(monitor, queryClient);
    const { result } = renderHook(() => useKnowledgeSources(true));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    emit(
      event({ type: 'knowledge.source.changed', payload: { sourceId: SOURCE_ID, deleted: false } }),
    );
    await waitFor(() => expect(result.current.data).toEqual(knowledgeList()));
    expect(signals[0]!.aborted).toBe(true);
    expect(list).toHaveBeenCalledTimes(2);
    stop();
  });
});
