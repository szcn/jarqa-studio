import {
  deviceBridgeText,
  deviceWaitCode,
  type DeviceBridgeNoticeCode,
  type DeviceBridgeView,
  type ToolCallRecord,
} from '@studio/contracts';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { definitionKeys } from '../api/definitionQueries';
import { deviceBridgeApi } from '../api/deviceBridge';
import { queryClient } from '../api/queries';
import { TooltipProvider } from '../ds';
import { t } from '../i18n';
import {
  assistantMessage,
  at,
  mockChatActions,
  resetChat,
  seedConversation,
  userMessage,
} from '../test/chat';
import { agentRun } from '../test/definitions';
import { ReplyDeviceWait } from './DeviceWaitControl';
import type { DeviceWaitCheck } from './deviceWait';
import { toolErrorText } from './jira/toolErrors';
import { MessageList } from './MessageList';
import { chatError, useChat, type PendingSend, type SendResult } from './store';

const RETRY_TEXT = 'Cihaz hazır; testi yeniden dene.';
const SENT: SendResult = {
  ok: true,
  conversationId: 'c1',
  userMessageId: 'u2',
  assistantMessageId: 'a2',
};

const call = (
  id: string,
  tool: string,
  status: ToolCallRecord['status'],
  code?: string,
): ToolCallRecord => ({
  id,
  tool,
  status,
  summary: '',
  detail: null,
  ...(code === undefined ? {} : { code }),
  startedAt: at(1),
  finishedAt: at(2),
});
const refusedCall = (
  code: DeviceBridgeNoticeCode = 'no_android',
  platform = 'android',
  kind = 'virtual',
  id = 't1',
) => call(id, 'agent.run', 'failed', deviceWaitCode({ code, platform, kind }));

/** A finished reply of the orchestrator whose agent run made these tool calls. */
const reply = (id: string, runId: string, calls: ToolCallRecord[], seconds = 5) => {
  queryClient.setQueryData(
    definitionKeys.run(runId),
    agentRun(runId, { status: 'completed', toolCalls: calls }),
  );
  return assistantMessage(id, 'Cihaz hazır değil.', {
    agentRunId: runId,
    createdAt: at(seconds),
    completedAt: at(seconds + 1),
  });
};

const pendingSend = (over: Partial<PendingSend> = {}): PendingSend => ({
  clientRequestId: 'request-1',
  conversationId: 'c1',
  text: RETRY_TEXT,
  model: null,
  providerKind: null,
  createdAt: at(20),
  status: 'sending',
  error: null,
  ...over,
});

const toggle = () => screen.getByTestId('reply-device-wait') as HTMLInputElement;
const offered = () => screen.queryByTestId('reply-device-wait');
const status = () => screen.getByTestId('reply-device-wait-status');
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

/**
 * Conversation `c1` ends with a reply whose run made `calls`; the control under it asks the
 * injected `check`, which answers `code()`.
 */
function rig(
  calls: ToolCallRecord[],
  {
    code = () => 'no_android',
    seed = () => {},
    now = at(10),
    question = 'Android uygulamasında girişi test et',
  }: {
    /** The message the reply answers. */
    question?: string;
    code?: () => DeviceBridgeNoticeCode | Error;
    /** Changes to the store after the conversation is seeded, before the first render. */
    seed?: () => void;
    now?: string;
  } = {},
) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(now));
  seedConversation([userMessage('u1', question), reply('a1', 'run-1', calls)]);
  seed();
  const { send } = mockChatActions({ send: async () => SENT });
  const check = vi.fn<DeviceWaitCheck>(async () => {
    const answer = code();
    if (answer instanceof Error) throw answer;
    return { code: answer };
  });
  const options = { check };
  const view = render(
    <ol>
      <ReplyDeviceWait conversationId="c1" messageId="a1" options={options} />
    </ol>,
  );
  return { check, send, ...view };
}

afterEach(() => {
  resetChat();
  queryClient.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a reply whose hand-over to the mobile agent the bridge refused (Düzeltme 8)', () => {
  it('the same switch as the pending card: on by default, asking every 3 s with platform and kind', async () => {
    const { check, send } = rig([refusedCall('no_android', 'android', 'virtual')]);
    expect(toggle().checked).toBe(true);
    expect(screen.getByLabelText(t('chat.pending.waitDevice'))).toBe(toggle());
    expect(screen.getByLabelText('Cihaz hazır olunca başlat')).toBe(toggle());
    expect(status().textContent).toBe(t('chat.pending.waitingDevice'));
    expect(status().getAttribute('aria-live')).toBe('polite');
    expect(check).not.toHaveBeenCalled();
    await pass(3_000);
    expect(check).toHaveBeenCalledExactlyOnceWith({ platform: 'android', kind: 'virtual' });
    await pass(6_000);
    expect(check).toHaveBeenCalledTimes(3);
    expect(send).not.toHaveBeenCalled();
    // The machine code is for the page, never for the person.
    expect(document.body.textContent).not.toContain('device_wait');
    expect(document.body.textContent).not.toContain('no_android');
  });

  it('"any" is no preference: it is not sent to the bridge', async () => {
    const { check } = rig([refusedCall('not_connected', 'any', 'any')]);
    await pass(3_000);
    expect(check).toHaveBeenCalledExactlyOnceWith({});
  });

  it('one of the two given: only that one is asked about', async () => {
    const { check } = rig([refusedCall('no_ios', 'ios', 'any')]);
    await pass(3_000);
    expect(check).toHaveBeenCalledExactlyOnceWith({ platform: 'ios' });
  });

  it.each<[string, ToolCallRecord[]]>([
    ['no tool call at all', []],
    ['another tool failed with the code', [{ ...refusedCall(), tool: 'run.start' }]],
    ['the hand-over failed without a code', [call('t1', 'agent.run', 'failed')]],
    ['a code of something else', [call('t1', 'agent.run', 'failed', 'agent_not_found')]],
    [
      'a code that does not parse',
      [call('t1', 'agent.run', 'failed', 'device_wait_android_virtual_nope')],
    ],
    ['guards_on, a setting of the installation', [refusedCall('guards_on')]],
    ['a later hand-over went through', [refusedCall(), call('t2', 'agent.run', 'completed')]],
    ['the hand-over was denied, not refused', [{ ...refusedCall(), status: 'denied' }]],
  ])('no control and no question: %s', async (_name, calls) => {
    const { check } = rig(calls);
    expect(offered()).toBeNull();
    expect(screen.queryByTestId('reply-device-wait-status')).toBeNull();
    await pass(60_000);
    expect(check).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each<[string, () => void]>([
    [
      'the reply is still being written',
      () =>
        useChat.setState((state) => ({
          messages: { ...state.messages, a1: { ...state.messages.a1!, status: 'streaming' } },
        })),
    ],
    [
      'the reply failed',
      () =>
        useChat.setState((state) => ({
          messages: { ...state.messages, a1: { ...state.messages.a1!, status: 'failed' } },
        })),
    ],
    [
      'a turn is running in the conversation',
      () =>
        useChat.setState((state) => ({
          conversations: {
            ...state.conversations,
            c1: { ...state.conversations.c1!, activeMessageId: 'a9' },
          },
        })),
    ],
    ['a message is being sent', () => useChat.setState({ pending: { c1: pendingSend() } })],
    [
      'a message could not be sent and waits for the person',
      () =>
        useChat.setState({
          pending: { c1: pendingSend({ status: 'failed', error: chatError('unreachable') }) },
        }),
    ],
    [
      'a request to the conversation is under way',
      () => useChat.setState({ requesting: { c1: true } }),
    ],
  ])('no control while the conversation is not idle: %s', async (_name, seed) => {
    const { check } = rig([refusedCall()], { seed });
    expect(offered()).toBeNull();
    await pass(60_000);
    expect(check).not.toHaveBeenCalled();
  });

  it('the run has not been read yet: nothing until it is', async () => {
    const { check } = rig([refusedCall()], { seed: () => queryClient.clear() });
    expect(offered()).toBeNull();
    await act(async () => {
      queryClient.setQueryData(
        definitionKeys.run('run-1'),
        agentRun('run-1', { status: 'completed', toolCalls: [refusedCall()] }),
      );
    });
    // The cache tells its readers on the next tick.
    await pass(1);
    expect(toggle().checked).toBe(true);
    await pass(3_000);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('ready: one message goes to the same conversation, once; then the switch is off', async () => {
    let code: DeviceBridgeNoticeCode = 'no_android';
    const { check, send } = rig([refusedCall()], { code: () => code });
    await pass(3_000);
    expect(send).not.toHaveBeenCalled();
    code = 'ready';
    await pass(3_000);
    expect(send).toHaveBeenCalledExactlyOnceWith({ text: RETRY_TEXT, conversationId: 'c1' });
    expect(t('chat.pending.deviceReadyRetry')).toBe(RETRY_TEXT);
    expect(toggle().checked).toBe(false);
    expect(status().textContent).toBe('');
    await pass(60_000);
    expect(check).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('refused again right after its own "try again": the switch starts off, nothing is sent by itself', async () => {
    const { check, send } = rig([refusedCall()], { code: () => 'ready', question: RETRY_TEXT });
    expect(toggle().checked).toBe(false);
    await pass(60_000);
    expect(check).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    // The person may still ask for it.
    fireEvent.click(toggle());
    await pass(3_000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('the message it sent comes and goes without the wait starting over', async () => {
    const { check, send } = rig([refusedCall()], { code: () => 'ready' });
    await pass(3_000);
    expect(send).toHaveBeenCalledTimes(1);
    // The send is on its way: the control makes room for it.
    await act(async () => {
      useChat.setState({ pending: { c1: pendingSend() } });
    });
    expect(offered()).toBeNull();
    // It could not be sent and the person gave it up: the control is back, switched off.
    await act(async () => {
      useChat.setState({ pending: {} });
    });
    expect(toggle().checked).toBe(false);
    await pass(60_000);
    expect(check).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    // The person may ask for the wait again.
    fireEvent.click(toggle());
    await pass(3_000);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('a question that fails is ignored and the next one is tried', async () => {
    let code: DeviceBridgeNoticeCode | Error = new Error('network');
    const { check, send } = rig([refusedCall()], { code: () => code });
    await pass(3_000);
    expect(send).not.toHaveBeenCalled();
    code = 'ready';
    await pass(3_000);
    expect(check).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('switched off: nothing more is asked', async () => {
    const { check, send } = rig([refusedCall()]);
    await pass(3_000);
    fireEvent.click(toggle());
    expect(toggle().checked).toBe(false);
    expect(status().textContent).toBe('');
    await pass(60_000);
    expect(check).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives up after 15 minutes: the switch goes off and one line says so', async () => {
    const { check, send } = rig([refusedCall('not_connected')], { code: () => 'not_connected' });
    await pass(15 * 60_000 - 1);
    expect(toggle().checked).toBe(true);
    await pass(1);
    expect(toggle().checked).toBe(false);
    expect(status().textContent).toBe(t('chat.pending.waitStopped'));
    expect(status().getAttribute('data-state')).toBe('stopped');
    const calls = check.mock.calls.length;
    await pass(60_000);
    expect(check).toHaveBeenCalledTimes(calls);
    expect(send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    // Turned on again, the wait starts over and the line goes.
    fireEvent.click(toggle());
    expect(status().textContent).toBe(t('chat.pending.waitingDevice'));
    await pass(3_000);
    expect(check).toHaveBeenCalledTimes(calls + 1);
  });

  it('a refusal of long ago (an old conversation opened again) starts switched off', async () => {
    const { check, send } = rig([refusedCall()], { code: () => 'ready', now: at(6 + 15 * 60) });
    expect(toggle().checked).toBe(false);
    expect(status().textContent).toBe('');
    await pass(60_000);
    expect(check).not.toHaveBeenCalled();
    fireEvent.click(toggle());
    await pass(3_000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('unmounted: nothing more is asked', async () => {
    const { check, unmount } = rig([refusedCall()]);
    await pass(3_000);
    unmount();
    // The cache keeps a timer of its own for a run nobody reads any more.
    queryClient.clear();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(check).toHaveBeenCalledTimes(1);
  });
});

describe('the control in the conversation (Düzeltme 8)', () => {
  const view = (code: DeviceBridgeView['code']): DeviceBridgeView => ({
    available: true,
    code,
    message: deviceBridgeText(code),
    computers: [],
    installMac: null,
    installWindows: null,
  });
  const append = (...added: ReturnType<typeof assistantMessage>[]) =>
    act(async () => {
      useChat.setState((state) => ({
        messageIds: [...state.messageIds, ...added.map((entry) => entry.id)],
        messages: {
          ...state.messages,
          ...Object.fromEntries(added.map((entry) => [entry.id, entry])),
        },
      }));
    });

  function mount(code: () => DeviceBridgeView['code'] = () => 'no_android') {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(at(10)));
    const ask = vi
      .spyOn(deviceBridgeApi, 'deviceBridge')
      .mockImplementation(async () => view(code()));
    const { send } = mockChatActions({ send: async () => SENT });
    render(
      <TooltipProvider>
        <MessageList conversationId="c1" onRetryPending={vi.fn()} onDiscardPending={vi.fn()} />
      </TooltipProvider>,
    );
    return { ask, send };
  }

  it('stands under the last reply only, and a newer refusal gets a control of its own', async () => {
    const first = {
      ...reply('a1', 'run-1', [refusedCall('no_android', 'android', 'virtual')]),
      parts: [
        { type: 'text' as const, text: 'Cihaz hazır değil.' },
        {
          type: 'tool_activity' as const,
          toolUseId: 't1',
          tool: 'agent.run',
          summary: 'mobil test',
          status: 'failed' as const,
        },
      ],
    };
    seedConversation([userMessage('u1', 'Girişi test et'), first]);
    let code: DeviceBridgeView['code'] = 'no_android';
    const { ask, send } = mount(() => code);
    expect(toggle().checked).toBe(true);
    // The tool row says the bridge's sentence; the code is nowhere in the text.
    expect(screen.getByTestId('tool-error').textContent).toBe(deviceBridgeText('no_android'));
    // On a line of its own under the name (a long sentence wraps; the name stays in sight).
    expect(screen.getByTestId('tool-error').className).toContain('basis-full');
    expect(screen.getByTestId('tool-activity').querySelector('summary')!.textContent).toContain(
      'agent.run',
    );
    expect(document.body.textContent).not.toContain('device_wait');
    await pass(3_000);
    // Asked twice, the same question: once by the row (K-394: the sentence with the computer's
    // name is Studio's) and once by the wait.
    expect(ask.mock.calls).toEqual([
      [{ platform: 'android', kind: 'virtual' }],
      [{ platform: 'android', kind: 'virtual' }],
    ]);

    code = 'ready';
    await pass(3_000);
    expect(send).toHaveBeenCalledExactlyOnceWith({ text: RETRY_TEXT, conversationId: 'c1' });

    // The message is in the conversation: the older reply is no longer the last word.
    await append(userMessage('u2', RETRY_TEXT, { createdAt: at(20) }));
    expect(offered()).toBeNull();
    // Refused again, right after the screen's own "try again": a new reply, a new control, but
    // switched off (a second automatic message could be the start of a loop).
    code = 'device_busy';
    await append(
      reply('a2', 'run-2', [refusedCall('device_busy', 'android', 'virtual', 't2')], 22),
    );
    expect(toggle().checked).toBe(false);
    expect(screen.getAllByTestId('reply-device-wait-row')).toHaveLength(1);
    const before = ask.mock.calls.length;
    await pass(3_000);
    expect(ask).toHaveBeenCalledTimes(before);
    // Turned on by hand, it asks again.
    fireEvent.click(toggle());
    await pass(3_000);
    expect(ask.mock.calls.length).toBeGreaterThan(before);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('K-394: the row says the bridge’s own sentence, with the computer’s name, while the bridge still says so', async () => {
    seedConversation([
      userMessage('u1', 'Girişi test et'),
      {
        ...reply('a1', 'run-1', [refusedCall('no_android', 'android', 'virtual')]),
        parts: [
          {
            type: 'tool_activity' as const,
            toolUseId: 't1',
            tool: 'agent.run',
            summary: 'mobil test',
            status: 'failed' as const,
          },
        ],
      },
    ]);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(at(10)));
    let code: DeviceBridgeView['code'] = 'no_android';
    vi.spyOn(deviceBridgeApi, 'deviceBridge').mockImplementation(async () => ({
      ...view(code),
      message: deviceBridgeText(code, { computer: 'Ayse MacBook' }),
    }));
    mockChatActions({ send: async () => SENT });
    render(
      <TooltipProvider>
        <MessageList conversationId="c1" onRetryPending={vi.fn()} onDiscardPending={vi.fn()} />
      </TooltipProvider>,
    );
    await pass(100);
    expect(screen.getByTestId('tool-error').textContent).toMatch(
      /^Ayse MacBook üzerinde Android telefon ya da emülatör yok\./,
    );
    expect(document.body.textContent).not.toContain('Bu bilgisayarda');
    // The bridge says something else by now: the refusal's own words, without a name.
    code = 'unauthorized';
    await act(() => queryClient.invalidateQueries({ queryKey: ['device-bridge', 'sentence'] }));
    await pass(100);
    expect(screen.getByTestId('tool-error').textContent).toBe(deviceBridgeText('no_android'));
  });

  it('a reply that needs no wait has no control; neither has the new-conversation screen', async () => {
    seedConversation([
      userMessage('u1', 'Merhaba'),
      reply('a1', 'run-1', [call('t1', 'agent.run', 'completed')]),
    ]);
    const { ask } = mount();
    expect(offered()).toBeNull();
    await pass(30_000);
    expect(ask).not.toHaveBeenCalled();
  });

  it('the tool row has words for the code', () => {
    expect(toolErrorText(deviceWaitCode({ code: 'device_busy', platform: 'ios' }))).toBe(
      deviceBridgeText('device_busy'),
    );
  });
});
