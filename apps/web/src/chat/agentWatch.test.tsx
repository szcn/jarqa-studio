import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '../i18n';
import type { ActiveAgent, ActivityLine, FocusSuggestion, ViewScope } from '../viewmodel';
import { ACTIVITY_PAGE, ActivityFeed } from './ActivityFeed';
import { AgentWatchBar } from './AgentWatchBar';
import {
  MAX_WATCHED,
  useAgentWatch,
  useWatchedFocus,
  watchedFocus,
  watchScope,
} from './agentWatch';

/** The view model is W1's; here it is a table the test fills, read through the fixed signatures. */
const model = vi.hoisted(() => ({
  agents: [] as ActiveAgent[],
  lines: [] as ActivityLine[],
  scopes: [] as ViewScope[],
  focus: null as ((scope: ViewScope) => FocusSuggestion | null) | null,
}));

vi.mock('../viewmodel', () => ({
  useActiveAgents: () => model.agents,
  useActivity: (scope: ViewScope, limit?: number) => {
    model.scopes.push(scope);
    const own = model.lines.filter(
      (line) =>
        (scope.runId === undefined || scope.runId === null || line.runId === scope.runId) &&
        (scope.agentId === undefined || scope.agentId === null || line.agentId === scope.agentId),
    );
    return limit === undefined ? own : own.slice(-limit);
  },
  useFocusSuggestion: (scope: ViewScope) => model.focus?.(scope) ?? null,
}));

const line = (id: string, agentId: string, runId: string, text: string): ActivityLine => ({
  id,
  at: new Date(Date.UTC(2026, 11, 19, 10, 0, Number(id))).toISOString(),
  agentId,
  runId,
  text,
  tone: 'info',
  raw: { type: 'tool.started', id },
});

beforeEach(() => {
  model.agents = [
    { agentId: 'ui-ajani', runId: 'run-a', state: 'running' },
    { agentId: 'api-ajani', runId: 'run-b', state: 'waiting_for_input' },
  ];
  model.lines = [
    line('1', 'ui-ajani', 'run-a', 'Sayfada işlem yapıyor'),
    line('2', 'api-ajani', 'run-b', 'API isteği gönderiyor'),
    line('3', 'ui-ajani', 'run-a', 'Ekran görüntüsü alıyor'),
  ];
  model.scopes = [];
  model.focus = null;
  useAgentWatch.setState({ watched: {} });
});

function Screen() {
  return (
    <>
      <AgentWatchBar conversationId="c1" />
      <ActivityFeed conversationId="c1" />
    </>
  );
}
const texts = () =>
  within(screen.getByTestId('activity-feed'))
    .getAllByRole('listitem')
    .map((item) => item.querySelector('p')!.textContent);

describe('watch scope', () => {
  it('is the whole conversation, or one agent in its run', () => {
    expect(watchScope('c1', null)).toEqual({ conversationId: 'c1' });
    expect(watchScope('c1', { agentId: 'ui-ajani', runId: 'run-a' })).toEqual({
      conversationId: 'c1',
      runId: 'run-a',
      agentId: 'ui-ajani',
    });
  });

  it('remembers the choice per conversation, for a bounded number of conversations', () => {
    const { watch } = useAgentWatch.getState();
    for (let index = 0; index < MAX_WATCHED + 5; index += 1) {
      watch(`c${index}`, { agentId: 'a', runId: null });
    }
    const ids = Object.keys(useAgentWatch.getState().watched);
    expect(ids).toHaveLength(MAX_WATCHED);
    expect(ids).not.toContain('c0');
    watch('c10', null);
    expect(useAgentWatch.getState().watched.c10).toBeUndefined();
  });
});

describe('following one agent', () => {
  it('lists every working agent and shows all activity, newest first, until one is chosen', () => {
    render(<Screen />);
    const agents = within(screen.getByTestId('agent-watch')).getAllByRole('listitem');
    expect(agents.map((item) => item.getAttribute('data-agent'))).toEqual([
      'ui-ajani',
      'api-ajani',
    ]);
    expect(agents[1]!.textContent).toContain(t('context.agents.state.waiting_for_input'));
    expect(texts()).toEqual([
      'Ekran görüntüsü alıyor',
      'API isteği gönderiyor',
      'Sayfada işlem yapıyor',
    ]);
    expect(screen.queryByTestId('agent-watch-status')).toBeNull();
  });

  it('narrows the activity to the chosen agent; the other run cannot take the list over', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Screen />);
    const [first] = screen.getAllByTestId('agent-watch-toggle');
    expect(first!.textContent).toBe(t('context.agents.watch'));
    await user.click(first!);

    expect(first!.getAttribute('aria-pressed')).toBe('true');
    expect(model.scopes.at(-1)).toEqual({
      conversationId: 'c1',
      runId: 'run-a',
      agentId: 'ui-ajani',
    });
    expect(texts()).toEqual(['Ekran görüntüsü alıyor', 'Sayfada işlem yapıyor']);
    expect(screen.getByTestId('agent-watch-status').textContent).toContain(
      t('context.agents.watching', { agent: 'ui-ajani' }),
    );

    // An event of the other run arrives: it is outside the scope and never shown.
    model.lines = [...model.lines, line('4', 'api-ajani', 'run-b', 'Koşu bitti')];
    rerender(<Screen />);
    expect(texts()).not.toContain('Koşu bitti');

    await user.click(screen.getByTestId('agent-watch-all'));
    expect(texts()).toContain('Koşu bitti');
    expect(useAgentWatch.getState().watched).toEqual({});
  });

  it('keeps naming a followed agent that stopped, with the way back to everything', async () => {
    useAgentWatch.getState().watch('c1', { agentId: 'ui-ajani', runId: 'run-a' });
    model.agents = [model.agents[1]!];
    render(<Screen />);
    const status = screen.getByTestId('agent-watch-status');
    expect(status.getAttribute('data-active')).toBe('false');
    expect(status.textContent).toContain(t('context.agents.watchingIdle', { agent: 'ui-ajani' }));
    expect(screen.getByTestId('agent-watch-all')).toBeTruthy();
  });

  it('asks for the focus suggestion of the followed agent only', () => {
    const seen: ViewScope[] = [];
    model.focus = (scope) => {
      seen.push(scope);
      return null;
    };
    function Probe() {
      useWatchedFocus('c1');
      return null;
    }
    useAgentWatch.getState().watch('c1', { agentId: 'api-ajani', runId: 'run-b' });
    render(<Probe />);
    expect(seen.at(-1)).toEqual({ conversationId: 'c1', runId: 'run-b', agentId: 'api-ajani' });
  });

  it('K-451: asks for a focus without questions while they are pinned in the chat, and only then', () => {
    const seen: ViewScope[] = [];
    model.focus = (scope) => {
      seen.push(scope);
      return null;
    };
    function Probe({ pinned }: { pinned: boolean }) {
      useWatchedFocus('c1', pinned);
      return null;
    }
    useAgentWatch.getState().watch('c1', { agentId: 'api-ajani', runId: 'run-b' });
    const { rerender } = render(<Probe pinned />);
    // Both reads: the conversation's and the followed agent's.
    expect(seen).toEqual([
      { conversationId: 'c1', questionsInChat: true },
      { conversationId: 'c1', runId: 'run-b', agentId: 'api-ajani', questionsInChat: true },
    ]);
    seen.length = 0;
    rerender(<Probe pinned={false} />);
    expect(seen).toEqual([
      { conversationId: 'c1' },
      { conversationId: 'c1', runId: 'run-b', agentId: 'api-ajani' },
    ]);
  });

  it('K-451: names the questions that got no card in the chat, so the view model suggests those', () => {
    const seen: ViewScope[] = [];
    model.focus = (scope) => {
      seen.push(scope);
      return null;
    };
    function Probe({ released }: { released: string[] }) {
      useWatchedFocus('c1', true, released);
      return null;
    }
    const { rerender } = render(<Probe released={['q2']} />);
    expect(seen).toEqual([
      { conversationId: 'c1', questionsInChat: true, releasedQuestions: ['q2'] },
      { conversationId: 'c1', questionsInChat: true, releasedQuestions: ['q2'] },
    ]);
    seen.length = 0;
    rerender(<Probe released={[]} />);
    expect(seen).toEqual([
      { conversationId: 'c1', questionsInChat: true },
      { conversationId: 'c1', questionsInChat: true },
    ]);
  });

  it("keeps another agent's question in front while one agent is followed", () => {
    const question: FocusSuggestion = {
      kind: 'question',
      panel: 'user_input_request',
      target: { questionId: 'q-orch', conversationId: 'c1' },
      priority: 100,
      reason: 'Soru',
      at: '',
      sourceSequence: 9,
    };
    const step: FocusSuggestion = {
      kind: 'api_step',
      panel: 'api_inspector',
      target: { runId: 'run-b', stepId: 's1' },
      priority: 60,
      reason: 'API',
      at: '',
      sourceSequence: 8,
    };
    // The followed agent's scope does not see the orchestrator's question; the conversation does.
    model.focus = (scope) => (scope.agentId === undefined ? question : step);
    let got: FocusSuggestion | null = null;
    function Probe() {
      got = useWatchedFocus('c1');
      return null;
    }
    useAgentWatch.getState().watch('c1', { agentId: 'api-ajani', runId: 'run-b' });
    render(<Probe />);
    expect(got).toBe(question);
    // Without a question the followed agent's suggestion stands.
    expect(watchedFocus(step, step)).toBe(step);
    expect(watchedFocus(null, null)).toBeNull();
    expect(watchedFocus(step, { ...step, kind: 'failed_assertion' })).toBe(step);
  });

  it('says so when no agent works and nothing happened', () => {
    model.agents = [];
    model.lines = [];
    render(<Screen />);
    expect(screen.getByTestId('agent-watch-empty').textContent).toBe(t('context.agents.none'));
    expect(screen.getByTestId('activity-feed-empty').textContent).toBe(t('context.activity.empty'));
  });
});

describe('activity feed', () => {
  it('draws a page of a long activity and the raw event only when it is opened', async () => {
    const user = userEvent.setup();
    model.lines = Array.from({ length: 130 }, (_, index) =>
      line(String(index), 'ui-ajani', 'run-a', `İşlem ${index}`),
    );
    render(<ActivityFeed conversationId="c1" />);
    expect(texts()).toHaveLength(ACTIVITY_PAGE);
    expect(texts()[0]).toBe('İşlem 129');
    expect(screen.queryByTestId('activity-raw')).toBeNull();

    await user.click(screen.getAllByText(t('context.activity.raw'))[0]!);
    expect(screen.getByTestId('activity-raw').textContent).toContain('"tool.started"');

    await user.click(screen.getByTestId('activity-older'));
    expect(texts()).toHaveLength(ACTIVITY_PAGE * 2);
  });
});
