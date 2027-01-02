import {
  APP_ACQUIRE_TEXT,
  type AppBuildAccessCode,
  type AppBuildAccessResponse,
  type AppBuildsOverview,
} from '@studio/contracts';
import { KeyRound, PlugZap, Smartphone, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import { appBuildsApi } from '../../api/appBuilds';
import { applyTokenStatus, refreshAppBuilds, useAppBuilds } from '../../api/appBuildsQueries';
import { readFailureText } from '../../api/readFailure';
import { SetupNote } from '../../deploy/SetupNote';
import { Badge, Button, ErrorState, Panel, Skeleton, StatusIndicator } from '../../ds';
import { t } from '../../i18n';
import { cx } from '../../lib/cx';
import { formatDateTime } from '../../lib/format';
import {
  cardBlocks,
  cardHead,
  cardHeadRow,
  cardIcon,
  cardState,
  cardStatePill,
  cardStateText,
  fact,
  factLabel,
  facts,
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
import { ACCESS_TONE, accessText, bitriseFailure, parseToken, type BitriseFailure } from './model';

/** The request the panel is waiting for. There is one for all three, so no two ever overlap. */
type Busy = 'save' | 'test' | 'remove' | null;

/**
 * Enters or replaces the token. The value goes from the input straight into the body of
 * `PUT /api/app-builds/token` and nowhere else (`SecretField`); the field is empty from the
 * moment it is sent, whatever the answer.
 */
function TokenForm({
  field,
  busy,
  onSave,
  onCancel,
}: {
  /** The panel's own: it moves the focus here when the form appears. */
  field: RefObject<SecretFieldHandle | null>;
  /** The panel's one running request: nothing is sent beside it. */
  busy: Busy;
  /** Sends the token; answers what went wrong, or null. */
  onSave(token: string): Promise<BitriseFailure | null>;
  /** Absent while there is no token: then the form is all there is to do. */
  onCancel?: () => void;
}) {
  const [filled, setFilled] = useSecretFilled();
  const [invalid, setInvalid] = useState(false);
  const [failure, setFailure] = useState<BitriseFailure | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    // Before the field is emptied: what was typed stays for when the other request is done.
    if (busy !== null) return;
    setFailure(null);
    const token = parseToken(field.current?.take() ?? '');
    setInvalid(token === null);
    if (token !== null) setFailure(await onSave(token));
  }

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => void submit(event)}
      autoComplete="off"
      noValidate
      data-testid="bitrise-token-form"
    >
      <SecretField
        handle={field}
        label={t('appBuilds.connection.token.label')}
        hint={t('appBuilds.connection.token.hint')}
        error={invalid ? t('appBuilds.connection.token.invalid') : undefined}
        disabled={busy === 'save'}
        onFilledChange={setFilled}
        testId="bitrise-token"
      />
      <div className="flex items-center gap-2">
        <Button
          type="submit"
          variant="primary"
          loading={busy === 'save'}
          disabled={!filled || busy !== null}
          data-testid="bitrise-save"
        >
          {t('appBuilds.connection.token.save')}
        </Button>
        {onCancel ? (
          <Button disabled={busy === 'save'} onClick={onCancel} data-testid="bitrise-cancel">
            {t('common.cancel')}
          </Button>
        ) : null}
      </div>
      {failure ? (
        <FailureNote title={failure.title} failure={failure.text} testId="bitrise-token-error" />
      ) : null}
    </form>
  );
}

/** One application of the server's definition file, and its answer to the last access test. */
function AppRow({
  app,
  access,
}: {
  app: AppBuildsOverview['apps'][number];
  access: AppBuildAccessCode | null;
}) {
  return (
    <li
      className="flex flex-col gap-3 border-t border-line-subtle px-4 py-4 @2xl:pl-16"
      data-testid={`bitrise-app-${app.slug}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="min-w-0 text-sm font-medium break-words text-fg">{app.title}</span>
          {/* A product name: Turkish upper-casing would write "ANDROİD" (#436). */}
          <Badge>
            <span lang="en">{t(`appBuilds.platform.${app.platform}`)}</span>
          </Badge>
        </span>
      </div>
      <dl className={facts}>
        <div className={fact}>
          <dt className={factLabel}>{t('appBuilds.connection.apps.packages')}</dt>
          {app.packages.map((name) => (
            <dd key={name} className="font-mono text-xs leading-5 break-all text-fg">
              {name}
            </dd>
          ))}
        </div>
        <div className={fact}>
          <dt className={factLabel}>{t('appBuilds.connection.apps.slug')}</dt>
          <dd className="font-mono text-xs leading-5 break-all text-fg">{app.slug}</dd>
        </div>
      </dl>
      {app.platform === 'ios' ? (
        <p className="text-xs text-pretty text-fg-secondary">
          {APP_ACQUIRE_TEXT.platform_desteklenmiyor}
        </p>
      ) : null}
      {access !== null ? (
        <div
          className="flex flex-wrap items-center gap-x-3 gap-y-1"
          data-testid={`bitrise-access-${app.slug}`}
          data-code={access}
        >
          <StatusIndicator
            variant="pill"
            tone={ACCESS_TONE[access]}
            label={t(`appBuilds.connection.test.code.${access}`)}
            data-testid="bitrise-access-label"
          />
          <span
            className="min-w-0 text-sm text-pretty text-fg-body"
            data-testid="bitrise-access-body"
          >
            {accessText(access)}
          </span>
        </div>
      ) : null}
    </li>
  );
}

type Access = { items: AppBuildAccessResponse['items']; at: number };

/** The token and the applications, as `GET /api/app-builds` told them. */
function Overview({ data }: { data: AppBuildsOverview }) {
  const { enabled, tokenStored, secureStoreAvailable, apps } = data;
  const [open, setOpen] = useState<'replace' | 'remove' | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [failure, setFailure] = useState<BitriseFailure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [tested, setTested] = useState<Access | null>(null);
  /** Counts the tokens: a test that comes back to another number asked with an older one. */
  const tokenRound = useRef(0);
  const fieldRef = useRef<SecretFieldHandle>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const testRef = useRef<HTMLButtonElement>(null);
  const replaceRef = useRef<HTMLButtonElement>(null);
  const removeRef = useRef<HTMLButtonElement>(null);
  /** The button that gets the focus when the request is over: until then it is disabled. */
  const focusNext = useRef<RefObject<HTMLButtonElement | null> | null>(null);
  useEffect(() => {
    const button = busy === null ? focusNext.current?.current : null;
    if (!button || button.disabled) return;
    focusNext.current = null;
    // Not if the user has moved on meanwhile.
    if (document.activeElement === document.body) button.focus();
  });

  const canWrite = enabled && secureStoreAvailable;
  const form = canWrite && (!tokenStored || open === 'replace');

  // A result belongs to the token it was asked with. When the server says there is none (removed
  // in another tab), the result is dropped, not hidden: the next token must not inherit it.
  if (!tokenStored && tested !== null) setTested(null);
  useEffect(() => {
    if (!tokenStored) tokenRound.current += 1;
  }, [tokenStored]);

  const clearMessages = () => {
    setFailure(null);
    setNotice(null);
  };
  const begin = (request: Exclude<Busy, null>) => {
    clearMessages();
    setTested(null);
    focusNext.current = null;
    setBusy(request);
    // From the moment a write is sent: its answer can be lost and the write still be done.
    if (request !== 'test') tokenRound.current += 1;
  };

  async function save(token: string): Promise<BitriseFailure | null> {
    begin('save');
    try {
      applyTokenStatus(await appBuildsApi.saveToken(token));
      setOpen(null);
      setNotice(t('appBuilds.connection.token.saved'));
      focusNext.current = testRef;
      return null;
    } catch (cause) {
      // The answer may be what was lost, not the write: read what is stored now.
      refreshAppBuilds();
      return bitriseFailure(t('appBuilds.connection.token.saveError'), cause, token);
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    begin('remove');
    setOpen(null);
    try {
      applyTokenStatus(await appBuildsApi.removeToken());
      setNotice(t('appBuilds.connection.token.removed'));
      // The focused button went with the token: on to the field, or to what happened.
      setTimeout(() => (fieldRef.current ?? noticeRef.current)?.focus(), 0);
    } catch (cause) {
      setFailure(bitriseFailure(t('appBuilds.connection.token.removeError'), cause));
      refreshAppBuilds();
      focusNext.current = removeRef;
    } finally {
      setBusy(null);
    }
  }

  async function test() {
    begin('test');
    // An open removal question would still be answerable beside the test.
    setOpen((current) => (current === 'remove' ? null : current));
    const round = tokenRound.current;
    try {
      const { items } = await appBuildsApi.test();
      if (round === tokenRound.current) setTested({ items, at: Date.now() });
    } catch (cause) {
      if (round === tokenRound.current)
        setFailure(bitriseFailure(t('appBuilds.connection.test.error'), cause));
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      {!enabled ? (
        <div
          role="note"
          className="border-b border-line-subtle px-4 py-3 last:border-b-0"
          data-testid="bitrise-disabled"
        >
          <h3 className="text-sm font-medium text-fg">{t('appBuilds.connection.disabledTitle')}</h3>
          <p className="mt-0.5 text-sm text-pretty break-words text-fg-muted">
            {t('appBuilds.connection.disabledBody')}
          </p>
        </div>
      ) : !secureStoreAvailable ? (
        <div
          role="alert"
          className="border-b border-line-subtle bg-warning-soft px-4 py-3"
          data-testid="bitrise-no-store"
        >
          <h3 className="text-sm font-medium text-fg">{t('appBuilds.connection.noStoreTitle')}</h3>
          <p className="mt-0.5 text-sm text-pretty text-fg-body">
            {t('appBuilds.connection.noStoreBody')}
          </p>
        </div>
      ) : null}

      {enabled || tokenStored ? (
        <div className={cx('flex flex-col gap-4 px-4 py-5', cardBlocks)}>
          <div className={cardHead}>
            <div className={cardIcon}>
              <Smartphone aria-hidden="true" />
            </div>
            <div className={cardState}>
              <StatusIndicator
                variant="pill"
                tone={tokenStored ? 'neutral' : 'warning'}
                label={t(`appBuilds.connection.token.${tokenStored ? 'stored' : 'missing'}`)}
                className={cardStatePill}
                data-testid="bitrise-token-status"
              />
              <p className={cardStateText} data-testid="bitrise-token-body">
                {t(
                  !tokenStored
                    ? 'appBuilds.connection.token.missingBody'
                    : enabled
                      ? 'appBuilds.connection.token.storedBody'
                      : 'appBuilds.connection.token.storedDisabledBody',
                )}
              </p>
            </div>
            <div className={cardHeadRow}>
              {enabled ? (
                <Button
                  ref={testRef}
                  size="sm"
                  icon={<PlugZap className="size-3.5" aria-hidden="true" />}
                  loading={busy === 'test'}
                  disabled={!tokenStored || busy !== null}
                  onClick={() => void test()}
                  data-testid="bitrise-test"
                >
                  {t('appBuilds.connection.test.button')}
                </Button>
              ) : null}
              {tokenStored && canWrite ? (
                <Button
                  ref={replaceRef}
                  size="sm"
                  icon={<KeyRound className="size-3.5" aria-hidden="true" />}
                  aria-expanded={open === 'replace'}
                  disabled={busy !== null || open === 'replace'}
                  onClick={() => {
                    clearMessages();
                    setOpen('replace');
                    setTimeout(() => fieldRef.current?.focus(), 0);
                  }}
                  data-testid="bitrise-replace"
                >
                  {t('appBuilds.connection.token.replace')}
                </Button>
              ) : null}
              {tokenStored && secureStoreAvailable ? (
                <Button
                  ref={removeRef}
                  size="sm"
                  icon={<Trash2 className="size-3.5" aria-hidden="true" />}
                  loading={busy === 'remove'}
                  disabled={busy !== null || open === 'remove'}
                  onClick={() => {
                    clearMessages();
                    setOpen('remove');
                  }}
                  data-testid="bitrise-remove"
                >
                  {t('appBuilds.connection.token.remove')}
                </Button>
              ) : null}
            </div>
          </div>

          {open === 'remove' ? (
            <InlineConfirm
              title={t('appBuilds.connection.token.removeTitle')}
              body={t('appBuilds.connection.token.removeBody')}
              confirmLabel={t('appBuilds.connection.token.removeConfirm')}
              danger
              onConfirm={() => void remove()}
              onCancel={() => {
                setOpen(null);
                restoreFocus(removeRef);
              }}
              testId="bitrise-remove-confirm"
            />
          ) : null}
          {form ? (
            <TokenForm
              field={fieldRef}
              busy={busy}
              onSave={save}
              onCancel={
                tokenStored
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
              <Notice text={notice} testId="bitrise-notice" />
            </div>
          ) : null}
          {failure ? (
            <FailureNote title={failure.title} failure={failure.text} testId="bitrise-error" />
          ) : null}
        </div>
      ) : notice !== null ? (
        <div ref={noticeRef} tabIndex={-1} className="px-4 py-3">
          <Notice text={notice} testId="bitrise-notice" />
        </div>
      ) : null}

      {enabled ? (
        <section className="border-t border-line-subtle" data-testid="bitrise-apps">
          <div className="flex flex-col gap-0.5 px-4 py-3 @2xl:pl-16">
            <h3 className="text-sm font-medium text-fg">{t('appBuilds.connection.apps.title')}</h3>
            <p className="text-sm text-pretty text-fg-muted">
              {t('appBuilds.connection.apps.body')}
            </p>
            {tested !== null ? (
              <p
                role="status"
                className="text-xs text-fg-secondary"
                data-testid="bitrise-tested-at"
              >
                {t('appBuilds.connection.test.done', { time: formatDateTime(tested.at) })}
              </p>
            ) : null}
          </div>
          <ul aria-label={t('appBuilds.connection.apps.title')}>
            {apps.map((app) => (
              <AppRow
                key={app.slug}
                app={app}
                access={tested?.items.find((item) => item.slug === app.slug)?.code ?? null}
              />
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

/**
 * The Bitrise card of the Connections page: the one token Studio reads mobile test builds with,
 * and the applications of the server's definition file (`STUDIO_MOBILE_BUILDS_FILE`; without it
 * the feature is off). The token is only ever written; "kayıtlı" is all the server tells of it.
 */
export function BitrisePanel() {
  const online = useConnection(isOnline);
  const query = useAppBuilds();

  return (
    <Panel flush title={t('appBuilds.connection.title')} data-testid="bitrise-panel">
      <div className="flex flex-col gap-2 border-b border-line-subtle px-4 py-3">
        <p className="text-sm text-pretty text-fg-muted">{t('appBuilds.connection.body')}</p>
        <SetupNote capability="localMobile" messageKey="appBuilds.connection.podNote" />
      </div>
      {query.data ? (
        <Overview data={query.data} />
      ) : query.isError ? (
        <div className="p-4" data-testid="bitrise-load-error">
          <ErrorState
            compact
            title={t('appBuilds.connection.loadError')}
            description={readFailureText(query.error).summary}
            detail={readFailureText(query.error).detail ?? undefined}
            actions={
              <Button size="sm" onClick={() => void query.refetch()} data-testid="bitrise-retry">
                {t('common.retry')}
              </Button>
            }
          />
        </div>
      ) : !online ? (
        <p className="px-4 py-3.5 text-sm text-fg-muted" data-testid="bitrise-offline">
          {t('appBuilds.connection.offline')}
        </p>
      ) : (
        <div
          className="flex flex-col gap-3 p-4"
          role="status"
          aria-label={t('appBuilds.connection.loading')}
          data-testid="bitrise-loading"
        >
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-3 w-72" />
        </div>
      )}
    </Panel>
  );
}
