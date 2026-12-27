import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { TooltipProvider } from '../ds';
import { t } from '../i18n';
import { formatNumber } from '../lib/format';
import { assistantMessage, resetChat, seedConversation, userMessage } from '../test/chat';
import { MessageItem } from './MessageItem';
import { MessageUsageSummary, usageBreakdown } from './MessageUsage';

const delegated = {
  inputTokens: 12000,
  outputTokens: 900,
  cacheReadTokens: 8000,
  delegated: { runs: 2, unreportedRuns: 1, inputTokens: 9000, outputTokens: 600 },
};

afterEach(() => resetChat());

describe('usageBreakdown (#174, K-145)', () => {
  it('has no split when the reply delegated nothing', () => {
    expect(usageBreakdown({ inputTokens: 10, outputTokens: 2 })).toEqual({
      total: { inputTokens: 10, outputTokens: 2, cacheReadTokens: null },
      split: null,
    });
    // `delegated` with no run at all is nothing to show either.
    expect(
      usageBreakdown({
        inputTokens: 10,
        outputTokens: 2,
        delegated: { runs: 0, unreportedRuns: 0, inputTokens: 0, outputTokens: 0 },
      }).split,
    ).toBeNull();
  });

  it("takes the reply's own turn as total minus delegated and never guesses the cache share", () => {
    const { total, split } = usageBreakdown(delegated);
    expect(total).toEqual({ inputTokens: 12000, outputTokens: 900, cacheReadTokens: 8000 });
    expect(split).toEqual({
      own: { inputTokens: 3000, outputTokens: 300, cacheReadTokens: null },
      delegated: { inputTokens: 9000, outputTokens: 600, cacheReadTokens: null },
      runs: 2,
      unreportedRuns: 1,
      byAgent: null,
      unlistedRuns: 0,
    });
    const both = usageBreakdown({
      ...delegated,
      delegated: { ...delegated.delegated, cacheReadTokens: 5000 },
    });
    expect(both.split?.own.cacheReadTokens).toBe(3000);
    // A delegated part larger than the total (should not happen) never goes negative.
    const odd = usageBreakdown({
      inputTokens: 5,
      outputTokens: 5,
      delegated: { runs: 1, unreportedRuns: 0, inputTokens: 9, outputTokens: 1 },
    });
    expect(odd.split?.own).toEqual({ inputTokens: 0, outputTokens: 4, cacheReadTokens: null });
  });
});

describe('MessageUsageSummary', () => {
  it('is one plain line without delegation', () => {
    render(<MessageUsageSummary usage={{ inputTokens: 1500, outputTokens: 20 }} />);
    const usage = screen.getByTestId('message-usage');
    expect(usage.tagName).toBe('P');
    expect(usage.textContent).toBe(
      `${t('chat.usage.label')}: ${t('chat.usage.tokens', {
        input: formatNumber(1500),
        output: formatNumber(20),
      })}`,
    );
    expect(screen.queryByTestId('message-usage-detail')).toBeNull();
  });

  it('opens to total, own turn and specialists on separate rows and says what is not counted', async () => {
    const user = userEvent.setup();
    render(<MessageUsageSummary usage={delegated} />);
    const usage = screen.getByTestId('message-usage') as HTMLDetailsElement;
    expect(usage.tagName).toBe('DETAILS');
    expect(usage.open).toBe(false);
    const summary = usage.querySelector('summary')!;
    // Runs that reported nothing are still runs the reply delegated.
    expect(summary.textContent).toContain(t('chat.usage.includesRuns', { count: 3 }));
    expect(summary.textContent).toContain(t('chat.usage.cacheRead', { count: formatNumber(8000) }));
    await user.click(summary);
    expect(usage.open).toBe(true);
    const row = (id: string) => within(usage).getByTestId(id).textContent ?? '';
    expect(row('message-usage-total')).toContain(formatNumber(12000));
    expect(row('message-usage-own')).toContain(t('chat.usage.own'));
    expect(row('message-usage-own')).toContain(formatNumber(3000));
    expect(row('message-usage-delegated')).toContain(t('chat.usage.delegated', { count: 2 }));
    expect(row('message-usage-delegated')).toContain(formatNumber(9000));
    expect(within(usage).getByTestId('message-usage-unreported').textContent).toBe(
      t('chat.usage.unreported', { count: 1 }),
    );
  });

  it('says nothing about unreported runs when every run reported', () => {
    render(
      <MessageUsageSummary
        usage={{ ...delegated, delegated: { ...delegated.delegated, unreportedRuns: 0 } }}
      />,
    );
    expect(screen.queryByTestId('message-usage-unreported')).toBeNull();
  });
});

describe('MessageUsageSummary per agent (K-178)', () => {
  const row = (agentId: string, over = {}) => ({
    agentId,
    agentName: `Ajan ${agentId}`,
    runs: 1,
    unreportedRuns: 0,
    inputTokens: 4000,
    outputTokens: 250,
    durationMs: 65_000,
    ...over,
  });
  const withAgents = (byAgent: ReturnType<typeof row>[], over = {}) => ({
    ...delegated,
    delegated: { ...delegated.delegated, byAgent, ...over },
  });

  it("lists the server's rows in the server's order with every number it gave", () => {
    render(
      <MessageUsageSummary
        usage={withAgents([
          row('ui-test-expert', {
            agentVersion: '1.4.2',
            runs: 2,
            unreportedRuns: 1,
            cacheReadTokens: 3000,
          }),
          row('api-test-expert', { durationMs: 420 }),
        ])}
      />,
    );
    const rows = screen.getAllByTestId('message-usage-agent');
    expect(rows.map((entry) => entry.dataset.agentId)).toEqual([
      'ui-test-expert',
      'api-test-expert',
    ]);
    const first = rows[0]!;
    expect(within(first).getByTestId('message-usage-agent-name').textContent).toBe(
      'Ajan ui-test-expert',
    );
    expect(within(first).getByTestId('message-usage-agent-version').textContent).toBe('v1.4.2');
    // Runs that reported nothing are still this agent's runs; the warning says they are not in it.
    expect(within(first).getByTestId('message-usage-agent-runs').textContent).toBe(
      t('chat.usage.agent.runs', { count: 3 }),
    );
    expect(within(first).getByTestId('message-usage-agent-unreported').textContent).toBe(
      t('chat.usage.agent.unreported', { count: 1 }),
    );
    expect(first.textContent).toContain(formatNumber(4000));
    expect(first.textContent).toContain(formatNumber(250));
    expect(first.textContent).toContain(t('chat.usage.cacheRead', { count: formatNumber(3000) }));
    expect(within(first).getByTestId('message-usage-agent-duration').textContent).toBe(
      t('chat.usage.agent.duration', { duration: '1 dk 5 sn' }),
    );
    const second = rows[1]!;
    expect(within(second).queryByTestId('message-usage-agent-version')).toBeNull();
    expect(within(second).queryByTestId('message-usage-agent-unreported')).toBeNull();
    expect(second.textContent).not.toContain('önbellekten');
    expect(within(second).getByTestId('message-usage-agent-duration').textContent).toContain(
      '420 ms',
    );
    expect(screen.getByTestId('message-usage-duration-hint').textContent).toBe(
      t('chat.usage.agent.durationHint'),
    );
    expect(screen.queryByTestId('message-usage-unlisted')).toBeNull();
    // No currency anywhere.
    expect(screen.getByTestId('message-usage').textContent).not.toMatch(/\$|USD|₺/);
  });

  it('keeps the plain split for a reply without byAgent (before FAZ 7.2) or with an empty one', () => {
    const { unmount } = render(<MessageUsageSummary usage={delegated} />);
    expect(screen.getByTestId('message-usage-delegated')).toBeTruthy();
    expect(screen.queryByTestId('message-usage-by-agent')).toBeNull();
    expect(screen.queryByTestId('message-usage-duration-hint')).toBeNull();
    unmount();
    render(<MessageUsageSummary usage={withAgents([])} />);
    expect(screen.queryByTestId('message-usage-by-agent')).toBeNull();
  });

  it('shows at most 20 rows and says that the rest is only in the sum', () => {
    const many = Array.from({ length: 20 }, (_, index) => row(`ajan-${index}`));
    render(<MessageUsageSummary usage={withAgents(many, { runs: 23, unreportedRuns: 0 })} />);
    expect(screen.getAllByTestId('message-usage-agent')).toHaveLength(20);
    expect(screen.getByTestId('message-usage-unlisted').textContent).toBe(
      t('chat.usage.agent.unlisted', { shown: 20, count: 3 }),
    );
    expect(usageBreakdown(withAgents([...many, row('fazla')])).split?.byAgent).toHaveLength(20);
  });
});

describe('usage under a reply', () => {
  const mount = (id: string) =>
    render(
      <TooltipProvider>
        <ol>
          <MessageItem messageId={id} isLast />
        </ol>
      </TooltipProvider>,
    );

  it('is shown for a finished reply that has usage, and not otherwise', () => {
    seedConversation([
      userMessage('u1', 'Merhaba'),
      assistantMessage('a1', 'Yanıt', { usage: delegated }),
      assistantMessage('a2', 'Eski yanıt'),
      assistantMessage('a3', 'Sürüyor', { status: 'streaming', usage: delegated }),
    ]);
    mount('a1');
    expect(screen.getByTestId('message-usage').hasAttribute('data-delegated')).toBe(true);
    mount('a2');
    mount('a3');
    mount('u1');
    expect(screen.getAllByTestId('message-usage')).toHaveLength(1);
  });
});
