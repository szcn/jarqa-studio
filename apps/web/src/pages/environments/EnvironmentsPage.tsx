import {
  EnvironmentProxy,
  PROXY_LOOPBACK_HOSTS,
  proxyUrl,
  sameProxy,
  type Environment,
} from '@studio/contracts';
import { Lock, Pencil, Plus, Server, Trash2 } from 'lucide-react';
import { useId, useState, type FormEvent } from 'react';
import { ApiClientError } from '../../api/client';
import { isConflict } from '../../api/conflict';
import { environmentsApi, type SaveEnvironmentInput } from '../../api/environments';
import { queryClient } from '../../api/queries';
import { readFailureLine, readFailureText } from '../../api/readFailure';
import { runKeys, useEnvironments } from '../../api/runQueries';
import {
  Badge,
  Button,
  Dialog,
  EmptyState,
  ErrorState,
  Input,
  Skeleton,
  Textarea,
  toast,
  type Tone,
} from '../../ds';
import { t } from '../../i18n';
import { formatDateTime } from '../../lib/format';
import { SharedReadOnlyNote } from '../../deploy/RoleNotes';
import { useMayWriteShared } from '../../deploy/useDeploymentFacts';
import { ProxyNote } from '../../runs/parts';
import { PageCount, PageFrame } from '../PageFrame';
import { EnvironmentVault } from './EnvironmentVault';

type Kind = Environment['kind'];
const KINDS: readonly Kind[] = ['local', 'test', 'staging', 'production'];
const KIND_TONE: Record<Kind, Tone> = {
  local: 'neutral',
  test: 'running',
  staging: 'warning',
  production: 'failure',
};

/** `http(s)://host[:port]` of what was typed, or null when it is not such an address. */
export function httpOrigin(text: string): string | null {
  try {
    const url = new URL(text.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}

interface Draft {
  name: string;
  baseUrl: string;
  extraOrigins: string;
  kind: Kind;
  allowWrites: boolean;
  /**
   * K-316: whether the environment goes through a proxy. Explicit, so that emptying the address
   * box never removes a tunnel by accident: only "Vekil yok" does.
   */
  proxyOn: boolean;
  /** The proxy as typed (`127.0.0.1:1080`); kept while "Vekil yok" is chosen, not sent. */
  proxy: string;
  /** K-321: kimlik sağlayıcı kökenleri, satır başına bir adres. */
  authOrigins: string;
}

/** `host:port` of a proxy as typed in the form. */
const proxyText = (proxy: Environment['proxy']): string =>
  proxy ? proxyUrl(proxy).replace(/^socks5:\/\//, '') : '';

/** Why a typed proxy is not one; each has its own sentence (`environments.errors.proxy.*`). */
export type ProxyProblem = 'empty' | 'format' | 'scheme' | 'host' | 'port';

const LOOPBACK: readonly string[] = PROXY_LOOPBACK_HOSTS;

/**
 * What was typed as the proxy: `127.0.0.1:1080`, `[::1]:1080` or `localhost:1080`, optionally
 * with `socks5://` (and a trailing `/`). The rules are the contract's (`EnvironmentProxy`):
 * a SOCKS5 proxy on this machine only (`PROXY_LOOPBACK_HOSTS`), port 1–65535. The last word is
 * the schema itself, so the form never accepts what the server would refuse.
 */
export function parseProxy(text: string): { proxy: EnvironmentProxy } | { problem: ProxyProblem } {
  let rest = text.trim();
  if (rest === '') return { problem: 'empty' };
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(rest);
  if (scheme) {
    if (scheme[1]!.toLowerCase() !== 'socks5') return { problem: 'scheme' };
    rest = rest.slice(scheme[0].length);
  }
  rest = rest.replace(/\/$/, '');
  // `[::1]:1080` (IPv6 in brackets) or `host:port` with one colon.
  const match = /^\[([^\]]*)\](?::(.*))?$/.exec(rest) ?? /^([^:[\]/]+)(?::(.*))?$/.exec(rest);
  if (!match) return { problem: rest.includes(':') && !rest.includes('[') ? 'format' : 'host' };
  const host = (match[1] ?? '').toLowerCase();
  const port = match[2];
  if (!LOOPBACK.includes(host)) return { problem: host === '' ? 'format' : 'host' };
  if (port === undefined || port === '') return { problem: 'format' };
  if (!/^\d{1,5}$/.test(port)) return { problem: 'port' };
  const parsed = EnvironmentProxy.safeParse({ kind: 'socks5', host, port: Number(port) });
  return parsed.success ? { proxy: parsed.data } : { problem: 'port' };
}

/** The sentence for a proxy problem. */
export const proxyProblemText = (problem: ProxyProblem): string =>
  t(`environments.errors.proxy.${problem}`);

const draftOf = (environment: Environment | null): Draft =>
  environment
    ? {
        name: environment.name,
        baseUrl: environment.baseUrl,
        extraOrigins: environment.extraOrigins.join('\n'),
        kind: environment.kind,
        allowWrites: environment.allowWrites,
        // An edit starts from the proxy the environment HAS: a save without it would remove it.
        proxyOn: Boolean(environment.proxy),
        proxy: proxyText(environment.proxy),
        authOrigins: (environment.authOrigins ?? []).join('\n'),
      }
    : {
        name: '',
        baseUrl: '',
        extraOrigins: '',
        kind: 'test',
        allowWrites: false,
        proxyOn: false,
        proxy: '',
        authOrigins: '',
      };

/** The proxy a draft would save: null for "Vekil yok", undefined while what is typed is not one. */
function draftProxy(draft: Draft): EnvironmentProxy | null | undefined {
  if (!draft.proxyOn) return null;
  const read = parseProxy(draft.proxy);
  return 'proxy' in read ? read.proxy : undefined;
}

type FieldErrors = Partial<
  Record<'name' | 'baseUrl' | 'extraOrigins' | 'proxy' | 'authOrigins' | 'form', string>
>;

const lines = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

/** What is sent, or the errors that keep it from being sent. Production never allows writes. */
export function toSaveInput(
  draft: Draft,
): { ok: true; body: SaveEnvironmentInput } | { ok: false; errors: FieldErrors } {
  const errors: FieldErrors = {};
  const name = draft.name.trim();
  if (name === '') errors.name = t('environments.errors.nameRequired');
  if (httpOrigin(draft.baseUrl) === null) errors.baseUrl = t('environments.errors.invalidUrl');
  const extraOrigins = lines(draft.extraOrigins);
  if (extraOrigins.some((origin) => httpOrigin(origin) === null))
    errors.extraOrigins = t('environments.errors.invalidUrl');
  else if (extraOrigins.length > 10) errors.extraOrigins = t('environments.errors.tooManyOrigins');
  // The proxy is always sent (null for none): a save without it removes it (K-316).
  let proxy: EnvironmentProxy | null = null;
  if (draft.proxyOn) {
    const read = parseProxy(draft.proxy);
    if ('problem' in read) errors.proxy = proxyProblemText(read.problem);
    else proxy = read.proxy;
  }
  const authOrigins = lines(draft.authOrigins);
  if (authOrigins.some((origin) => httpOrigin(origin) === null))
    errors.authOrigins = t('environments.errors.invalidUrl');
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    body: {
      name,
      baseUrl: draft.baseUrl.trim(),
      extraOrigins,
      kind: draft.kind,
      allowWrites: draft.kind === 'production' ? false : draft.allowWrites,
      proxy,
      authOrigins,
    },
  };
}

/**
 * Why a save was refused, on the field it is about. A forbidden address (Studio's own, a scheme
 * that is not http(s)) comes as 400 `validation_failed` with `details[0].path = 'baseUrl'`;
 * `environment_forbidden` is kept for answers to approval questions.
 */
export function saveErrors(cause: unknown): FieldErrors {
  // Anything that is not about a field is told the shared way (#211, K-175).
  const told = { form: `${t('environments.errors.saveFailed')}\n${readFailureLine(cause)}` };
  if (!(cause instanceof ApiClientError) || cause.isUnreachable) return told;
  const reason = cause.kind === 'api' ? cause.message : '';
  if (cause.code === 'environment_forbidden')
    return {
      baseUrl: reason
        ? t('environments.errors.forbidden', { reason })
        : t('environments.errors.forbiddenPlain'),
    };
  if (cause.code === 'validation_failed') {
    const errors: FieldErrors = {};
    for (const detail of cause.details ?? []) {
      // The server names the field with or without the `body.` prefix (schema vs. rule check).
      const path = detail.path.replace(/^body\./, '');
      const field = path.startsWith('baseUrl')
        ? 'baseUrl'
        : path.startsWith('extraOrigins')
          ? 'extraOrigins'
          : path.startsWith('name')
            ? 'name'
            : path.startsWith('proxy')
              ? 'proxy'
              : path.startsWith('authOrigins')
                ? 'authOrigins'
                : 'form';
      errors[field] ??= detail.message;
    }
    return Object.keys(errors).length > 0
      ? errors
      : { form: [t('environments.errors.invalid'), reason].filter(Boolean).join(' ') };
  }
  if (cause.code === 'conflict') return { baseUrl: reason || t('environments.errors.conflict') };
  if (cause.status === 404 || cause.code === 'not_found')
    return { form: t('environments.errors.notFound') };
  return told;
}

const refresh = () => void queryClient.invalidateQueries({ queryKey: runKeys.environments });

function EnvironmentDialog({
  environment,
  onClose,
}: {
  /** The environment being edited; null adds one. */
  environment: Environment | null;
  onClose(): void;
}) {
  const formId = useId();
  const kindName = useId();
  const writesId = useId();
  const proxyName = useId();
  const [draft, setDraft] = useState<Draft>(() => draftOf(environment));
  const [errors, setErrors] = useState<FieldErrors>({});
  const [saving, setSaving] = useState(false);
  const production = draft.kind === 'production';

  const change = (patch: Partial<Draft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setErrors({});
  };
  /** Told as soon as the proxy box is left, not only on save. */
  const checkProxy = () => {
    if (!draft.proxyOn || draft.proxy.trim() === '') return;
    const read = parseProxy(draft.proxy);
    if ('problem' in read)
      setErrors((current) => ({ ...current, proxy: proxyProblemText(read.problem) }));
  };
  // What a save would do to the tunnel of the environment being edited.
  const before = environment?.proxy ?? null;
  const next = draftProxy(draft);
  const removesProxy = before !== null && next === null;
  const changesProxy = environment !== null && next !== undefined && !sameProxy(before, next);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    const input = toSaveInput(draft);
    if (!input.ok) return setErrors(input.errors);
    setSaving(true);
    try {
      const saved = environment
        ? await environmentsApi.update(environment.id, input.body)
        : await environmentsApi.create(input.body);
      // `environment.changed` reads the list again; this spares the wait for it.
      queryClient.setQueryData<Environment[]>(runKeys.environments, (current) =>
        current === undefined
          ? current
          : current.some((item) => item.id === saved.id)
            ? current.map((item) => (item.id === saved.id ? saved : item))
            : [...current, saved],
      );
      refresh();
      toast({ title: t('environments.saved'), tone: 'success' });
      onClose();
    } catch (cause) {
      if (cause instanceof ApiClientError && cause.status === 404) refresh();
      setErrors(saveErrors(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
      title={t(environment ? 'environments.dialog.editTitle' : 'environments.dialog.addTitle')}
      closeLabel={t('common.close')}
      footer={
        <>
          <Button variant="ghost" disabled={saving} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="primary"
            loading={saving}
            data-testid="environment-save"
          >
            {t('environments.save')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        noValidate
        // The dialog has no height limit of its own: on a phone or a low window this form was
        // taller than the screen and its title and Save were out of reach. The fields scroll
        // here instead, edge to edge of the dialog (its 20 px padding is taken over), and the
        // form is the container its option rows ask about (a dialog is outside the page's).
        className="@container -mx-5 flex max-h-[calc(100dvh-11rem)] flex-col gap-4 overflow-y-auto px-5 pb-1"
        onSubmit={(event) => void save(event)}
        data-testid="environment-form"
      >
        <Input
          label={t('environments.field.name')}
          value={draft.name}
          maxLength={80}
          error={errors.name}
          disabled={saving}
          autoComplete="off"
          onChange={(event) => change({ name: event.target.value })}
          data-testid="environment-name"
        />
        <Input
          label={t('environments.field.baseUrl')}
          value={draft.baseUrl}
          maxLength={300}
          hint={t('environments.field.baseUrlHint')}
          error={errors.baseUrl}
          disabled={saving}
          inputMode="url"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          placeholder={t('environments.field.baseUrlPlaceholder')}
          className="font-mono"
          onChange={(event) => change({ baseUrl: event.target.value })}
          data-testid="environment-base-url"
        />
        <fieldset className="flex min-w-0 flex-col gap-1.5" disabled={saving}>
          <legend className="mb-1.5 text-xs font-medium text-fg-secondary">
            {t('environments.field.kind')}
          </legend>
          {/* Two by two on a phone: three and a stray fourth looked like a mistake. */}
          <div className="grid grid-cols-2 gap-1.5 @sm:flex @sm:flex-wrap">
            {KINDS.map((kind) => (
              <label
                key={kind}
                className="flex h-8 cursor-pointer items-center gap-2 rounded-sm border border-line px-2.5 text-sm text-fg-body transition-colors motion-fast hover:border-line-strong hover:bg-hover has-checked:border-line-strong has-checked:bg-raised has-checked:text-fg has-disabled:cursor-not-allowed pointer-coarse:h-10"
              >
                <input
                  type="radio"
                  name={kindName}
                  value={kind}
                  checked={draft.kind === kind}
                  onChange={() =>
                    change({
                      kind,
                      allowWrites: kind === 'production' ? false : draft.allowWrites,
                    })
                  }
                  className="size-3.5 shrink-0 accent-brand"
                  data-testid={`environment-kind-${kind}`}
                />
                {t(`environments.kind.${kind}`)}
              </label>
            ))}
          </div>
        </fieldset>
        <div className="flex min-w-0 flex-col gap-1">
          <label
            htmlFor={writesId}
            className="flex items-center gap-2.5 text-sm text-fg has-disabled:cursor-not-allowed has-disabled:text-fg-muted"
          >
            <input
              id={writesId}
              type="checkbox"
              checked={!production && draft.allowWrites}
              disabled={production || saving}
              aria-describedby={`${writesId}-hint`}
              onChange={(event) => change({ allowWrites: event.target.checked })}
              className="size-3.5 shrink-0 accent-brand"
              data-testid="environment-allow-writes"
            />
            {t('environments.field.allowWrites')}
          </label>
          <p
            id={`${writesId}-hint`}
            className="flex items-start gap-1.5 text-xs text-fg-muted"
            data-testid="environment-writes-hint"
          >
            {production ? <Lock className="mt-0.5 size-3 shrink-0" aria-hidden="true" /> : null}
            {production
              ? t('environments.writes.productionLocked')
              : t('environments.field.allowWritesHint')}
          </p>
        </div>
        <Textarea
          label={t('environments.field.extraOrigins')}
          value={draft.extraOrigins}
          hint={t('environments.field.extraOriginsHint')}
          error={errors.extraOrigins}
          disabled={saving}
          rows={2}
          maxHeight={160}
          spellCheck={false}
          className="font-mono"
          onChange={(event) => change({ extraOrigins: event.target.value })}
          data-testid="environment-extra-origins"
        />
        <fieldset
          className="flex min-w-0 flex-col gap-2.5"
          disabled={saving}
          data-testid="environment-proxy-group"
          data-proxy-on={draft.proxyOn}
        >
          <legend className="mb-1.5 text-xs font-medium text-fg-secondary">
            {t('environments.field.proxy')}
          </legend>
          <div className="grid grid-cols-1 gap-1.5 @sm:flex @sm:flex-wrap">
            {(
              [
                [false, 'environments.field.proxyNone', 'environment-proxy-none'],
                [true, 'environments.field.proxySocks5', 'environment-proxy-socks5'],
              ] as const
            ).map(([on, label, testId]) => (
              <label
                key={testId}
                className="flex h-8 cursor-pointer items-center gap-2 rounded-sm border border-line px-2.5 text-sm text-fg-body transition-colors motion-fast hover:border-line-strong hover:bg-hover has-checked:border-line-strong has-checked:bg-raised has-checked:text-fg has-disabled:cursor-not-allowed pointer-coarse:h-10"
              >
                <input
                  type="radio"
                  name={proxyName}
                  checked={draft.proxyOn === on}
                  onChange={() => change({ proxyOn: on })}
                  className="size-3.5 shrink-0 accent-brand"
                  data-testid={testId}
                />
                {t(label)}
              </label>
            ))}
          </div>
          {draft.proxyOn ? (
            <Input
              label={t('environments.field.proxyAddress')}
              value={draft.proxy}
              maxLength={60}
              hint={t('environments.field.proxyHint')}
              error={errors.proxy}
              disabled={saving}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder={t('environments.field.proxyPlaceholder')}
              className="font-mono"
              onChange={(event) => change({ proxy: event.target.value })}
              onBlur={checkProxy}
              data-testid="environment-proxy"
            />
          ) : errors.proxy ? (
            // A refusal about the proxy while none is chosen (the server's word) still shows.
            <p role="alert" className="text-xs text-failure" data-testid="environment-proxy-error">
              {errors.proxy}
            </p>
          ) : null}
          {removesProxy && before ? (
            <p className="text-xs text-warning" data-testid="environment-proxy-remove-note">
              {t('environments.field.proxyRemoveNote', { address: proxyUrl(before) })}
            </p>
          ) : null}
          {changesProxy ? (
            <p className="text-xs text-fg-muted" data-testid="environment-proxy-change-note">
              {t('environments.field.proxyChangeNote')}
            </p>
          ) : null}
        </fieldset>
        <Textarea
          label={t('environments.field.authOrigins')}
          value={draft.authOrigins}
          hint={t('environments.field.authOriginsHint')}
          error={errors.authOrigins}
          disabled={saving}
          rows={1}
          maxHeight={120}
          spellCheck={false}
          className="font-mono"
          onChange={(event) => change({ authOrigins: event.target.value })}
          data-testid="environment-auth-origins"
        />
        {errors.form ? (
          <p
            role="alert"
            className="text-sm whitespace-pre-line text-failure"
            data-testid="environment-form-error"
          >
            {errors.form}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}

function RemoveDialog({ environment, onClose }: { environment: Environment; onClose(): void }) {
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove() {
    if (removing) return;
    setRemoving(true);
    setError(null);
    try {
      await environmentsApi.remove(environment.id);
    } catch (cause) {
      // Already gone is what was asked for.
      if (!(cause instanceof ApiClientError && cause.status === 404)) {
        setRemoving(false);
        // A 409 is the server's own reason (a run still uses it); the rest is the shared text.
        return setError(
          isConflict(cause)
            ? `${t('environments.errors.removeFailed')} ${cause.message}`
            : `${t('environments.errors.removeFailed')}\n${readFailureLine(cause)}`,
        );
      }
    }
    queryClient.setQueryData<Environment[]>(runKeys.environments, (current) =>
      current?.filter((item) => item.id !== environment.id),
    );
    refresh();
    toast({ title: t('environments.removed'), tone: 'success' });
    onClose();
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !removing) onClose();
      }}
      title={t('environments.dialog.removeTitle')}
      description={t('environments.dialog.removeBody', { name: environment.name })}
      closeLabel={t('common.close')}
      footer={
        <>
          <Button variant="ghost" disabled={removing} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            variant="danger"
            loading={removing}
            onClick={() => void remove()}
            data-testid="environment-remove-confirm"
          >
            {t('environments.remove')}
          </Button>
        </>
      }
    >
      <p className="font-mono text-sm break-all text-fg" data-testid="environment-remove-address">
        {environment.baseUrl}
      </p>
      {error ? (
        <p
          role="alert"
          className="mt-2 text-sm whitespace-pre-line text-failure"
          data-testid="environment-remove-error"
        >
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}

function EnvironmentRow({
  environment,
  others,
  mayWrite,
  onEdit,
  onRemove,
}: {
  environment: Environment;
  /** K-425 (#657): the other environments, for the vault's "also write to". */
  others: readonly Environment[];
  /** K-429: false for a Test mühendisi: the row is read, its controls are not drawn. */
  mayWrite: boolean;
  onEdit(): void;
  onRemove(): void;
}) {
  const production = environment.kind === 'production';
  return (
    // One card per environment: its name and its own buttons in the head; below, the addresses
    // beside the vault where the page is wide enough for both, above it where it is not.
    <li
      className="flex min-w-0 flex-col overflow-clip rounded-md border border-line bg-panel"
      data-testid={`environment-row-${environment.id}`}
      data-kind={environment.kind}
      data-allow-writes={environment.allowWrites}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-line-subtle px-4 py-2.5">
        <div className="flex min-w-0 flex-1 basis-56 flex-wrap items-center gap-2">
          {/* #100: the page has only its h1 above; an item heading is the next level. */}
          <h2 className="min-w-0 text-sm font-semibold break-words text-fg">{environment.name}</h2>
          <Badge tone={KIND_TONE[environment.kind]}>
            {t(`environments.kind.${environment.kind}`)}
          </Badge>
          <Badge tone={environment.allowWrites ? 'warning' : 'neutral'}>
            {environment.allowWrites
              ? t('environments.writes.allowed')
              : t('environments.writes.readOnly')}
          </Badge>
        </div>
        {mayWrite ? (
          <div className="flex shrink-0 items-center gap-2">
            <Button
              size="sm"
              icon={<Pencil className="size-3.5" aria-hidden="true" />}
              aria-label={t('environments.editNamed', { name: environment.name })}
              onClick={onEdit}
              data-testid="environment-edit"
              className="pointer-coarse:h-10"
            >
              {t('environments.edit')}
            </Button>
            <Button
              size="sm"
              variant="danger"
              icon={<Trash2 className="size-3.5" aria-hidden="true" />}
              aria-label={t('environments.removeNamed', { name: environment.name })}
              onClick={onRemove}
              data-testid="environment-remove"
              className="pointer-coarse:h-10"
            >
              {t('environments.remove')}
            </Button>
          </div>
        ) : null}
      </div>
      <div className="grid min-w-0 grid-cols-1 @5xl:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-2 px-4 py-3.5">
          {/* An address is text here, never a link: nothing on this page opens it. */}
          <p className="font-mono text-sm break-all text-fg" data-testid="environment-url">
            {environment.baseUrl}
          </p>
          {environment.extraOrigins.length > 0 ? (
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-xs text-fg-muted">{t('environments.field.extraOrigins')}</span>
              <ul className="flex flex-col gap-0.5">
                {environment.extraOrigins.map((origin) => (
                  <li key={origin} className="font-mono text-xs break-all text-fg-secondary">
                    {origin}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <ProxyNote proxy={environment.proxy} />
          {(environment.authOrigins ?? []).length > 0 ? (
            <p
              className="font-mono text-xs break-all text-fg-secondary"
              data-testid="environment-auth-line"
            >
              {t('environments.authVia', { origins: (environment.authOrigins ?? []).join(', ') })}
            </p>
          ) : null}
          <p className="text-xs text-fg-muted">
            {production ? `${t('environments.writes.productionLocked')} ` : null}
            {t('environments.updatedAt', { time: formatDateTime(environment.updatedAt) })}
          </p>
        </div>
        <EnvironmentVault environment={environment} others={others} />
      </div>
    </li>
  );
}

type Open = { mode: 'add' } | { mode: 'edit' | 'remove'; id: string } | null;

/**
 * `/environments`: the addresses a test run may touch. Listed from the server and kept
 * current by `environment.changed`; added, edited and deleted here. A production environment
 * never allows writes; an address the server refuses is explained on its field.
 */
export default function EnvironmentsPage() {
  const { data, isError, error, refetch, isFetching } = useEnvironments();
  // K-429: a Test mühendisi reads the list; adding, editing and deleting are an administrator's.
  const mayWrite = useMayWriteShared();
  const [asked, setOpen] = useState<Open>(null);
  const open = mayWrite ? asked : null;
  const close = () => setOpen(null);
  const target =
    open !== null && open.mode !== 'add'
      ? (data?.find((environment) => environment.id === open.id) ?? null)
      : null;

  // The count and the page's own button stand in the header, and only while there is a list:
  // an empty page keeps its one button in the empty state, as before.
  const listed = data !== undefined && data.length > 0;

  return (
    <PageFrame
      title={t('environments.title')}
      description={t(mayWrite ? 'environments.description' : 'roles.environmentsDescription')}
      count={
        listed ? (
          <PageCount data-testid="environments-count">
            {t('environments.count', { count: data.length })}
          </PageCount>
        ) : undefined
      }
      actions={
        !listed ? undefined : mayWrite ? (
          <Button
            variant="primary"
            icon={<Plus className="size-3.5" aria-hidden="true" />}
            onClick={() => setOpen({ mode: 'add' })}
            data-testid="environment-add"
          >
            {t('environments.add')}
          </Button>
        ) : (
          <SharedReadOnlyNote />
        )
      }
    >
      {data === undefined ? (
        isError ? (
          <ErrorState
            compact
            title={t('environments.loadError')}
            description={readFailureText(error).summary}
            detail={readFailureText(error).detail ?? undefined}
            actions={
              <Button loading={isFetching} onClick={() => void refetch()}>
                {t('common.retry')}
              </Button>
            }
          />
        ) : (
          <div
            role="status"
            aria-label={t('environments.loading')}
            className="flex flex-col gap-3"
            data-testid="environments-loading"
          >
            {/* The size and the corners of the cards that are coming. */}
            <Skeleton className="h-36 w-full rounded-md" />
            <Skeleton className="h-36 w-full rounded-md" />
          </div>
        )
      ) : data.length === 0 ? (
        <EmptyState
          align="start"
          icon={<Server aria-hidden="true" />}
          title={t('environments.emptyTitle')}
          description={mayWrite ? t('environments.emptyBody') : <SharedReadOnlyNote inline />}
          actions={
            mayWrite ? (
              <Button
                variant="primary"
                icon={<Plus className="size-3.5" aria-hidden="true" />}
                onClick={() => setOpen({ mode: 'add' })}
                data-testid="environment-add"
              >
                {t('environments.add')}
              </Button>
            ) : undefined
          }
        />
      ) : (
        <section className="min-w-0" aria-label={t('environments.listLabel')}>
          <ul className="flex min-w-0 flex-col gap-3" data-testid="environments-list">
            {data.map((environment) => (
              <EnvironmentRow
                key={environment.id}
                environment={environment}
                others={data.filter((other) => other.id !== environment.id)}
                mayWrite={mayWrite}
                onEdit={() => setOpen({ mode: 'edit', id: environment.id })}
                onRemove={() => setOpen({ mode: 'remove', id: environment.id })}
              />
            ))}
          </ul>
        </section>
      )}
      {open?.mode === 'add' ? <EnvironmentDialog environment={null} onClose={close} /> : null}
      {open?.mode === 'edit' && target ? (
        <EnvironmentDialog key={target.id} environment={target} onClose={close} />
      ) : null}
      {open?.mode === 'remove' && target ? (
        <RemoveDialog key={target.id} environment={target} onClose={close} />
      ) : null}
    </PageFrame>
  );
}
