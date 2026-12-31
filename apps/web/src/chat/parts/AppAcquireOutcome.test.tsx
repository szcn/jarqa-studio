import {
  APP_ACQUIRE_QUESTION_TEXT,
  APP_ACQUIRE_TEXT,
  APP_PHONE_REASON_TEXT,
  AppAcquireCode,
  AppAcquireQuestionReason,
  AppBuildSource,
  AppBuildWarningCode,
  AppPhoneReason,
  appBuildWarningText,
  ToolCallOutcome,
} from '@studio/contracts';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentsApi } from '../../api/agents';
import { ApiClientError } from '../../api/client';
import { definitionKeys } from '../../api/definitionQueries';
import { queryClient } from '../../api/queries';
import { initialConnectionState } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { TooltipProvider } from '../../ds';
import { t } from '../../i18n';
import { appBuildCandidate, appBuildInfo, appBuildOutcome } from '../../test/appBuilds';
import { assistantMessage, resetChat, seedConversation, userMessage } from '../../test/chat';
import { agentRun } from '../../test/definitions';
import { toolErrorText } from '../jira/toolErrors';
import { MessageItem } from '../MessageItem';

/*
 * An `app.acquire` call shows what it did under the call, read from the reply's agent run. The
 * card only shows: there is nothing to press in it, the choice is made in the conversation.
 */
afterEach(() => {
  resetChat();
  queryClient.clear();
});

type Status = 'running' | 'succeeded' | 'failed' | 'denied';

/** The reply's agent run as the server keeps it. */
function runWith(outcome: ToolCallOutcome | null, status: Status, code?: string) {
  return agentRun('run-1', {
    toolCalls: [
      {
        id: 't1',
        tool: 'app.acquire',
        status: status === 'succeeded' ? 'completed' : status,
        summary: 'test build’i kur: ORN-42',
        detail: null,
        startedAt: '2026-12-29T10:00:00.000Z',
        finishedAt: status === 'running' ? null : '2026-12-29T10:01:00.000Z',
        ...(code === undefined ? {} : { code }),
        ...(outcome === null ? {} : { outcome }),
      },
    ],
  });
}

function mountMessage(status: Status, tool = 'app.acquire') {
  seedConversation([
    userMessage('u1', 'ORN-42 işini mobilde test et'),
    assistantMessage('a1', '', {
      agentRunId: 'run-1',
      parts: [
        {
          type: 'tool_activity',
          toolUseId: 't1',
          tool,
          summary: 'test build’i kur: ORN-42',
          status,
        },
      ],
    }),
  ]);
  render(
    <TooltipProvider>
      <ol>
        <MessageItem messageId="a1" isLast />
      </ol>
    </TooltipProvider>,
  );
}

function mount(outcome: ToolCallOutcome | null, status: Status = 'succeeded', code?: string) {
  queryClient.setQueryData(definitionKeys.run('run-1'), runWith(outcome, status, code));
  mountMessage(status);
}

const card = () => screen.getByTestId('app-acquire-outcome');

describe('app.acquire outcome', () => {
  it.each(AppAcquireCode.options)('shows %s in the contract’s words', (code) => {
    mount(appBuildOutcome(code));
    expect(card().getAttribute('data-code')).toBe(code);
    expect(within(card()).getByTestId('app-acquire-code').textContent).toContain(
      APP_ACQUIRE_TEXT[code],
    );
    const done = code === 'kuruldu' || code === 'indirildi';
    // What waits for the user is neither done nor broken.
    const waits = code === 'secim_gerekli' || code === 'telefonda_islem_gerekli';
    const tone = done ? 'success' : waits ? 'warning' : 'failure';
    expect(within(card()).getByTestId('app-acquire-code').className).toContain(`text-${tone}`);
    // A build is drawn only when the server gave one.
    expect(within(card()).queryByTestId('app-build-facts') !== null).toBe(done);
    expect(within(card()).queryByTestId('app-acquire-question') !== null).toBe(
      code === 'secim_gerekli',
    );
    expect(within(card()).queryByTestId('app-acquire-phone-reason') !== null).toBe(
      code === 'telefonda_islem_gerekli',
    );
  });

  it.each(AppPhoneReason.options)('says what to do on the phone: %s', (phoneReason) => {
    mount(appBuildOutcome('telefonda_islem_gerekli', { phoneReason }), 'failed');
    expect(within(card()).getByTestId('app-acquire-phone-reason').textContent).toBe(
      APP_PHONE_REASON_TEXT[phoneReason],
    );
  });

  it('reads a record from before phones were supported', () => {
    const old: Record<string, unknown> = { ...appBuildOutcome('kuruldu') };
    delete old.phoneReason;
    mount(ToolCallOutcome.parse(old));
    expect(card().getAttribute('data-code')).toBe('kuruldu');
    expect(within(card()).queryByTestId('app-acquire-phone-reason')).toBeNull();
  });

  it('shows build, version, branch, commit, package and source of what was installed', () => {
    mount(appBuildOutcome('kuruldu'));
    const facts = within(card()).getByTestId('app-build-facts').textContent;
    for (const text of [
      'ornek-android #11937',
      '6.1.8 (579)',
      'feature/ORN-42',
      'abcdef012345',
      'com.ornek.test',
      'İşin kendi linki',
    ])
      expect(facts).toContain(text);
    expect(within(card()).queryByTestId('app-build-warnings')).toBeNull();
  });

  it('shows the device bridge’s own sentence next to the code, and nothing without one', () => {
    const message = 'Bilgisayarında bağlı cihaz yok. Telefonunu USB ile bağla.';
    mount(appBuildOutcome('kurulum_basarisiz', { message }), 'failed', 'kurulum_basarisiz');
    expect(within(card()).getByTestId('app-acquire-code').textContent).toBe(
      APP_ACQUIRE_TEXT.kurulum_basarisiz,
    );
    expect(within(card()).getByTestId('app-acquire-message').textContent).toBe(message);
  });

  it('adds no sentence line when the server gave none', () => {
    mount(appBuildOutcome('kuruldu'));
    expect(within(card()).queryByTestId('app-acquire-message')).toBeNull();
  });

  it.each(AppBuildSource.options)('has words for the source %s', (source) => {
    mount(appBuildOutcome('kuruldu', { source }));
    expect(card().textContent).toContain(t(`appBuilds.source.${source}`));
  });

  it('says "Bilinmiyor" for what Bitrise did not tell, and invents nothing', () => {
    mount(
      appBuildOutcome('kuruldu', {
        build: appBuildInfo({ versionName: null, versionCode: null, branch: null, commit: null }),
      }),
    );
    expect(
      within(card())
        .getByTestId('app-build-facts')
        .textContent?.match(/Bilinmiyor/g),
    ).toHaveLength(3);
  });

  it('lists every warning in the contract’s words, with its build numbers', () => {
    const warnings = AppBuildWarningCode.options.map((code, i) => ({
      code,
      buildNumbers: i % 2 === 0 ? [11400 + i] : [],
    }));
    mount(appBuildOutcome('kuruldu', { warnings }));
    const items = within(within(card()).getByTestId('app-build-warnings')).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual(warnings.map(appBuildWarningText));
  });

  it.each(AppAcquireQuestionReason.options)('secim_gerekli names the reason %s', (reason) => {
    mount(appBuildOutcome('secim_gerekli', { questionReason: reason }));
    expect(within(card()).getByTestId('app-acquire-question').textContent).toContain(
      APP_ACQUIRE_QUESTION_TEXT[reason],
    );
  });

  it('shows the candidates and has nothing to press: the choice is made in the conversation', () => {
    mount(
      appBuildOutcome('secim_gerekli', {
        candidates: [
          appBuildCandidate(),
          appBuildCandidate({
            buildNumber: 11410,
            packageName: 'com.ornek.uretim',
            origin: 'manual',
            installable: false,
          }),
          appBuildCandidate({
            buildNumber: null,
            branch: null,
            commit: null,
            packageName: null,
            versionName: null,
            status: 'missing',
            origin: 'manual',
            issueKey: 'ORN-7',
            installable: false,
          }),
        ],
      }),
    );
    const items = within(card()).getAllByTestId('app-build-candidate');
    expect(items).toHaveLength(3);
    expect(items.map((item) => item.getAttribute('data-installable'))).toEqual([
      'true',
      'false',
      'false',
    ]);
    for (const text of [
      '#11409',
      'Kurulabilir',
      '6.1.1',
      'feature/ORN-42',
      'Otomatik yorum',
      'ORN-42',
      'Başarılı',
    ])
      expect(items[0]!.textContent).toContain(text);
    for (const text of ['#11410', 'Kurulamaz', 'com.ornek.uretim', 'Elle yazılmış link'])
      expect(items[1]!.textContent).toContain(text);
    expect(items[2]!.textContent).toContain('Linkin build’i bulunamadı');
    expect(items[2]!.textContent).toContain('ORN-7');
    expect(items[2]!.textContent).not.toContain('#');
    expect(card().textContent).toContain(t('appBuilds.card.candidatesNote'));
    expect(within(card()).queryAllByRole('button')).toEqual([]);
    expect(within(card()).queryAllByRole('link')).toEqual([]);
  });

  it('a failed call says its reason once: in the card, not on the line above it as well', () => {
    mount(appBuildOutcome('cihaz_mesgul'), 'failed', 'cihaz_mesgul');
    expect(card().textContent).toContain(APP_ACQUIRE_TEXT.cihaz_mesgul);
    expect(screen.queryByTestId('tool-error')).toBeNull();
    expect(screen.getByTestId('tool-activity').getAttribute('data-status')).toBe('failed');
  });

  it('without an outcome the line itself says the reason, for every code', () => {
    mount(null, 'failed', 'cihaz_mesgul');
    expect(screen.queryByTestId('app-acquire-outcome')).toBeNull();
    expect(screen.getByTestId('tool-error').textContent).toContain(APP_ACQUIRE_TEXT.cihaz_mesgul);
    for (const code of AppAcquireCode.options)
      expect(toolErrorText(code)).toBe(APP_ACQUIRE_TEXT[code]);
  });

  it.each(['running', 'denied'] as const)('shows no card for a %s call', (status) => {
    mount(null, status);
    expect(screen.queryByTestId('app-acquire-outcome')).toBeNull();
  });

  it('shows no card when the record has no outcome', () => {
    mount(null, 'failed', 'gecersiz_girdi');
    expect(screen.queryByTestId('app-acquire-outcome')).toBeNull();
    expect(screen.getByTestId('tool-activity')).toBeTruthy();
  });
});

/* A failed read is not "no result": the card's build, warnings and candidates would just be gone. */
describe('app.acquire outcome that could not be read', () => {
  beforeEach(() =>
    useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' }),
  );
  afterEach(() => {
    useConnection.setState(initialConnectionState);
    vi.restoreAllMocks();
  });

  const readError = () => new ApiClientError('api', 'olmadı', { status: 500, code: 'unknown' });
  const line = () => screen.queryByTestId('app-acquire-read-error');

  /** The conversation as it is opened later: the run is not in the cache, it has to be read. */
  function open(outcome: ToolCallOutcome | null = appBuildOutcome('kuruldu')) {
    const run = runWith(outcome, 'succeeded');
    const getRun = vi.spyOn(agentsApi, 'getRun');
    return {
      run,
      getRun,
      show: (status: Status = 'succeeded', tool?: string) => mountMessage(status, tool),
    };
  }

  it('says so and reads it again on request; the line stays until there is an answer', async () => {
    const { run, getRun, show } = open();
    getRun.mockRejectedValueOnce(readError());
    show();
    expect((await screen.findByTestId('app-acquire-read-error')).textContent).toContain(
      t('appBuilds.card.readError'),
    );
    expect(screen.queryByTestId('app-acquire-outcome')).toBeNull();

    // Fails once more: still there, still possible to try again.
    getRun.mockRejectedValueOnce(readError());
    await userEvent.click(screen.getByTestId('app-acquire-read-retry'));
    await waitFor(() => expect(getRun).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByTestId('app-acquire-read-retry').matches(':disabled')).toBe(false),
    );

    let answer: (value: typeof run) => void = () => {};
    getRun.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await userEvent.click(screen.getByTestId('app-acquire-read-retry'));
    expect(line()).not.toBeNull();
    expect(screen.getByTestId('app-acquire-read-retry').matches(':disabled')).toBe(true);
    await act(async () => answer(run));
    expect(await screen.findByTestId('app-acquire-outcome')).toBeTruthy();
    expect(line()).toBeNull();
  });

  it('a run that was read and has no result shows neither a card nor an error', async () => {
    const { run, getRun, show } = open(null);
    getRun.mockResolvedValue(run);
    show();
    await waitFor(() => expect(getRun).toHaveBeenCalled());
    await waitFor(() =>
      expect(queryClient.getQueryState(definitionKeys.run('run-1'))?.status).toBe('success'),
    );
    expect(screen.queryByTestId('app-acquire-outcome')).toBeNull();
    expect(line()).toBeNull();
  });

  it('another tool’s row says nothing of a test build when the run cannot be read', async () => {
    const { getRun, show } = open();
    getRun.mockRejectedValue(readError());
    // A failed call's row reads the run too, for its reason.
    show('failed', 'jira.read');
    await waitFor(() =>
      expect(queryClient.getQueryState(definitionKeys.run('run-1'))?.status).toBe('error'),
    );
    expect(line()).toBeNull();
  });

  it('nothing is called an error while the first read is on its way', async () => {
    const { getRun, show } = open();
    getRun.mockReturnValue(new Promise(() => {}));
    show();
    await waitFor(() => expect(getRun).toHaveBeenCalled());
    expect(line()).toBeNull();
  });

  it('a card that was read stays when reading it again fails', async () => {
    const { run, getRun, show } = open();
    queryClient.setQueryData(definitionKeys.run('run-1'), run);
    getRun.mockRejectedValue(readError());
    show();
    await waitFor(() =>
      expect(queryClient.getQueryState(definitionKeys.run('run-1'))?.status).toBe('error'),
    );
    expect(screen.getByTestId('app-acquire-outcome')).toBeTruthy();
    expect(line()).toBeNull();
  });
});
