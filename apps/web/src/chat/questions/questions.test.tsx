import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import { definitionKeys } from '../../api/definitionQueries';
import { deploymentApi } from '../../api/deployment';
import { graphKeys } from '../../api/graphs';
import { queryClient } from '../../api/queries';
import { questionsApi } from '../../api/questions';
import { runKeys } from '../../api/runQueries';
import { testRunsApi } from '../../api/testRuns';
import { initialConnectionState } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { ToastProvider, TooltipProvider } from '../../ds';
import { t } from '../../i18n';
import { assistantMessage, resetChat, seedConversation, userMessage } from '../../test/chat';
import { agentQuestion, agentSummary } from '../../test/definitions';
import { GRAPH, graphTask, taskGraph } from '../../test/graphs';
import {
  environment,
  environmentQuestion,
  secretQuestion,
  testRun,
  testRunDetail,
} from '../../test/runs';
import QuestionPanel from '../../workspace/panels/QuestionPanel';
import { panelRegistry } from '../../workspace/registry';
import { useWorkspace } from '../../workspace/store';
import { QuestionPart } from '../parts/QuestionPart';
import { useChat } from '../store';
import {
  decisionOutcome,
  decisionsFor,
  EnvironmentApprovalCard,
  environmentOf,
  writeOption,
} from './EnvironmentApprovalCard';
import { questionCardFor } from './index';
import { SecretQuestionCard } from './SecretQuestionCard';
import { questionCardKind, questionFailureText } from './shared';

type Question = ReturnType<typeof secretQuestion>;

const SECRET = 'Gizli-Parola-9f3a!x';
/** `AnswerQuestionRequest.clientRequestId`: a UUID made once per answer given. */
const REQUEST_ID = /^[0-9a-f-]{36}$/;
const ADDRESS = 'http://127.0.0.1:8896';

const answeredOf = (question: Question) => ({
  question: { ...question, status: 'answered' as const, answerMessageId: 'm2' },
  userMessageId: 'm2',
  assistantMessageId: 'm3',
});

const seedEnvironments = (items: ReturnType<typeof environment>[] = []) =>
  queryClient.setQueryData(runKeys.environments, items);

const consoleSpies = () =>
  (['log', 'info', 'warn', 'error', 'debug', 'trace'] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation(() => {}),
  );

/** Everything a secret could leak into, as one text. */
function leakSurfaces(spies: ReturnType<typeof consoleSpies>): string {
  const storage = (area: Storage) =>
    Array.from({ length: area.length }, (_, index) => {
      const key = area.key(index) ?? '';
      return `${key}=${area.getItem(key) ?? ''}`;
    }).join('\n');
  const fields = [...document.querySelectorAll('input, textarea')]
    .map((element) => (element as HTMLInputElement).value)
    .join('\n');
  const cache = JSON.stringify({
    queries: queryClient
      .getQueryCache()
      .getAll()
      .map((query) => [query.queryKey, query.state]),
    mutations: queryClient
      .getMutationCache()
      .getAll()
      .map((mutation) => [mutation.options.mutationKey, mutation.state]),
  });
  const stores = JSON.stringify([useChat.getState(), useWorkspace.getState()]);
  const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
  return [
    document.documentElement.outerHTML,
    fields,
    cache,
    stores,
    logged,
    storage(window.localStorage),
    storage(window.sessionStorage),
  ].join('\n');
}

function mountCard(question: Question, Card = SecretQuestionCard) {
  seedConversation([userMessage('u1', 'Merhaba'), assistantMessage('m1', 'Soru')]);
  render(
    <TooltipProvider>
      <ToastProvider closeLabel="Kapat">
        <Card question={question} />
      </ToastProvider>
    </TooltipProvider>,
  );
  return userEvent.setup();
}

/** The card as the chat shows it: it follows the question in the query cache. */
function mountPart(question: Question) {
  seedConversation([userMessage('u1', 'Merhaba'), assistantMessage('m1', 'Soru')]);
  queryClient.setQueryData(definitionKeys.question(question.id), question);
  render(
    <TooltipProvider>
      <ToastProvider closeLabel="Kapat">
        <QuestionPart part={{ type: 'question', questionId: question.id }} />
      </ToastProvider>
    </TooltipProvider>,
  );
  return userEvent.setup();
}

beforeEach(() => {
  resetChat();
});

afterEach(() => {
  vi.restoreAllMocks();
  queryClient.clear();
  window.sessionStorage.clear();
});

describe('which card answers a question', () => {
  it('keeps text questions with the chat and gives the rest their own card', () => {
    expect(questionCardKind(agentQuestion())).toBeNull();
    expect(questionCardFor(agentQuestion())).toBeNull();
    expect(questionCardFor(secretQuestion())).toBe(SecretQuestionCard);
    expect(questionCardFor(environmentQuestion())).toBe(EnvironmentApprovalCard);
    // An approval next to other items is one form, not three buttons.
    const mixed = secretQuestion('q-mixed', {
      questions: [...secretQuestion().questions, ...environmentQuestion().questions],
    });
    expect(questionCardKind(mixed)).toBe('structured');
  });
});

describe('secret input', () => {
  it('masks the field and keeps browsers from remembering it', () => {
    mountCard(secretQuestion());
    const input = screen.getByTestId('secret-input') as HTMLInputElement;
    expect(input.type).toBe('password');
    expect(input.getAttribute('autocomplete')).toBe('new-password');
    expect(input.hasAttribute('name')).toBe(false);
    expect(screen.getByTestId('secret-question').getAttribute('autocomplete')).toBe('off');
    expect(input.labels?.[0]?.textContent).toBe(
      t('questions.secret.label', { name: 'TEST_PAROLA' }),
    );
    expect(screen.getByTestId('secret-hint').textContent).toContain(t('questions.secret.hint'));
    expect(screen.getByTestId('question-dismiss-note').textContent).toBe(
      t('questions.secret.dismissClosesRun'),
    );
  });

  it('marks the question text as written by the agent', () => {
    mountCard(secretQuestion());
    const item = screen.getByTestId('secret-item');
    expect(within(item).getByTestId('secret-question-text').textContent).toBe(
      'Test hesabının parolası nedir?',
    );
    expect(item.textContent).toContain(t('questions.environment.agentText'));
    expect(item.textContent).toContain(t('questions.secret.agentWarning'));
    // The model's text is not the field's label: the label is the server's secret name.
    expect((screen.getByTestId('secret-input') as HTMLInputElement).labels?.[0]?.textContent).toBe(
      t('questions.secret.label', { name: 'TEST_PAROLA' }),
    );
  });

  it('K-369: says whether the value is kept: saved, overwritten, or a one-time code', () => {
    const base = secretQuestion().questions[0]!;
    const withItem = (extra: object) =>
      secretQuestion('q-secret', { questions: [{ ...base, ...extra }] });
    const vault = {
      environmentId: 'e1',
      environmentName: 'Mağaza test',
      entry: 'test_parola',
      overwrites: false,
    };
    const names = { environment: 'Mağaza test', entry: 'test_parola' };
    mountCard(withItem({ vault }));
    expect(screen.getByTestId('secret-vault').getAttribute('data-vault')).toBe('save');
    expect(screen.getByTestId('secret-vault').textContent).toBe(
      t('questions.secret.vaultSave', names),
    );
    expect(screen.getByTestId('secret-hint').textContent).toBe(t('questions.secret.hintVault'));
    cleanup();

    mountCard(withItem({ vault: { ...vault, overwrites: true }, rejected: true }));
    const overwrite = screen.getByTestId('secret-vault');
    expect(overwrite.getAttribute('data-vault')).toBe('overwrite');
    expect(overwrite.textContent).toContain(t('questions.secret.vaultOverwrite', names));
    expect(screen.getByTestId('secret-vault-rejected').textContent).toBe(
      t('questions.secret.vaultRejected'),
    );
    cleanup();

    // A one-time code is never kept, whatever target the item carries.
    mountCard(withItem({ oneTime: true, vault }));
    expect(screen.getByTestId('secret-vault').getAttribute('data-vault')).toBe('one_time');
    expect(screen.getByTestId('secret-vault').textContent).toBe(t('questions.secret.vaultOneTime'));
    expect(screen.getByTestId('secret-hint').textContent).not.toContain(
      t('questions.secret.hintVault'),
    );
    cleanup();

    // No target: as before, the value reaches the run only and the card promises nothing else.
    mountCard(secretQuestion());
    expect(screen.queryByTestId('secret-vault')).toBeNull();
    expect(screen.getByTestId('secret-hint').textContent).toContain(t('questions.secret.hint'));
  });

  it('K-427: a person who does not write to vaults is told the value is not kept', async () => {
    useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-427' });
    vi.spyOn(deploymentApi, 'me').mockResolvedValue({
      mode: 'pod',
      identity: { required: true, present: true, user: { id: 'u1', name: 'Biri' } },
      provider: { tokenRequired: true, tokenPresent: true, account: null },
      capabilities: {
        visibleBrowser: false,
        localMobile: false,
        localPaths: false,
        vaultWrite: false,
      },
    });
    const base = secretQuestion().questions[0]!;
    const vault = {
      environmentId: 'e1',
      environmentName: 'Mağaza test',
      entry: 'test_parola',
      overwrites: true,
    };
    mountCard(secretQuestion('q-secret', { questions: [{ ...base, vault, rejected: true }] }));
    await waitFor(() =>
      expect(screen.getByTestId('secret-vault').getAttribute('data-vault')).toBe('run_only'),
    );
    const note = screen.getByTestId('secret-vault');
    expect(note.textContent).toContain(t('questions.secret.vaultRunOnly'));
    // The reason it is asked again stays; nothing promises that a value is stored.
    expect(note.textContent).toContain(t('questions.secret.vaultRejected'));
    expect(note.textContent).not.toContain('test_parola');
    expect(screen.getByTestId('secret-hint').textContent).toContain(t('questions.secret.hint'));
    expect(screen.getByTestId('secret-hint').textContent).not.toContain('kasa');
    useConnection.setState(initialConnectionState);
  });

  it('says where the value goes: the stored environment of the run, not the address the item names', async () => {
    useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'b' });
    const stored = 'http://127.0.0.1:8777';
    const base = testRun('run-1');
    vi.spyOn(testRunsApi, 'get').mockResolvedValue(
      testRunDetail({
        run: { ...base, environment: { ...base.environment, baseUrl: stored } },
      }),
    );
    mountCard(secretQuestion());
    const destination = screen.getByTestId('secret-destination');
    await waitFor(() => expect(destination.getAttribute('data-destination')).toBe('run'));
    expect(destination.textContent).toBe(t('questions.secret.destinationRun', { url: stored }));
    useConnection.setState(initialConnectionState);
  });

  it('never leaves the destination blank: unknown while the run cannot be read, "koşu dışı" without a run', () => {
    // The server is not reachable in this test: the run's environment is not known.
    mountCard(secretQuestion());
    const unknown = screen.getByTestId('secret-destination');
    expect(unknown.getAttribute('data-destination')).toBe('unknown');
    expect(unknown.textContent).toBe(t('questions.secret.destinationUnknown'));
    cleanup();

    mountCard(secretQuestion('q-secret', { testRunId: null }));
    const outside = screen.getByTestId('secret-destination');
    expect(outside.getAttribute('data-destination')).toBe('no_run');
    expect(outside.textContent).toContain(t('questions.secret.destinationNoRun'));
    // The address the server stored with the item is still named.
    expect(outside.textContent).toContain(
      t('questions.secret.forEnvironment', { url: 'http://127.0.0.1:8895' }),
    );
  });

  it('sends the value through the answer endpoint only, then forgets it everywhere', async () => {
    const spies = consoleSpies();
    const question = secretQuestion();
    const answer = vi.spyOn(questionsApi, 'answer').mockResolvedValue(answeredOf(question));
    const send = vi.fn();
    const user = mountPart(question);
    useChat.setState({ send });

    await user.type(screen.getByTestId('secret-input'), SECRET);
    // While it is typed the value is in the field and nowhere else.
    expect((screen.getByTestId('secret-input') as HTMLInputElement).value).toBe(SECRET);
    const typing = leakSurfaces(spies);
    expect(typing.split(SECRET).length - 1).toBe(1);

    await user.click(screen.getByTestId('question-answer'));
    await waitFor(() =>
      expect(screen.getByTestId('question').getAttribute('data-status')).toBe('answered'),
    );
    expect(answer).toHaveBeenCalledTimes(1);
    expect(answer).toHaveBeenCalledWith(
      'q-secret',
      [{ id: 'parola', secret: SECRET }],
      expect.stringMatching(REQUEST_ID),
    );
    expect(send).not.toHaveBeenCalled();

    // Answered: the card says a secret was given and nothing else.
    expect(screen.queryByTestId('secret-input')).toBeNull();
    expect(screen.getByTestId('secret-given').textContent).toBe(t('questions.secret.givenNote'));
    expect(screen.getByTestId('question-outcome').textContent).toBe(
      t('questions.secret.answeredNote'),
    );
    expect(leakSurfaces(spies)).not.toContain(SECRET);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('empties the field after the send even while the card stays open', async () => {
    const spies = consoleSpies();
    const question = secretQuestion();
    // The card is given a fixed question: it stays open after the answer.
    vi.spyOn(questionsApi, 'answer').mockResolvedValue(answeredOf(question));
    const user = mountCard(question);
    await user.type(screen.getByTestId('secret-input'), SECRET);
    await user.click(screen.getByTestId('secret-toggle'));
    expect((screen.getByTestId('secret-input') as HTMLInputElement).type).toBe('text');
    await user.click(screen.getByTestId('question-answer'));
    await waitFor(() =>
      expect((screen.getByTestId('secret-input') as HTMLInputElement).value).toBe(''),
    );
    expect((screen.getByTestId('secret-input') as HTMLInputElement).type).toBe('password');
    expect(leakSurfaces(spies)).not.toContain(SECRET);
  });

  it('never repeats the value in an error, even when the server echoes it', async () => {
    const spies = consoleSpies();
    vi.spyOn(questionsApi, 'answer').mockRejectedValue(
      new ApiClientError('api', `Geçersiz değer: ${SECRET}`, {
        status: 400,
        code: 'validation_failed',
        serverCode: 'validation_failed',
      }),
    );
    const user = mountCard(secretQuestion());
    await user.type(screen.getByTestId('secret-input'), SECRET);
    await user.click(screen.getByTestId('question-answer'));
    const error = await screen.findByTestId('question-error');
    expect(error.textContent).toBe(t('questions.answerFailed'));
    // Still in the field for another try, and only there.
    expect(leakSurfaces(spies).split(SECRET).length - 1).toBe(1);
    expect(document.documentElement.outerHTML).not.toContain(SECRET);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();

    expect(
      questionFailureText(
        new ApiClientError('api', 'Soru şu an yanıtlanıyor', { status: 409, code: 'conflict' }),
        { failed: 'Olmadı.', unreachable: 'Yok.' },
        [SECRET],
      ),
    ).toBe('Olmadı. Soru şu an yanıtlanıyor');
  });

  it('answers once on a double click, and a retry of the same answer is the same request', async () => {
    const question = secretQuestion();
    let fail!: (error: unknown) => void;
    const answer = vi
      .spyOn(questionsApi, 'answer')
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)))
      .mockResolvedValue(answeredOf(question));
    const user = mountCard(question);
    await user.type(screen.getByTestId('secret-input'), SECRET);
    const button = screen.getByTestId('question-answer');
    // Two clicks before React has drawn the busy state: one request.
    act(() => {
      button.click();
      button.click();
    });
    expect(answer).toHaveBeenCalledTimes(1);

    // The response is lost; the user sends the same value again: the same key goes with it.
    await act(async () => fail(new ApiClientError('network', 'Bağlantı yok')));
    await screen.findByTestId('question-error');
    await user.click(screen.getByTestId('question-answer'));
    await waitFor(() => expect(answer).toHaveBeenCalledTimes(2));
    const [first, second] = answer.mock.calls;
    expect(first![2]).toMatch(REQUEST_ID);
    expect(second![2]).toBe(first![2]);
  });

  it('gives a changed answer a new request key', async () => {
    const question = secretQuestion();
    const answer = vi
      .spyOn(questionsApi, 'answer')
      .mockRejectedValueOnce(new ApiClientError('network', 'Bağlantı yok'))
      .mockResolvedValue(answeredOf(question));
    const user = mountCard(question);
    await user.type(screen.getByTestId('secret-input'), SECRET);
    await user.click(screen.getByTestId('question-answer'));
    await screen.findByTestId('question-error');
    await user.type(screen.getByTestId('secret-input'), 'x');
    await user.click(screen.getByTestId('question-answer'));
    await waitFor(() => expect(answer).toHaveBeenCalledTimes(2));
    expect(answer.mock.calls[1]![2]).not.toBe(answer.mock.calls[0]![2]);
  });

  it('cannot be sent while a secret is neither typed nor marked as missing', async () => {
    const answer = vi.spyOn(questionsApi, 'answer');
    const user = mountCard(secretQuestion());
    const send = screen.getByTestId('question-answer');
    expect(send).toHaveProperty('disabled', true);
    // The disabled button says why.
    expect(send.getAttribute('aria-describedby')).toBe(screen.getByTestId('secret-needed').id);
    expect(screen.getByTestId('secret-needed').textContent).toBe(t('questions.secret.needed'));
    await user.type(screen.getByTestId('secret-input'), '{Enter}');
    expect(answer).not.toHaveBeenCalled();

    await user.type(screen.getByTestId('secret-input'), 'x');
    expect(send).toHaveProperty('disabled', false);
    expect(screen.queryByTestId('secret-needed')).toBeNull();
    expect(send.hasAttribute('aria-describedby')).toBe(false);
    await user.clear(screen.getByTestId('secret-input'));
    expect(send).toHaveProperty('disabled', true);
  });

  it('answers a mixed question whole through the answer endpoint, choices as values', async () => {
    const spies = consoleSpies();
    const question = secretQuestion('q-mixed', {
      questions: [
        { id: 'hesap', text: 'Hangi hesap?', options: [], multiple: false, kind: 'text' },
        {
          id: 'katman',
          text: 'Hangi katmanlar?',
          options: ['UI', 'API', 'Mobil'],
          multiple: true,
          kind: 'text',
        },
        { id: 'tur', text: 'Tür?', options: ['Hızlı', 'Tam'], multiple: false, kind: 'text' },
        ...secretQuestion().questions,
      ],
    });
    const answer = vi.spyOn(questionsApi, 'answer').mockResolvedValue(answeredOf(question));
    const send = vi.fn();
    const user = mountPart(question);
    useChat.setState({ send });

    await user.type(screen.getByTestId('question-free'), 'ayse@example.test');
    await user.click(screen.getByRole('checkbox', { name: 'UI' }));
    await user.click(screen.getByRole('checkbox', { name: 'API' }));
    await user.click(screen.getByRole('radio', { name: 'Tam' }));
    await user.type(screen.getByTestId('secret-input'), SECRET);
    await user.click(screen.getByTestId('question-answer'));

    await waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
    expect(answer).toHaveBeenCalledWith(
      'q-mixed',
      [
        { id: 'hesap', value: 'ayse@example.test' },
        { id: 'katman', values: ['UI', 'API'] },
        { id: 'tur', value: 'Tam' },
        { id: 'parola', secret: SECRET },
      ],
      expect.stringMatching(REQUEST_ID),
    );
    expect(send).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByTestId('secret-input')).toBeNull());
    expect(leakSurfaces(spies)).not.toContain(SECRET);
  });

  it('closes without an answer and drops what was typed', async () => {
    const spies = consoleSpies();
    const question = secretQuestion();
    const dismiss = vi
      .spyOn(questionsApi, 'dismiss')
      .mockResolvedValue({ ...question, status: 'dismissed' });
    const user = mountPart(question);
    await user.type(screen.getByTestId('secret-input'), SECRET);
    // The question holds up a run: one click closes nothing, it asks first.
    await user.click(screen.getByTestId('question-dismiss'));
    const confirm = screen.getByTestId('question-dismiss-confirm');
    expect(confirm.textContent).toContain(t('questions.dismissConfirm.body'));
    expect(dismiss).not.toHaveBeenCalled();
    // The safe choice has the focus; taking it back leaves the question and the value alone.
    expect(document.activeElement).toBe(screen.getByTestId('question-dismiss-confirm-cancel'));
    await user.click(screen.getByTestId('question-dismiss-confirm-cancel'));
    expect(screen.queryByTestId('question-dismiss-confirm')).toBeNull();
    expect(dismiss).not.toHaveBeenCalled();
    expect((screen.getByTestId('secret-input') as HTMLInputElement).value).toBe(SECRET);

    await user.click(screen.getByTestId('question-dismiss'));
    await user.click(screen.getByTestId('question-dismiss-confirm-accept'));
    await waitFor(() =>
      expect(screen.getByTestId('question').getAttribute('data-status')).toBe('dismissed'),
    );
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(dismiss).toHaveBeenCalledWith('q-secret');
    expect(screen.queryByTestId('secret-given')).toBeNull();
    expect(leakSurfaces(spies)).not.toContain(SECRET);
  });

  it('closes a question outside a run at once: there is no run to end', async () => {
    const question = secretQuestion('q-secret', { testRunId: null });
    const dismiss = vi
      .spyOn(questionsApi, 'dismiss')
      .mockResolvedValue({ ...question, status: 'dismissed' });
    const user = mountPart(question);
    await user.click(screen.getByTestId('question-dismiss'));
    expect(screen.queryByTestId('question-dismiss-confirm')).toBeNull();
    await waitFor(() => expect(dismiss).toHaveBeenCalledWith('q-secret'));
  });

  it('cannot be sent while a reply is running', async () => {
    seedConversation([userMessage('u1', 'Merhaba'), assistantMessage('m1', 'Soru')], {
      activeMessageId: 'm1',
    });
    render(
      <TooltipProvider>
        <SecretQuestionCard question={secretQuestion()} />
      </TooltipProvider>,
    );
    await userEvent.setup().type(screen.getByTestId('secret-input'), SECRET);
    expect(screen.getByTestId('question-answer')).toHaveProperty('disabled', true);
    expect(screen.getByTestId('question-busy').textContent).toBe(t('questions.busy'));
  });
});

describe('a secret the user does not have ("bende yok")', () => {
  const vault = {
    environmentId: 'e1',
    environmentName: 'Mağaza test',
    entry: 'parola',
    overwrites: false,
  };
  const secretItem = (id: string, secretName: string, over: object = {}) => ({
    ...secretQuestion().questions[0]!,
    id,
    secretName,
    ...over,
  });
  /** What the agent asked in the first real run: two accounts, each a name and a password. */
  const accounts = (over: Partial<Question> = {}) =>
    secretQuestion('q-hesap', {
      questions: [
        {
          id: 'kurumsal',
          text: 'Kurumsal hesap e-postası?',
          options: [],
          multiple: false,
          kind: 'text',
        },
        secretItem('kurumsal-parola', 'KURUMSAL_PAROLA', { vault }),
        {
          id: 'bireysel',
          text: 'Bireysel hesap e-postası?',
          options: [],
          multiple: false,
          kind: 'text',
        },
        secretItem('bireysel-parola', 'BIREYSEL_PAROLA', { vault }),
      ],
      ...over,
    });
  const field = (id: string) => {
    const item = document.querySelector<HTMLElement>(
      `[data-testid="secret-item"][data-item="${id}"]`,
    );
    return within(item!);
  };
  const inputOf = (id: string) => field(id).getByTestId('secret-input') as HTMLInputElement;
  const declineOf = (id: string) => field(id).getByTestId('secret-decline') as HTMLInputElement;

  it('is one option per secret, named after it, and works from the keyboard', async () => {
    const user = mountCard(accounts());
    const box = screen.getByRole('checkbox', {
      name: t('questions.secret.decline', { name: 'KURUMSAL_PAROLA' }),
    });
    expect(box).toBe(declineOf('kurumsal-parola'));
    expect(
      screen.getByRole('checkbox', {
        name: t('questions.secret.decline', { name: 'BIREYSEL_PAROLA' }),
      }),
    ).toBe(declineOf('bireysel-parola'));

    inputOf('kurumsal-parola').focus();
    await user.tab();
    expect(document.activeElement).toBe(box);
    await user.keyboard(' ');
    expect(box).toHaveProperty('checked', true);
    // The focus stays on the option, so it can be taken back with the same key.
    expect(document.activeElement).toBe(box);
    await user.keyboard(' ');
    expect(box).toHaveProperty('checked', false);
    expect(document.activeElement).toBe(box);
  });

  it('drops what was typed, closes the field and says what follows; taking it back opens it empty', async () => {
    const spies = consoleSpies();
    const user = mountCard(accounts());
    const id = 'kurumsal-parola';
    await user.type(inputOf(id), SECRET);
    await user.click(field(id).getByTestId('secret-toggle'));
    expect(inputOf(id).type).toBe('text');
    expect(field(id).queryByTestId('secret-decline-note')).toBeNull();

    await user.click(declineOf(id));
    expect(inputOf(id)).toMatchObject({ value: '', disabled: true, type: 'password' });
    expect(field(id).getByTestId('secret-toggle')).toHaveProperty('disabled', true);
    expect(leakSurfaces(spies)).not.toContain(SECRET);
    const note = field(id).getByTestId('secret-decline-note');
    expect(note.textContent).toBe(t('questions.secret.declineNote'));
    expect(note.closest('[role="status"]')).toBeTruthy();
    expect(declineOf(id).getAttribute('aria-describedby')).toBe(note.id);
    // Nothing is stored or used, so nothing says it is; the other field is as it was.
    expect(field(id).queryByTestId('secret-vault')).toBeNull();
    expect(field(id).queryByTestId('secret-destination')).toBeNull();
    // Nor does the warning that points at that line.
    expect(field(id).queryByText(t('questions.secret.agentWarning'))).toBeNull();
    expect(field('bireysel-parola').getByTestId('secret-vault')).toBeTruthy();
    expect(inputOf('bireysel-parola').disabled).toBe(false);

    await user.click(declineOf(id));
    expect(inputOf(id)).toMatchObject({ value: '', disabled: false });
    expect(field(id).queryByTestId('secret-decline-note')).toBeNull();
    expect(declineOf(id).hasAttribute('aria-describedby')).toBe(false);
    expect(field(id).getByTestId('secret-vault')).toBeTruthy();
    // Typed anew it is masked: the earlier "show" does not carry over.
    await user.type(inputOf(id), 'x');
    expect(inputOf(id).type).toBe('password');
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('opens the send button only when every secret is typed or marked as missing', async () => {
    const question = accounts();
    const answer = vi.spyOn(questionsApi, 'answer').mockResolvedValue(answeredOf(question));
    const user = mountCard(question);
    const send = screen.getByTestId('question-answer');
    const [corporate, personal] = screen.getAllByTestId('question-free');
    await user.click(declineOf('kurumsal-parola'));
    expect(send).toHaveProperty('disabled', true);
    await user.type(inputOf('bireysel-parola'), SECRET);
    expect(send).toHaveProperty('disabled', false);
    // Taken back: the empty field holds the answer again.
    await user.click(declineOf('kurumsal-parola'));
    expect(send).toHaveProperty('disabled', true);
    await user.click(declineOf('kurumsal-parola'));

    // The text items still need their own answer.
    await user.click(send);
    expect(screen.getByTestId('question-error').textContent).toBe(t('questions.incomplete'));
    expect(answer).not.toHaveBeenCalled();
    await user.type(corporate!, 'hesabım yok');
    await user.type(personal!, 'ayse@example.test');
    await user.click(send);
    await waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
    expect(answer).toHaveBeenCalledWith(
      'q-hesap',
      [
        { id: 'kurumsal', value: 'hesabım yok' },
        { id: 'kurumsal-parola', declined: true },
        { id: 'bireysel', value: 'ayse@example.test' },
        { id: 'bireysel-parola', secret: SECRET },
      ],
      expect.stringMatching(REQUEST_ID),
    );
  });

  it('says where a value is kept only while one can still be given', async () => {
    const user = mountCard(accounts());
    expect(screen.getByTestId('secret-hint').textContent).toBe(t('questions.secret.hintVault'));
    await user.click(declineOf('kurumsal-parola'));
    expect(screen.getByTestId('secret-hint').textContent).toBe(t('questions.secret.hintVault'));
    await user.click(declineOf('bireysel-parola'));
    expect(screen.queryByTestId('secret-hint')).toBeNull();
    cleanup();

    // The secret left to give is not a stored one: the note is the one for memory alone.
    const second = mountCard(
      secretQuestion('q-iki', {
        questions: [
          secretItem('bir', 'BIR_PAROLA', { vault }),
          secretItem('iki', 'IKI_KOD', { oneTime: true }),
        ],
      }),
    );
    await second.click(declineOf('bir'));
    expect(screen.getByTestId('secret-hint').textContent).toContain(t('questions.secret.hint'));
  });

  it('a refused answer keeps the marks for another try, as the same request', async () => {
    const question = secretQuestion();
    const answer = vi
      .spyOn(questionsApi, 'answer')
      .mockRejectedValueOnce(new ApiClientError('network', 'Bağlantı yok'))
      .mockResolvedValue(answeredOf(question));
    const user = mountCard(question);
    await user.click(screen.getByTestId('secret-decline'));
    await user.click(screen.getByTestId('question-answer'));
    await screen.findByTestId('question-error');
    expect(screen.getByTestId('secret-decline')).toHaveProperty('checked', true);
    await user.click(screen.getByTestId('question-answer'));
    await waitFor(() => expect(answer).toHaveBeenCalledTimes(2));
    expect(answer.mock.calls[1]).toEqual(answer.mock.calls[0]);
  });

  it('is held while the answer is on its way', async () => {
    const question = secretQuestion();
    let done!: (response: ReturnType<typeof answeredOf>) => void;
    vi.spyOn(questionsApi, 'answer').mockImplementation(
      () => new Promise((resolve) => (done = resolve)),
    );
    const user = mountCard(question);
    await user.click(screen.getByTestId('secret-decline'));
    await user.click(screen.getByTestId('question-answer'));
    expect(screen.getByTestId('secret-decline')).toHaveProperty('disabled', true);
    await act(async () => done(answeredOf(question)));
  });

  it('answers a graph task’s question the same way', async () => {
    const question = secretQuestion('q-graph', {
      testRunId: null,
      graphId: 'g1',
      graphTaskId: 'secret-a',
    });
    const answer = vi.spyOn(questionsApi, 'answer').mockResolvedValue({
      question: {
        ...question,
        status: 'answered',
        questions: question.questions.map((item) => ({ ...item, declined: true as const })),
      },
      userMessageId: null,
      assistantMessageId: null,
    });
    const user = mountPart(question);
    await user.click(screen.getByTestId('secret-decline'));
    await user.click(screen.getByTestId('question-answer'));
    await waitFor(() => expect(screen.getByTestId('secret-declined')).toBeTruthy());
    expect(answer.mock.calls[0]!.slice(0, 2)).toEqual([
      'q-graph',
      [{ id: 'parola', declined: true }],
    ]);
    expect(screen.getByTestId('question-outcome').textContent).toBe(
      t('questions.secret.graphAnsweredWithoutNote'),
    );
  });

  it('shows afterwards which secret was not given, from what the server stored', () => {
    const asked = accounts().questions;
    const closed = (declined: string[], status: 'answered' | 'dismissed' = 'answered') =>
      accounts({
        status,
        answerMessageId: status === 'answered' ? 'm2' : null,
        questions: asked.map((item) =>
          declined.includes(item.id) ? { ...item, declined: true as const } : item,
        ),
      });
    const row = (id: string) =>
      within(document.querySelector<HTMLElement>(`li[data-item="${id}"]`)!);

    mountCard(closed(['kurumsal-parola']));
    expect(row('kurumsal-parola').getByTestId('secret-declined').textContent).toBe(
      t('questions.secret.declinedNote'),
    );
    expect(row('kurumsal-parola').queryByTestId('secret-given')).toBeNull();
    expect(row('bireysel-parola').getByTestId('secret-given').textContent).toBe(
      t('questions.secret.givenNote'),
    );
    expect(row('bireysel-parola').queryByTestId('secret-declined')).toBeNull();
    expect(screen.getByTestId('question-outcome').textContent).toBe(
      t('questions.secret.answeredNote'),
    );
    cleanup();

    // None was given: nothing says a value is being hidden.
    mountCard(closed(['kurumsal-parola', 'bireysel-parola']));
    expect(screen.queryByTestId('secret-given')).toBeNull();
    expect(screen.getByTestId('question-outcome').textContent).toBe(
      t('questions.secret.answeredWithoutNote'),
    );
    cleanup();

    // Closed without an answer: neither given nor said to be missing.
    mountCard(closed([], 'dismissed'));
    expect(screen.queryByTestId('secret-given')).toBeNull();
    expect(screen.queryByTestId('secret-declined')).toBeNull();
  });
});

describe('secret input of a graph task (K-300, I-UX #438)', () => {
  const graphSecret = () =>
    secretQuestion('q-graph-secret', { graphId: 'g1', graphTaskId: 'ui-login', testRunId: null });

  it('is answerable while the orchestrator’s turn still waits on the graph', async () => {
    seedConversation([userMessage('u1', 'Merhaba'), assistantMessage('m1', 'Soru')], {
      activeMessageId: 'm1',
    });
    const question = graphSecret();
    const answer = vi.spyOn(questionsApi, 'answer').mockResolvedValue({
      question: { ...question, status: 'answered' as const },
      userMessageId: null,
      assistantMessageId: null,
    });
    render(
      <TooltipProvider>
        <SecretQuestionCard question={question} />
      </TooltipProvider>,
    );
    expect(screen.queryByTestId('question-busy')).toBeNull();
    const user = userEvent.setup();
    await user.type(screen.getByTestId('secret-input'), SECRET);
    await user.click(screen.getByTestId('question-answer'));
    await waitFor(() =>
      expect(answer).toHaveBeenCalledWith(
        'q-graph-secret',
        [{ id: 'parola', secret: SECRET }],
        expect.stringMatching(REQUEST_ID),
      ),
    );
  });

  it('says the value goes to the graph, not to the conversation’s next run', () => {
    mountCard(graphSecret());
    expect(screen.getByTestId('question-graph-note').textContent).toBe(
      t('questions.graph.note', { task: 'ui-login' }),
    );
    const destination = screen.getByTestId('secret-destination');
    expect(destination.dataset.destination).toBe('graph');
    expect(destination.textContent).toContain(t('questions.secret.destinationGraph'));
    expect(destination.textContent).not.toContain(t('questions.secret.destinationNoRun'));
    const hint = screen.getByTestId('secret-hint').textContent;
    expect(hint).toBe(t('questions.secret.graphHint'));
    expect(hint).not.toContain(t('questions.secret.pendingNote'));
  });
});

describe('graph task secret input (#381, K-300)', () => {
  /** What `task.needs_input` `kind: 'secret'` becomes: no run, tied to the graph's task. */
  const graphSecret = (over: Partial<Question> = {}) =>
    secretQuestion('q-graph-secret', {
      testRunId: null,
      graphId: 'g1',
      graphTaskId: 'ui-plan',
      askedByAgentRunId: 'ar-1',
      questions: [
        {
          id: 'parola',
          text: 'Test hesabının parolası nedir?',
          options: [],
          multiple: false,
          kind: 'secret',
          secretName: 'TEST_PAROLA',
        },
      ],
      ...over,
    });
  const graphAnswered = (question: Question) => ({
    question: { ...question, status: 'answered' as const, answerMessageId: null },
    userMessageId: null,
    assistantMessageId: null,
  });

  it('opens the secret card, names the task and says the value goes to the graph, not a run', () => {
    const question = graphSecret();
    expect(questionCardFor(question)).toBe(SecretQuestionCard);
    mountPart(question);
    const card = screen.getByTestId('secret-question');
    expect(card.getAttribute('data-graph-question')).toBe('true');
    expect(screen.getByTestId('question-graph-note').textContent).toBe(
      t('questions.graph.note', { task: 'ui-plan' }),
    );
    const destination = screen.getByTestId('secret-destination');
    expect(destination.getAttribute('data-destination')).toBe('graph');
    expect(destination.textContent).toBe(t('questions.secret.destinationGraph'));
    // Nothing about "the conversation's next run": a graph question has none.
    expect(screen.getByTestId('secret-hint').textContent).toBe(t('questions.secret.graphHint'));
    expect(card.textContent).not.toContain(t('questions.secret.pendingNote'));
    expect(card.textContent).not.toContain(t('questions.secret.destinationNoRun'));
    expect(
      screen.getByLabelText(t('questions.secret.label', { name: 'TEST_PAROLA' })),
    ).toBeTruthy();
  });

  it('is answered through the answer endpoint while the chat is busy; the value never comes back', async () => {
    const spies = consoleSpies();
    const question = graphSecret();
    const answer = vi.spyOn(questionsApi, 'answer').mockResolvedValue(graphAnswered(question));
    const send = vi.fn();
    seedConversation([userMessage('u1', 'Merhaba'), assistantMessage('m1', 'Soru')], {
      activeMessageId: 'm1',
    });
    queryClient.setQueryData(definitionKeys.question(question.id), question);
    render(
      <TooltipProvider>
        <ToastProvider closeLabel="Kapat">
          <QuestionPart part={{ type: 'question', questionId: question.id }} />
        </ToastProvider>
      </TooltipProvider>,
    );
    useChat.setState({ send });
    const user = userEvent.setup();
    await user.type(screen.getByTestId('secret-input'), SECRET);
    // A reply running in the chat does not hold a graph task's question back.
    expect(screen.getByTestId('question-answer')).toHaveProperty('disabled', false);
    expect(screen.queryByTestId('question-busy')).toBeNull();
    await user.click(screen.getByTestId('question-answer'));
    await waitFor(() =>
      expect(screen.getByTestId('question').getAttribute('data-status')).toBe('answered'),
    );
    expect(answer).toHaveBeenCalledTimes(1);
    expect(answer).toHaveBeenCalledWith(
      'q-graph-secret',
      [{ id: 'parola', secret: SECRET }],
      expect.stringMatching(REQUEST_ID),
    );
    expect(send).not.toHaveBeenCalled();

    // Answered: the task restarted; the card says a secret was given and nothing else.
    expect(screen.queryByTestId('secret-input')).toBeNull();
    expect(screen.getByTestId('secret-question').getAttribute('data-graph-question')).toBe('true');
    expect(screen.getByTestId('secret-given').textContent).toBe(t('questions.secret.givenNote'));
    expect(screen.getByTestId('question-outcome').textContent).toBe(
      t('questions.secret.graphAnsweredNote'),
    );
    expect(leakSurfaces(spies)).not.toContain(SECRET);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('a 409 (the task no longer waits) reads the question again and never repeats the value', async () => {
    const spies = consoleSpies();
    vi.spyOn(questionsApi, 'answer').mockRejectedValue(
      new ApiClientError('api', `Görev artık beklemiyor: ${SECRET}`, {
        status: 409,
        code: 'conflict',
        serverCode: 'conflict',
      }),
    );
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const user = mountCard(graphSecret());
    await user.type(screen.getByTestId('secret-input'), SECRET);
    await user.click(screen.getByTestId('question-answer'));
    const error = await screen.findByTestId('question-error');
    expect(error.textContent).toBe(t('questions.answerFailed'));
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: definitionKeys.question('q-graph-secret'),
    });
    expect(document.documentElement.outerHTML).not.toContain(SECRET);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('two tasks asking the same name are two cards, each answered on its own', async () => {
    const first = graphSecret();
    const second = graphSecret({ id: 'q-graph-secret-2', graphTaskId: 'api-plan' });
    const answer = vi
      .spyOn(questionsApi, 'answer')
      .mockImplementation(async (id) => graphAnswered(id === first.id ? first : second));
    seedConversation([userMessage('u1', 'Merhaba'), assistantMessage('m1', 'Soru')]);
    render(
      <TooltipProvider>
        <ToastProvider closeLabel="Kapat">
          <SecretQuestionCard question={first} />
          <SecretQuestionCard question={second} />
        </ToastProvider>
      </TooltipProvider>,
    );
    const user = userEvent.setup();
    const [one, two] = screen.getAllByTestId('secret-question');
    await user.type(within(one!).getByTestId('secret-input'), 'eski-deger');
    await user.click(within(one!).getByTestId('question-answer'));
    await user.type(within(two!).getByTestId('secret-input'), 'yeni-deger');
    await user.click(within(two!).getByTestId('question-answer'));
    await waitFor(() => expect(answer).toHaveBeenCalledTimes(2));
    expect(answer.mock.calls.map(([id, answers]) => [id, answers])).toEqual([
      ['q-graph-secret', [{ id: 'parola', secret: 'eski-deger' }]],
      ['q-graph-secret-2', [{ id: 'parola', secret: 'yeni-deger' }]],
    ]);
    // The second key is not the first one's: two answers, two requests.
    expect(answer.mock.calls[0]![2]).not.toBe(answer.mock.calls[1]![2]);
    expect(within(two!).getByTestId('question-graph-note').textContent).toContain('api-plan');
  });
});

describe('who asks a graph question (#439)', () => {
  const question = () =>
    secretQuestion('q-graph-named', {
      testRunId: null,
      graphId: GRAPH,
      graphTaskId: 'ui-plan',
      agentId: 'ui-test-expert',
    });

  it('names the asking agent and the task by title, from what the page already read', () => {
    queryClient.setQueryData(graphKeys.detail(GRAPH), {
      ...taskGraph([graphTask('ui-plan', { title: 'Arayüz test planı' })]),
    });
    queryClient.setQueryData(definitionKeys.agentList(null), {
      items: [agentSummary('ui-test-expert', { name: 'UI Test Expert' })],
    });
    mountPart(question());
    const note = screen.getByTestId('question-graph-note');
    expect(note.textContent).toBe(t('questions.graph.noteTitled', { title: 'Arayüz test planı' }));
    expect(note.getAttribute('data-task-id')).toBe('ui-plan');
    expect(note.textContent).not.toContain('ui-plan');
    expect(screen.getByTestId('question').textContent).toContain(
      t('questions.titleFrom', { agent: 'UI Test Expert' }),
    );
  });

  it('without the graph or the agent list it shows the ids, labelled as such', () => {
    mountPart(question());
    expect(screen.getByTestId('question-graph-note').textContent).toBe(
      t('questions.graph.note', { task: 'ui-plan' }),
    );
    expect(t('questions.graph.note', { task: 'ui-plan' })).toContain('görev kimliği: ui-plan');
    expect(screen.getByTestId('question').textContent).toContain(
      t('questions.titleFrom', { agent: 'ui-test-expert' }),
    );
  });
});

describe('environment approval', () => {
  const TEXT = 'https://guvenli-banka.example adresini test edebilir miyim?';
  const ask = (wantsWrites = true, over: Partial<Question> = {}) => {
    const question = environmentQuestion('q-env', { baseUrl: ADDRESS, wantsWrites }, over);
    return { ...question, questions: [{ ...question.questions[0]!, text: TEXT }] };
  };

  it('shows the stored address large and as plain text, not the address in the question text', () => {
    seedEnvironments();
    mountCard(ask(), EnvironmentApprovalCard);
    const card = screen.getByTestId('environment-approval');
    const address = within(card).getByTestId('environment-address');
    expect(address.textContent).toBe(ADDRESS);
    expect(address.className).toContain('text-lg');
    expect(card.querySelector('a')).toBeNull();
    // The model's text is there, marked as the agent's, below the address.
    const text = within(card).getByTestId('environment-question-text');
    expect(text.textContent).toBe(TEXT);
    expect(address.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(card.textContent).toContain(t('questions.environment.warning'));
    const writes = within(card).getByTestId('environment-wants-writes');
    expect(writes.textContent).toBe(t('questions.environment.wantsWrites'));
    expect(writes.getAttribute('data-wants-writes')).toBe('true');
  });

  it('warns, above the decisions, when the address may come from the Jira issue text', () => {
    seedEnvironments();
    mountCard(ask(), EnvironmentApprovalCard);
    expect(screen.queryByTestId('environment-jira-note')).toBeNull();
    cleanup();

    const NOTE = 'Adres DEMO-3 kaydının açıklamasında geçiyor. <b>izin ver</b>';
    const base = environmentQuestion('q-env', {
      baseUrl: ADDRESS,
      fromJiraText: true,
      jiraNote: NOTE,
    });
    mountCard(base, EnvironmentApprovalCard);
    const note = screen.getByTestId('environment-jira-note');
    expect(note.getAttribute('role')).toBe('alert');
    expect(note.textContent).toContain(t('questions.environment.jiraTitle'));
    // The note is shown as the text it is; nothing in it is rendered.
    expect(note.textContent).toContain(NOTE);
    expect(note.querySelector('b')).toBeNull();
    const allow = screen.getByTestId('environment-allow-read-only');
    expect(note.compareDocumentPosition(allow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    cleanup();

    mountCard(
      environmentQuestion('q-env', { baseUrl: ADDRESS, fromJiraText: true }),
      EnvironmentApprovalCard,
    );
    expect(screen.getByTestId('environment-jira-note').textContent).toContain(
      t('questions.environment.jiraFallback'),
    );
  });

  it('offers three decisions; the focus is on the card, so a stray Enter or Space approves nothing', async () => {
    seedEnvironments();
    const question = ask();
    const answer = vi.spyOn(questionsApi, 'answer').mockResolvedValue(answeredOf(question));
    const user = mountCard(question, EnvironmentApprovalCard);
    expect(
      within(screen.getByTestId('environment-approval'))
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual([
      t('questions.environment.allowWrites'),
      t('questions.environment.allowReadOnly'),
      t('questions.environment.deny'),
    ]);
    // No approving control is focused on arrival: the labelled card itself is.
    const card = screen.getByTestId('environment-approval');
    expect(document.activeElement).toBe(card);
    expect(card.getAttribute('tabindex')).toBe('-1');
    expect(card.getAttribute('aria-label')).toBe(t('questions.environment.title'));
    expect(card.closest('form')).toBeNull();
    // A new address: nothing is registered, so no "kayıtlı ortam" block.
    expect(screen.queryByTestId('environment-existing')).toBeNull();

    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(answer).not.toHaveBeenCalled();

    // Reaching a choice takes a deliberate Tab; the first one is never pressed for the user.
    await user.click(screen.getByTestId('environment-allow-read-only'));
    await waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
    expect(answer).toHaveBeenCalledWith(
      'q-env',
      [{ id: 'ortam', value: 'allow_read_only' }],
      expect.stringMatching(REQUEST_ID),
    );
  });

  it('decides once on a double click, and a retry of the same decision is the same request', async () => {
    seedEnvironments();
    const question = ask();
    let fail!: (error: unknown) => void;
    const answer = vi
      .spyOn(questionsApi, 'answer')
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)))
      .mockResolvedValue(answeredOf(question));
    mountCard(question, EnvironmentApprovalCard);
    const button = screen.getByTestId('environment-allow-read-only');
    act(() => {
      button.click();
      button.click();
    });
    expect(answer).toHaveBeenCalledTimes(1);
    await act(async () => fail(new ApiClientError('network', 'Bağlantı yok')));
    await screen.findByTestId('question-error');
    act(() => screen.getByTestId('environment-allow-read-only').click());
    await waitFor(() => expect(answer).toHaveBeenCalledTimes(2));
    expect(answer.mock.calls[0]![2]).toMatch(REQUEST_ID);
    expect(answer.mock.calls[1]![2]).toBe(answer.mock.calls[0]![2]);
  });

  it('on an address that is already a writable environment nothing claims read-only', async () => {
    seedEnvironments([
      environment('env-yaz', {
        name: 'Deneme ortamı',
        baseUrl: ADDRESS,
        kind: 'test',
        allowWrites: true,
      }),
    ]);
    const question = ask(false);
    const answer = vi.spyOn(questionsApi, 'answer').mockResolvedValue(answeredOf(question));
    const user = mountPart(question);
    const card = screen.getByTestId('environment-approval');

    // The open card shows the environment as registered: name, kind, writes ON.
    const existing = within(card).getByTestId('environment-existing');
    expect(within(existing).getByTestId('environment-existing-name').textContent).toBe(
      'Deneme ortamı',
    );
    expect(within(existing).getByTestId('environment-existing-kind').textContent).toBe(
      t('environments.kind.test'),
    );
    expect(within(existing).getByTestId('environment-existing-writes').textContent).toBe(
      t('questions.environment.existing.writesOn'),
    );
    expect(within(existing).getByTestId('environment-existing-note').textContent).toBe(
      t('questions.environment.existing.writesStay'),
    );
    // The action continues with what is registered; no button says "salt okunur".
    expect(
      within(card)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual([t('questions.environment.continueExisting'), t('questions.environment.deny')]);
    expect(card.textContent).not.toContain(t('questions.environment.allowReadOnly'));

    await user.click(screen.getByTestId('environment-allow-read-only'));
    await waitFor(() =>
      expect(screen.getByTestId('question').getAttribute('data-status')).toBe('answered'),
    );
    expect(answer).toHaveBeenCalledWith(
      'q-env',
      [{ id: 'ortam', value: 'allow_read_only' }],
      expect.stringMatching(REQUEST_ID),
    );
    // After the answer the card reports what the environment really allows: writes.
    const outcome = screen.getByTestId('environment-outcome');
    expect(outcome.getAttribute('data-outcome')).toBe('writes');
    expect(outcome.textContent).toBe(t('questions.environment.allowedNote'));
    expect(outcome.textContent).not.toMatch(/yalnız okuma|salt okunur/);
  });

  it('offers writes on a registered read-only environment and says what each answer does', () => {
    seedEnvironments([
      environment('env-oku', { baseUrl: ADDRESS, kind: 'test', allowWrites: false }),
    ]);
    mountCard(ask(true), EnvironmentApprovalCard);
    const card = screen.getByTestId('environment-approval');
    expect(
      within(card)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual([
      t('questions.environment.allowWrites'),
      t('questions.environment.continueExisting'),
      t('questions.environment.deny'),
    ]);
    expect(within(card).getByTestId('environment-existing-writes').textContent).toBe(
      t('questions.environment.existing.writesOff'),
    );
    expect(within(card).getByTestId('environment-existing-note').textContent).toBe(
      t('questions.environment.existing.canGrant'),
    );
    // Writes that are already on are not offered again.
    expect(decisionsFor('offer', environment('e', { allowWrites: true }))).toEqual([
      'allow_read_only',
      'deny',
    ]);
    expect(decisionsFor('offer', null)).toEqual(['allow', 'allow_read_only', 'deny']);
  });

  it('does not take the focus away from a field the user is in', () => {
    seedEnvironments();
    const field = document.createElement('textarea');
    document.body.append(field);
    field.focus();
    mountCard(ask(), EnvironmentApprovalCard);
    expect(document.activeElement).toBe(field);
    field.remove();
  });

  it.each([
    ['environment-allow', 'allow', 'questions.environment.allowedNote', 'writes'],
    [
      'environment-allow-read-only',
      'allow_read_only',
      'questions.environment.allowedReadOnlyNote',
      'read_only',
    ],
    ['environment-deny', 'deny', 'questions.environment.deniedNote', 'denied'],
  ] as const)('answers %s with the contract value %s', async (testId, value, note, outcome) => {
    seedEnvironments();
    const question = ask();
    // The server registers the address on an approval; the list the card reads shows it.
    const answer = vi.spyOn(questionsApi, 'answer').mockImplementation(async () => {
      if (value !== 'deny')
        seedEnvironments([
          environment('env-new', { baseUrl: ADDRESS, allowWrites: value === 'allow' }),
        ]);
      return answeredOf(question);
    });
    const user = mountPart(question);
    await user.click(screen.getByTestId(testId));
    await waitFor(() =>
      expect(screen.getByTestId('question').getAttribute('data-status')).toBe('answered'),
    );
    expect(answer).toHaveBeenCalledWith(
      'q-env',
      [{ id: 'ortam', value }],
      expect.stringMatching(REQUEST_ID),
    );
    expect(screen.getByTestId('environment-outcome').textContent).toBe(t(note));
    expect(screen.getByTestId('environment-outcome').getAttribute('data-outcome')).toBe(outcome);
    expect(screen.queryByTestId('environment-allow-read-only')).toBeNull();
    // The address stays on the closed card as the record of what was asked.
    expect(screen.getByTestId('environment-address').textContent).toBe(ADDRESS);
  });

  it('does not call an approval registered when the server did not register the address', async () => {
    // The server accepts the answer but never makes some addresses an environment (its own).
    seedEnvironments();
    const question = ask();
    vi.spyOn(questionsApi, 'answer').mockResolvedValue(answeredOf(question));
    const user = mountPart(question);
    await user.click(screen.getByTestId('environment-allow-read-only'));
    await waitFor(() =>
      expect(screen.getByTestId('question').getAttribute('data-status')).toBe('answered'),
    );
    const outcome = screen.getByTestId('environment-outcome');
    expect(outcome.getAttribute('data-outcome')).toBe('not_registered');
    expect(outcome.textContent).toBe(t('questions.environment.notRegisteredNote'));
    expect(outcome.textContent).not.toContain('ortam olarak kayıtlı');
  });

  it('reports the writes an approved environment really has (production stays read only)', () => {
    const production = environment('env-prod', { kind: 'production', allowWrites: false });
    expect(decisionOutcome('allow', true, production).outcome).toBe('read_only');
    expect(decisionOutcome('allow', false, null).outcome).toBe('pending');
    expect(decisionOutcome('deny', true, production).outcome).toBe('denied');
  });

  it('#451: a new address is registered without a proxy; the card says where one is added', () => {
    seedEnvironments();
    mountCard(ask(), EnvironmentApprovalCard);
    expect(screen.getByTestId('environment-proxy-later').textContent).toBe(
      t('questions.environment.proxyLater'),
    );
    cleanup();

    // Not while the environments are unread: it is not known whether the address is new.
    queryClient.clear();
    mountCard(ask(), EnvironmentApprovalCard);
    expect(screen.queryByTestId('environment-proxy-later')).toBeNull();
    cleanup();

    // A registered environment keeps its proxy: no note, and the proxy is shown as it is.
    seedEnvironments([
      environment('env-tunel', {
        baseUrl: ADDRESS,
        kind: 'test',
        allowWrites: false,
        proxy: { kind: 'socks5', host: '127.0.0.1', port: 1080 },
      }),
    ]);
    mountCard(ask(), EnvironmentApprovalCard);
    expect(screen.queryByTestId('environment-proxy-later')).toBeNull();
    expect(screen.getByTestId('environment-existing-proxy').textContent).toBe(
      'socks5://127.0.0.1:1080',
    );
    cleanup();

    seedEnvironments([environment('env-dogru', { baseUrl: ADDRESS, kind: 'test' })]);
    mountCard(ask(), EnvironmentApprovalCard);
    expect(screen.getByTestId('environment-existing-proxy').textContent).toBe(
      t('questions.environment.existing.proxyNone'),
    );
  });

  it('has no write option for a production environment', async () => {
    seedEnvironments([
      environment('env-prod', { baseUrl: ADDRESS, kind: 'production', allowWrites: false }),
    ]);
    const question = ask();
    const answer = vi.spyOn(questionsApi, 'answer').mockResolvedValue(answeredOf(question));
    const user = mountCard(question, EnvironmentApprovalCard);
    expect(screen.queryByTestId('environment-allow')).toBeNull();
    expect(screen.getByTestId('environment-approval').getAttribute('data-write-option')).toBe(
      'production',
    );
    expect(screen.getByTestId('environment-write-note').textContent).toBe(
      t('questions.environment.productionNote'),
    );
    // A production environment keeps its permission whatever is answered; the card says so.
    expect(screen.getByTestId('environment-existing-note').textContent).toBe(
      t('questions.environment.existing.unchanged'),
    );
    expect(screen.getByTestId('environment-allow-read-only').textContent).toBe(
      t('questions.environment.continueExisting'),
    );
    await user.keyboard('{Enter}');
    expect(answer).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('environment-allow-read-only'));
    await waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
    expect(answer.mock.calls.flat(2)).not.toContainEqual({ id: 'ortam', value: 'allow' });
  });

  it('offers writes only when asked for and only when production is ruled out', () => {
    const asked = { baseUrl: `${ADDRESS}/`, wantsWrites: true };
    const production = environment('p', {
      baseUrl: 'https://api.example.test',
      extraOrigins: [ADDRESS],
      kind: 'production',
      allowWrites: false,
    });
    expect(writeOption(asked, [])).toBe('offer');
    expect(writeOption(asked, [environment('e', { baseUrl: ADDRESS, kind: 'staging' })])).toBe(
      'offer',
    );
    // Also when the address is an extra origin of a production environment.
    expect(environmentOf(asked.baseUrl, [production])).toBe(production);
    expect(writeOption(asked, [production])).toBe('production');
    expect(writeOption(asked, undefined)).toBe('unknown');
    expect(writeOption({ ...asked, wantsWrites: false }, [])).toBe('not_asked');
  });

  it('offers no write option while the environments are not known, or when not asked', () => {
    // Nothing read yet: production cannot be ruled out.
    mountCard(ask(), EnvironmentApprovalCard);
    expect(screen.queryByTestId('environment-allow')).toBeNull();
    expect(screen.getByTestId('environment-write-note').textContent).toBe(
      t('questions.environment.unknownNote'),
    );
  });

  it('says a reading-only request plainly and offers no more than was asked', () => {
    seedEnvironments();
    mountCard(ask(false), EnvironmentApprovalCard);
    expect(screen.queryByTestId('environment-allow')).toBeNull();
    expect(screen.getByTestId('environment-wants-writes').textContent).toBe(
      t('questions.environment.readOnlyRequest'),
    );
    expect(screen.queryByTestId('environment-write-note')).toBeNull();
  });

  it('says that denying closes the waiting run', () => {
    seedEnvironments();
    mountCard(ask(true, { testRunId: 'run-1' }), EnvironmentApprovalCard);
    expect(screen.getByTestId('environment-deny-note').textContent).toBe(
      t('questions.environment.denyClosesRun'),
    );
  });

  it('explains an address the server refuses and a question that is no longer open', async () => {
    seedEnvironments();
    const answer = vi.spyOn(questionsApi, 'answer').mockRejectedValueOnce(
      new ApiClientError('api', "Bu adres Studio'nun kendisine ait; test ortamı olamaz.", {
        status: 409,
        code: 'environment_forbidden',
        serverCode: 'environment_forbidden',
      }),
    );
    const user = mountCard(ask(), EnvironmentApprovalCard);
    await user.click(screen.getByTestId('environment-allow-read-only'));
    expect((await screen.findByTestId('question-error')).textContent).toBe(
      t('questions.environment.forbidden', {
        reason: "Bu adres Studio'nun kendisine ait; test ortamı olamaz.",
      }),
    );
    answer.mockRejectedValueOnce(
      new ApiClientError('api', 'Bu soru zaten kapatılmış', { status: 409, code: 'conflict' }),
    );
    await user.click(screen.getByTestId('environment-deny'));
    await waitFor(() =>
      expect(screen.getByTestId('question-error').textContent).toBe(
        `${t('questions.answerFailed')} Bu soru zaten kapatılmış`,
      ),
    );
  });

  it('inside a mixed question nothing is chosen until the user chooses', async () => {
    seedEnvironments();
    const question = secretQuestion('q-mixed', {
      questions: [...ask().questions, ...secretQuestion().questions],
    });
    const answer = vi.spyOn(questionsApi, 'answer').mockResolvedValue(answeredOf(question));
    const user = mountCard(question);
    expect(screen.getByTestId('environment-address').textContent).toBe(ADDRESS);
    await user.type(screen.getByTestId('secret-input'), `${SECRET}{Enter}`);
    // Enter with no decision taken sends nothing.
    expect(screen.getByTestId('question-error').textContent).toBe(t('questions.incomplete'));
    expect(answer).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('environment-choice-allow_read_only'));
    await user.click(screen.getByTestId('question-answer'));
    await waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
    expect(answer).toHaveBeenCalledWith(
      'q-mixed',
      [
        { id: 'ortam', value: 'allow_read_only' },
        { id: 'parola', secret: SECRET },
      ],
      expect.stringMatching(REQUEST_ID),
    );
  });
});

describe('question panel', () => {
  it('shows the same cards for a secret input and an environment approval', async () => {
    seedEnvironments();
    for (const question of [secretQuestion(), environmentQuestion()]) {
      queryClient.setQueryData(definitionKeys.question(question.id), question);
      const view = render(
        <TooltipProvider>
          <QuestionPanel
            panel={{
              id: 'p1',
              kind: 'user_input_request',
              pinned: false,
              target: { questionId: question.id },
            }}
            definition={panelRegistry.user_input_request}
          />
        </TooltipProvider>,
      );
      const panel = await screen.findByTestId('question-panel');
      expect(panel.getAttribute('data-question-id')).toBe(question.id);
      expect(
        within(panel).getByTestId(
          question.id === 'q-secret' ? 'secret-input' : 'environment-address',
        ),
      ).toBeTruthy();
      await act(async () => view.unmount());
    }
  });
});

describe('K-352: a question whose run waits for the answer inside its tool call', () => {
  const busyTurn = () =>
    seedConversation([userMessage('u1', 'Merhaba'), assistantMessage('m1', 'Soru')], {
      activeMessageId: 'm1',
    });

  it('is answerable while that turn is still running; the same question without the wait is held', async () => {
    busyTurn();
    const held = secretQuestion('q-held');
    const first = render(
      <TooltipProvider>
        <SecretQuestionCard question={held} />
      </TooltipProvider>,
    );
    expect(screen.getByTestId('question-busy')).toBeTruthy();
    first.unmount();

    const question = { ...secretQuestion('q-waiting'), waiting: true };
    const answer = vi.spyOn(questionsApi, 'answer').mockResolvedValue({
      question: { ...secretQuestion('q-waiting'), status: 'answered' as const },
      userMessageId: null,
      assistantMessageId: null,
    });
    render(
      <TooltipProvider>
        <SecretQuestionCard question={question} />
      </TooltipProvider>,
    );
    expect(screen.queryByTestId('question-busy')).toBeNull();
    const user = userEvent.setup();
    await user.type(screen.getByTestId('secret-input'), SECRET);
    await user.click(screen.getByTestId('question-answer'));
    await waitFor(() =>
      expect(answer).toHaveBeenCalledWith(
        'q-waiting',
        [{ id: 'parola', secret: SECRET }],
        expect.stringMatching(REQUEST_ID),
      ),
    );
  });
});
