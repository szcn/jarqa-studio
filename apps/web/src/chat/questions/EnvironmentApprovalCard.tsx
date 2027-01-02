import { proxyUrl, type Environment } from '@studio/contracts';
import { ShieldAlert } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { ApiClientError } from '../../api/client';
import { createAnswerKeys, questionsApi, type EnvironmentAnswer } from '../../api/questions';
import { queryClient } from '../../api/queries';
import { runKeys, useEnvironments } from '../../api/runQueries';
import { useMayWriteShared } from '../../deploy/useDeploymentFacts';
import { Badge, Button } from '../../ds';
import { t, type MessageKey } from '../../i18n';
import { selectSendBlock, useChat } from '../store';
import { answersDirectly } from './graph';
import { QuestionActions, QuestionBody } from './layout';
import {
  applyQuestion,
  questionFailureText,
  rereadQuestion,
  type QuestionCardProps,
  type QuestionItem,
} from './shared';

type Asked = NonNullable<QuestionItem['environment']>;

const originOf = (url: string): string | null => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

/** The registered environment an address belongs to (base address or extra origin), if any. */
export function environmentOf(
  baseUrl: string,
  environments: readonly Environment[],
): Environment | null {
  const origin = originOf(baseUrl);
  if (origin === null) return null;
  return (
    environments.find((environment) => originOf(environment.baseUrl) === origin) ??
    environments.find((environment) =>
      environment.extraOrigins.some((extra) => originOf(extra) === origin),
    ) ??
    null
  );
}

/**
 * Whether the write option may be offered for an address:
 * - `offer`: the agent asked for writes and the address is not a production environment
 * - `not_asked`: the agent asked for reading only; more than it asked is never offered
 * - `production`: the address is a production environment, which never allows writes
 * - `unknown`: the environments are not read yet, so production cannot be ruled out
 */
export type WriteOption = 'offer' | 'not_asked' | 'production' | 'unknown';

export function writeOption(asked: Asked, environments: readonly Environment[] | undefined) {
  if (!asked.wantsWrites) return 'not_asked' satisfies WriteOption;
  if (environments === undefined) return 'unknown' satisfies WriteOption;
  return environmentOf(asked.baseUrl, environments)?.kind === 'production'
    ? ('production' satisfies WriteOption)
    : ('offer' satisfies WriteOption);
}

/** The decisions a user may take for an address, the write option only when it is offered. */
export function useEnvironmentDecisions(asked: Asked) {
  const { data } = useEnvironments();
  const option: WriteOption = writeOption(asked, data);
  return {
    option,
    /** The environments were read: `existing` is the server's word, not a gap. */
    known: data !== undefined,
    existing: data ? environmentOf(asked.baseUrl, data) : null,
  };
}

const WRITE_NOTE: Partial<Record<WriteOption, MessageKey>> = {
  production: 'questions.environment.productionNote',
  unknown: 'questions.environment.unknownNote',
};

/**
 * What is being approved: the address the server stored with the question, large and as plain
 * text (never a link), and whether writes were asked for. The question text comes from the
 * model and is shown below it, marked as such.
 */
export function EnvironmentAddress({ item, option }: { item: QuestionItem; option?: WriteOption }) {
  const asked = item.environment;
  if (!asked) return null;
  const note = option ? WRITE_NOTE[option] : undefined;
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="environment-request">
      <div className="flex min-w-0 flex-col gap-1 rounded-sm border border-line-strong bg-raised px-3 py-2.5">
        <span className="text-xs font-medium text-fg-secondary">
          {t('questions.environment.address')}
        </span>
        <p
          className="font-mono text-lg leading-snug font-semibold break-all text-fg"
          data-testid="environment-address"
        >
          {asked.baseUrl}
        </p>
      </div>
      {/* FAZ 7: the address may come from the Jira issue's text, not from the user. */}
      {asked.fromJiraText === true ? (
        <div
          role="alert"
          className="flex min-w-0 items-start gap-2 rounded-sm border border-line-strong bg-warning-soft px-3 py-2.5"
          data-testid="environment-jira-note"
        >
          <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
          <div className="flex min-w-0 flex-col gap-0.5">
            <p className="text-sm font-semibold text-fg">{t('questions.environment.jiraTitle')}</p>
            <p className="text-sm text-pretty break-words text-fg-body">
              {asked.jiraNote !== undefined && asked.jiraNote !== ''
                ? asked.jiraNote
                : t('questions.environment.jiraFallback')}
            </p>
          </div>
        </div>
      ) : null}
      <p
        className={
          asked.wantsWrites
            ? 'flex items-start gap-1.5 text-sm font-medium text-warning'
            : 'text-sm text-fg-body'
        }
        data-testid="environment-wants-writes"
        data-wants-writes={asked.wantsWrites}
      >
        {asked.wantsWrites ? (
          <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        ) : null}
        <span>
          {asked.wantsWrites
            ? t('questions.environment.wantsWrites')
            : t('questions.environment.readOnlyRequest')}
        </span>
      </p>
      {note ? (
        <p className="text-xs text-fg-muted" data-testid="environment-write-note">
          {t(note)}
        </p>
      ) : null}
      <div className="flex min-w-0 flex-col gap-0.5 border-l-2 border-line pl-2.5">
        <span className="text-xs text-fg-muted">{t('questions.environment.agentText')}</span>
        <p
          className="text-sm break-words text-fg-secondary"
          data-testid="environment-question-text"
        >
          {item.text}
        </p>
        <p className="text-xs text-fg-muted">{t('questions.environment.warning')}</p>
      </div>
    </div>
  );
}

const DECISION_LABEL: Record<EnvironmentAnswer, MessageKey> = {
  allow: 'questions.environment.allowWrites',
  allow_read_only: 'questions.environment.allowReadOnly',
  deny: 'questions.environment.deny',
};

/**
 * The words of a decision. For an address that already belongs to an environment the middle
 * answer changes nothing on the server (the environment keeps its kind and its write
 * permission), so it is never called "read-only": it continues with what is registered.
 */
export function decisionLabel(decision: EnvironmentAnswer, existing: Environment | null): string {
  return t(
    decision === 'allow_read_only' && existing !== null
      ? 'questions.environment.continueExisting'
      : DECISION_LABEL[decision],
  );
}

/**
 * The decisions that may be taken, in the order they are shown. Writes are not offered for an
 * environment that already allows them: there is nothing left to grant.
 */
export function decisionsFor(
  option: WriteOption,
  existing: Environment | null = null,
  /**
   * K-429: false for a Test mühendisi. Their answer registers no environment and opens no write
   * permission (the server sees to that), so neither is offered: an unregistered address can only
   * be declined, a registered one continued with as it is.
   */
  mayWriteShared = true,
): EnvironmentAnswer[] {
  if (!mayWriteShared) return existing === null ? ['deny'] : ['allow_read_only', 'deny'];
  return option === 'offer' && existing?.allowWrites !== true
    ? ['allow', 'allow_read_only', 'deny']
    : ['allow_read_only', 'deny'];
}

/**
 * The registered environment the asked address belongs to, as the server lists it: its name,
 * kind and write permission NOW, and what the answer does to it. Shown while the question is
 * open, so nobody "allows read-only" on an address where writes stay on.
 */
export function ExistingEnvironment({
  existing,
  offered,
}: {
  existing: Environment;
  offered: readonly EnvironmentAnswer[];
}) {
  const note: MessageKey = offered.includes('allow')
    ? 'questions.environment.existing.canGrant'
    : existing.allowWrites && existing.kind !== 'production'
      ? 'questions.environment.existing.writesStay'
      : 'questions.environment.existing.unchanged';
  return (
    <div
      className="flex min-w-0 flex-col gap-1.5 rounded-sm border border-line bg-panel px-3 py-2.5"
      data-testid="environment-existing"
      data-environment-id={existing.id}
      data-allow-writes={existing.allowWrites}
    >
      <p className="text-xs font-medium text-fg-secondary">
        {t('questions.environment.existing.title')}
      </p>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        <dt className="text-fg-muted">{t('questions.environment.existing.name')}</dt>
        <dd className="break-words text-fg" data-testid="environment-existing-name">
          {existing.name}
        </dd>
        <dt className="text-fg-muted">{t('questions.environment.existing.kind')}</dt>
        <dd className="text-fg" data-testid="environment-existing-kind">
          {t(`environments.kind.${existing.kind}`)}
        </dd>
        <dt className="text-fg-muted">{t('questions.environment.existing.writes')}</dt>
        <dd data-testid="environment-existing-writes">
          <Badge tone={existing.allowWrites ? 'warning' : 'neutral'}>
            {t(
              existing.allowWrites
                ? 'questions.environment.existing.writesOn'
                : 'questions.environment.existing.writesOff',
            )}
          </Badge>
        </dd>
        {/* K-316: an approval keeps the proxy a registered environment has. */}
        <dt className="text-fg-muted">{t('questions.environment.existing.proxy')}</dt>
        <dd
          className={existing.proxy ? 'font-mono text-xs break-all text-fg' : 'text-fg'}
          data-testid="environment-existing-proxy"
        >
          {existing.proxy
            ? proxyUrl(existing.proxy)
            : t('questions.environment.existing.proxyNone')}
        </dd>
      </dl>
      <p className="text-xs text-pretty text-fg-body" data-testid="environment-existing-note">
        {t(note)}
      </p>
    </div>
  );
}

/**
 * #451: an approval registers a NEW address without a proxy (the answer cannot carry one), so
 * the card says where one is added afterwards. Not shown for a registered environment (it keeps
 * its proxy) nor while the environments are not read (it is not known which it is).
 */
export function ProxyLaterNote({
  known,
  existing,
  mayWriteShared = true,
}: {
  known: boolean;
  existing: Environment | null;
  /** K-429: false for a Test mühendisi, who registers nothing: they are told whom to ask. */
  mayWriteShared?: boolean;
}) {
  if (!known || existing !== null) return null;
  if (!mayWriteShared)
    return (
      <p
        className="text-sm text-pretty text-fg-body"
        role="status"
        data-testid="environment-unregistered"
      >
        {t('roles.unregisteredAddress')}
      </p>
    );
  return (
    <p className="text-xs text-pretty text-fg-muted" data-testid="environment-proxy-later">
      {t('questions.environment.proxyLater')}
    </p>
  );
}

/**
 * An environment approval inside a form with other items: a radio group with nothing chosen,
 * so submitting the form (Enter included) grants nothing the user did not pick.
 */
export function EnvironmentChoice({
  item,
  value,
  disabled,
  onChange,
}: {
  item: QuestionItem;
  value: EnvironmentAnswer | null;
  disabled: boolean;
  onChange(next: EnvironmentAnswer): void;
}) {
  const name = useId();
  const { option, known, existing } = useEnvironmentDecisions(item.environment!);
  const mayWriteShared = useMayWriteShared();
  const offered = decisionsFor(option, existing, mayWriteShared);
  const allowOffered = offered.includes('allow');
  const readOffered = offered.includes('allow_read_only');
  // A write choice made before the address turned out to be production does not stand. K-429:
  // nor does a choice that is not offered to a Test mühendisi.
  useEffect(() => {
    if (value === 'allow' && !allowOffered) onChange(readOffered ? 'allow_read_only' : 'deny');
    else if (value === 'allow_read_only' && !readOffered) onChange('deny');
  }, [value, allowOffered, readOffered, onChange]);
  return (
    <fieldset className="flex min-w-0 flex-col gap-2" disabled={disabled}>
      <legend className="mb-1.5 text-sm font-medium text-fg">
        {t('questions.environment.title')}
      </legend>
      <EnvironmentAddress item={item} option={option} />
      {existing ? <ExistingEnvironment existing={existing} offered={offered} /> : null}
      <ProxyLaterNote known={known} existing={existing} mayWriteShared={mayWriteShared} />
      <div className="flex flex-col gap-1">
        {offered.map((decision) => (
          <label
            key={decision}
            className="flex min-h-8 cursor-pointer items-center gap-2.5 rounded-sm border border-line-subtle px-2.5 py-1 text-sm text-fg-body transition-colors motion-fast hover:border-line-strong hover:bg-hover has-checked:border-line-strong has-checked:bg-raised has-checked:text-fg has-disabled:cursor-not-allowed pointer-coarse:min-h-10"
          >
            <input
              type="radio"
              name={name}
              value={decision}
              checked={value === decision}
              onChange={() => onChange(decision)}
              className="size-3.5 shrink-0 accent-ai"
              data-testid={`environment-choice-${decision}`}
            />
            <span className="min-w-0 break-words">{decisionLabel(decision, existing)}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/**
 * What a decision led to, as the server's environment list shows it — not as the button said.
 * An approval is only called registered when the address is among the environments, and writes
 * only when that environment allows them (a production one never does). An approved address
 * that is not registered (the server never accepts some, e.g. its own) says so.
 */
export function decisionOutcome(
  decided: EnvironmentAnswer,
  known: boolean,
  existing: Environment | null,
): { outcome: 'denied' | 'pending' | 'not_registered' | 'writes' | 'read_only'; note: MessageKey } {
  if (decided === 'deny') return { outcome: 'denied', note: 'questions.environment.deniedNote' };
  if (!known) return { outcome: 'pending', note: 'questions.environment.answeredNote' };
  if (existing === null)
    return { outcome: 'not_registered', note: 'questions.environment.notRegisteredNote' };
  return existing.allowWrites
    ? { outcome: 'writes', note: 'questions.environment.allowedNote' }
    : { outcome: 'read_only', note: 'questions.environment.allowedReadOnlyNote' };
}

const nothingFocused = () =>
  document.activeElement === null || document.activeElement === document.body;

/**
 * A question that is one environment approval (`kind: 'environment'`). The user approves the
 * address the server stored, not the text the model wrote. Three buttons and no form: allow
 * with writes (only when asked for, never for a production environment, and not where writes
 * are already on), allow reading only (or continue with the registered environment), deny.
 * On arrival the CARD takes the focus, never a button: a stray Space or Enter approves nothing,
 * and Tab leads to the choices.
 */
export function EnvironmentApprovalCard({ question }: QuestionCardProps) {
  const item = question.questions[0]!;
  const asked = item.environment!;
  const { option, known, existing } = useEnvironmentDecisions(asked);
  const sendBlock = useChat(selectSendBlock(question.conversationId));
  // A graph task's approval (FAZ 8) restarts only that task: no reply waits on the chat.
  // K-352: nor does the turn of a run that waits for this answer inside its tool call.
  const blocked = answersDirectly(question) ? null : sendBlock;
  const [busy, setBusy] = useState<EnvironmentAnswer | null>(null);
  const [decided, setDecided] = useState<EnvironmentAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const sending = useRef(false);
  const keys = useRef(createAnswerKeys());
  const open = question.status === 'open';
  const mayWriteShared = useMayWriteShared();
  const offered = decisionsFor(option, existing, mayWriteShared);

  useEffect(() => {
    // Never taken away from where the user is (the composer, say), and never put on a control
    // that approves: a key meant for something else must not become an answer.
    if (open && blocked === null && nothingFocused()) card.current?.focus({ preventScroll: true });
  }, [open, blocked]);

  async function decide(decision: EnvironmentAnswer) {
    // The lock is a ref: two clicks in one tick both see the old `busy` state.
    if (busy !== null || !open || sending.current) return;
    if (!offered.includes(decision)) return;
    setError(null);
    setBusy(decision);
    sending.current = true;
    try {
      const answers = [{ id: item.id, value: decision }];
      // One key per decision: a retry of the same decision is the same request to the server.
      const response = await questionsApi.answer(
        question.id,
        answers,
        keys.current.keyFor(question.id, answers),
      );
      setDecided(decision);
      applyQuestion(response.question);
      // The outcome is read from the server's list, not assumed from the button pressed.
      void queryClient.invalidateQueries({ queryKey: runKeys.environments });
    } catch (cause) {
      if (cause instanceof ApiClientError && cause.status === 409) rereadQuestion(question);
      setError(
        questionFailureText(cause, {
          failed: t('questions.answerFailed'),
          unreachable: t('questions.environment.unreachable'),
        }),
      );
    } finally {
      sending.current = false;
      setBusy(null);
    }
  }

  if (!open) {
    const result = decided === null ? null : decisionOutcome(decided, known, existing);
    return (
      <div className="flex min-w-0 flex-col gap-2" data-testid="environment-approval">
        <div className="flex items-center gap-2">
          <Badge tone="neutral">{t('questions.environment.badge')}</Badge>
        </div>
        <EnvironmentAddress item={item} />
        <p
          className="text-xs text-fg-muted"
          role="status"
          data-testid="environment-outcome"
          data-outcome={question.status === 'dismissed' ? 'dismissed' : result?.outcome}
        >
          {question.status === 'dismissed'
            ? t('questions.dismissedNote')
            : result
              ? t(result.note)
              : t('questions.environment.answeredNote')}
        </p>
      </div>
    );
  }

  const disabled = busy !== null || blocked !== null;
  return (
    <div
      ref={card}
      tabIndex={-1}
      className="flex min-h-0 min-w-0 flex-col gap-3 rounded-sm outline-offset-4"
      role="group"
      aria-label={t('questions.environment.title')}
      data-testid="environment-approval"
      data-write-option={option}
    >
      <QuestionBody>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="warning">{t('questions.environment.badge')}</Badge>
          <span className="text-sm font-medium text-fg">{t('questions.environment.title')}</span>
        </div>
        <EnvironmentAddress item={item} option={option} />
        {existing ? <ExistingEnvironment existing={existing} offered={offered} /> : null}
        <ProxyLaterNote known={known} existing={existing} mayWriteShared={mayWriteShared} />
      </QuestionBody>
      <QuestionActions>
        {error ? (
          <p className="text-xs text-failure" role="alert" data-testid="question-error">
            {error}
          </p>
        ) : blocked === 'busy' ? (
          <p className="text-xs text-fg-muted" role="status" data-testid="question-busy">
            {t('questions.busy')}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          {offered.includes('allow') ? (
            <Button
              size="sm"
              variant="secondary"
              loading={busy === 'allow'}
              disabled={disabled}
              onClick={() => void decide('allow')}
              data-testid="environment-allow"
              className="pointer-coarse:h-10"
            >
              {t('questions.environment.allowWrites')}
            </Button>
          ) : null}
          {offered.includes('allow_read_only') ? (
            <Button
              size="sm"
              variant="primary"
              loading={busy === 'allow_read_only'}
              disabled={disabled}
              onClick={() => void decide('allow_read_only')}
              data-testid="environment-allow-read-only"
              className="pointer-coarse:h-10"
            >
              {decisionLabel('allow_read_only', existing)}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="danger"
            loading={busy === 'deny'}
            disabled={disabled}
            onClick={() => void decide('deny')}
            data-testid="environment-deny"
            className="pointer-coarse:h-10"
          >
            {t('questions.environment.deny')}
          </Button>
        </div>
        <p className="text-xs text-fg-muted" data-testid="environment-deny-note">
          {question.testRunId !== null
            ? t('questions.environment.denyClosesRun')
            : t('questions.environment.denyNote')}
        </p>
      </QuestionActions>
    </div>
  );
}
