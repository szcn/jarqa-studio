import { render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { definitionKeys } from '../../api/definitionQueries';
import { queryClient } from '../../api/queries';
import { TooltipProvider } from '../../ds';
import { assistantMessage, resetChat, seedConversation, userMessage } from '../../test/chat';
import { agentRun } from '../../test/definitions';
import { toolErrorText } from '../jira/toolErrors';
import { MessageItem } from '../MessageItem';
import { accountCodeText } from './AccountAcquireOutcome';

/*
 * K-333: an `account.acquire` call shows its code, and for an acquired account the user name and
 * the vault entry names, read from the reply's agent run. The record never has a password.
 */
afterEach(() => {
  resetChat();
  queryClient.clear();
});

const outcome = (code: string, acquired: boolean) => ({
  kind: 'account_acquisition' as const,
  code: code as 'edinildi',
  acquisitionId: 'acq-1',
  username: acquired ? 'ayse@example.com' : null,
  vaultEntry: acquired ? 'edinilen_bireysel_1a2b3c4d' : null,
  userEntry: acquired ? 'edinilen_bireysel_1a2b3c4d_user' : null,
  resetsUsed: acquired ? 1 : 3,
  resetsMax: 3,
});

describe('account acquisition outcome', () => {
  it('words for every code; a refusal code reads as the tool error', () => {
    expect(accountCodeText('edinildi')).toBe('Hesap edinildi ve kasaya kondu');
    expect(accountCodeText('sinir_doldu')).toBe('Bu kullanımdaki hesap edinme sınırı doldu');
    expect(accountCodeText('jira_forbidden')).toBeNull();
    expect(toolErrorText('test_sitesi_degil')).toBe(
      'Ortam uygulamanın test sitesi değil; canlı sitede hesap edinilmez',
    );
  });

  it('shows the user name and the vault entries of an acquired account, and the code of a refusal', () => {
    const reply = assistantMessage('a1', '', {
      agentRunId: 'run-1',
      parts: [
        {
          type: 'tool_activity',
          toolUseId: 't1',
          tool: 'account.acquire',
          summary: 'test hesabı edin: bireysel',
          status: 'succeeded',
        },
        {
          type: 'tool_activity',
          toolUseId: 't2',
          tool: 'account.acquire',
          summary: 'test hesabı edin: bireysel',
          status: 'failed',
        },
        {
          type: 'tool_activity',
          toolUseId: 't3',
          tool: 'account.acquire',
          summary: '',
          status: 'running',
        },
      ],
    });
    seedConversation([userMessage('u1', 'hesap edin'), reply]);
    const call = (id: string, status: 'completed' | 'failed', extra: Record<string, unknown>) => ({
      id,
      tool: 'account.acquire',
      status,
      summary: 'test hesabı edin: bireysel',
      detail: null,
      startedAt: '2026-12-22T10:00:00.000Z',
      finishedAt: '2026-12-22T10:00:01.000Z',
      ...extra,
    });
    queryClient.setQueryData(
      definitionKeys.run('run-1'),
      agentRun('run-1', {
        toolCalls: [
          call('t1', 'completed', { outcome: outcome('edinildi', true) }),
          call('t2', 'failed', { code: 'sinir_doldu', outcome: outcome('sinir_doldu', false) }),
        ],
      }),
    );
    render(
      <TooltipProvider>
        <ol>
          <MessageItem messageId="a1" isLast />
        </ol>
      </TooltipProvider>,
    );
    const shown = screen.getAllByTestId('account-outcome');
    expect(shown).toHaveLength(2);
    expect(shown[0]!.getAttribute('data-code')).toBe('edinildi');
    expect(within(shown[0]!).getByTestId('account-outcome-user').textContent).toBe(
      'Kullanıcı adı: ayse@example.com',
    );
    expect(within(shown[0]!).getByTestId('account-outcome-vault').textContent).toBe(
      'Kasa girdisi: edinilen_bireysel_1a2b3c4d (parola) · edinilen_bireysel_1a2b3c4d_user (kullanıcı adı)',
    );
    expect(within(shown[0]!).getByTestId('account-outcome-resets').textContent).toContain('1/3');
    expect(shown[1]!.getAttribute('data-code')).toBe('sinir_doldu');
    expect(within(shown[1]!).queryByTestId('account-outcome-user')).toBeNull();
    expect(within(shown[1]!).getByTestId('account-outcome-code').textContent).toContain(
      'Bu kullanımdaki hesap edinme sınırı doldu',
    );
    // The failed call's summary row names the reason as well.
    const cards = screen.getAllByTestId('tool-activity');
    expect(within(cards[1]!).getByTestId('tool-error').getAttribute('data-code')).toBe(
      'sinir_doldu',
    );
  });
});
