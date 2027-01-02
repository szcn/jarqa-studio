import { Eye, EyeOff, KeyRound } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { InlineConfirm } from '../../agents/parts';
import { ApiClientError } from '../../api/client';
import {
  createAnswerKeys,
  questionsApi,
  type EnvironmentAnswer,
  type QuestionAnswer,
} from '../../api/questions';
import { useTestRun } from '../../api/runQueries';
import { useMayWriteVault } from '../../deploy/useDeploymentFacts';
import { Badge, Button, IconButton, Input, Textarea } from '../../ds';
import { t } from '../../i18n';
import { selectSendBlock, useChat } from '../store';
import { EnvironmentAddress, EnvironmentChoice } from './EnvironmentApprovalCard';
import { answersDirectly, isGraphQuestion } from './graph';
import { GraphQuestionNote } from './GraphQuestionNote';
import { QuestionActions, QuestionBody } from './layout';
import {
  applyQuestion,
  questionFailureText,
  rereadQuestion,
  type QuestionCardProps,
  type QuestionItem,
} from './shared';

/** Values by question item id. */
type Values<T> = Record<string, T>;

/** The row of a checkbox or radio: the whole row is the target. */
const OPTION_CLASS =
  'flex min-h-8 cursor-pointer items-center gap-2.5 rounded-sm border border-line-subtle px-2.5 py-1 text-sm text-fg-body transition-colors motion-fast hover:border-line-strong hover:bg-hover has-checked:border-line-strong has-checked:bg-raised has-checked:text-fg has-disabled:cursor-not-allowed pointer-coarse:min-h-10';

/**
 * Where a typed secret goes, in the server's words and never in the model's: the stored
 * environment of the run the question holds up, or, for a question outside a run, a note that
 * says so (with the address the server stored with the item, when there is one).
 */
function SecretDestination({
  item,
  testRunId,
  graph,
}: {
  item: QuestionItem;
  testRunId: string | null;
  graph: boolean;
}) {
  const run = useTestRun(testRunId);
  const baseUrl = run.data?.run.environment.baseUrl;
  if (graph && testRunId === null)
    // I-UX #438 (K-300): a graph task's secret goes to the graph's own vault and its live
    // runs, never to the conversation's next run.
    return (
      <div
        className="flex min-w-0 flex-col gap-0.5 text-xs text-fg-body"
        data-testid="secret-destination"
        data-destination="graph"
      >
        {item.environment ? (
          <p className="break-all" data-testid="secret-environment">
            {t('questions.secret.forEnvironment', { url: item.environment.baseUrl })}
          </p>
        ) : null}
        <p className="text-fg-muted">{t('questions.secret.destinationGraph')}</p>
      </div>
    );
  return (
    <div
      className="flex min-w-0 flex-col gap-0.5 text-xs text-fg-body"
      data-testid="secret-destination"
      data-destination={testRunId === null ? 'no_run' : baseUrl !== undefined ? 'run' : 'unknown'}
    >
      {testRunId === null ? (
        <>
          {item.environment ? (
            <p className="break-all" data-testid="secret-environment">
              {t('questions.secret.forEnvironment', { url: item.environment.baseUrl })}
            </p>
          ) : null}
          <p className="text-fg-muted">{t('questions.secret.destinationNoRun')}</p>
        </>
      ) : baseUrl !== undefined ? (
        <p className="break-all" data-testid="secret-environment">
          {t('questions.secret.destinationRun', { url: baseUrl })}
        </p>
      ) : (
        <p className="text-fg-muted" role="status">
          {t(
            run.fetchStatus === 'fetching' && !run.isError
              ? 'questions.secret.destinationLoading'
              : 'questions.secret.destinationUnknown',
          )}
        </p>
      )}
    </div>
  );
}

/**
 * K-369: whether the value is kept. The server wrote the target with the item (the environment
 * and the entry's name); an entry of that name is overwritten and the card says so before the
 * user types. A one-time code is never kept.
 */
function SecretVaultNote({ item }: { item: QuestionItem }) {
  const mayWrite = useMayWriteVault();
  if (item.oneTime === true)
    return (
      <p className="text-xs text-fg-muted" data-testid="secret-vault" data-vault="one_time">
        {t('questions.secret.vaultOneTime')}
      </p>
    );
  if (item.vault === undefined) return null;
  const { environmentName: environment, entry, overwrites } = item.vault;
  return (
    <div
      className="flex min-w-0 flex-col gap-0.5 text-xs text-fg-body"
      data-testid="secret-vault"
      data-vault={!mayWrite ? 'run_only' : overwrites ? 'overwrite' : 'save'}
    >
      {item.rejected === true ? (
        <p className="text-fg-muted" data-testid="secret-vault-rejected">
          {t('questions.secret.vaultRejected')}
        </p>
      ) : null}
      <p className="break-words">
        {mayWrite
          ? t(overwrites ? 'questions.secret.vaultOverwrite' : 'questions.secret.vaultSave', {
              environment,
              entry,
            })
          : t('questions.secret.vaultRunOnly')}
      </p>
    </div>
  );
}

/**
 * The field of one secret. It is uncontrolled on purpose: the value exists only as the
 * element's own value. React state would also write it into the `value` attribute of the
 * markup; this way the component only ever knows whether something was typed.
 *
 * Next to it the user can say that they do not have it: the field is then emptied and closed,
 * and everything said about a value (where it goes, where it is kept) goes with it.
 */
function SecretField({
  item,
  testRunId,
  graph,
  filled,
  declined,
  disabled,
  register,
  onFilled,
  onDeclined,
}: {
  item: QuestionItem;
  testRunId: string | null;
  graph: boolean;
  filled: boolean;
  declined: boolean;
  disabled: boolean;
  register(id: string, element: HTMLInputElement | null): void;
  onFilled(filled: boolean): void;
  onDeclined(declined: boolean): void;
}) {
  const name = item.secretName ?? item.id;
  const noteId = useId();
  const [shown, setShown] = useState(false);
  // Nothing typed, nothing to show: after a send the field is masked again.
  const visible = shown && filled;
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="secret-item" data-item={item.id}>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Badge tone="warning">{t('questions.secret.badge')}</Badge>
      </div>
      <div className="flex min-w-0 flex-col gap-0.5 border-l-2 border-line pl-2.5">
        <span className="text-xs text-fg-muted">{t('questions.environment.agentText')}</span>
        <p className="text-sm break-words text-fg-secondary" data-testid="secret-question-text">
          {item.text}
        </p>
        {declined ? null : (
          <p className="text-xs text-fg-muted">{t('questions.secret.agentWarning')}</p>
        )}
      </div>
      <Input
        type={visible ? 'text' : 'password'}
        ref={(element) => register(item.id, element)}
        label={t('questions.secret.label', { name })}
        placeholder={declined ? undefined : t('questions.secret.placeholder')}
        disabled={disabled || declined}
        autoComplete="new-password"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        maxLength={4000}
        leading={<KeyRound aria-hidden="true" />}
        trailing={
          <IconButton
            size="sm"
            label={visible ? t('questions.secret.hide') : t('questions.secret.show')}
            pressed={visible}
            disabled={disabled || declined || !filled}
            onClick={() => setShown(!visible)}
            data-testid="secret-toggle"
          >
            {visible ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
          </IconButton>
        }
        onChange={(event) => onFilled(event.target.value !== '')}
        data-testid="secret-input"
      />
      <div className="flex min-w-0 flex-col">
        <label className={OPTION_CLASS}>
          <input
            type="checkbox"
            checked={declined}
            disabled={disabled}
            aria-describedby={declined ? noteId : undefined}
            onChange={(event) => {
              setShown(false);
              onDeclined(event.target.checked);
            }}
            className="size-3.5 shrink-0 accent-ai"
            data-testid="secret-decline"
          />
          <span className="min-w-0 break-words">{t('questions.secret.decline', { name })}</span>
        </label>
        {/* Always there, so that a screen reader hears the note when it appears. */}
        <div role="status">
          {declined ? (
            <p
              id={noteId}
              className="pt-1.5 text-xs text-fg-body"
              data-testid="secret-decline-note"
            >
              {t('questions.secret.declineNote')}
            </p>
          ) : null}
        </div>
      </div>
      {declined ? null : (
        <>
          <SecretDestination item={item} testRunId={testRunId} graph={graph} />
          <SecretVaultNote item={item} />
        </>
      )}
    </div>
  );
}

function ChoiceField({
  item,
  value,
  disabled,
  onChange,
}: {
  item: QuestionItem;
  value: string[];
  disabled: boolean;
  onChange(next: string[]): void;
}) {
  const name = useId();
  return (
    <fieldset className="flex min-w-0 flex-col gap-1.5" disabled={disabled}>
      <legend className="mb-1.5 text-sm text-fg">{item.text}</legend>
      {item.multiple ? (
        <p className="text-xs text-fg-muted">{t('questions.multipleHint')}</p>
      ) : null}
      <div className="flex flex-col gap-1">
        {item.options.map((option) => {
          const checked = value.includes(option);
          return (
            <label key={option} className={OPTION_CLASS}>
              <input
                type={item.multiple ? 'checkbox' : 'radio'}
                name={name}
                value={option}
                checked={checked}
                onChange={() =>
                  onChange(
                    item.multiple
                      ? checked
                        ? value.filter((entry) => entry !== option)
                        : [...value, option]
                      : [option],
                  )
                }
                className="size-3.5 shrink-0 accent-ai"
                data-testid="question-option"
              />
              <span className="min-w-0 break-words">{option}</span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

/**
 * A closed question: what was asked, and never what was answered. A secret says whether it was
 * given; `declined` is the server's record of one the user does not have.
 */
function ClosedItems({ question }: QuestionCardProps) {
  const answered = question.status === 'answered';
  const graph = isGraphQuestion(question);
  const secrets = question.questions.filter((item) => item.kind === 'secret');
  const noneGiven = secrets.length > 0 && secrets.every((item) => item.declined);
  return (
    <div
      className="flex min-w-0 flex-col gap-2"
      data-testid="secret-question"
      data-graph-question={graph ? 'true' : undefined}
    >
      <ul className="flex flex-col gap-2">
        {question.questions.map((item) => (
          <li key={item.id} className="flex min-w-0 flex-col gap-1" data-item={item.id}>
            {item.kind === 'environment' ? (
              <EnvironmentAddress item={item} />
            ) : (
              <>
                <span className="break-words text-fg-body">{item.text}</span>
                {item.kind === 'secret' ? (
                  <span className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
                    <Badge>{t('questions.secret.badge')}</Badge>
                    {!answered ? null : item.declined ? (
                      <span data-testid="secret-declined">
                        {t('questions.secret.declinedNote')}
                      </span>
                    ) : (
                      <span data-testid="secret-given">{t('questions.secret.givenNote')}</span>
                    )}
                  </span>
                ) : item.options.length > 0 ? (
                  <span className="text-xs text-fg-muted">{item.options.join(' · ')}</span>
                ) : null}
              </>
            )}
          </li>
        ))}
      </ul>
      <p className="text-xs text-fg-muted" role="status" data-testid="question-outcome">
        {!answered
          ? t('questions.dismissedNote')
          : noneGiven
            ? t(
                graph
                  ? 'questions.secret.graphAnsweredWithoutNote'
                  : 'questions.secret.answeredWithoutNote',
              )
            : t(graph ? 'questions.secret.graphAnsweredNote' : 'questions.secret.answeredNote')}
      </p>
    </div>
  );
}

/**
 * A question with a secret input (`kind: 'secret'`), alone or next to text, choice and
 * environment items. The whole answer goes through `questionsApi.answer`, never through a chat
 * message.
 *
 * A secret value lives in its own input element and nowhere else: not in React state, a
 * store, a draft, the query cache, mutation variables, storage, a log or an error text. It is
 * read from the element when the answer is sent, handed to the request from that closure, and
 * the element is emptied as soon as the server has taken it.
 * Afterwards the card only says that a secret was given; the value never comes back.
 *
 * A secret the user does not have is marked as such and answered without a value, so a question
 * about an account nobody has can be answered and its run goes on. An empty field alone never
 * means that: the answer cannot be sent while a secret is neither typed nor marked.
 */
export function SecretQuestionCard({ question }: QuestionCardProps) {
  const sendBlock = useChat(selectSendBlock(question.conversationId));
  // I-UX #438: a graph task's question is answered by this card alone and starts no reply
  // (K-246), as the plain graph card: the orchestrator's turn that waits on the graph does not
  // hold it back while the graph's other tasks still run.
  const graph = isGraphQuestion(question);
  // K-352: nor does the turn of a run that waits for this answer inside its tool call.
  const blocked = answersDirectly(question) ? null : sendBlock;
  // K-427: nothing is stored for a person who does not write to vaults.
  const mayWrite = useMayWriteVault();
  const fields = useRef(new Map<string, HTMLInputElement>());
  const [filled, setFilled] = useState<Values<boolean>>({});
  const [declined, setDeclined] = useState<Values<boolean>>({});
  const neededId = useId();
  const [texts, setTexts] = useState<Values<string>>({});
  const [chosen, setChosen] = useState<Values<string[]>>({});
  const [decisions, setDecisions] = useState<Values<EnvironmentAnswer>>({});
  const [busy, setBusy] = useState<'send' | 'dismiss' | null>(null);
  const sending = useRef(false);
  const keys = useRef(createAnswerKeys());
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const register = useCallback((id: string, element: HTMLInputElement | null) => {
    if (element) fields.current.set(id, element);
    else fields.current.delete(id);
  }, []);
  const secretOf = (id: string) => fields.current.get(id)?.value ?? '';
  const forget = useCallback(() => {
    for (const element of fields.current.values()) element.value = '';
    setFilled({});
    setDeclined({});
  }, []);

  const open = question.status === 'open';
  useEffect(() => {
    // Closed from elsewhere (another tab, the run ended): a typed value has no use any more.
    if (!open) forget();
  }, [open, forget]);

  if (!open) return <ClosedItems question={question} />;

  const edit = <T,>(
    set: (update: (current: Values<T>) => Values<T>) => void,
    id: string,
    next: T,
  ) => {
    setError(null);
    set((current) => ({ ...current, [id]: next }));
  };

  /** Marked as missing, the typed value is dropped at once; taking it back opens it empty. */
  const decline = (id: string, next: boolean) => {
    const element = fields.current.get(id);
    if (element) element.value = '';
    edit(setFilled, id, false);
    edit(setDeclined, id, next);
  };

  /** The answer of one item, or null while it has none. */
  const answerOf = (item: QuestionItem): QuestionAnswer | null => {
    if (item.kind === 'secret') {
      if (declined[item.id]) return { id: item.id, declined: true };
      const secret = secretOf(item.id);
      return secret === '' ? null : { id: item.id, secret };
    }
    if (item.kind === 'environment') {
      const value = decisions[item.id];
      return value === undefined ? null : { id: item.id, value };
    }
    if (item.options.length === 0) {
      const value = (texts[item.id] ?? '').trim();
      return value === '' ? null : { id: item.id, value };
    }
    const values = chosen[item.id] ?? [];
    if (values.length === 0) return null;
    return item.multiple ? { id: item.id, values } : { id: item.id, value: values[0]! };
  };

  async function send() {
    // The lock is a ref: two clicks in one tick both see the old `busy` state.
    if (busy !== null || sending.current) return;
    const answers = question.questions.map(answerOf);
    if (answers.some((answer) => answer === null)) return setError(t('questions.incomplete'));
    const given = question.questions.map((item) => secretOf(item.id));
    setError(null);
    setBusy('send');
    sending.current = true;
    try {
      // One key per answer given: a retry of the same answer is the same request to the server.
      const response = await questionsApi.answer(
        question.id,
        answers as QuestionAnswer[],
        keys.current.keyFor(question.id, answers as QuestionAnswer[]),
      );
      forget();
      applyQuestion(response.question);
    } catch (cause) {
      const closed = cause instanceof ApiClientError && cause.status === 409;
      if (closed) rereadQuestion(question);
      // Kept only where the user can try again; a question that is gone needs no value.
      if (cause instanceof ApiClientError && (cause.status === 404 || cause.code === 'not_found'))
        forget();
      setError(
        questionFailureText(
          cause,
          {
            failed: t('questions.answerFailed'),
            unreachable: t('questions.secret.unreachable'),
          },
          given,
        ),
      );
    } finally {
      sending.current = false;
      setBusy(null);
    }
  }

  async function dismiss() {
    if (busy !== null) return;
    setError(null);
    setBusy('dismiss');
    try {
      const dismissed = await questionsApi.dismiss(question.id);
      forget();
      applyQuestion(dismissed);
    } catch (cause) {
      setError(
        questionFailureText(
          cause,
          { failed: t('questions.dismissFailed'), unreachable: t('questions.secret.unreachable') },
          question.questions.map((item) => secretOf(item.id)),
        ),
      );
    } finally {
      setBusy(null);
      setConfirming(false);
    }
  }

  const locked = busy !== null;
  const waits = blocked === 'busy';
  const secrets = question.questions.filter((item) => item.kind === 'secret');
  // A secret is answered by a value or by "I do not have it"; an empty field is neither.
  const needsSecret = secrets.some((item) => !filled[item.id] && !declined[item.id]);
  /** Secrets that carry a value, or still may: what the note under the fields is about. */
  const expected = secrets.filter((item) => !declined[item.id]);
  // K-369: the note under the fields must not say "kept in memory only" when a value is stored.
  const savesToVault =
    mayWrite && expected.some((item) => item.oneTime !== true && item.vault !== undefined);
  return (
    <form
      className="flex min-h-0 min-w-0 flex-col gap-3"
      autoComplete="off"
      data-testid="secret-question"
      data-graph-question={graph ? 'true' : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      <QuestionBody>
        {graph ? <GraphQuestionNote question={question} /> : null}
        {question.questions.map((item) =>
          item.kind === 'secret' ? (
            <SecretField
              key={item.id}
              item={item}
              testRunId={question.testRunId}
              graph={graph}
              filled={filled[item.id] ?? false}
              declined={declined[item.id] ?? false}
              disabled={locked}
              register={register}
              onFilled={(next) => edit(setFilled, item.id, next)}
              onDeclined={(next) => decline(item.id, next)}
            />
          ) : item.kind === 'environment' ? (
            <EnvironmentChoice
              key={item.id}
              item={item}
              value={decisions[item.id] ?? null}
              disabled={locked}
              onChange={(next) => edit(setDecisions, item.id, next)}
            />
          ) : item.options.length > 0 ? (
            <ChoiceField
              key={item.id}
              item={item}
              value={chosen[item.id] ?? []}
              disabled={locked}
              onChange={(next) => edit(setChosen, item.id, next)}
            />
          ) : (
            <Textarea
              key={item.id}
              label={item.text}
              value={texts[item.id] ?? ''}
              placeholder={t('questions.freePlaceholder')}
              maxHeight={200}
              rows={2}
              maxLength={4000}
              disabled={locked}
              onChange={(event) => edit(setTexts, item.id, event.target.value)}
              data-testid="question-free"
            />
          ),
        )}
        {expected.length > 0 ? (
          <p className="text-xs text-fg-muted" data-testid="secret-hint">
            {savesToVault ? (
              t('questions.secret.hintVault')
            ) : graph ? (
              t('questions.secret.graphHint')
            ) : (
              <>
                {t('questions.secret.hint')}{' '}
                {question.testRunId === null ? t('questions.secret.pendingNote') : null}
              </>
            )}
          </p>
        ) : null}
      </QuestionBody>
      <QuestionActions>
        {error ? (
          <p className="text-xs text-failure" role="alert" data-testid="question-error">
            {error}
          </p>
        ) : waits ? (
          <p className="text-xs text-fg-muted" role="status" data-testid="question-busy">
            {t('questions.busy')}
          </p>
        ) : needsSecret ? (
          <p id={neededId} className="text-xs text-fg-muted" data-testid="secret-needed">
            {t('questions.secret.needed')}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="submit"
            size="sm"
            variant="primary"
            loading={busy === 'send'}
            disabled={blocked !== null || busy === 'dismiss' || needsSecret}
            aria-describedby={needsSecret && error === null && !waits ? neededId : undefined}
            data-testid="question-answer"
            className="pointer-coarse:h-10"
          >
            {t('questions.secret.send')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            loading={busy === 'dismiss' && !confirming}
            disabled={busy === 'send' || confirming}
            onClick={() => {
              // Closing the question of a waiting run ends that run: asked first.
              if (question.testRunId !== null) setConfirming(true);
              else void dismiss();
            }}
            data-testid="question-dismiss"
            className="pointer-coarse:h-10"
          >
            {t('questions.dismiss')}
          </Button>
        </div>
        {confirming ? (
          <InlineConfirm
            testId="question-dismiss-confirm"
            danger
            busy={busy === 'dismiss'}
            title={t('questions.dismissConfirm.title')}
            body={t('questions.dismissConfirm.body')}
            confirmLabel={t('questions.dismissConfirm.accept')}
            onConfirm={() => void dismiss()}
            onCancel={() => setConfirming(false)}
          />
        ) : null}
        {question.testRunId !== null ? (
          <p className="text-xs text-fg-muted" data-testid="question-dismiss-note">
            {t('questions.secret.dismissClosesRun')}
          </p>
        ) : null}
      </QuestionActions>
    </form>
  );
}
