import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runScript, viewEvent, viewEvents } from '../test/viewmodel';
import { useActiveAgents, useActivity, useFocusSuggestion, useSyncNeeded } from './index';
import { dispatchViewModel, resetViewModel, watchedScopes } from './store';

beforeEach(() => resetViewModel());
afterEach(() => resetViewModel());

const feed = (...events: Parameters<typeof dispatchViewModel>[0][]) =>
  act(() => {
    for (const action of events) dispatchViewModel(action);
  });

describe('view model hooks', () => {
  it('suggest a focus that keeps its identity until its content changes', () => {
    const { result } = renderHook(() => useFocusSuggestion({ conversationId: 'c1' }));
    expect(result.current).toBeNull();
    const events = viewEvents(1, runScript({ steps: 2 }));
    feed({ type: 'events', events: events.slice(0, 8) });
    const first = result.current;
    expect(first).toMatchObject({ kind: 'ui_step', panel: 'live_browser', priority: 60 });
    expect(typeof first?.reason).toBe('string');
    expect(first?.reason).toBe('Tarayıcıda adım yürütülüyor');

    // An assertion that passed, evidence, another conversation: nothing to refocus on.
    feed(
      { type: 'events', events: events.slice(8, 10) },
      { type: 'events', events: viewEvents(900, runScript({ conversationId: 'c2', runId: 'x' })) },
    );
    expect(result.current).toBe(first);

    feed({ type: 'events', events: events.slice(10) });
    expect(result.current).toMatchObject({ kind: 'api_step', panel: 'api_inspector' });
  });

  it('watch their scope while mounted', () => {
    const focus = renderHook(() => useFocusSuggestion({ conversationId: 'c1', runId: 'run-1' }));
    const lines = renderHook(() => useActivity({ conversationId: null, runId: 'run-7' }));
    const none = renderHook(() => useActiveAgents({ conversationId: null }));
    expect(watchedScopes().sort()).toEqual(['c:c1', 'r:run-7']);
    focus.unmount();
    lines.unmount();
    none.unmount();
    expect(watchedScopes()).toEqual([]);
  });

  it('list the activity of the scope, limited, and the agents at work', () => {
    const activity = renderHook(
      ({ limit }: { limit?: number }) => useActivity({ conversationId: 'c1' }, limit),
      { initialProps: {} },
    );
    const agents = renderHook(() => useActiveAgents({ conversationId: 'c1' }));
    expect(activity.result.current).toEqual([]);
    expect(agents.result.current).toEqual([]);

    feed({ type: 'events', events: viewEvents(1, runScript({ steps: 3 })) });
    const all = activity.result.current;
    expect(all.length).toBeGreaterThan(10);
    expect(all[0]).toMatchObject({
      text: 'Çalışmaya başladı',
      tone: 'ai',
      agentId: 'ornek-ui-ajani',
    });
    expect(agents.result.current).toEqual([
      { agentId: 'ornek-ui-ajani', runId: 'run-1', state: 'running', agentRunId: 'agent-run-1' },
    ]);
    const agentsBefore = agents.result.current;

    // An event without a line (a tool that completed) changes neither list.
    feed({
      type: 'event',
      event: viewEvent(800, {
        type: 'skill.changed',
        payload: { name: 'ornek-skill', revision: 3 },
      }),
    });
    expect(activity.result.current).toBe(all);
    expect(agents.result.current).toBe(agentsBefore);

    activity.rerender({ limit: 4 });
    expect(activity.result.current).toEqual(all.slice(-4));
  });

  it('say when a sync is needed', () => {
    const { result } = renderHook(() => useSyncNeeded());
    expect(result.current).toBe(false);
    feed({
      type: 'events',
      events: [viewEvents(1, runScript())[0]!, viewEvents(1, runScript())[4]!],
    });
    expect(result.current).toBe(true);
    feed({ type: 'synced', upTo: 5 });
    expect(result.current).toBe(false);
  });
});
