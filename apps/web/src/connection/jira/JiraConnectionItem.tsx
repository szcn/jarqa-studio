import { JIRA_AUTH_NEEDS_EMAIL, type JiraConnection } from '@studio/contracts';
import { KeyRound, RefreshCw, Ticket, Trash2 } from 'lucide-react';
import { useId, useRef, useState, type FormEvent } from 'react';
import { isJiraConnected, isJiraUnsettled, jiraApi } from '../../api/jira';
import { applyJiraConnection, dropJiraConnection } from '../../api/jiraQueries';
import { Badge, Button, Input, StatusIndicator } from '../../ds';
import { t } from '../../i18n';
import { cx } from '../../lib/cx';
import { formatDateTime } from '../../lib/format';
import { card, cardHead, cardIcon, fact, factLabel, facts, factValue } from '../card';
import { JiraContentPolicy } from './JiraContentPolicy';
import { JiraFieldMapping } from './JiraFieldMapping';
import { JiraProjects } from './JiraProjects';
import {
  credentialKindOf,
  isPlausibleEmail,
  isPlausibleJiraToken,
  jiraFailureText,
  jiraRouteInfo,
  jiraStateInfo,
  type JiraFailureText,
} from './model';
import {
  FailureNote,
  InlineConfirm,
  Notice,
  restoreFocus,
  SecretField,
  useSecretFilled,
  type SecretFieldHandle,
} from './parts';

type Failure = { title: string; text: JiraFailureText };

/** Replaces the stored token (`PUT …/credential`); the server checks the connection again. */
function CredentialForm({
  connection,
  onDone,
  onCancel,
}: {
  connection: JiraConnection;
  onDone(next: JiraConnection): void;
  onCancel(): void;
}) {
  const testId = `jira-connection-${connection.id}-credential`;
  const kind = credentialKindOf(connection);
  const needsEmail = kind?.email ?? JIRA_AUTH_NEEDS_EMAIL[connection.authMethod];
  const secret = useRef<SecretFieldHandle>(null);
  const [filled, setFilled] = useSecretFilled();
  const [email, setEmail] = useState('');
  const [problems, setProblems] = useState<{ email?: string; token?: string }>({});
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<JiraFailureText | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setFailure(null);
    const mail = email.trim();
    // #150: left empty, the server keeps the stored e-mail (the page never sees it).
    if (needsEmail && mail !== '' && !isPlausibleEmail(mail)) {
      setProblems({ email: t('jira.connection.add.emailInvalid') });
      return;
    }
    // From here on the token is out of the page; it lives in this call only.
    const token = secret.current?.take() ?? '';
    if (!isPlausibleJiraToken(token)) {
      setProblems({ token: t('jira.connection.add.tokenInvalid') });
      return;
    }
    setProblems({});
    setBusy(true);
    try {
      onDone(
        await jiraApi.connections.putCredential(connection.id, {
          token,
          ...(needsEmail && mail !== '' ? { email: mail } : {}),
        }),
      );
    } catch (cause) {
      setFailure(jiraFailureText(cause, token));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="flex flex-col gap-3 rounded-sm border border-line-subtle bg-sunken p-3"
      onSubmit={(event) => void submit(event)}
      autoComplete="off"
      noValidate
      data-testid={testId}
    >
      <h4 className="text-xs font-medium text-fg-secondary">
        {t('jira.connection.credential.title')}
      </h4>
      <div className="flex flex-wrap items-start gap-3">
        {needsEmail ? (
          <div className="min-w-0 flex-1 basis-64">
            <Input
              type="email"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              label={t('jira.connection.credential.email')}
              hint={t('jira.connection.credential.emailHint')}
              error={problems.email}
              value={email}
              disabled={busy}
              onChange={(event) => {
                setEmail(event.target.value);
                setProblems({});
              }}
              data-testid={`${testId}-email`}
            />
          </div>
        ) : null}
        <div className="min-w-0 flex-1 basis-64">
          <SecretField
            handle={secret}
            label={t(kind?.tokenLabelKey ?? 'jira.connection.facts.credential')}
            hint={t('jira.connection.add.tokenHint')}
            error={problems.token}
            disabled={busy}
            onFilledChange={setFilled}
            testId={`${testId}-token`}
          />
        </div>
      </div>
      <div className="flex items-center gap-2">
        <Button
          type="submit"
          variant="primary"
          loading={busy}
          disabled={!filled || busy}
          data-testid={`${testId}-submit`}
        >
          {t('jira.connection.credential.submit')}
        </Button>
        <Button disabled={busy} onClick={onCancel} data-testid={`${testId}-cancel`}>
          {t('common.cancel')}
        </Button>
      </div>
      {failure ? (
        <FailureNote
          title={t('jira.connection.credential.error')}
          failure={failure}
          testId={`${testId}-error`}
        />
      ) : null}
    </form>
  );
}

/**
 * One Jira connection: its state exactly as the server last checked it, and what can be done
 * with it. "Bağlı" is drawn only for `state === 'connected'`. Text that came from Jira or the
 * server (`status.detail`, the remote display name) is rendered as plain text.
 */
export function JiraConnectionItem({
  connection,
  secureStoreAvailable,
  onRemoved,
}: {
  connection: JiraConnection;
  secureStoreAvailable: boolean;
  onRemoved(connection: JiraConnection): void;
}) {
  const testId = `jira-connection-${connection.id}`;
  const { status } = connection;
  const info = jiraStateInfo[status.state];
  const kind = credentialKindOf(connection);
  const connected = isJiraConnected(connection);
  const route = jiraRouteInfo(connection);
  const writesOn = connection.writes === 'enabled';
  const titleId = useId();
  const stateId = useId();
  const writesTitleId = useId();
  const writesBodyId = useId();

  const [busy, setBusy] = useState<'check' | 'label' | 'writes' | 'remove' | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [unsettled, setUnsettled] = useState<JiraFailureText | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [label, setLabel] = useState(connection.accountLabel);
  const [open, setOpen] = useState<'credential' | 'writes' | 'remove' | null>(null);
  const credentialRef = useRef<HTMLButtonElement>(null);
  const writesRef = useRef<HTMLButtonElement>(null);
  const removeRef = useRef<HTMLButtonElement>(null);

  const stateLabel = (next: JiraConnection) => t(jiraStateInfo[next.status.state].labelKey);
  const trimmedLabel = label.trim();
  const labelChanged = trimmedLabel !== connection.accountLabel;

  async function run(
    what: NonNullable<typeof busy>,
    errorTitle: string,
    work: () => Promise<string | null>,
  ) {
    setBusy(what);
    setFailure(null);
    setUnsettled(null);
    setNotice(null);
    try {
      setNotice(await work());
    } catch (cause) {
      const text = jiraFailureText(cause);
      if (what === 'remove' && isJiraUnsettled(cause)) setUnsettled(text);
      else setFailure({ title: errorTitle, text });
    } finally {
      setBusy(null);
    }
  }

  const check = () =>
    run('check', t('jira.connection.check.error'), async () => {
      applyJiraConnection(await jiraApi.connections.check(connection.id));
      return null;
    });

  const saveLabel = (event: FormEvent) => {
    event.preventDefault();
    if (trimmedLabel === '' || !labelChanged) return;
    void run('label', t('jira.connection.label.error'), async () => {
      const next = await jiraApi.connections.update(connection.id, { accountLabel: trimmedLabel });
      applyJiraConnection(next);
      setLabel(next.accountLabel);
      return t('jira.connection.label.saved');
    });
  };

  const setWrites = (enabled: boolean) => {
    setOpen(null);
    void run('writes', t('jira.connection.writes.error'), async () => {
      applyJiraConnection(
        await jiraApi.connections.update(connection.id, { writesEnabled: enabled }),
      );
      return t(enabled ? 'jira.connection.writes.enabled' : 'jira.connection.writes.disabled');
    }).finally(() => restoreFocus(writesRef));
  };

  const remove = () => {
    setOpen(null);
    void run('remove', t('jira.connection.remove.error'), async () => {
      await jiraApi.connections.remove(connection.id);
      dropJiraConnection(connection.id);
      onRemoved(connection);
      return null;
    }).finally(() => restoreFocus(removeRef));
  };

  return (
    <li
      className={card}
      aria-labelledby={titleId}
      data-testid={testId}
      data-state={status.state}
      data-connected={connected}
      data-writes={connection.writes}
    >
      <div className={cardHead}>
        <div className={cardIcon}>
          <Ticket aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1 basis-56">
          <div className="flex flex-wrap items-center gap-2">
            <h3 id={titleId} className="text-sm font-medium break-words text-fg">
              {connection.accountLabel}
            </h3>
            <span className="flex" data-testid={`${testId}-deployment`}>
              <Badge>{t(`jira.connection.deployment.${connection.deployment}`)}</Badge>
            </span>
          </div>
          <p className="mt-0.5 font-mono text-xs break-all text-fg-muted">{connection.baseUrl}</p>
        </div>
        <StatusIndicator
          variant="pill"
          tone={info.tone}
          label={t(info.labelKey)}
          pulse={busy === 'check'}
          data-testid={`${testId}-status`}
        />
      </div>

      <div className="flex flex-col gap-1.5" id={stateId} data-testid={`${testId}-state`}>
        <p className="text-sm text-pretty text-fg-body">{t(info.bodyKey)}</p>
        {!connected ? (
          <p className="text-sm text-pretty text-fg-secondary" data-testid={`${testId}-action`}>
            {t('jira.connection.action', { action: t(info.actionKey) })}
          </p>
        ) : null}
        {status.checkedAt !== null ? (
          <p
            className="text-sm break-words text-fg-secondary"
            data-testid={`${testId}-route`}
            data-route={route.route}
          >
            {t('jira.connection.checkedVia', {
              route: t(route.labelKey),
              root: route.apiBaseUrl,
            })}
          </p>
        ) : null}
        {status.retryAfterSec !== null && status.state === 'rate_limited' ? (
          <p className="text-sm text-fg-secondary" data-testid={`${testId}-retry-after`}>
            {t('jira.connection.retryAfter', { n: status.retryAfterSec })}
          </p>
        ) : null}
        {status.detail !== null && status.detail !== '' ? (
          <details className="text-sm" data-testid={`${testId}-detail`}>
            <summary className="cursor-pointer text-fg-secondary select-none hover:text-fg">
              {t('jira.connection.detail')}
            </summary>
            <pre className="mt-2 max-h-40 overflow-auto rounded-sm border border-line bg-sunken px-2.5 py-1.5 font-mono text-xs whitespace-pre-wrap text-fg-body">
              {status.httpStatus === null
                ? status.detail
                : `${t('jira.connection.facts.httpStatus', { status: status.httpStatus })}\n${status.detail}`}
            </pre>
          </details>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          loading={busy === 'check'}
          disabled={busy !== null}
          aria-describedby={stateId}
          icon={<RefreshCw className="size-3.5" aria-hidden="true" />}
          onClick={() => void check()}
          data-testid={`${testId}-check`}
        >
          {t('jira.connection.check.button')}
        </Button>
        <Button
          ref={credentialRef}
          size="sm"
          disabled={busy !== null || !secureStoreAvailable || open === 'credential'}
          aria-expanded={open === 'credential'}
          icon={<KeyRound className="size-3.5" aria-hidden="true" />}
          onClick={() => setOpen('credential')}
          data-testid={`${testId}-credential-open`}
        >
          {t('jira.connection.credential.open')}
        </Button>
        <Button
          ref={removeRef}
          size="sm"
          variant="danger"
          loading={busy === 'remove'}
          disabled={busy !== null || open === 'remove'}
          aria-expanded={open === 'remove'}
          icon={<Trash2 className="size-3.5" aria-hidden="true" />}
          onClick={() => setOpen('remove')}
          data-testid={`${testId}-remove`}
        >
          {t('jira.connection.remove.button')}
        </Button>
      </div>

      {open === 'credential' ? (
        <CredentialForm
          connection={connection}
          onCancel={() => {
            setOpen(null);
            restoreFocus(credentialRef);
          }}
          onDone={(next) => {
            applyJiraConnection(next);
            setOpen(null);
            setFailure(null);
            setNotice(t('jira.connection.credential.saved', { state: stateLabel(next) }));
            restoreFocus(credentialRef);
          }}
        />
      ) : null}
      {open === 'remove' ? (
        <InlineConfirm
          danger
          title={t('jira.connection.remove.confirmTitle')}
          body={t('jira.connection.remove.confirmBody')}
          confirmLabel={t('jira.connection.remove.confirm')}
          onConfirm={remove}
          onCancel={() => {
            setOpen(null);
            restoreFocus(removeRef);
          }}
          testId={`${testId}-remove-confirm`}
        />
      ) : null}
      {unsettled ? (
        <div
          role="alert"
          className="flex flex-col gap-1.5 rounded-sm border border-line bg-warning-soft px-3 py-2.5"
          data-testid={`${testId}-unsettled`}
        >
          <h4 className="text-sm font-medium text-fg">
            {t('jira.connection.remove.unsettledTitle')}
          </h4>
          <p className="text-sm text-pretty text-fg-body">
            {t('jira.connection.remove.unsettledBody')}
          </p>
          <pre className="font-mono text-xs whitespace-pre-wrap text-fg-secondary">
            {unsettled.detail}
          </pre>
        </div>
      ) : null}

      {/* After the buttons and what they open, as on a provider card. */}
      <dl className={facts}>
        {(
          [
            [
              'api',
              t('jira.connection.facts.api'),
              t('jira.connection.facts.apiValue', {
                deployment: t(`jira.connection.deployment.${connection.deployment}`),
                version: connection.apiVersion,
              }),
            ],
            [
              'method',
              t('jira.connection.facts.method'),
              kind === null ? connection.authMethod : t(kind.labelKey),
            ],
            ['route', t('jira.connection.facts.route'), t(route.labelKey)],
            ...(route.cloudId === null
              ? []
              : ([['cloud-id', t('jira.connection.facts.cloudId'), route.cloudId]] as const)),
            [
              'credential',
              t('jira.connection.facts.credential'),
              t(
                connection.credentialStored
                  ? 'jira.connection.facts.credentialStored'
                  : 'jira.connection.facts.credentialMissing',
              ),
            ],
            [
              'account',
              t('jira.connection.facts.account'),
              connected && status.remoteDisplayName !== null
                ? status.remoteDisplayName
                : t('common.notAvailable'),
            ],
            [
              'checked',
              t('jira.connection.facts.checkedAt'),
              status.checkedAt === null
                ? t('jira.connection.facts.neverChecked')
                : formatDateTime(status.checkedAt),
            ],
            [
              'last-connected',
              t('jira.connection.facts.lastConnectedAt'),
              status.lastConnectedAt === null
                ? t('jira.connection.facts.never')
                : formatDateTime(status.lastConnectedAt),
            ],
          ] as const
        ).map(([key, name, value]) => (
          <div key={key} className={fact} data-testid={`${testId}-fact-${key}`}>
            <dt className={factLabel}>{name}</dt>
            <dd className={factValue}>{value}</dd>
          </div>
        ))}
      </dl>

      <form className="flex flex-wrap items-start gap-2" onSubmit={saveLabel} noValidate>
        <div className="min-w-0 flex-1 basis-64">
          <Input
            label={t('jira.connection.add.label')}
            hint={t('jira.connection.add.labelHint')}
            value={label}
            maxLength={80}
            autoComplete="off"
            disabled={busy !== null}
            onChange={(event) => setLabel(event.target.value)}
            data-testid={`${testId}-label`}
          />
        </div>
        {/* The label is one text line (16px) plus a 6px gap above the field. */}
        <div className="pt-5.5">
          <Button
            type="submit"
            loading={busy === 'label'}
            disabled={busy !== null || !labelChanged || trimmedLabel === ''}
            data-testid={`${testId}-label-save`}
          >
            {t('jira.connection.label.save')}
          </Button>
        </div>
      </form>

      <JiraContentPolicy connection={connection} />

      <JiraProjects connection={connection} />

      <JiraFieldMapping connection={connection} />

      <section className="flex flex-col gap-3" aria-labelledby={writesTitleId}>
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
          <div className="min-w-0 flex-1 basis-64">
            <h4 id={writesTitleId} className="text-xs font-medium text-fg-secondary">
              {t('jira.connection.writes.title')}
            </h4>
            <p
              id={writesBodyId}
              className="mt-1 text-sm text-pretty text-fg-body"
              data-testid={`${testId}-writes-body`}
            >
              {t(writesOn ? 'jira.connection.writes.bodyOn' : 'jira.connection.writes.bodyOff')}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <span className="text-xs text-fg-secondary" aria-hidden="true">
              {t(writesOn ? 'jira.connection.writes.on' : 'jira.connection.writes.off')}
            </span>
            <button
              ref={writesRef}
              type="button"
              role="switch"
              aria-checked={writesOn}
              aria-label={t('jira.connection.writes.switchLabel')}
              aria-describedby={writesBodyId}
              aria-expanded={writesOn ? undefined : open === 'writes'}
              disabled={busy !== null || open === 'writes'}
              onClick={() => (writesOn ? setWrites(false) : setOpen('writes'))}
              className={cx(
                'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors motion-fast',
                'disabled:cursor-not-allowed disabled:opacity-60',
                writesOn ? 'border-warning bg-warning' : 'border-line-strong bg-sunken',
              )}
              data-testid={`${testId}-writes`}
            >
              <span
                aria-hidden="true"
                className={cx(
                  'inline-block size-3.5 rounded-full bg-panel shadow-sm transition-transform motion-fast',
                  writesOn ? 'translate-x-4.5' : 'translate-x-0.5',
                  !writesOn && 'border border-line-strong',
                )}
              />
            </button>
          </div>
        </div>
        {open === 'writes' ? (
          <InlineConfirm
            title={t('jira.connection.writes.confirmTitle')}
            body={t('jira.connection.writes.confirmBody')}
            confirmLabel={t('jira.connection.writes.confirm')}
            onConfirm={() => setWrites(true)}
            onCancel={() => {
              setOpen(null);
              restoreFocus(writesRef);
            }}
            testId={`${testId}-writes-confirm`}
          />
        ) : null}
      </section>

      <Notice text={notice} testId={`${testId}-notice`} />
      {failure ? (
        <FailureNote title={failure.title} failure={failure.text} testId={`${testId}-error`} />
      ) : null}
    </li>
  );
}
