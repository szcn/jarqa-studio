import type {
  McpConnection,
  McpConnectionListResponse,
  McpConnectionTestResponse,
} from '@studio/contracts';
import { PlugZap, Pencil, Server, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ApiClientError } from '../../api/client';
import { mcpConnectionsApi } from '../../api/mcpConnections';
import { dropMcpConnection, mcpKeys, refreshMcpConnections } from '../../api/mcpQueries';
import { queryClient } from '../../api/queries';
import { readFailureText } from '../../api/readFailure';
import { Badge, Button, StatusIndicator, toast } from '../../ds';
import { t } from '../../i18n';
import { formatDateTime, formatNumber } from '../../lib/format';
import {
  FailureNote,
  InlineConfirm,
  Notice,
  restoreFocus,
  SecretField,
  useSecretFilled,
  type SecretFieldHandle,
} from '../jira/parts';
import { card, cardHead, cardHeadRow, cardIcon, fact, factLabel, facts, factValue } from '../card';
import { McpConnectionForm } from './McpConnectionForm';
import { missingSecrets, scopeText, targetText, toolsText } from './model';
import { brandCase } from '../../lib/brandCase';

type Failure = { title: string; summary: string; detail: string };

const failureOf = (title: string, cause: unknown, secret = ''): Failure => {
  const text = readFailureText(cause);
  const hide = (value: string) => (secret === '' ? value : value.split(secret).join('•••'));
  return { title, summary: hide(text.summary), detail: hide(text.detail ?? '') };
};

/** Marks a secret name as set (or not) in the cached list at once; the event re-reads it. */
function patchSecretsSet(id: string, name: string, set: boolean) {
  queryClient.setQueryData<McpConnectionListResponse>(mcpKeys.list, (current) =>
    current === undefined
      ? current
      : {
          ...current,
          items: current.items.map((item) =>
            item.id !== id
              ? item
              : {
                  ...item,
                  secretsSet: set
                    ? [...new Set([...item.secretsSet, name])]
                    : item.secretsSet.filter((entry) => entry !== name),
                },
          ),
        },
  );
  refreshMcpConnections();
}

function Fact({
  label,
  children,
  testId,
}: {
  label: string;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <div className={fact}>
      <dt className={factLabel}>{brandCase(label)}</dt>
      <dd className={factValue} data-testid={testId}>
        {children}
      </dd>
    </div>
  );
}

/**
 * One secret name of a connection: whether the keychain has its value, and the write-only field
 * that sets it. The value lives in the DOM node only while it is typed (`SecretField`); it is
 * taken out of the page before the request is sent and is never read back.
 */
function SecretRow({ connection, name }: { connection: McpConnection; name: string }) {
  const testId = `mcp-${connection.id}-secret-${name}`;
  const set = connection.secretsSet.includes(name);
  const secret = useRef<SecretFieldHandle>(null);
  const removeRef = useRef<HTMLButtonElement>(null);
  const [filled, setFilled] = useSecretFilled();
  const [busy, setBusy] = useState<'save' | 'remove' | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);

  async function save(event: FormEvent) {
    event.preventDefault();
    setNotice(null);
    setFailure(null);
    const value = secret.current?.take() ?? '';
    if (value === '') return;
    setBusy('save');
    try {
      await mcpConnectionsApi.setSecret(connection.id, name, value);
      patchSecretsSet(connection.id, name, true);
      setNotice(t('mcp.secret.saved', { name }));
    } catch (cause) {
      setFailure(failureOf(t('mcp.secret.saveError'), cause, value));
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    setConfirming(false);
    setNotice(null);
    setFailure(null);
    setBusy('remove');
    try {
      await mcpConnectionsApi.deleteSecret(connection.id, name);
      patchSecretsSet(connection.id, name, false);
      setNotice(t('mcp.secret.removed', { name }));
    } catch (cause) {
      if (cause instanceof ApiClientError && cause.status === 404) {
        patchSecretsSet(connection.id, name, false);
        setNotice(t('mcp.secret.alreadyGone', { name }));
      } else setFailure(failureOf(t('mcp.secret.removeError'), cause));
    } finally {
      setBusy(null);
    }
  }

  return (
    <li className="flex flex-col gap-2" data-testid={testId} data-set={set}>
      <form
        className="flex flex-wrap items-start gap-2"
        onSubmit={(event) => void save(event)}
        autoComplete="off"
        noValidate
      >
        <div className="min-w-0 flex-1 basis-64">
          <SecretField
            handle={secret}
            label={t(set ? 'mcp.secret.labelReplace' : 'mcp.secret.label', { name })}
            hint={t('mcp.secret.hint')}
            disabled={busy !== null}
            onFilledChange={setFilled}
            testId={`${testId}-input`}
          />
        </div>
        {/* The label is one text line (16px) plus a 6px gap above the field. */}
        <div className="flex flex-wrap items-center gap-2 sm:pt-5.5">
          <span className="flex" data-testid={`${testId}-state`}>
            <Badge tone={set ? 'success' : 'warning'}>
              {t(set ? 'mcp.secret.set' : 'mcp.secret.missing')}
            </Badge>
          </span>
          <Button
            type="submit"
            size="sm"
            variant="primary"
            loading={busy === 'save'}
            disabled={!filled || busy !== null}
            data-testid={`${testId}-save`}
          >
            {t('mcp.secret.save')}
          </Button>
          {set ? (
            <Button
              ref={removeRef}
              size="sm"
              variant="danger"
              loading={busy === 'remove'}
              disabled={busy !== null || confirming}
              aria-expanded={confirming}
              onClick={() => setConfirming(true)}
              data-testid={`${testId}-remove`}
            >
              {t('mcp.secret.remove')}
            </Button>
          ) : null}
        </div>
      </form>
      {confirming ? (
        <InlineConfirm
          danger
          title={t('mcp.secret.removeTitle', { name })}
          body={t('mcp.secret.removeBody')}
          confirmLabel={t('mcp.secret.remove')}
          onConfirm={() => void remove()}
          onCancel={() => {
            setConfirming(false);
            restoreFocus(removeRef);
          }}
          testId={`${testId}-remove-confirm`}
        />
      ) : null}
      <Notice text={notice} testId={`${testId}-notice`} />
      {failure ? (
        <FailureNote title={failure.title} failure={failure} testId={`${testId}-error`} />
      ) : null}
    </li>
  );
}

/** Seconds since `since`, counted while it is not null. */
function useSeconds(since: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (since === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [since]);
  return since === null ? 0 : Math.max(0, Math.floor((now - since) / 1000));
}

function TestOutcome({ id, result }: { id: string; result: McpConnectionTestResponse }) {
  const testId = `mcp-${id}-test-result`;
  const server = [result.serverName, result.serverVersion].filter(Boolean).join(' ');
  return (
    <div
      role="status"
      className="flex flex-col gap-2 rounded-sm border border-line-subtle p-3"
      data-testid={testId}
      data-ok={result.ok}
      data-tool-count={result.toolCount}
    >
      <StatusIndicator
        tone={result.ok ? 'success' : 'failure'}
        label={t(result.ok ? 'mcp.test.ok' : 'mcp.test.failed')}
        className="text-sm"
      />
      <p className="font-mono text-xs text-fg-secondary" data-testid={`${testId}-summary`}>
        {t('mcp.test.summary', {
          server: server === '' ? t('mcp.test.unknownServer') : server,
          count: result.toolCount,
          duration: t('providers.milliseconds', { n: formatNumber(result.durationMs) }),
        })}
      </p>
      {result.missingSecrets.length > 0 ? (
        <p className="text-sm text-pretty text-warning" data-testid={`${testId}-missing`}>
          {t('mcp.test.missing', { names: result.missingSecrets.join(', ') })}
        </p>
      ) : null}
      {result.errorCode !== null || result.error !== null ? (
        <div className="flex flex-col gap-1">
          {result.errorCode !== null ? (
            <span className="text-xs text-fg-secondary">
              {t('mcp.test.errorCode', { code: result.errorCode })}
            </span>
          ) : null}
          {result.error !== null ? (
            <pre
              className="max-h-48 overflow-auto rounded-sm border border-line bg-sunken px-2 py-1.5 font-mono text-xs whitespace-pre-wrap break-words text-fg-body"
              data-testid={`${testId}-error`}
            >
              {result.error}
            </pre>
          ) : null}
        </div>
      ) : null}
      {result.ok ? (
        <div className="flex flex-col gap-1">
          <h5 className="text-xs font-medium text-fg-secondary">{t('mcp.test.tools')}</h5>
          {result.tools.length === 0 ? (
            <p className="text-sm text-fg-muted">{t('mcp.test.noTools')}</p>
          ) : (
            <ul className="flex flex-col gap-1" data-testid={`${testId}-tools`}>
              {result.tools.map((tool) => (
                <li
                  key={tool.name}
                  className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm"
                  data-testid={`${testId}-tool`}
                  data-name={tool.name}
                  data-allowed={tool.allowed}
                >
                  <span className="font-mono text-xs text-fg">{tool.name}</span>
                  {tool.allowed ? null : <Badge>{t('mcp.test.filtered')}</Badge>}
                  {tool.description !== '' ? (
                    <span className="min-w-0 text-xs text-pretty text-fg-secondary">
                      {tool.description}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}

/**
 * One external MCP connection: what starts it, who gets it, which tools, which secrets are set,
 * and "Bağlantıyı dene". The test waits for the server's own answer (its deadline is 90 s; a
 * first `npx -y` start may take most of it); nothing here gives up before it.
 */
export function McpConnectionItem({ connection }: { connection: McpConnection }) {
  const { id } = connection;
  const testId = `mcp-${id}`;
  const [editing, setEditing] = useState(false);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [testStarted, setTestStarted] = useState<number | null>(null);
  const [result, setResult] = useState<McpConnectionTestResponse | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const removeRef = useRef<HTMLButtonElement>(null);
  const editRef = useRef<HTMLButtonElement>(null);
  const seconds = useSeconds(testStarted);
  const missing = missingSecrets(connection);
  const testing = testStarted !== null;

  async function runTest() {
    setTestStarted(Date.now());
    setResult(null);
    setFailure(null);
    try {
      setResult(await mcpConnectionsApi.test(id));
    } catch (cause) {
      setFailure(failureOf(t('mcp.test.requestError'), cause));
    } finally {
      setTestStarted(null);
    }
  }

  async function remove() {
    setConfirmingRemove(false);
    setRemoving(true);
    setFailure(null);
    try {
      await mcpConnectionsApi.remove(id);
    } catch (cause) {
      // Already gone is what was asked for.
      if (!(cause instanceof ApiClientError && cause.status === 404)) {
        setRemoving(false);
        setFailure(failureOf(t('mcp.removeError'), cause));
        restoreFocus(removeRef);
        return;
      }
    }
    dropMcpConnection(id);
    toast({ title: t('mcp.removed'), tone: 'success' });
  }

  if (editing)
    return (
      <li data-testid={testId} data-editing="true">
        <McpConnectionForm
          connection={connection}
          onDone={() => {
            setEditing(false);
            setResult(null);
            restoreFocus(editRef);
          }}
          onCancel={() => {
            setEditing(false);
            restoreFocus(editRef);
          }}
        />
      </li>
    );

  return (
    <li
      className={card}
      data-testid={testId}
      data-name={connection.name}
      data-transport={connection.transport}
      data-enabled={connection.enabled}
      data-origin={connection.origin}
    >
      <div className={cardHead}>
        <div className={cardIcon}>
          <Server aria-hidden="true" />
        </div>
        <div className="flex min-w-0 flex-1 basis-56 flex-col gap-1">
          <h3 className="flex flex-wrap items-center gap-2 text-sm font-medium text-fg">
            <span className="min-w-0 break-words">{connection.title}</span>
            <span className="font-mono text-xs font-normal text-fg-secondary">
              {connection.name}
            </span>
          </h3>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge>{t(`mcp.transport.${connection.transport}`)}</Badge>
            <span className="flex" data-testid={`${testId}-enabled`}>
              <Badge tone={connection.enabled ? 'success' : 'neutral'}>
                {t(connection.enabled ? 'mcp.enabled' : 'mcp.disabled')}
              </Badge>
            </span>
            <span className="flex" data-testid={`${testId}-origin`}>
              <Badge tone={connection.origin === 'file' ? 'warning' : 'neutral'}>
                {t(`mcp.origin.${connection.origin}`)}
              </Badge>
            </span>
            {missing.length > 0 ? (
              <span className="flex" data-testid={`${testId}-missing`}>
                <Badge tone="warning">
                  {t('mcp.secret.missingCount', { count: missing.length })}
                </Badge>
              </span>
            ) : null}
          </div>
          {connection.description !== '' ? (
            <p className="text-sm text-pretty text-fg-secondary">{connection.description}</p>
          ) : null}
          {connection.origin === 'file' ? (
            <p className="text-xs text-pretty text-warning" data-testid={`${testId}-file-note`}>
              {t('mcp.origin.fileNote')}
            </p>
          ) : null}
        </div>
        {/* On a line of their own under the name, where every card of the page has its buttons. */}
        <div className={cardHeadRow}>
          <Button
            size="sm"
            loading={testing}
            disabled={testing || removing}
            icon={<PlugZap className="size-3.5" aria-hidden="true" />}
            onClick={() => void runTest()}
            data-testid={`${testId}-test`}
          >
            {t('mcp.test.run')}
          </Button>
          <Button
            ref={editRef}
            size="sm"
            disabled={testing || removing}
            icon={<Pencil className="size-3.5" aria-hidden="true" />}
            aria-label={t('mcp.editNamed', { name: connection.title })}
            onClick={() => setEditing(true)}
            data-testid={`${testId}-edit`}
          >
            {t('mcp.edit')}
          </Button>
          <Button
            ref={removeRef}
            size="sm"
            variant="danger"
            loading={removing}
            disabled={testing || removing || confirmingRemove}
            aria-expanded={confirmingRemove}
            icon={<Trash2 className="size-3.5" aria-hidden="true" />}
            aria-label={t('mcp.removeNamed', { name: connection.title })}
            onClick={() => setConfirmingRemove(true)}
            data-testid={`${testId}-remove`}
          >
            {t('mcp.remove')}
          </Button>
        </div>
      </div>

      {confirmingRemove ? (
        <InlineConfirm
          danger
          title={t('mcp.removeTitle', { name: connection.title })}
          body={t(connection.origin === 'file' ? 'mcp.removeFileBody' : 'mcp.removeBody')}
          confirmLabel={t('mcp.remove')}
          onConfirm={() => void remove()}
          onCancel={() => {
            setConfirmingRemove(false);
            restoreFocus(removeRef);
          }}
          testId={`${testId}-remove-confirm`}
        />
      ) : null}

      <dl className={facts}>
        <Fact label={t('mcp.facts.target')} testId={`${testId}-target`}>
          <span className="font-mono text-xs break-all">{targetText(connection)}</span>
        </Fact>
        {connection.transport === 'stdio' ? (
          <>
            <Fact label={t('mcp.facts.cwd')}>
              {connection.cwd === null ? (
                <span className="text-fg-muted">{t('mcp.facts.cwdDefault')}</span>
              ) : (
                <span className="font-mono text-xs break-all">{connection.cwd}</span>
              )}
            </Fact>
            <Fact label={t('mcp.facts.env')} testId={`${testId}-env`}>
              {Object.keys(connection.env).length === 0 ? (
                <span className="text-fg-muted">{t('mcp.facts.none')}</span>
              ) : (
                <span className="font-mono text-xs break-all">
                  {Object.entries(connection.env)
                    .map(([key, value]) => `${key}=${value}`)
                    .join(' · ')}
                </span>
              )}
            </Fact>
          </>
        ) : (
          <Fact label={t('mcp.facts.headers')} testId={`${testId}-headers`}>
            {Object.keys(connection.headers).length === 0 ? (
              <span className="text-fg-muted">{t('mcp.facts.none')}</span>
            ) : (
              <span className="font-mono text-xs break-all">
                {Object.entries(connection.headers)
                  .map(([key, value]) => `${key}: ${value}`)
                  .join(' · ')}
              </span>
            )}
          </Fact>
        )}
        <Fact label={t('mcp.facts.scope')} testId={`${testId}-scope`}>
          {scopeText(connection)}
        </Fact>
        <Fact label={t('mcp.facts.tools')} testId={`${testId}-tools`}>
          {toolsText(connection)}
        </Fact>
      </dl>

      <div className="flex flex-col gap-2">
        <h4 className="text-xs font-medium text-fg-secondary">{t('mcp.facts.secrets')}</h4>
        {connection.secretEnv.length === 0 ? (
          <p className="text-sm text-fg-muted" data-testid={`${testId}-no-secrets`}>
            {t('mcp.secret.none')}
          </p>
        ) : (
          <ul className="flex flex-col gap-3">
            {connection.secretEnv.map((name) => (
              <SecretRow key={name} connection={connection} name={name} />
            ))}
          </ul>
        )}
      </div>

      {testing ? (
        <p role="status" className="text-sm text-fg-secondary" data-testid={`${testId}-testing`}>
          {t('mcp.test.running', { seconds })}
        </p>
      ) : null}
      {failure ? (
        <FailureNote title={failure.title} failure={failure} testId={`${testId}-error`} />
      ) : null}
      {result ? <TestOutcome id={id} result={result} /> : null}
      <p className="text-xs text-fg-muted">
        {t('mcp.facts.updatedAt', { time: formatDateTime(connection.updatedAt) })}
      </p>
    </li>
  );
}
