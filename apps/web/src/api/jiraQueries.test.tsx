import type { ExecutionEvent, ExecutionEventInput } from '@studio/contracts';
import { QueryClient } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { jiraConnection, jiraRead } from '../test/jira';
import { viewEvent } from '../test/viewmodel';
import { ApiClientError } from './client';
import { jiraApi } from './jira';
import {
  applyJiraConnection,
  dropJiraConnection,
  jiraKeys,
  staleJiraKeysForEvent,
  startJiraSync,
  useJiraConnections,
  useJiraFields,
  useJiraProjects,
  useRunJiraLink,
} from './jiraQueries';
import { queryClient } from './queries';
import { runKeys } from './runQueries';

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
    } as unknown as Parameters<typeof startJiraSync>[0],
    emit: (value: ExecutionEvent) => listeners.event.forEach((listener) => listener(value)),
  };
}

const event = (input: ExecutionEventInput) => viewEvent(1, input);
const online = () =>
  useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' });
const LIST = { items: [jiraConnection()], secureStoreAvailable: true, testMode: false };

beforeEach(online);
afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
});

describe('jira hooks', () => {
  it('reads the connections while online and stays idle while offline', async () => {
    const list = vi.spyOn(jiraApi.connections, 'list').mockResolvedValue(LIST);
    useConnection.setState({ ...initialConnectionState, health: 'failed' });
    const { result } = renderHook(() => useJiraConnections());
    expect(result.current.fetchStatus).toBe('idle');
    expect(list).not.toHaveBeenCalled();
    online();
    await waitFor(() => expect(result.current.data).toEqual(LIST));
  });

  it('does not ask Jira for fields until asked', async () => {
    const fields = vi.spyOn(jiraApi.connections, 'fields').mockResolvedValue({ items: [] });
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useJiraFields('jc-1', enabled),
      { initialProps: { enabled: false } },
    );
    expect(result.current.fetchStatus).toBe('idle');
    expect(fields).not.toHaveBeenCalled();
    rerender({ enabled: true });
    await waitFor(() => expect(result.current.data).toEqual({ items: [] }));
    expect(fields).toHaveBeenCalledTimes(1);
  });

  it('does not ask Jira for projects until asked', async () => {
    const answer = { items: [{ key: 'DEMO', id: '10000', name: 'Demo' }], truncated: false };
    const projects = vi.spyOn(jiraApi.connections, 'projects').mockResolvedValue(answer);
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useJiraProjects('jc-1', enabled),
      { initialProps: { enabled: false } },
    );
    expect(result.current.fetchStatus).toBe('idle');
    expect(projects).not.toHaveBeenCalled();
    rerender({ enabled: true });
    await waitFor(() => expect(result.current.data).toEqual(answer));
    expect(projects).toHaveBeenCalledTimes(1);
    // Below the connection: a connection change or a delete takes it along.
    expect(jiraKeys.projects('jc-1').slice(0, 4)).toEqual(jiraKeys.connection('jc-1'));
  });

  it('answers null for a run without a linked issue (404) and fails for anything else', async () => {
    const link = vi
      .spyOn(jiraApi.runs, 'link')
      .mockRejectedValueOnce(new ApiClientError('api', 'yok', { status: 404, code: 'not_found' }));
    const none = renderHook(() => useRunJiraLink('run-1'));
    await waitFor(() => expect(none.result.current.isSuccess).toBe(true));
    expect(none.result.current.data).toBeNull();

    link.mockRejectedValueOnce(new ApiClientError('http', 'HTTP 502', { status: 502 }));
    const failed = renderHook(() => useRunJiraLink('run-2'));
    await waitFor(() => expect(failed.result.current.isError).toBe(true));
  });
});

describe('jira cache folds', () => {
  it('replaces or appends a connection and drops a deleted one', () => {
    const client = new QueryClient();
    client.setQueryData(jiraKeys.connectionList, LIST);
    applyJiraConnection(jiraConnection('jc-1', { state: 'forbidden' }), client);
    applyJiraConnection(jiraConnection('jc-2'), client);
    const items = () =>
      client
        .getQueryData<typeof LIST>(jiraKeys.connectionList)!
        .items.map((item) => [item.id, item.status.state]);
    expect(items()).toEqual([
      ['jc-1', 'forbidden'],
      ['jc-2', 'connected'],
    ]);
    client.setQueryData(jiraKeys.fields('jc-1'), { items: [] });
    dropJiraConnection('jc-1', client);
    expect(items()).toEqual([['jc-2', 'connected']]);
    expect(client.getQueryData(jiraKeys.fields('jc-1'))).toBeUndefined();
  });

  it('reads the list again when there is none to fold into', () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    applyJiraConnection(jiraConnection(), client);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: jiraKeys.connectionList });
    expect(client.getQueryData(jiraKeys.connectionList)).toBeUndefined();
  });
});

describe('jira sync', () => {
  it('names what each jira.* event made stale', () => {
    expect(
      staleJiraKeysForEvent(
        event({
          type: 'jira.connection.changed',
          payload: { connectionId: 'jc-1', deleted: false },
        }),
      ),
    ).toEqual([jiraKeys.connections]);
    const read = {
      readId: 'jr-1',
      connectionId: 'jc-1',
      issueKey: 'DEMO-1',
      changedSincePrevious: true,
    };
    expect(
      staleJiraKeysForEvent(
        event({ type: 'jira.issue.read', payload: { ...read, conversationId: 'c1' } }),
      ),
    ).toEqual([jiraKeys.issueReads('jc-1', 'DEMO-1'), jiraKeys.runs, jiraKeys.conversation('c1')]);
    expect(
      staleJiraKeysForEvent(
        event({ type: 'jira.issue.read', payload: { ...read, conversationId: null } }),
      ),
    ).toEqual([jiraKeys.issueReads('jc-1', 'DEMO-1'), jiraKeys.runs]);
    expect(
      staleJiraKeysForEvent(
        event({
          type: 'jira.context.changed',
          payload: { conversationId: 'c1', focusChange: { from: 'DEMO-1', to: 'DEMO-2' } },
        }),
      ),
    ).toEqual([jiraKeys.conversation('c1')]);
    expect(
      staleJiraKeysForEvent(
        event({
          type: 'jira.run.linked',
          payload: { runId: 'run-1', readId: 'jr-1', issueKey: 'DEMO-1' },
        }),
      ),
    ).toEqual([jiraKeys.run('run-1'), jiraKeys.conversations, jiraKeys.regressions, runKeys.lists]);
    expect(
      staleJiraKeysForEvent(
        event({
          type: 'jira.defect.changed',
          payload: { draftId: 'jd-1', runId: 'run-1', status: 'cancelled' },
        }),
      ),
    ).toEqual([jiraKeys.draft('jd-1'), jiraKeys.draftLists]);
    expect(
      staleJiraKeysForEvent(
        event({
          type: 'jira.write.changed',
          payload: { approvalId: 'ja-1', draftId: 'jd-1', status: 'ambiguous' },
        }),
      ),
    ).toEqual([jiraKeys.draft('jd-1'), jiraKeys.draftLists]);
    expect(
      staleJiraKeysForEvent(
        event({ type: 'conversation.updated', payload: { conversationId: 'c1' } }),
      ),
    ).toEqual([]);
  });

  it('invalidates on events, everything on a gap or a new boot, and stops', () => {
    const client = new QueryClient();
    const { monitor, emit, listeners } = fakeMonitor();
    client.setQueryData(jiraKeys.connectionList, LIST);
    client.setQueryData(jiraKeys.fields('jc-1'), { items: [] });
    client.setQueryData(jiraKeys.approvals('jd-1'), { items: [] });
    client.setQueryData(jiraKeys.read('jr-1'), jiraRead());
    const stale = (key: readonly unknown[]) => client.getQueryState(key)!.isInvalidated;
    const stop = startJiraSync(monitor, client);

    emit(event({ type: 'conversation.updated', payload: { conversationId: 'c1' } }));
    expect(stale(jiraKeys.connectionList)).toBe(false);

    emit(
      event({
        type: 'jira.connection.changed',
        payload: { connectionId: 'jc-1', deleted: false },
      }),
    );
    expect(stale(jiraKeys.connectionList)).toBe(true);
    expect(stale(jiraKeys.fields('jc-1'))).toBe(true);
    expect(stale(jiraKeys.approvals('jd-1'))).toBe(false);

    emit(
      event({
        type: 'jira.write.changed',
        payload: { approvalId: 'ja-1', draftId: 'jd-1', status: 'consumed' },
      }),
    );
    expect(stale(jiraKeys.approvals('jd-1'))).toBe(true);
    expect(stale(jiraKeys.read('jr-1'))).toBe(false);

    listeners.sync.forEach((listener) => listener());
    expect(stale(jiraKeys.read('jr-1'))).toBe(true);

    client.setQueryData(jiraKeys.read('jr-1'), jiraRead());
    expect(stale(jiraKeys.read('jr-1'))).toBe(false);
    listeners.boot.forEach((listener) => listener());
    expect(stale(jiraKeys.read('jr-1'))).toBe(true);

    stop();
    expect(listeners.event.size + listeners.sync.size + listeners.boot.size).toBe(0);
  });
});
