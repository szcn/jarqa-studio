import type {
  ProviderKind,
  ProviderStatus,
  ProviderTestResult,
  ProvidersResponse,
} from '@studio/contracts';
import { KeyRound, Laptop, PlugZap, RefreshCw, Trash2, type LucideIcon } from 'lucide-react';
import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { isPlausibleApiKey, providersApi } from '../api/providers';
import { readFailureLine } from '../api/readFailure';
import { ServerFactsProvider, useProviders, useServerFacts } from '../api/queries';
import { BitrisePanel } from '../connection/bitrise/BitrisePanel';
import { DesignPanel } from '../connection/design/DesignPanel';
import { JiraPanel } from '../connection/jira/JiraPanel';
import { McpPanel } from '../connection/mcp/McpPanel';
import { SlackPanel } from '../connection/slack/SlackPanel';
import { deriveStatus } from '../connection/machine';
import { connectionMonitor, useConnection } from '../connection/monitor';
import {
  canTestProvider,
  providerRemedyInfo,
  providerStateInfo,
} from '../connection/providerState';
import { AdminOnlyPage } from '../deploy/RoleNotes';
import { useMayWriteShared } from '../deploy/useDeploymentFacts';
import { Badge, Button, ErrorState, Input, Panel, Skeleton, StatusIndicator } from '../ds';
import { t, type MessageKey } from '../i18n';
import { cx } from '../lib/cx';
import { formatDateTime, formatDuration, formatNumber, formatTime } from '../lib/format';
import { statusLabelKey, statusTone } from '../shell/ConnectionStatus';
import { Fact, FactList, PageFrame, PageSections } from './PageFrame';

const channelKey: Record<string, MessageKey> = {
  open: 'connections.channelOpen',
  connecting: 'connections.channelConnecting',
  closed: 'connections.channelClosed',
  idle: 'connections.channelClosed',
};

/** B71-08: the shared wording (`readFailureText`): what happened, then the technical lines. */
function describeError(error: unknown): string {
  return readFailureLine(error);
}

function ServerPanel() {
  const state = useConnection();
  const status = deriveStatus(state);
  const { online, health, ready, meta } = useServerFacts();
  const [checking, setChecking] = useState(false);

  async function recheck() {
    setChecking(true);
    try {
      await connectionMonitor.checkNow();
      await Promise.allSettled([ready.refetch(), meta.refetch()]);
    } finally {
      setChecking(false);
    }
  }

  const pending = <Skeleton className="my-1 h-3 w-24" />;
  const value = (ready: boolean, render: () => ReactNode) => (ready ? render() : pending);
  const failed = [ready, meta].find((query) => query.isError);

  return (
    <Panel
      flush
      title={t('connections.serverTitle')}
      data-testid="server-panel"
      actions={
        <>
          <StatusIndicator
            tone={statusTone[status]}
            pulse={status === 'connecting'}
            label={t(statusLabelKey[status])}
            className="mr-2"
            data-testid="server-status"
            data-state={status}
          />
          <Button
            size="sm"
            loading={checking}
            icon={<RefreshCw className="size-3.5" aria-hidden="true" />}
            onClick={() => void recheck()}
            data-testid="server-recheck"
          >
            {t('connections.recheck')}
          </Button>
        </>
      }
    >
      {!online && state.health === 'failed' ? (
        <div className="p-4">
          <ErrorState
            compact
            title={t('connections.unreachableTitle')}
            description={t('connections.unreachableBody')}
            detail={
              state.lastCheckedAt === null
                ? undefined
                : `GET /api/health · ${t('connection.lastChecked', { time: formatTime(state.lastCheckedAt) })}`
            }
          />
        </div>
      ) : (
        <>
          <FactList>
            <Fact label={t('connections.version')} mono>
              {value(health !== null, () => health?.version)}
            </Fact>
            <Fact label={t('connections.uptime')}>
              {value(health !== null && health.uptimeMs !== null, () =>
                formatDuration(health?.uptimeMs ?? 0),
              )}
            </Fact>
            <Fact label={t('connections.database')}>
              {value(ready.isSuccess, () =>
                ready.data?.checks.database.ok
                  ? t('connections.databaseReady')
                  : [t('connections.databaseNotReady'), ready.data?.checks.database.detail]
                      .filter(Boolean)
                      .join(' · '),
              )}
            </Fact>
            <Fact label={t('connections.schemaVersion')} mono>
              {value(meta.isSuccess || ready.isSuccess, () =>
                String(
                  meta.data?.schemaVersion ??
                    ready.data?.checks.database.schemaVersion ??
                    t('common.notAvailable'),
                ),
              )}
            </Fact>
            <Fact label={t('connections.eventChannel')}>
              {t(channelKey[state.socket] ?? 'connections.channelClosed')}
            </Fact>
            <Fact label={t('connections.lastChecked')}>
              {state.lastCheckedAt === null
                ? t('connection.neverChecked')
                : formatTime(state.lastCheckedAt)}
            </Fact>
            <Fact label={t('connections.installedAt')}>
              {value(meta.isSuccess, () => formatDateTime(meta.data?.installedAt ?? 0))}
            </Fact>
            <Fact label={t('connections.installId')} mono>
              {value(meta.isSuccess, () => meta.data?.installId)}
            </Fact>
          </FactList>
          {failed ? (
            <div className="border-t border-line-subtle p-4">
              <ErrorState
                compact
                title={t('connections.detailsError')}
                detail={describeError(failed.error)}
              />
            </div>
          ) : null}
        </>
      )}
    </Panel>
  );
}

/** Inline, non-modal confirmation. Esc cancels; focus starts on the safe choice. */
function InlineConfirm({
  title,
  body,
  confirmLabel,
  danger,
  onConfirm,
  onCancel,
  testId,
}: {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm(): void;
  onCancel(): void;
  testId: string;
}) {
  const titleId = useId();
  const bodyId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => cancelRef.current?.focus(), []);
  return (
    <div
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      data-testid={testId}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onCancel();
        }
      }}
      className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-sm border border-line bg-warning-soft px-3 py-2.5"
    >
      <div className="min-w-0 flex-1 basis-64">
        <h4 id={titleId} className="text-sm font-medium text-fg">
          {title}
        </h4>
        <p id={bodyId} className="text-sm text-pretty text-fg-body">
          {body}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Button ref={cancelRef} size="sm" onClick={onCancel} data-testid={`${testId}-cancel`}>
          {t('common.cancel')}
        </Button>
        <Button
          size="sm"
          variant={danger ? 'danger' : 'primary'}
          onClick={onConfirm}
          data-testid={`${testId}-accept`}
        >
          {confirmLabel}
        </Button>
      </div>
    </div>
  );
}

/** Technical text from the server or the client, always rendered as plain text. */
function DetailText({ label, text, testId }: { label: string; text: string; testId: string }) {
  return (
    <details className="text-sm" data-testid={testId}>
      <summary className="cursor-pointer text-fg-secondary select-none hover:text-fg">
        {label}
      </summary>
      <pre className="mt-2 max-h-40 overflow-auto rounded-sm border border-line bg-sunken px-2.5 py-1.5 font-mono text-xs whitespace-pre-wrap text-fg-body">
        {text}
      </pre>
    </details>
  );
}

const providerChrome: Record<
  ProviderKind,
  { icon: LucideIcon; titleKey: MessageKey; bodyKey: MessageKey }
> = {
  'claude-local': {
    icon: Laptop,
    titleKey: 'connections.claudeLocalTitle',
    bodyKey: 'connections.claudeLocalBody',
  },
  'anthropic-api': {
    icon: KeyRound,
    titleKey: 'connections.anthropicApiTitle',
    bodyKey: 'connections.anthropicApiBody',
  },
};
const providerOrder = Object.keys(providerChrome) as ProviderKind[];

const capabilityKey: Record<keyof ProviderStatus['capabilities'], MessageKey> = {
  streaming: 'providers.capability.streaming',
  nativeResume: 'providers.capability.nativeResume',
  cancel: 'providers.capability.cancel',
  modelSelection: 'providers.capability.modelSelection',
  toolUse: 'providers.capability.toolUse',
};

const rateLimitKey: Record<NonNullable<ProviderStatus['rateLimit']>['status'], MessageKey> = {
  allowed: 'providers.rateLimitStatus.allowed',
  warning: 'providers.rateLimitStatus.warning',
  rejected: 'providers.rateLimitStatus.rejected',
};

function methodText(status: ProviderStatus): string {
  switch (status.authMethod) {
    case 'subscription':
      return status.subscriptionType === null
        ? t('providers.facts.methodSubscription')
        : t('providers.facts.methodSubscriptionType', { type: status.subscriptionType });
    case 'api_key':
      return t('providers.facts.methodApiKey');
    case 'none':
      return t('providers.facts.methodNone');
    default:
      return t('providers.facts.methodUnknown');
  }
}

/** Straight from the server's own probes; null means it could not tell. */
function authText(status: ProviderStatus): string {
  if (status.authenticated === null) return t('providers.facts.authUnknown');
  return status.authenticated ? t('providers.facts.authOk') : t('providers.facts.authRequired');
}

function runtimeText(status: ProviderStatus): string {
  if (status.runtimeReachable === null)
    return status.checkedAt === null
      ? t('providers.facts.notChecked')
      : t('providers.facts.runtimeUnknown');
  return status.runtimeReachable
    ? t('providers.facts.runtimeReachable')
    : t('providers.facts.runtimeUnreachable');
}

function capabilitiesText(status: ProviderStatus): string {
  const supported = (Object.keys(capabilityKey) as (keyof typeof capabilityKey)[])
    .filter((name) => status.capabilities[name])
    .map((name) => t(capabilityKey[name]));
  return supported.length === 0 ? t('providers.facts.capabilitiesNone') : supported.join(', ');
}

function ProviderFacts({ status }: { status: ProviderStatus }) {
  return (
    <FactList>
      <Fact label={t('providers.facts.installed')}>
        {status.installed === null
          ? t('providers.facts.notChecked')
          : status.installed
            ? t('providers.facts.installedYes')
            : t('providers.facts.installedNo')}
      </Fact>
      <Fact label={t('providers.facts.version')} mono>
        {status.version ?? t('common.notAvailable')}
      </Fact>
      <Fact label={t('providers.facts.method')}>{methodText(status)}</Fact>
      <Fact label={t('providers.facts.auth')}>{authText(status)}</Fact>
      <Fact label={t('providers.facts.runtime')}>{runtimeText(status)}</Fact>
      <Fact label={t('providers.facts.capabilities')}>{capabilitiesText(status)}</Fact>
      <Fact label={t('providers.facts.checkedAt')}>
        {status.checkedAt === null
          ? t('providers.facts.notChecked')
          : formatDateTime(status.checkedAt)}
      </Fact>
      <Fact label={t('providers.facts.lastConnected')}>
        {status.lastConnectedAt === null
          ? t('providers.facts.never')
          : formatDateTime(status.lastConnectedAt)}
      </Fact>
    </FactList>
  );
}

/** Models exactly as the provider reported them; an empty list is shown as empty. */
function ProviderModels({ status }: { status: ProviderStatus }) {
  const headingId = useId();
  return (
    <div data-testid={`provider-${status.kind}-models`} data-count={status.models.length}>
      <h4 id={headingId} className="text-xs font-medium text-fg-secondary">
        {t('providers.models')}
      </h4>
      {status.models.length === 0 ? (
        <p className="mt-1 text-sm text-fg-muted">{t('providers.modelsEmpty')}</p>
      ) : (
        // Two columns where there is room: fifteen one-line models made the card a page long.
        // Text columns, not a grid: the provider's order reads down the first, then the second.
        <ul aria-labelledby={headingId} className="mt-2 gap-x-6 @2xl:columns-2">
          {status.models.map((model) => (
            <li
              key={model.id}
              className="mb-1.5 flex min-w-0 break-inside-avoid flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm"
            >
              <span className="text-fg">{model.displayName}</span>
              <span className="min-w-0 font-mono text-xs break-all text-fg-muted">
                {model.resolvedModel ?? model.id}
              </span>
              {model.id === status.defaultModel ? (
                <Badge>{t('providers.modelDefault')}</Badge>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function TestOutcome({ kind, result }: { kind: ProviderKind; result: ProviderTestResult }) {
  const ms = (value: number | null) =>
    value === null
      ? t('common.notAvailable')
      : t('providers.milliseconds', { n: formatNumber(Math.round(value)) });
  const summary = t('providers.testSummary', {
    model: result.model ?? t('common.notAvailable'),
    firstToken: ms(result.firstTokenMs),
    duration: ms(result.durationMs),
  });
  return (
    <div
      role="status"
      data-testid={`provider-${kind}-test-result`}
      data-ok={result.ok}
      className="flex flex-col gap-1.5"
    >
      <StatusIndicator
        tone={result.ok ? 'success' : 'failure'}
        label={result.ok ? t('providers.testOk') : t('providers.testFailed')}
        className="text-sm"
      />
      <p className="font-mono text-xs text-fg-secondary">{summary}</p>
      {result.detail ? (
        <DetailText
          label={t('providers.detail')}
          text={result.detail}
          testId={`provider-${kind}-test-detail`}
        />
      ) : null}
    </div>
  );
}

type Apply = (status: ProviderStatus) => Promise<void>;

/** The left edge of a provider's blocks on a wide card: under its title, past the icon (32 + 16). */
const BODY = '@2xl:ml-12';

/** Replaces every occurrence of a secret in text that is about to be shown. */
function withoutSecret(text: string, secret: string): string {
  return secret === '' ? text : text.split(secret).join('•••');
}

/**
 * API key entry. The key lives in this component's state only while it is being typed: it is
 * cleared before the request is sent, is never read back from the server, and never enters
 * the query cache, browser storage or a log.
 */
function CredentialForm({ status, apply }: { status: ProviderStatus; apply: Apply }) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState<'save' | 'remove' | null>(null);
  const [error, setError] = useState<{ title: string; detail?: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const removeRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  async function save(event: FormEvent) {
    event.preventDefault();
    const key = value.trim();
    setNotice(null);
    if (!isPlausibleApiKey(key)) {
      setError({ title: t('providers.credential.invalid') });
      return;
    }
    setValue('');
    setError(null);
    setBusy('save');
    try {
      await apply(await providersApi.putCredential(key));
      setNotice(t('providers.credential.saved'));
    } catch (cause) {
      setError({
        title: t('providers.credential.saveError'),
        detail: withoutSecret(describeError(cause), key),
      });
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    setConfirmingRemove(false);
    setNotice(null);
    setError(null);
    setBusy('remove');
    try {
      await apply(await providersApi.deleteCredential());
      setNotice(t('providers.credential.removed'));
    } catch (cause) {
      setError({ title: t('providers.credential.removeError'), detail: describeError(cause) });
    } finally {
      setBusy(null);
      restoreFocus(inputRef);
    }
  }

  return (
    <div
      className="flex flex-col gap-3"
      data-testid="credential"
      data-stored={status.credentialStored}
    >
      <div>
        <h4 className="text-xs font-medium text-fg-secondary">{t('providers.credential.title')}</h4>
        <p className="mt-1 text-sm text-fg-body" data-testid="credential-state">
          {status.credentialStored
            ? t('providers.credential.stored')
            : t('providers.credential.notStored')}
        </p>
      </div>
      <form
        className="flex flex-wrap items-start gap-2"
        onSubmit={(event) => void save(event)}
        autoComplete="off"
        noValidate
      >
        <div className="min-w-0 flex-1 basis-72">
          <Input
            ref={inputRef}
            type="password"
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            label={
              status.credentialStored
                ? t('providers.credential.labelReplace')
                : t('providers.credential.label')
            }
            hint={t('providers.credential.hint')}
            error={error && error.detail === undefined ? error.title : undefined}
            value={value}
            disabled={busy !== null}
            onChange={(event) => {
              setValue(event.target.value);
              if (error) setError(null);
            }}
            data-testid="credential-input"
          />
        </div>
        {/* The label is one text line (16px) plus a 6px gap above the field. */}
        <div className="flex items-center gap-2 pt-5.5">
          <Button
            type="submit"
            variant="primary"
            loading={busy === 'save'}
            disabled={value.trim() === '' || busy !== null}
            data-testid="credential-save"
          >
            {t('providers.credential.save')}
          </Button>
          {status.credentialStored ? (
            <Button
              ref={removeRef}
              variant="danger"
              loading={busy === 'remove'}
              disabled={busy !== null || confirmingRemove}
              aria-expanded={confirmingRemove}
              icon={<Trash2 className="size-3.5" aria-hidden="true" />}
              onClick={() => setConfirmingRemove(true)}
              data-testid="credential-remove"
            >
              {t('providers.credential.remove')}
            </Button>
          ) : null}
        </div>
      </form>
      {confirmingRemove ? (
        <InlineConfirm
          danger
          title={t('providers.credential.removeConfirmTitle')}
          body={t('providers.credential.removeConfirmBody')}
          confirmLabel={t('providers.credential.removeConfirm')}
          onConfirm={() => void remove()}
          onCancel={() => {
            setConfirmingRemove(false);
            restoreFocus(removeRef);
          }}
          testId="credential-remove-confirm"
        />
      ) : null}
      {notice ? (
        <p role="status" className="text-sm text-fg-secondary" data-testid="credential-notice">
          {notice}
        </p>
      ) : null}
      {error && error.detail !== undefined ? (
        <ErrorState compact title={error.title} detail={error.detail} />
      ) : null}
    </div>
  );
}

/** A confirm region unmounts with focus inside it; hand focus back once its opener is enabled. */
function restoreFocus(ref: RefObject<HTMLElement | null>) {
  setTimeout(() => ref.current?.focus(), 0);
}

function ProviderCard({
  status,
  isDefault,
  apply,
}: {
  status: ProviderStatus;
  isDefault: boolean;
  apply: Apply;
}) {
  const { kind } = status;
  const chrome = providerChrome[kind];
  const info = providerStateInfo[status.state];
  const Icon = chrome.icon;
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [confirmingTest, setConfirmingTest] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ProviderTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const testRef = useRef<HTMLButtonElement>(null);
  const stateId = useId();
  const remedy = status.remedy === null ? null : providerRemedyInfo[status.remedy];
  const actionKey = remedy?.actionKey;
  // Terminal commands exist for Claude Code only.
  const commandKey = kind === 'claude-local' ? remedy?.commandKey : undefined;
  const testable = canTestProvider(status);
  const busy = checking || testing;

  async function recheck() {
    setChecking(true);
    setCheckError(null);
    try {
      await apply(await providersApi.check(kind));
    } catch (cause) {
      setCheckError(describeError(cause));
    } finally {
      setChecking(false);
    }
  }

  async function runTest() {
    setConfirmingTest(false);
    setTesting(true);
    setTestResult(null);
    setTestError(null);
    try {
      const result = await providersApi.test(kind);
      setTestResult(result);
      await apply(result.status);
    } catch (cause) {
      setTestError(describeError(cause));
    } finally {
      setTesting(false);
      restoreFocus(testRef);
    }
  }

  return (
    <li
      // Below the header everything starts at the title's left edge (`BODY`), so the icon
      // stands alone in its column and the blocks of a provider read as one.
      className="flex flex-col gap-4 border-b border-line-subtle px-4 py-5 last:border-b-0"
      data-testid={`provider-${kind}`}
      data-state={status.state}
    >
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        {/* Violet marks AI affordances, and only those. */}
        <div className="flex size-8 shrink-0 items-center justify-center rounded-sm border border-ai-line bg-ai-soft text-ai">
          <Icon className="size-4" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1 basis-56">
          <h3 className="flex flex-wrap items-center gap-2 text-sm font-medium text-fg">
            {t(chrome.titleKey)}
            {isDefault ? <Badge>{t('providers.defaultProvider')}</Badge> : null}
          </h3>
          <p className="text-sm text-pretty text-fg-secondary">{t(chrome.bodyKey)}</p>
          {kind === 'claude-local' ? (
            <p className="text-xs text-fg-muted" data-testid="provider-claude-local-note">
              {t('providers.subscriptionNote')}
            </p>
          ) : null}
        </div>
        <StatusIndicator
          variant="pill"
          tone={info.tone}
          label={t(info.labelKey)}
          data-testid={`provider-${kind}-status`}
        />
      </div>

      <div
        id={stateId}
        className={cx('flex flex-col gap-1.5 text-sm', BODY)}
        data-testid={`provider-${kind}-state`}
      >
        <p className="text-pretty text-fg-body">{t(info.bodyKey)}</p>
        {status.rateLimit !== null && status.rateLimit.status !== 'allowed' ? (
          <p className="text-fg-secondary" data-testid={`provider-${kind}-rate-limit`}>
            {[
              `${t('providers.rateLimit')}: ${t(rateLimitKey[status.rateLimit.status])}`,
              status.rateLimit.type,
              status.rateLimit.resetsAt === null
                ? null
                : t('providers.rateLimitResets', {
                    time: formatDateTime(status.rateLimit.resetsAt),
                  }),
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        ) : null}
        {actionKey ? (
          <p
            className="text-pretty text-fg-body"
            data-testid={`provider-${kind}-action`}
            data-remedy={status.remedy}
          >
            <span className="font-medium text-fg">{t('providers.nextStep')}: </span>
            {t(actionKey)}
          </p>
        ) : null}
        {commandKey ? (
          <div className="flex flex-col gap-1">
            <span className="text-xs text-fg-muted">{t('providers.commandHint')}</span>
            <code
              className="self-start rounded-sm border border-line bg-sunken px-2 py-1 font-mono text-xs break-all text-fg select-all"
              data-testid={`provider-${kind}-command`}
            >
              {t(commandKey)}
            </code>
            <span className="text-xs text-fg-muted">{t('providers.commandNote')}</span>
          </div>
        ) : null}
        {status.detail ? (
          <DetailText
            label={t('providers.detail')}
            text={status.detail}
            testId={`provider-${kind}-detail`}
          />
        ) : null}
      </div>

      <div className={cx('flex flex-wrap items-center gap-2', BODY)}>
        <Button
          size="sm"
          loading={checking}
          disabled={busy}
          icon={<RefreshCw className="size-3.5" aria-hidden="true" />}
          onClick={() => void recheck()}
          data-testid={`provider-${kind}-check`}
        >
          {t('providers.recheck')}
        </Button>
        <Button
          ref={testRef}
          size="sm"
          loading={testing}
          disabled={busy || confirmingTest || !testable}
          aria-expanded={confirmingTest}
          aria-describedby={testable ? undefined : stateId}
          icon={<PlugZap className="size-3.5" aria-hidden="true" />}
          onClick={() => setConfirmingTest(true)}
          data-testid={`provider-${kind}-test`}
        >
          {t('providers.test')}
        </Button>
        {testable ? null : (
          <span className="text-xs text-fg-muted">{t('providers.testUnavailable')}</span>
        )}
        {testing ? (
          <span role="status" className="text-xs text-fg-secondary">
            {t('providers.testRunning')}
          </span>
        ) : null}
      </div>

      {/* What a check or a trial answered; nothing is drawn (no gap either) while there is none. */}
      <div className={cx('flex flex-col gap-4 empty:hidden', BODY)}>
        {confirmingTest ? (
          <InlineConfirm
            title={t('providers.testConfirmTitle')}
            body={
              kind === 'anthropic-api'
                ? t('providers.testConfirmApi')
                : t('providers.testConfirmSubscription')
            }
            confirmLabel={t('providers.testConfirm')}
            onConfirm={() => void runTest()}
            onCancel={() => {
              setConfirmingTest(false);
              restoreFocus(testRef);
            }}
            testId={`provider-${kind}-test-confirm`}
          />
        ) : null}
        {checkError !== null ? (
          <ErrorState compact title={t('providers.recheckError')} detail={checkError} />
        ) : null}
        {testError !== null ? (
          <ErrorState compact title={t('providers.testError')} detail={testError} />
        ) : null}
        {testResult ? <TestOutcome kind={kind} result={testResult} /> : null}
      </div>

      <div className={cx('overflow-hidden rounded-sm border border-line-subtle', BODY)}>
        <ProviderFacts status={status} />
      </div>
      <div className={BODY}>
        <ProviderModels status={status} />
      </div>
      {kind === 'anthropic-api' ? (
        <div className={BODY}>
          <CredentialForm status={status} apply={apply} />
        </div>
      ) : null}
    </li>
  );
}

function ProviderList({ data, apply }: { data: ProvidersResponse; apply: Apply }) {
  const known = providerOrder.flatMap((kind) => {
    const status = data.providers.find((entry) => entry.kind === kind);
    return status ? [status] : [];
  });
  if (known.length === 0)
    return <p className="px-4 py-3.5 text-sm text-fg-muted">{t('providers.missing')}</p>;
  return (
    <ul>
      {known.map((status) => (
        <ProviderCard
          key={status.kind}
          status={status}
          isDefault={status.kind === data.defaultKind}
          apply={apply}
        />
      ))}
    </ul>
  );
}

/** Model providers, read from `GET /api/providers`. Nothing is shown that the server did not report. */
export function ProvidersPanel() {
  const { online, query, apply } = useProviders();
  return (
    <Panel flush title={t('connections.providersTitle')} data-testid="providers-panel">
      <p className="border-b border-line-subtle px-4 py-3 text-sm text-pretty text-fg-muted">
        {t('connections.providersBody')}
      </p>
      {query.data ? (
        <ProviderList data={query.data} apply={apply} />
      ) : query.isError ? (
        <div className="p-4">
          <ErrorState
            compact
            title={t('providers.loadError')}
            detail={describeError(query.error)}
            actions={
              <Button size="sm" onClick={() => void query.refetch()} data-testid="providers-retry">
                {t('common.retry')}
              </Button>
            }
          />
        </div>
      ) : !online ? (
        <p className="px-4 py-3.5 text-sm text-fg-muted" data-testid="providers-offline">
          {t('providers.offline')}
        </p>
      ) : (
        <div className="flex flex-col gap-3 p-4" aria-busy="true" data-testid="providers-loading">
          <span className="sr-only">{t('common.loading')}</span>
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-3 w-72" />
          <Skeleton className="h-3 w-64" />
        </div>
      )}
    </Panel>
  );
}

function ConnectionsPageContent() {
  return (
    <PageFrame title={t('connections.title')} description={t('connections.body')}>
      <PageSections label={t('connections.sections')}>
        <ServerPanel />
        <ProvidersPanel />
        <JiraPanel />
        <BitrisePanel />
        <SlackPanel />
        <DesignPanel provider="figma" />
        <DesignPanel provider="zeplin" />
        <McpPanel />
      </PageSections>
    </PageFrame>
  );
}

export default function ConnectionsPage() {
  // K-429: every write here is an administrator's; a Test mühendisi who opens the address by
  // hand is told so (the page is not in their navigation).
  const mayWriteShared = useMayWriteShared();
  if (!mayWriteShared) return <AdminOnlyPage title={t('connections.title')} />;
  return (
    <ServerFactsProvider>
      <ConnectionsPageContent />
    </ServerFactsProvider>
  );
}
