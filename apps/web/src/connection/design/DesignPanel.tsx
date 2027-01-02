import type { DesignAccessCode, DesignProvider, DesignTokenStatus } from '@studio/contracts';
import { KeyRound, PenTool, PlugZap, Ruler, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import { readFailureText } from '../../api/readFailure';
import { sourcesApi } from '../../api/sources';
import { applyDesignTokenStatus, refreshSources, useSources } from '../../api/sourcesQueries';
import { Button, ErrorState, Panel, Skeleton, StatusIndicator } from '../../ds';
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
import { DESIGN_ACCESS_TONE, designFailure, parseDesignToken, type DesignFailure } from './model';

/** The request the card is waiting for. There is one for all three, so no two ever overlap. */
type Busy = 'save' | 'test' | 'remove' | null;

/**
 * Enters or replaces the token. The value goes from the input straight into the body of
 * `PUT /api/sources/<provider>/token` and nowhere else (`SecretField`); the field is empty from
 * the moment it is sent, whatever the answer.
 */
function TokenForm({
  provider,
  name,
  field,
  busy,
  onSave,
  onCancel,
}: {
  provider: DesignProvider;
  name: string;
  /** The card's own: it moves the focus here when the form appears. */
  field: RefObject<SecretFieldHandle | null>;
  /** The card's one running request: nothing is sent beside it. */
  busy: Busy;
  /** Sends the token; answers what went wrong, or null. */
  onSave(token: string): Promise<DesignFailure | null>;
  /** Absent while there is no token: then the form is all there is to do. */
  onCancel?: () => void;
}) {
  const [filled, setFilled] = useSecretFilled();
  const [invalid, setInvalid] = useState(false);
  const [failure, setFailure] = useState<DesignFailure | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    // Before the field is emptied: what was typed stays for when the other request is done.
    if (busy !== null) return;
    setFailure(null);
    const token = parseDesignToken(field.current?.take() ?? '');
    setInvalid(token === null);
    if (token !== null) setFailure(await onSave(token));
  }

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => void submit(event)}
      autoComplete="off"
      noValidate
      data-testid={`${provider}-token-form`}
    >
      <SecretField
        handle={field}
        label={t('sources.connection.token.label', { name })}
        hint={t(`sources.connection.${provider}.hint`)}
        error={invalid ? t('sources.connection.token.invalid') : undefined}
        disabled={busy === 'save'}
        onFilledChange={setFilled}
        testId={`${provider}-token`}
      />
      <div className="flex items-center gap-2">
        <Button
          type="submit"
          variant="primary"
          loading={busy === 'save'}
          disabled={!filled || busy !== null}
          data-testid={`${provider}-save`}
        >
          {t('sources.connection.token.save')}
        </Button>
        {onCancel ? (
          <Button disabled={busy === 'save'} onClick={onCancel} data-testid={`${provider}-cancel`}>
            {t('common.cancel')}
          </Button>
        ) : null}
      </div>
      {failure ? (
        <FailureNote
          title={failure.title}
          failure={failure.text}
          testId={`${provider}-token-error`}
        />
      ) : null}
    </form>
  );
}

type Access = { code: DesignAccessCode; at: number };

/** The token of one service, as `GET /api/sources` told it. */
function Overview({
  status,
  name,
  secureStoreAvailable,
}: {
  status: DesignTokenStatus;
  name: string;
  secureStoreAvailable: boolean;
}) {
  const { provider, tokenStored } = status;
  const [open, setOpen] = useState<'replace' | 'remove' | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [failure, setFailure] = useState<DesignFailure | null>(null);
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

  const form = secureStoreAvailable && (!tokenStored || open === 'replace');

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

  async function save(token: string): Promise<DesignFailure | null> {
    begin('save');
    try {
      applyDesignTokenStatus(await sourcesApi.saveToken(provider, token));
      setOpen(null);
      setNotice(t('sources.connection.token.saved'));
      focusNext.current = testRef;
      return null;
    } catch (cause) {
      // The answer may be what was lost, not the write: read what is stored now.
      refreshSources();
      return designFailure(t('sources.connection.token.saveError'), cause, token);
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    begin('remove');
    setOpen(null);
    try {
      applyDesignTokenStatus(await sourcesApi.removeToken(provider));
      setNotice(t('sources.connection.token.removed'));
      // The focused button went with the token: on to the field, or to what happened.
      setTimeout(() => (fieldRef.current ?? noticeRef.current)?.focus(), 0);
    } catch (cause) {
      setFailure(designFailure(t('sources.connection.token.removeError'), cause));
      refreshSources();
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
      const { code } = await sourcesApi.test(provider);
      if (round === tokenRound.current) setTested({ code, at: Date.now() });
    } catch (cause) {
      if (round === tokenRound.current)
        setFailure(designFailure(t('sources.connection.test.error'), cause));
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
          data-testid={`${provider}-no-store`}
        >
          <h3 className="text-sm font-medium text-fg">{t('sources.connection.noStoreTitle')}</h3>
          <p className="mt-0.5 text-sm text-pretty text-fg-body">
            {t('sources.connection.noStoreBody')}
          </p>
        </div>
      ) : null}

      <div className={cx('flex flex-col gap-4 px-4 py-5', cardBlocks)}>
        <div className={cardHead}>
          <div className={cardIcon}>
            {provider === 'figma' ? <PenTool aria-hidden="true" /> : <Ruler aria-hidden="true" />}
          </div>
          {/* The sentence where a card's name stands and the status at the right, as on the
              other cards; the status stays first for a screen reader. */}
          <div className={cardState}>
            <StatusIndicator
              variant="pill"
              tone={tokenStored ? 'neutral' : 'warning'}
              label={t(`sources.connection.token.${tokenStored ? 'stored' : 'missing'}`)}
              className={cardStatePill}
              data-testid={`${provider}-token-status`}
            />
            <p className={cardStateText} data-testid={`${provider}-token-body`}>
              {tokenStored
                ? t('sources.connection.token.storedBody')
                : t('sources.connection.token.missingBody', { name })}
            </p>
          </div>
          <div className={cardHeadRow}>
            <Button
              ref={testRef}
              size="sm"
              icon={<PlugZap className="size-3.5" aria-hidden="true" />}
              loading={busy === 'test'}
              disabled={!tokenStored || busy !== null}
              onClick={() => void test()}
              data-testid={`${provider}-test`}
            >
              {t('sources.connection.test.button')}
            </Button>
            {tokenStored && secureStoreAvailable ? (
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
                data-testid={`${provider}-replace`}
              >
                {t('sources.connection.token.replace')}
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
                data-testid={`${provider}-remove`}
              >
                {t('sources.connection.token.remove')}
              </Button>
            ) : null}
          </div>
        </div>

        {open === 'remove' ? (
          <InlineConfirm
            title={t('sources.connection.token.removeTitle', { name })}
            body={t('sources.connection.token.removeBody', { name })}
            confirmLabel={t('sources.connection.token.removeConfirm')}
            danger
            onConfirm={() => void remove()}
            onCancel={() => {
              setOpen(null);
              restoreFocus(removeRef);
            }}
            testId={`${provider}-remove-confirm`}
          />
        ) : null}
        {form ? (
          <TokenForm
            provider={provider}
            name={name}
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
        {tested !== null ? (
          <div
            role="status"
            className="flex flex-wrap items-center gap-x-3 gap-y-1"
            data-testid={`${provider}-access`}
            data-code={tested.code}
          >
            <StatusIndicator
              variant="pill"
              tone={DESIGN_ACCESS_TONE[tested.code]}
              label={t(`sources.connection.test.code.${tested.code}`)}
              data-testid={`${provider}-access-label`}
            />
            <span className="min-w-0 text-sm text-pretty text-fg-body">
              {t(`sources.connection.test.body.${tested.code}`, { name })}
            </span>
            <span className="text-xs text-fg-secondary" data-testid={`${provider}-tested-at`}>
              {t('sources.connection.test.done', { time: formatDateTime(tested.at) })}
            </span>
          </div>
        ) : null}
        {notice !== null ? (
          <div ref={noticeRef} tabIndex={-1}>
            <Notice text={notice} testId={`${provider}-notice`} />
          </div>
        ) : null}
        {failure ? (
          <FailureNote title={failure.title} failure={failure.text} testId={`${provider}-error`} />
        ) : null}
      </div>
    </>
  );
}

/**
 * A design service's card of the Connections page (K-444): the one token Studio reads the Figma
 * or Zeplin links of a Jira issue with. The token is only ever written; "kayıtlı" is all the
 * server tells of it. Without one a test still runs: the source is reported as not connected.
 */
export function DesignPanel({ provider }: { provider: DesignProvider }) {
  const online = useConnection(isOnline);
  const query = useSources();
  const name = t(`sources.connection.${provider}.title`);
  const status = query.data?.providers.find((item) => item.provider === provider);

  return (
    <Panel flush title={name} data-testid={`${provider}-panel`}>
      <div className="flex flex-col gap-2 border-b border-line-subtle px-4 py-3">
        <p className="text-sm text-pretty text-fg-muted">
          {t(`sources.connection.${provider}.body`)}
        </p>
      </div>
      {query.data && status ? (
        <Overview
          status={status}
          name={name}
          secureStoreAvailable={query.data.secureStoreAvailable}
        />
      ) : query.isError ? (
        <div className="p-4" data-testid={`${provider}-load-error`}>
          <ErrorState
            compact
            title={t('sources.connection.loadError', { name })}
            description={readFailureText(query.error).summary}
            detail={readFailureText(query.error).detail ?? undefined}
            actions={
              <Button
                size="sm"
                onClick={() => void query.refetch()}
                data-testid={`${provider}-retry`}
              >
                {t('common.retry')}
              </Button>
            }
          />
        </div>
      ) : !online ? (
        <p className="px-4 py-3.5 text-sm text-fg-muted" data-testid={`${provider}-offline`}>
          {t('sources.connection.offline', { name })}
        </p>
      ) : (
        <div
          className="flex flex-col gap-3 p-4"
          role="status"
          aria-label={t('sources.connection.loading', { name })}
          data-testid={`${provider}-loading`}
        >
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-3 w-72" />
        </div>
      )}
    </Panel>
  );
}
