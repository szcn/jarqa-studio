import type { JiraConnection } from '@studio/contracts';
import { Plus } from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { jiraApi } from '../../api/jira';
import { applyJiraConnection, useJiraConnections } from '../../api/jiraQueries';
import { Badge, Button, ErrorState, Input, Panel, Select, Skeleton } from '../../ds';
import { t } from '../../i18n';
import { isOnline } from '../machine';
import { useConnection } from '../monitor';
import { JiraConnectionItem } from './JiraConnectionItem';
import {
  credentialKind,
  isAtlassianSiteUrl,
  isPlausibleEmail,
  isPlausibleJiraToken,
  isPlausibleSiteUrl,
  JIRA_CREDENTIAL_KINDS,
  jiraFailureText,
  jiraStateInfo,
  type JiraCredentialKind,
  type JiraCredentialKindId,
  type JiraFailureText,
} from './model';
import {
  FailureNote,
  Notice,
  restoreFocus,
  SecretField,
  useSecretFilled,
  type SecretFieldHandle,
} from './parts';

type Problems = { baseUrl?: string; label?: string; email?: string; token?: string };

/**
 * A new connection. The credential kind is a choice (`JIRA_CREDENTIAL_KINDS`); the fields are
 * the same for every kind. The token goes from the input straight into the body of
 * `POST /api/jira/connections` and nowhere else (`SecretField`).
 */
function AddForm({
  testMode,
  onDone,
  onCancel,
}: {
  testMode: boolean;
  onDone(connection: JiraConnection): void;
  onCancel(): void;
}) {
  const titleId = useId();
  const kindLabelId = useId();
  const secret = useRef<SecretFieldHandle>(null);
  const [filled, setFilled] = useSecretFilled();
  const [kindId, setKindId] = useState<JiraCredentialKindId>(JIRA_CREDENTIAL_KINDS[0].id);
  const [baseUrl, setBaseUrl] = useState('');
  const [label, setLabel] = useState('');
  const [email, setEmail] = useState('');
  const [problems, setProblems] = useState<Problems>({});
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<JiraFailureText | null>(null);
  const kind: JiraCredentialKind = credentialKind(kindId);
  const form = useRef<HTMLFormElement>(null);
  // B71-11: a refused submit takes focus to the first field it marked, once it is marked.
  const [refusals, setRefusals] = useState(0);
  useEffect(() => {
    if (refusals === 0) return;
    form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [refusals]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setFailure(null);
    const site = baseUrl.trim();
    const accountLabel = label.trim();
    const mail = email.trim();
    const found: Problems = {};
    if (!isPlausibleSiteUrl(site)) found.baseUrl = t('jira.connection.add.baseUrlInvalid');
    else if (kind.atlassianSiteOnly && !isAtlassianSiteUrl(site, testMode))
      found.baseUrl = t('jira.connection.add.baseUrlNotAtlassian');
    if (accountLabel === '') found.label = t('jira.connection.add.labelRequired');
    if (kind.email && !isPlausibleEmail(mail)) found.email = t('jira.connection.add.emailInvalid');
    if (Object.keys(found).length > 0) {
      // The token stays in its field: nothing was sent, the other fields are fixed first.
      setProblems(found);
      setRefusals((count) => count + 1);
      return;
    }
    // From here on the token is out of the page; it lives in this call only.
    const token = secret.current?.take() ?? '';
    if (!isPlausibleJiraToken(token)) {
      setProblems({ token: t('jira.connection.add.tokenInvalid') });
      setRefusals((count) => count + 1);
      return;
    }
    setProblems({});
    setBusy(true);
    try {
      onDone(
        await jiraApi.connections.create({
          baseUrl: site,
          deployment: kind.deployment,
          authMethod: kind.authMethod,
          accountLabel,
          ...(kind.email ? { email: mail } : {}),
          token,
        }),
      );
    } catch (cause) {
      setFailure(jiraFailureText(cause, token));
    } finally {
      setBusy(false);
    }
  }

  const clear = (field: keyof Problems) =>
    setProblems((current) =>
      current[field] === undefined ? current : { ...current, [field]: undefined },
    );

  return (
    <form
      ref={form}
      // K-467: at the cards' left edge (past their icon column), so the form and the list read as one.
      className="flex flex-col gap-3 border-b border-line-subtle bg-sunken px-4 py-4 @2xl:pl-16"
      aria-labelledby={titleId}
      onSubmit={(event) => void submit(event)}
      autoComplete="off"
      noValidate
      data-testid="jira-add-form"
    >
      <h3 id={titleId} className="text-sm font-medium text-fg">
        {t('jira.connection.add.title')}
      </h3>
      <div className="flex flex-col gap-1.5">
        <span id={kindLabelId} className="text-xs font-medium text-fg-secondary">
          {t('jira.connection.add.kind')}
        </span>
        <Select
          value={kindId}
          onValueChange={(next) => {
            setKindId(next);
            setProblems({});
          }}
          options={JIRA_CREDENTIAL_KINDS.map((option) => ({
            value: option.id,
            label: t(option.labelKey),
          }))}
          aria-labelledby={kindLabelId}
          disabled={busy}
          className="w-full max-w-md"
          data-testid="jira-add-kind"
        />
        {kind.helpKey ? (
          <p
            className="max-w-prose text-xs text-pretty text-fg-secondary"
            data-testid="jira-add-help"
          >
            {t(kind.helpKey)}
          </p>
        ) : null}
      </div>
      <div className="grid grid-cols-1 gap-3 @2xl:grid-cols-2">
        <Input
          type="url"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          label={t('jira.connection.add.baseUrl')}
          hint={t(
            testMode
              ? 'jira.connection.add.baseUrlHintTest'
              : kind.atlassianSiteOnly
                ? 'jira.connection.add.baseUrlHintScoped'
                : 'jira.connection.add.baseUrlHint',
          )}
          error={problems.baseUrl}
          value={baseUrl}
          maxLength={300}
          disabled={busy}
          onChange={(event) => {
            setBaseUrl(event.target.value);
            clear('baseUrl');
          }}
          data-testid="jira-add-url"
        />
        <Input
          autoComplete="off"
          label={t('jira.connection.add.label')}
          hint={t('jira.connection.add.labelHint')}
          error={problems.label}
          value={label}
          maxLength={80}
          disabled={busy}
          onChange={(event) => {
            setLabel(event.target.value);
            clear('label');
          }}
          data-testid="jira-add-label"
        />
        {kind.email ? (
          <Input
            type="email"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            label={t('jira.connection.add.email')}
            hint={t('jira.connection.add.emailHint')}
            error={problems.email}
            value={email}
            maxLength={254}
            disabled={busy}
            onChange={(event) => {
              setEmail(event.target.value);
              clear('email');
            }}
            data-testid="jira-add-email"
          />
        ) : null}
        <SecretField
          handle={secret}
          label={t(kind.tokenLabelKey)}
          hint={t('jira.connection.add.tokenHint')}
          error={problems.token}
          disabled={busy}
          onFilledChange={(next) => {
            setFilled(next);
            if (next) clear('token');
          }}
          testId="jira-add-token"
        />
      </div>
      <div className="flex items-center gap-2">
        <Button
          type="submit"
          variant="primary"
          loading={busy}
          disabled={!filled || busy}
          data-testid="jira-add-submit"
        >
          {t('jira.connection.add.submit')}
        </Button>
        <Button disabled={busy} onClick={onCancel} data-testid="jira-add-cancel">
          {t('common.cancel')}
        </Button>
      </div>
      {failure ? (
        <FailureNote
          title={t('jira.connection.add.error')}
          failure={failure}
          testId="jira-add-error"
        />
      ) : null}
    </form>
  );
}

/**
 * The Jira card of the Connections page: the connections the server knows, each with its last
 * checked state, and the form to add one. Nothing is shown that the server did not report.
 */
export function JiraPanel() {
  const online = useConnection(isOnline);
  const query = useJiraConnections();
  const [adding, setAdding] = useState(false);
  // `about`: the check the text reports. Once that connection is checked again (or is gone),
  // the sentence would describe an old state, so it is no longer shown.
  const [said, setNotice] = useState<{
    text: string;
    about: { id: string; checkedAt: string | null } | null;
  } | null>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const data = query.data;
  const canAdd = data !== undefined && data.secureStoreAvailable;
  const notice =
    said === null
      ? null
      : said.about === null ||
          data?.items.find((item) => item.id === said.about?.id)?.status.checkedAt ===
            said.about.checkedAt
        ? said.text
        : null;

  return (
    <Panel
      flush
      title={t('jira.connection.title')}
      data-testid="jira-panel"
      actions={
        <div className="flex items-center gap-2">
          {data?.testMode ? (
            <span className="flex" data-testid="jira-test-mode">
              <Badge tone="warning">{t('jira.connection.testMode')}</Badge>
            </span>
          ) : null}
          <Button
            ref={addRef}
            size="sm"
            disabled={!canAdd || adding}
            aria-expanded={adding}
            icon={<Plus className="size-3.5" aria-hidden="true" />}
            onClick={() => {
              setNotice(null);
              setAdding(true);
            }}
            data-testid="jira-add-open"
          >
            {t('jira.connection.add.open')}
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-2 border-b border-line-subtle px-4 py-3">
        <p className="text-sm text-pretty text-fg-muted">{t('jira.connection.body')}</p>
        {data?.testMode ? (
          <p className="text-sm text-pretty text-fg-secondary" data-testid="jira-test-mode-body">
            {t('jira.connection.testModeBody')}
          </p>
        ) : null}
      </div>

      {data !== undefined && !data.secureStoreAvailable ? (
        <div
          role="alert"
          className="border-b border-line-subtle bg-warning-soft px-4 py-3"
          data-testid="jira-no-store"
        >
          <h3 className="text-sm font-medium text-fg">{t('jira.connection.noStoreTitle')}</h3>
          <p className="mt-0.5 text-sm text-pretty text-fg-body">
            {t('jira.connection.noStoreBody')}
          </p>
        </div>
      ) : null}

      {adding && data !== undefined ? (
        <AddForm
          testMode={data.testMode}
          onCancel={() => {
            setAdding(false);
            restoreFocus(addRef);
          }}
          onDone={(connection) => {
            applyJiraConnection(connection);
            setAdding(false);
            setNotice({
              text: t('jira.connection.add.added', {
                state: t(jiraStateInfo[connection.status.state].labelKey),
              }),
              about: { id: connection.id, checkedAt: connection.status.checkedAt },
            });
            restoreFocus(addRef);
          }}
        />
      ) : null}

      {notice !== null ? (
        <div
          ref={noticeRef}
          tabIndex={-1}
          className="border-b border-line-subtle px-4 py-2.5"
          data-testid="jira-notice-region"
        >
          <Notice text={notice} testId="jira-notice" />
        </div>
      ) : null}

      {data !== undefined ? (
        data.items.length === 0 ? (
          <p className="px-4 py-3.5 text-sm text-fg-muted" data-testid="jira-empty">
            {t('jira.connection.empty')}
          </p>
        ) : (
          <ul aria-label={t('jira.connection.listLabel')} data-testid="jira-connections">
            {data.items.map((connection) => (
              <JiraConnectionItem
                key={connection.id}
                connection={connection}
                secureStoreAvailable={data.secureStoreAvailable}
                onRemoved={(removed) => {
                  setNotice({
                    text: t('jira.connection.remove.removed', { label: removed.accountLabel }),
                    about: null,
                  });
                  // #149: the removed card took the focused button with it. The focus goes to
                  // "Bağlantı ekle", or to the sentence that says what happened, never to body.
                  setTimeout(() => {
                    const add = addRef.current;
                    if (add !== null && !add.disabled) add.focus();
                    else noticeRef.current?.focus();
                  }, 0);
                }}
              />
            ))}
          </ul>
        )
      ) : query.isError ? (
        <div className="p-4" data-testid="jira-load-error">
          <ErrorState
            compact
            title={t('jira.connection.loadError')}
            description={jiraFailureText(query.error).summary}
            detail={jiraFailureText(query.error).detail}
            actions={
              <Button size="sm" onClick={() => void query.refetch()} data-testid="jira-retry">
                {t('common.retry')}
              </Button>
            }
          />
        </div>
      ) : !online ? (
        <p className="px-4 py-3.5 text-sm text-fg-muted" data-testid="jira-offline">
          {t('jira.connection.offline')}
        </p>
      ) : (
        <div className="flex flex-col gap-3 p-4" aria-busy="true" data-testid="jira-loading">
          <span className="sr-only">{t('common.loading')}</span>
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-3 w-72" />
        </div>
      )}
    </Panel>
  );
}
