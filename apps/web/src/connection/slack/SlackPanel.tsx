import type { SlackOverview, SlackTestResponse } from '@studio/contracts';
import { KeyRound, MessagesSquare, PlugZap, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import { readFailureText } from '../../api/readFailure';
import { slackApi } from '../../api/slack';
import {
  applySlackOverview,
  refreshSlack,
  useSlack,
  useSlackManifest,
} from '../../api/slackQueries';
import { useMayWriteShared } from '../../deploy/useDeploymentFacts';
import {
  Button,
  CodeBlock,
  ErrorState,
  Panel,
  Skeleton,
  StatusIndicator,
  Textarea,
} from '../../ds';
import { t } from '../../i18n';
import { cx } from '../../lib/cx';
import {
  cardBlocks,
  cardHead,
  cardHeadRow,
  cardIcon,
  cardSection,
  cardState,
  cardStatePill,
  cardStateText,
} from '../card';
import {
  FailureNote,
  InlineConfirm,
  Notice,
  restoreFocus,
  SecretField,
  useSecretFilled,
  type SecretFieldHandle,
} from '../jira/parts';
import { isOnline } from '../machine';
import { useConnection } from '../monitor';
import {
  parseAllowed,
  parseTokens,
  slackFailure,
  STATE_TONE,
  stateBody,
  stateLabel,
  type SlackFailure,
} from './model';

/** The request the panel is waiting for. There is one for all, so no two ever overlap. */
type Busy = 'save' | 'test' | 'remove' | 'allowed' | null;

/**
 * Enters or replaces the two tokens. The values go from the inputs straight into the body of
 * `PUT /api/slack/tokens` and nowhere else (`SecretField`); both fields are empty from the moment
 * they are sent, whatever the answer.
 */
function TokensForm({
  first,
  busy,
  onSave,
  onCancel,
}: {
  /** The panel's own: it moves the focus here when the form appears. */
  first: RefObject<SecretFieldHandle | null>;
  busy: Busy;
  /** Sends the tokens; answers what went wrong, or null. */
  onSave(tokens: { botToken: string; appToken: string }): Promise<SlackFailure | null>;
  /** Absent while there are no tokens: then the form is all there is to do. */
  onCancel?: () => void;
}) {
  const second = useRef<SecretFieldHandle>(null);
  const [botFilled, setBotFilled] = useSecretFilled();
  const [appFilled, setAppFilled] = useSecretFilled();
  const [invalid, setInvalid] = useState({ bot: false, app: false });
  const [failure, setFailure] = useState<SlackFailure | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    // Before the fields are emptied: what was typed stays for when the other request is done.
    if (busy !== null) return;
    setFailure(null);
    const parsed = parseTokens(first.current?.take() ?? '', second.current?.take() ?? '');
    setInvalid(parsed.ok ? { bot: false, app: false } : { bot: parsed.bot, app: parsed.app });
    if (parsed.ok) setFailure(await onSave(parsed.tokens));
    else first.current?.focus();
  }

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => void submit(event)}
      autoComplete="off"
      noValidate
      data-testid="slack-tokens-form"
    >
      <SecretField
        handle={first}
        label={t('slack.tokens.botLabel')}
        hint={t('slack.tokens.botHint')}
        error={invalid.bot ? t('slack.tokens.botInvalid') : undefined}
        disabled={busy === 'save'}
        onFilledChange={setBotFilled}
        testId="slack-bot-token"
      />
      <SecretField
        handle={second}
        label={t('slack.tokens.appLabel')}
        hint={t('slack.tokens.appHint')}
        error={invalid.app ? t('slack.tokens.appInvalid') : undefined}
        disabled={busy === 'save'}
        onFilledChange={setAppFilled}
        testId="slack-app-token"
      />
      <div className="flex items-center gap-2">
        <Button
          type="submit"
          variant="primary"
          loading={busy === 'save'}
          disabled={!botFilled || !appFilled || busy !== null}
          data-testid="slack-save"
        >
          {t('slack.tokens.save')}
        </Button>
        {onCancel ? (
          <Button disabled={busy === 'save'} onClick={onCancel} data-testid="slack-cancel">
            {t('common.cancel')}
          </Button>
        ) : null}
      </div>
      {failure ? (
        <FailureNote title={failure.title} failure={failure.text} testId="slack-tokens-error" />
      ) : null}
    </form>
  );
}

/**
 * Local installation: who may start work from Slack, by the e-mail address of their Slack
 * account. Required: without anybody on it the connection stays closed.
 */
function AllowedForm({
  emails,
  editable,
  busy,
  onSave,
}: {
  emails: string[];
  editable: boolean;
  busy: Busy;
  onSave(emails: string[]): Promise<SlackFailure | null>;
}) {
  const stored = emails.join('\n');
  const [typed, setTyped] = useState(stored);
  const [base, setBase] = useState(stored);
  const [error, setError] = useState<string | null>(null);
  const [failure, setFailure] = useState<SlackFailure | null>(null);
  // The server's list changed under an untouched field (another tab, a save): show it.
  if (stored !== base) {
    setBase(stored);
    if (typed === base) setTyped(stored);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy !== null) return;
    setFailure(null);
    const parsed = parseAllowed(typed);
    setError(
      parsed.ok
        ? null
        : parsed.reason === 'tooMany'
          ? t('slack.allowed.tooMany')
          : t('slack.allowed.invalid', { entry: parsed.entry }),
    );
    if (!parsed.ok) return;
    const failed = await onSave(parsed.emails);
    setFailure(failed);
    if (failed === null) setTyped(parsed.emails.join('\n'));
  }

  return (
    <section className={cardSection} data-testid="slack-allowed">
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => void submit(event)}
        noValidate
        data-testid="slack-allowed-form"
      >
        <div className="flex flex-col gap-0.5">
          <h3 className="text-sm font-medium text-fg">{t('slack.allowed.title')}</h3>
          <p className="text-sm text-pretty text-fg-muted">{t('slack.allowed.body')}</p>
        </div>
        <Textarea
          label={t('slack.allowed.label')}
          hint={t('slack.allowed.hint')}
          error={error ?? undefined}
          value={typed}
          rows={3}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          readOnly={!editable}
          disabled={busy === 'allowed'}
          onChange={(event) => {
            setTyped(event.currentTarget.value);
            setError(null);
          }}
          data-testid="slack-allowed-input"
        />
        {editable ? (
          <div>
            <Button
              type="submit"
              loading={busy === 'allowed'}
              disabled={busy !== null || typed.trim() === stored.trim()}
              data-testid="slack-allowed-save"
            >
              {t('slack.allowed.save')}
            </Button>
          </div>
        ) : null}
        {failure ? (
          <FailureNote title={failure.title} failure={failure.text} testId="slack-allowed-error" />
        ) : null}
      </form>
    </section>
  );
}

const STEPS = ['create', 'manifest', 'appToken', 'install', 'save', 'invite'] as const;

/** How the Slack app is made, and the manifest that makes it. Nothing here is a secret. */
function SetupSteps() {
  const manifest = useSlackManifest(true);
  return (
    <section className={cardSection} data-testid="slack-steps">
      <h3 className="text-sm font-medium text-fg">{t('slack.steps.title')}</h3>
      <ol className="mt-2 flex list-decimal flex-col gap-1.5 pl-5 text-sm text-pretty text-fg-body">
        {STEPS.map((step) => (
          <li key={step}>{t(`slack.steps.${step}`)}</li>
        ))}
      </ol>
      <div className="mt-3">
        {manifest.data ? (
          <CodeBlock
            code={manifest.data.manifest}
            label={t('slack.manifest.label')}
            copyLabel={t('slack.manifest.copy')}
            copiedLabel={t('common.copied')}
            copyFailedLabel={t('slack.manifest.copyFailed')}
            maxHeightClass="max-h-64"
          />
        ) : manifest.isError ? (
          <div data-testid="slack-manifest-error">
            <ErrorState
              compact
              title={t('slack.manifest.loadError')}
              description={readFailureText(manifest.error).summary}
              actions={
                <Button size="sm" onClick={() => void manifest.refetch()}>
                  {t('common.retry')}
                </Button>
              }
            />
          </div>
        ) : (
          <Skeleton className="h-24 w-full" />
        )}
      </div>
    </section>
  );
}

/** What "Bağlantıyı dene" answered. A refusal by Slack is worded by the contract. */
function TestResult({ result }: { result: SlackTestResponse }) {
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-1"
      data-testid="slack-test-result"
      data-ok={result.ok}
    >
      <StatusIndicator
        variant="pill"
        tone={result.ok ? 'success' : 'failure'}
        label={t(result.ok ? 'slack.test.ok' : 'slack.test.failed')}
      />
      <span className="min-w-0 text-sm text-pretty text-fg-body">
        {result.ok
          ? t('slack.test.okBody', {
              workspace: result.workspace ?? t('common.notAvailable'),
              bot: result.botName ?? t('common.notAvailable'),
            })
          : result.problem !== null
            ? t(`slack.problem.${result.problem}`)
            : t('slack.test.failedBody')}
        {/* O3: which scopes an older installation lacks; not known is said, not passed over. */}
        {result.missingScopes !== null && result.missingScopes.length > 0
          ? ` ${t('slack.test.scopesMissing', { scopes: result.missingScopes.join(', ') })}`
          : result.ok && result.missingScopes === null
            ? ` ${t('slack.test.scopesUnknown')}`
            : null}
      </span>
    </div>
  );
}

function Overview({ data }: { data: SlackOverview }) {
  const { secureStoreAvailable, botTokenStored, appTokenStored, allowedEmails } = data;
  const mayWrite = useMayWriteShared();
  const stored = botTokenStored && appTokenStored;
  const some = botTokenStored || appTokenStored;
  const [open, setOpen] = useState<'replace' | 'remove' | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [failure, setFailure] = useState<SlackFailure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [tested, setTested] = useState<SlackTestResponse | null>(null);
  /** Counts the tokens: a test that comes back to another number asked with older ones. */
  const tokenRound = useRef(0);
  const fieldRef = useRef<SecretFieldHandle>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const replaceRef = useRef<HTMLButtonElement>(null);
  const removeRef = useRef<HTMLButtonElement>(null);

  const canWrite = mayWrite && secureStoreAvailable;
  const form = canWrite && (!stored || open === 'replace');

  // A result belongs to the tokens it was asked with.
  if (!stored && tested !== null) setTested(null);
  useEffect(() => {
    if (!stored) tokenRound.current += 1;
  }, [stored]);

  const begin = (request: Exclude<Busy, null>) => {
    setFailure(null);
    setNotice(null);
    setTested(null);
    setBusy(request);
    if (request !== 'test') tokenRound.current += 1;
  };
  const say = (text: string) => {
    setNotice(text);
    setTimeout(() => noticeRef.current?.focus(), 0);
  };

  async function save(tokens: { botToken: string; appToken: string }) {
    begin('save');
    try {
      applySlackOverview(await slackApi.saveTokens(tokens));
      setOpen(null);
      say(t('slack.tokens.saved'));
      return null;
    } catch (cause) {
      // The answer may be what was lost, not the write: read what is stored now.
      refreshSlack();
      return slackFailure(t('slack.tokens.saveError'), cause, [tokens.botToken, tokens.appToken]);
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    begin('remove');
    setOpen(null);
    try {
      applySlackOverview(await slackApi.removeTokens());
      say(t('slack.tokens.removed'));
    } catch (cause) {
      setFailure(slackFailure(t('slack.tokens.removeError'), cause));
      refreshSlack();
    } finally {
      setBusy(null);
    }
  }

  async function test() {
    begin('test');
    setOpen((current) => (current === 'remove' ? null : current));
    const round = tokenRound.current;
    try {
      const result = await slackApi.test();
      if (round === tokenRound.current) setTested(result);
      // The test does not change the connection, but the card may be a moment behind it.
      refreshSlack();
    } catch (cause) {
      if (round === tokenRound.current) setFailure(slackFailure(t('slack.test.error'), cause));
    } finally {
      setBusy(null);
    }
  }

  async function saveAllowed(emails: string[]) {
    begin('allowed');
    try {
      applySlackOverview(await slackApi.saveAllowed(emails));
      say(t('slack.allowed.saved'));
      return null;
    } catch (cause) {
      refreshSlack();
      return slackFailure(t('slack.allowed.saveError'), cause);
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      {!secureStoreAvailable ? (
        <div
          role="alert"
          className="border-b border-line-subtle bg-warning-soft px-4 py-3"
          data-testid="slack-no-store"
        >
          <h3 className="text-sm font-medium text-fg">{t('slack.noStoreTitle')}</h3>
          <p className="mt-0.5 text-sm text-pretty text-fg-body">{t('slack.noStoreBody')}</p>
        </div>
      ) : null}

      <div className={cx('flex flex-col gap-4 px-4 py-5', cardBlocks)}>
        <div className={cardHead}>
          <div className={cardIcon}>
            <MessagesSquare aria-hidden="true" />
          </div>
          <div className={cardState}>
            <StatusIndicator
              variant="pill"
              tone={STATE_TONE[data.state]}
              label={stateLabel(data)}
              className={cardStatePill}
              data-testid="slack-state"
              data-state={data.state}
            />
            <p className={cardStateText} data-testid="slack-state-body">
              {stateBody(data)}
            </p>
          </div>
          {mayWrite ? (
            <div className={cardHeadRow}>
              <Button
                size="sm"
                icon={<PlugZap className="size-3.5" aria-hidden="true" />}
                loading={busy === 'test'}
                disabled={!stored || busy !== null}
                onClick={() => void test()}
                data-testid="slack-test"
              >
                {t('slack.test.button')}
              </Button>
              {stored && canWrite ? (
                <Button
                  ref={replaceRef}
                  size="sm"
                  icon={<KeyRound className="size-3.5" aria-hidden="true" />}
                  aria-expanded={open === 'replace'}
                  disabled={busy !== null || open === 'replace'}
                  onClick={() => {
                    setFailure(null);
                    setNotice(null);
                    setOpen('replace');
                    setTimeout(() => fieldRef.current?.focus(), 0);
                  }}
                  data-testid="slack-replace"
                >
                  {t('slack.tokens.replace')}
                </Button>
              ) : null}
              {some && secureStoreAvailable ? (
                <Button
                  ref={removeRef}
                  size="sm"
                  icon={<Trash2 className="size-3.5" aria-hidden="true" />}
                  loading={busy === 'remove'}
                  disabled={busy !== null || open === 'remove'}
                  onClick={() => {
                    setFailure(null);
                    setNotice(null);
                    setOpen('remove');
                  }}
                  data-testid="slack-remove"
                >
                  {t('slack.tokens.remove')}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>

        {!mayWrite ? (
          <p className="text-xs text-fg-muted" data-testid="slack-read-only">
            {t('slack.readOnly')}
          </p>
        ) : null}
        {open === 'remove' ? (
          <InlineConfirm
            title={t('slack.tokens.removeTitle')}
            body={t('slack.tokens.removeBody')}
            confirmLabel={t('slack.tokens.removeConfirm')}
            danger
            onConfirm={() => void remove()}
            onCancel={() => {
              setOpen(null);
              restoreFocus(removeRef);
            }}
            testId="slack-remove-confirm"
          />
        ) : null}
        {form ? (
          <TokensForm
            first={fieldRef}
            busy={busy}
            onSave={save}
            onCancel={
              stored
                ? () => {
                    setOpen(null);
                    restoreFocus(replaceRef);
                  }
                : undefined
            }
          />
        ) : null}
        {notice !== null ? (
          <div ref={noticeRef} tabIndex={-1}>
            <Notice text={notice} testId="slack-notice" />
          </div>
        ) : null}
        {tested !== null ? <TestResult result={tested} /> : null}
        {failure ? (
          <FailureNote title={failure.title} failure={failure.text} testId="slack-error" />
        ) : null}
      </div>

      {allowedEmails !== null ? (
        <AllowedForm emails={allowedEmails} editable={canWrite} busy={busy} onSave={saveAllowed} />
      ) : (
        <p
          className={cx(cardSection, 'text-sm text-pretty text-fg-muted')}
          data-testid="slack-pod-people"
        >
          {t('slack.podPeople')}
        </p>
      )}
      {mayWrite ? <SetupSteps /> : null}
    </>
  );
}

/**
 * The Slack card of the Connections page (K-438): the two tokens Studio connects to Slack with,
 * the connection's state, who may use it (local installation) and how the Slack app is made.
 * The tokens are only ever written; "kayıtlı" is all the server tells of them.
 */
export function SlackPanel() {
  const online = useConnection(isOnline);
  const query = useSlack();

  return (
    <Panel flush title={t('slack.title')} data-testid="slack-panel">
      <div className="border-b border-line-subtle px-4 py-3">
        <p className="text-sm text-pretty text-fg-muted">{t('slack.intro')}</p>
      </div>
      {query.data ? (
        <Overview data={query.data} />
      ) : query.isError ? (
        <div className="p-4" data-testid="slack-load-error">
          <ErrorState
            compact
            title={t('slack.loadError')}
            description={readFailureText(query.error).summary}
            detail={readFailureText(query.error).detail ?? undefined}
            actions={
              <Button size="sm" onClick={() => void query.refetch()} data-testid="slack-retry">
                {t('common.retry')}
              </Button>
            }
          />
        </div>
      ) : !online ? (
        <p className="px-4 py-3.5 text-sm text-fg-muted" data-testid="slack-offline">
          {t('slack.offline')}
        </p>
      ) : (
        <div
          className="flex flex-col gap-3 p-4"
          role="status"
          aria-label={t('slack.loading')}
          data-testid="slack-loading"
        >
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-3 w-72" />
        </div>
      )}
    </Panel>
  );
}
