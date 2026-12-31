import type { ExecutionEvent } from '@studio/contracts';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it } from 'vitest';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { appBuildsOverview } from '../test/appBuilds';
import { runEvent } from '../test/runs';
import { appBuildKeys, applyTokenStatus, startAppBuildSync } from './appBuildsQueries';
import { definitionKeys, staleKeysForEvent } from './definitionQueries';
import { runKeys, staleRunKeysForEvent } from './runQueries';

const changed = (agentRunId: string | null = 'agent-run-1') =>
  runEvent({
    type: 'app.build.changed',
    payload: {
      appBuildId: 'app-build-1',
      agentRunId,
      conversationId: 'c1',
      state: 'finished',
      code: 'kuruldu',
    },
  });

function sync(client: QueryClient) {
  const listeners = {
    event: (_event: ExecutionEvent) => {},
    gap: () => {},
    boot: () => {},
  };
  const stop = startAppBuildSync(
    {
      onEvent: (listener) => {
        listeners.event = listener;
        return () => void (listeners.event = () => {});
      },
      onSyncNeeded: (listener) => {
        listeners.gap = listener as () => void;
        return () => {};
      },
      onBootChanged: (listener) => {
        listeners.boot = listener as () => void;
        return () => {};
      },
    },
    client,
  );
  return {
    emit: (event: ExecutionEvent) => listeners.event(event),
    gap: () => listeners.gap(),
    boot: () => listeners.boot(),
    stop,
  };
}

afterEach(() => useConnection.setState(initialConnectionState));

describe('app.build.changed', () => {
  it('makes the agent run (the chat card) and every open run detail stale', () => {
    expect(staleKeysForEvent(changed())).toEqual([definitionKeys.run('agent-run-1')]);
    expect(staleKeysForEvent(changed(null))).toEqual([]);
    // The event does not name the test run, so the details' common prefix is named.
    expect(staleRunKeysForEvent(changed())).toEqual([runKeys.details]);
    expect(runKeys.detail('run-1').slice(0, runKeys.details.length)).toEqual([...runKeys.details]);
  });

  it('makes the overview stale; so do a gap in the events and another server process', () => {
    const client = new QueryClient();
    const stale = () => client.getQueryState(appBuildKeys.overview)?.isInvalidated;
    const reset = () => client.setQueryData(appBuildKeys.overview, appBuildsOverview());
    const monitor = sync(client);

    reset();
    monitor.emit(runEvent({ type: 'run.created', payload: { runId: 'r', conversationId: 'c1' } }));
    expect(stale()).toBe(false);
    monitor.emit(changed());
    expect(stale()).toBe(true);
    reset();
    monitor.gap();
    expect(stale()).toBe(true);
    reset();
    monitor.boot();
    expect(stale()).toBe(true);
    reset();
    monitor.stop();
    monitor.emit(changed());
    expect(stale()).toBe(false);
  });
});

describe('applyTokenStatus', () => {
  it('folds only the status into the overview and reads it again', () => {
    const client = new QueryClient();
    client.setQueryData(appBuildKeys.overview, appBuildsOverview({ tokenStored: false }));
    applyTokenStatus({ tokenStored: true }, client);
    expect(client.getQueryData(appBuildKeys.overview)).toEqual(appBuildsOverview());
    expect(client.getQueryState(appBuildKeys.overview)?.isInvalidated).toBe(true);
  });

  it('invents no overview when none was read', () => {
    const client = new QueryClient();
    applyTokenStatus({ tokenStored: true }, client);
    expect(client.getQueryData(appBuildKeys.overview)).toBeUndefined();
  });
});
