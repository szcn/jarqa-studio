import {
  ENVIRONMENT_SECRET_PUBLIC_SUFFIX,
  ENVIRONMENT_SECRET_VALUE_MAX,
  EnvironmentSecretName,
  isPublicEnvironmentSecret,
  type Environment,
} from '@studio/contracts';
import {
  ChevronDown,
  ChevronUp,
  CircleAlert,
  CircleCheck,
  KeyRound,
  Plus,
  Trash2,
} from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ApiClientError } from '../../api/client';
import { environmentsApi } from '../../api/environments';
import { queryClient } from '../../api/queries';
import { readFailureLine } from '../../api/readFailure';
import {
  runKeys,
  useEnvironmentSecretNames,
  useEnvironmentSecretNamesOf,
} from '../../api/runQueries';
import { useMayWriteVault } from '../../deploy/useDeploymentFacts';
import { Badge, Button, Dialog, Input, listCard, listHead, listRow, toast } from '../../ds';
import { t } from '../../i18n';
import { cx } from '../../lib/cx';

/*
 * K-425 (#657): an environment's vault on the Environments page. The server gives NAMES only
 * (GET /api/environments/:id/secrets); a value is typed here once and leaves in the body of
 * PUT /api/environments/:id/secrets/:name, nowhere else.
 *
 * Where the typed value is, and is not:
 * - it lives in the password field's own DOM value (an uncontrolled input, the way the Jira and
 *   provider token fields do it): never in React state, a query key or its data, the address, a
 *   toast, an error or any browser storage; nothing here logs;
 * - a save reads it once and hands it to the request bodies; after a save that worked everywhere
 *   the field is emptied, after a failure it stays in the still-open field for another try, and
 *   leaving the form empties the node as well;
 * - neither field cuts what is typed or pasted (no `maxLength`): a value over the contract's
 *   limit is refused with a field error that names the limit, never the value, so a cut value is
 *   never saved as if it were the whole one.
 */

/*
 * K-467: the entries as a table (`ds/list.ts`): name, whether the agent sees the value, the
 * row's buttons. The head and every row take the same columns; a person who does not write to
 * vaults has no button column. Between a phone and the table a row keeps its buttons beside the
 * name; on a phone they go under it, where a long name has the whole line.
 */
const COLUMNS_WRITE = '@3xl:grid-cols-[minmax(0,1fr)_7rem_10rem]';
const COLUMNS_READ = '@3xl:grid-cols-[minmax(0,1fr)_7rem]';
const ROW_NARROW = '@md:grid-cols-[minmax(0,1fr)_auto] @md:items-center';

/** A vault with more entries than this starts with its list closed. */
export const VAULT_LIST_OPEN_MAX = 8;

const OPTION_CLASS =
  'flex min-h-8 cursor-pointer items-center gap-2.5 rounded-sm border border-line-subtle px-2.5 py-1 text-sm text-fg-body transition-colors motion-fast hover:border-line-strong hover:bg-hover has-checked:border-line-strong has-checked:bg-raised has-checked:text-fg has-disabled:cursor-not-allowed pointer-coarse:min-h-10';

const quoted = (environment: Environment): string => `"${environment.name}"`;

/** What one environment answered to a write. */
interface WriteResult {
  environment: Environment;
  ok: boolean;
  /** Why it was refused, in the shared wording (never anything that was typed). */
  reason: string | null;
}

interface Outcome {
  entry: string;
  results: WriteResult[];
}

type FormErrors = Partial<Record<'name' | 'value', string>>;

/** The names a write put into an environment's vault, without waiting for the next read. */
function noteWritten(environmentId: string, entry: string): void {
  queryClient.setQueryData<string[]>(runKeys.environmentSecrets(environmentId), (current) =>
    current === undefined || current.includes(entry) ? current : [...current, entry].sort(),
  );
  void queryClient.invalidateQueries({ queryKey: runKeys.environmentSecrets(environmentId) });
}

function VaultForm({
  environment,
  others,
  names,
  initialName,
  onClose,
}: {
  environment: Environment;
  /** Every other environment: the "also write to" choices. */
  others: readonly Environment[];
  /** The names this environment's vault holds now. */
  names: readonly string[];
  /** "Değiştir" of an entry opens the form on its name; the value is typed again. */
  initialName: string;
  onClose(): void;
}) {
  const id = useId();
  const nameId = `${id}-name`;
  const valueId = `${id}-value`;
  const overwriteId = `${id}-overwrite`;
  const publicId = `${id}-public`;
  const alsoHintId = `${id}-also-hint`;
  const nameRef = useRef<HTMLInputElement>(null);
  const valueRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(initialName);
  const [also, setAlso] = useState<ReadonlySet<string>>(() => new Set());
  const [errors, setErrors] = useState<FormErrors>({});
  const [saving, setSaving] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const otherNames = useEnvironmentSecretNamesOf(others.map((other) => other.id));

  // The form opens on the field to fill: the name, or the value when the name is already given.
  useEffect(() => {
    (initialName === '' ? nameRef : valueRef).current?.focus();
  }, [initialName]);
  // Leaving the form (close, unmount) must not leave a value in a detached node either.
  useEffect(() => {
    const node = valueRef.current;
    return () => {
      if (node !== null) node.value = '';
    };
  }, []);

  const entry = name.trim();
  const chosen = others.filter((other) => also.has(other.id));
  // Every environment this save would write to that already holds the name.
  const overwrites = [
    ...(names.includes(entry) ? [environment] : []),
    ...chosen.filter((other) => otherNames[others.indexOf(other)]?.data?.includes(entry) === true),
  ];
  const isPublic = isPublicEnvironmentSecret(entry);
  const described = (...ids: (string | false | undefined)[]): string | undefined =>
    ids.filter((item): item is string => typeof item === 'string').join(' ') || undefined;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    const field = valueRef.current;
    const problems: FormErrors = {};
    if (entry === '') problems.name = t('environments.vault.form.nameRequired');
    else if (!EnvironmentSecretName.safeParse(entry).success)
      problems.name = t('environments.vault.form.nameInvalid');
    if (field === null || field.value === '')
      problems.value = t('environments.vault.form.valueRequired');
    else if (field.value.length > ENVIRONMENT_SECRET_VALUE_MAX)
      problems.value = t('environments.vault.form.valueTooLong', {
        max: ENVIRONMENT_SECRET_VALUE_MAX,
      });
    if (field === null || Object.keys(problems).length > 0) {
      setErrors(problems);
      (problems.name ? nameRef : valueRef).current?.focus();
      return;
    }
    setErrors({});
    setOutcome(null);
    setSaving(true);
    const targets = [environment, ...chosen];
    // One request per environment; each answers for itself, so one refusal hides no success.
    const results = await Promise.all(
      targets.map(async (target): Promise<WriteResult> => {
        try {
          await environmentsApi.setSecret(target.id, entry, { value: field.value });
          return { environment: target, ok: true, reason: null };
        } catch (cause) {
          return { environment: target, ok: false, reason: readFailureLine(cause) };
        }
      }),
    );
    for (const result of results) if (result.ok) noteWritten(result.environment.id, entry);
    // A vault that is gone (404) is told by the section itself once it reads again.
    for (const result of results)
      if (!result.ok)
        void queryClient.invalidateQueries({
          queryKey: runKeys.environmentSecrets(result.environment.id),
        });
    if (results.every((result) => result.ok)) {
      // Written everywhere: nothing keeps the value. The form is ready for the next entry.
      field.value = '';
      setName('');
      setAlso(new Set());
    }
    setOutcome({ entry, results });
    setSaving(false);
  }

  const failed = outcome?.results.filter((result) => !result.ok).length ?? 0;
  const written = (outcome?.results.length ?? 0) - failed;

  return (
    <form
      noValidate
      autoComplete="off"
      aria-label={t('environments.vault.form.label', { environment: environment.name })}
      // Reading width: two short fields do not stretch across a wide vault.
      className="flex w-full max-w-2xl min-w-0 flex-col gap-3 rounded-sm border border-line-subtle bg-raised p-3"
      onSubmit={(event) => void save(event)}
      data-testid="vault-form"
    >
      <div className="grid min-w-0 grid-cols-1 gap-3 @2xl:grid-cols-2">
        <Input
          ref={nameRef}
          id={nameId}
          label={t('environments.vault.form.name')}
          value={name}
          hint={t('environments.vault.form.nameHint')}
          error={errors.name}
          disabled={saving}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          className="font-mono"
          aria-describedby={described(
            errors.name ? `${nameId}-error` : `${nameId}-hint`,
            overwrites.length > 0 && overwriteId,
            isPublic && publicId,
          )}
          onChange={(event) => {
            setName(event.target.value);
            setErrors((current) => ({ ...current, name: undefined }));
          }}
          data-testid="vault-name"
        />
        <Input
          ref={valueRef}
          id={valueId}
          type="password"
          label={t('environments.vault.form.value')}
          hint={t('environments.vault.form.valueHint')}
          error={errors.value}
          disabled={saving}
          // Not a sign-in: the browser and password managers are told not to offer to keep it.
          autoComplete="new-password"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          data-1p-ignore=""
          data-lpignore="true"
          data-bwignore=""
          leading={<KeyRound aria-hidden="true" />}
          onInput={() => {
            if (errors.value) setErrors((current) => ({ ...current, value: undefined }));
          }}
          data-testid="vault-value"
        />
      </div>
      {overwrites.length > 0 ? (
        <p
          id={overwriteId}
          role="status"
          className="flex min-w-0 items-start gap-1.5 text-xs break-words text-warning"
          data-testid="vault-overwrite-warning"
        >
          <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0">
            {t('environments.vault.form.overwrite', {
              name: entry,
              environments: overwrites.map(quoted).join(', '),
            })}
          </span>
        </p>
      ) : null}
      {isPublic ? (
        <p
          id={publicId}
          role="status"
          className="flex min-w-0 items-start gap-1.5 text-xs break-words text-warning"
          data-testid="vault-public-note"
        >
          <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0">
            {t('environments.vault.form.publicNote', { suffix: ENVIRONMENT_SECRET_PUBLIC_SUFFIX })}
          </span>
        </p>
      ) : null}
      {others.length > 0 ? (
        <fieldset
          className="flex min-w-0 flex-col gap-1.5"
          disabled={saving}
          aria-describedby={alsoHintId}
          data-testid="vault-also"
        >
          <legend className="mb-1.5 text-xs font-medium text-fg-secondary">
            {t('environments.vault.form.also')}
          </legend>
          <div className="flex min-w-0 flex-wrap gap-1.5">
            {others.map((other) => (
              <label key={other.id} className={`${OPTION_CLASS} min-w-0`}>
                <input
                  type="checkbox"
                  checked={also.has(other.id)}
                  aria-describedby={
                    also.has(other.id) && overwrites.includes(other) ? overwriteId : undefined
                  }
                  onChange={(event) =>
                    setAlso((current) => {
                      const next = new Set(current);
                      if (event.target.checked) next.add(other.id);
                      else next.delete(other.id);
                      return next;
                    })
                  }
                  className="size-3.5 shrink-0 accent-brand"
                  data-testid={`vault-also-${other.id}`}
                />
                <span className="min-w-0 break-words">{other.name}</span>
              </label>
            ))}
          </div>
          <p id={alsoHintId} className="text-xs text-fg-muted">
            {t('environments.vault.form.alsoHint')}
          </p>
        </fieldset>
      ) : null}
      {outcome ? (
        <div
          role={failed > 0 ? 'alert' : 'status'}
          aria-label={t('environments.vault.result.label')}
          className="flex min-w-0 flex-col gap-1.5 rounded-sm border border-line-subtle bg-panel p-2.5"
          data-testid="vault-result"
          data-failed={failed}
          data-written={written}
        >
          <p className={`text-sm break-words ${failed > 0 ? 'text-failure' : 'text-success'}`}>
            {failed === 0
              ? t('environments.vault.result.allOk', { name: outcome.entry, count: written })
              : written === 0
                ? t('environments.vault.result.noneOk', { name: outcome.entry })
                : t('environments.vault.result.partial', {
                    name: outcome.entry,
                    failed,
                    ok: written,
                  })}
          </p>
          <ul className="flex min-w-0 flex-col gap-1">
            {outcome.results.map((result) => (
              <li
                key={result.environment.id}
                className="flex min-w-0 items-start gap-1.5 text-xs text-fg-body"
                data-testid={`vault-result-${result.environment.id}`}
                data-ok={result.ok}
              >
                {result.ok ? (
                  <CircleCheck
                    className="mt-0.5 size-3.5 shrink-0 text-success"
                    aria-hidden="true"
                  />
                ) : (
                  <CircleAlert
                    className="mt-0.5 size-3.5 shrink-0 text-failure"
                    aria-hidden="true"
                  />
                )}
                <span className="min-w-0 break-words whitespace-pre-line">
                  <span className="font-medium text-fg">{result.environment.name}</span>
                  {': '}
                  {result.ok
                    ? t('environments.vault.result.ok')
                    : `${t('environments.vault.result.failed')}\n${result.reason ?? ''}`}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" disabled={saving} onClick={onClose} data-testid="vault-form-close">
          {t('common.close')}
        </Button>
        <Button type="submit" variant="primary" loading={saving} data-testid="vault-save">
          {t('environments.vault.form.save')}
        </Button>
      </div>
    </form>
  );
}

function RemoveEntryDialog({
  environment,
  name,
  onClose,
}: {
  environment: Environment;
  name: string;
  /** `removed`: the entry is gone (deleted now, or already). */
  onClose(removed: boolean): void;
}) {
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove() {
    if (removing) return;
    setRemoving(true);
    setError(null);
    try {
      await environmentsApi.removeSecret(environment.id, name);
    } catch (cause) {
      // Already gone is what was asked for.
      if (!(cause instanceof ApiClientError && cause.status === 404)) {
        setRemoving(false);
        return setError(`${t('environments.vault.removeFailed')}\n${readFailureLine(cause)}`);
      }
    }
    queryClient.setQueryData<string[]>(runKeys.environmentSecrets(environment.id), (current) =>
      current?.filter((item) => item !== name),
    );
    void queryClient.invalidateQueries({ queryKey: runKeys.environmentSecrets(environment.id) });
    toast({ title: t('environments.vault.removed', { name }), tone: 'success' });
    onClose(true);
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !removing) onClose(false);
      }}
      title={t('environments.vault.dialog.removeTitle')}
      description={t('environments.vault.dialog.removeBody', {
        environment: environment.name,
        name,
      })}
      closeLabel={t('common.close')}
      footer={
        <>
          <Button variant="ghost" disabled={removing} onClick={() => onClose(false)}>
            {t('common.cancel')}
          </Button>
          <Button
            variant="danger"
            loading={removing}
            onClick={() => void remove()}
            data-testid="vault-remove-confirm"
          >
            {t('environments.vault.remove')}
          </Button>
        </>
      }
    >
      <p className="font-mono text-sm break-all text-fg" data-testid="vault-remove-name">
        {name}
      </p>
      {error ? (
        <p
          role="alert"
          className="mt-2 text-sm whitespace-pre-line text-failure"
          data-testid="vault-remove-error"
        >
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}

/**
 * The "Kasa" section of one environment: the entry names and their count, the form that adds or
 * replaces an entry (here and, when asked, in other environments too) and the confirmed delete.
 * A server without a vault says so instead of offering a form.
 */
export function EnvironmentVault({
  environment,
  others,
}: {
  environment: Environment;
  others: readonly Environment[];
}) {
  const listId = useId();
  /** K-427: a person who does not write to vaults sees the names and no control. */
  const mayWrite = useMayWriteVault();
  const addRef = useRef<HTMLButtonElement>(null);
  /** The control that opened the form ("Değiştir" of a row, or the section's own button). */
  const openerRef = useRef<HTMLElement | null>(null);
  /** A long list is opened by hand; a short one is always shown. */
  const [listOpen, setListOpen] = useState(false);
  const {
    data: names,
    error,
    isError,
    isFetching,
    refetch,
  } = useEnvironmentSecretNames(environment.id);
  /** The open form and the name it opened on; its key makes "Değiştir" start a fresh form. */
  const [form, setForm] = useState<{ key: number; name: string } | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  /*
   * 404 while the environment is listed: the server has no vault (the route's own answer). An
   * environment deleted elsewhere answers 404 too; its row goes with the list's next read.
   */
  const unavailable = error instanceof ApiClientError && error.status === 404;
  const columns = mayWrite ? COLUMNS_WRITE : COLUMNS_READ;

  /**
   * After a delete the button that opened the dialog is gone with its row. Once the dialog has
   * let go, focus that fell back to the page is put on the section's own button; focus that
   * landed somewhere real is left alone.
   */
  const recoverFocus = () =>
    window.setTimeout(() => {
      const active = document.activeElement;
      if (active === null || active === document.body) addRef.current?.focus();
    }, 0);

  return (
    <section
      aria-label={t('environments.vault.sectionLabel', { environment: environment.name })}
      // Its own cell of the environment's card: under the addresses, beside them on a wide page.
      className="flex min-w-0 flex-col gap-2.5 border-t border-line-subtle px-4 py-3.5 @5xl:border-t-0 @5xl:border-l"
      data-testid="environment-vault"
      data-state={
        names !== undefined ? 'ready' : unavailable ? 'unavailable' : isError ? 'error' : 'loading'
      }
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <h3 className="kicker">{t('environments.vault.title')}</h3>
        {names !== undefined ? (
          <span className="text-xs text-fg-secondary" data-testid="vault-count">
            {t('environments.vault.count', { count: names.length })}
          </span>
        ) : null}
        {names !== undefined && mayWrite ? (
          <Button
            ref={addRef}
            size="sm"
            icon={<Plus className="size-3.5" aria-hidden="true" />}
            aria-label={t('environments.vault.addNamed', { environment: environment.name })}
            aria-expanded={form !== null}
            onClick={(event) => {
              if (form === null) openerRef.current = event.currentTarget;
              setForm((current) => current ?? { key: Date.now(), name: '' });
            }}
            className="ml-auto pointer-coarse:h-10"
            data-testid="vault-add"
          >
            {t('environments.vault.add')}
          </Button>
        ) : null}
      </div>
      {names === undefined ? (
        unavailable ? (
          <p className="text-sm text-fg-secondary" data-testid="vault-unavailable">
            {t('environments.vault.unavailable')}
          </p>
        ) : isError ? (
          <div className="flex min-w-0 flex-col items-start gap-2" data-testid="vault-error">
            <p role="alert" className="text-sm break-words whitespace-pre-line text-failure">
              {`${t('environments.vault.loadError')}\n${readFailureLine(error)}`}
            </p>
            <Button size="sm" loading={isFetching} onClick={() => void refetch()}>
              {t('common.retry')}
            </Button>
          </div>
        ) : (
          <p role="status" className="text-xs text-fg-muted" data-testid="vault-loading">
            {t('environments.vault.loading')}
          </p>
        )
      ) : (
        <>
          {/* Directly under the header, above the list: never at the end of a long list. */}
          {form && mayWrite ? (
            <VaultForm
              key={form.key}
              environment={environment}
              others={others}
              names={names}
              initialName={form.name}
              onClose={() => {
                // Back to what opened it; to the section's button when that row is gone or hidden.
                const opener = openerRef.current;
                (opener !== null && opener.isConnected ? opener : addRef.current)?.focus();
                openerRef.current = null;
                setForm(null);
              }}
            />
          ) : null}
          {names.length === 0 ? (
            <p className="text-sm text-fg-secondary" data-testid="vault-empty">
              {t('environments.vault.empty')}
            </p>
          ) : (
            <p className="text-xs text-fg-muted" data-testid="vault-note">
              {t('environments.vault.note')}
            </p>
          )}
          {mayWrite ? null : (
            <p className="text-xs text-fg-muted" data-testid="vault-read-only">
              {t('environments.vault.readOnly')}
            </p>
          )}
          {names.length > VAULT_LIST_OPEN_MAX ? (
            <Button
              size="sm"
              variant="ghost"
              icon={
                listOpen ? (
                  <ChevronUp className="size-3.5" aria-hidden="true" />
                ) : (
                  <ChevronDown className="size-3.5" aria-hidden="true" />
                )
              }
              aria-expanded={listOpen}
              aria-controls={listId}
              onClick={() => setListOpen((open) => !open)}
              // Pulled out by its own padding: its text starts where the lines above it start.
              className="-ml-2.5 self-start pointer-coarse:h-10"
              data-testid="vault-list-toggle"
            >
              {t(listOpen ? 'environments.vault.hideAll' : 'environments.vault.showAll', {
                count: names.length,
              })}
            </Button>
          ) : null}
          <div id={listId} className="min-w-0 empty:hidden" data-testid="vault-list-region">
            {names.length === 0 || (names.length > VAULT_LIST_OPEN_MAX && !listOpen) ? null : (
              <div className={listCard}>
                <div aria-hidden="true" className={cx(listHead, columns)}>
                  <span>{t('environments.vault.column.name')}</span>
                  <span>{t('environments.vault.column.access')}</span>
                  {mayWrite ? <span /> : null}
                </div>
                <ul
                  aria-label={t('environments.vault.listLabel', { environment: environment.name })}
                  className="flex min-w-0 flex-col"
                  data-testid="vault-entries"
                >
                  {names.map((name) => (
                    <li
                      key={name}
                      className={cx(listRow, ROW_NARROW, columns)}
                      data-testid="vault-entry"
                      data-name={name}
                    >
                      {/* One cell on a card; on the table its two parts are the first two cells. */}
                      <span className="flex min-w-0 flex-wrap items-center gap-2 @3xl:contents">
                        <span className="min-w-0 font-mono text-sm break-all text-fg">{name}</span>
                        {isPublicEnvironmentSecret(name) ? (
                          <span className="flex @3xl:col-start-2">
                            <Badge tone="warning">{t('environments.vault.publicBadge')}</Badge>
                          </span>
                        ) : null}
                      </span>
                      {mayWrite ? (
                        // Placed by name: a row without a badge has no second cell to push it.
                        <span className="-ml-2.5 flex shrink-0 items-center gap-2 @md:ml-0 @md:justify-self-end @3xl:col-start-3">
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={t('environments.vault.changeNamed', { name })}
                            onClick={(event) => {
                              openerRef.current = event.currentTarget;
                              setForm({ key: Date.now(), name });
                            }}
                            className="pointer-coarse:h-10"
                            data-testid="vault-entry-change"
                          >
                            {t('environments.vault.change')}
                          </Button>
                          <Button
                            size="sm"
                            variant="danger"
                            icon={<Trash2 className="size-3.5" aria-hidden="true" />}
                            aria-label={t('environments.vault.removeNamed', { name })}
                            onClick={() => setRemoving(name)}
                            className="pointer-coarse:h-10"
                            data-testid="vault-entry-remove"
                          >
                            {t('environments.vault.remove')}
                          </Button>
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </>
      )}
      {removing !== null && mayWrite ? (
        <RemoveEntryDialog
          key={removing}
          environment={environment}
          name={removing}
          onClose={(removed) => {
            setRemoving(null);
            if (removed) recoverFocus();
          }}
        />
      ) : null}
    </section>
  );
}
