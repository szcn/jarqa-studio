import { render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { definitionKeys } from '../api/definitionQueries';
import { queryClient } from '../api/queries';
import { TooltipProvider } from '../ds';
import { assistantMessage, resetChat, seedConversation, userMessage } from '../test/chat';
import { agentSummary } from '../test/definitions';
import { groupParts } from './MessageItem';
import { MessageList } from './MessageList';

/* K-451 (design 11): whose message it is, and tool calls as pills. Nothing the data lacks. */
const tool = (toolUseId: string, status: 'running' | 'succeeded' | 'failed' | 'denied') =>
  ({ type: 'tool_activity', toolUseId, tool: 'browser.open', summary: '', status }) as const;

function mount() {
  render(
    <TooltipProvider>
      <MessageList conversationId="c1" onRetryPending={() => {}} onDiscardPending={() => {}} />
    </TooltipProvider>,
  );
  return screen.getAllByTestId('message');
}

afterEach(() => {
  resetChat();
  queryClient.clear();
});

describe('message texture (K-451)', () => {
  it('the person’s message is a bubble with a "Sen" kicker; read out as "Sen: …" as before', () => {
    seedConversation([userMessage('u1', 'Girişi test et')]);
    const [mine] = mount();
    expect(within(mine!).getByTestId('message-kicker').textContent).toBe('Sen: ');
    expect(within(mine!).getByTestId('message-kicker').className).toContain('kicker');
    expect(within(mine!).getByTestId('message-text').textContent).toBe('Girişi test et');
    expect(mine!.textContent).toContain('Sen: Girişi test et');
  });

  it('a reply carries its kicker in the AI colour: the agent’s name, or "Asistan" without one', () => {
    queryClient.setQueryData(definitionKeys.agentList(null), {
      items: [agentSummary('ornek-ajan', { name: 'Örnek ajan' })],
      tools: [],
      defaultAgentId: 'ornek-ajan',
    });
    seedConversation([
      userMessage('u1', 'Merhaba'),
      assistantMessage('a1', 'Selam'),
      assistantMessage('a2', 'Başlıyorum', { agentId: 'ornek-ajan' }),
    ]);
    const [, plain, named] = mount();
    const kicker = within(plain!).getByTestId('message-kicker');
    expect(kicker.textContent).toBe('Asistan: ');
    expect(kicker.className).toContain('text-ai');
    const agent = within(named!).getByTestId('message-agent');
    expect(agent.textContent).toBe('Örnek ajan');
    expect(agent.className).toContain('kicker');
    expect(agent.className).toContain('text-ai');
    expect(within(named!).queryByTestId('message-kicker')).toBeNull();
    expect(named!.textContent).toContain('Asistan: ');
  });

  it('tool calls that follow each other stand together as pills: a dot, the name, the state; no duration', () => {
    seedConversation([
      userMessage('u1', 'Koştur'),
      assistantMessage('a1', '', {
        parts: [
          tool('t1', 'succeeded'),
          tool('t2', 'running'),
          { type: 'text', text: 'Bitti' },
          tool('t3', 'denied'),
        ],
      }),
    ]);
    const [, reply] = mount();
    const groups = within(reply!).getAllByTestId('tool-activities');
    expect(groups).toHaveLength(2);
    const first = within(groups[0]!).getAllByTestId('tool-activity');
    expect(first.map((pill) => pill.getAttribute('data-status'))).toEqual(['succeeded', 'running']);
    expect(first[0]!.querySelector('summary')!.className).toContain('rounded-full');
    expect(first[0]!.querySelector('summary span[aria-hidden="true"]')!.className).toContain(
      'bg-success',
    );
    expect(first[0]!.textContent).toContain('browser.open');
    // Nothing that is not in the data: no seconds, no milliseconds.
    expect(first[0]!.querySelector('summary')!.textContent).not.toMatch(
      /\d+(\.\d+)?\s?(sn|s|ms)\b/,
    );
  });

  it('groupParts keeps the order and groups only neighbours', () => {
    const text = { type: 'text', text: 'x' } as const;
    const grouped = groupParts([
      tool('a', 'succeeded'),
      tool('b', 'failed'),
      text,
      tool('c', 'running'),
    ]);
    expect(
      grouped.map((entry) => (Array.isArray(entry) ? entry.map((p) => p.toolUseId) : 'text')),
    ).toEqual([['a', 'b'], 'text', ['c']]);
  });
});
