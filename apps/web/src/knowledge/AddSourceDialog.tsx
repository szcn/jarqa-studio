import {
  KNOWLEDGE_SCOPE_PATTERN,
  KnowledgeCollection,
  type KnowledgeLogicalArea,
  type KnowledgeSource,
  type KnowledgeSourceKind,
  type KnowledgeSourceListResponse,
  type SourceContentPolicy,
} from '@studio/contracts';
import { useId, useState, type FormEvent } from 'react';
import { ApiClientError } from '../api/client';
import {
  knowledgeApi,
  profileRefusalReason,
  type CreateKnowledgeSourceInput,
} from '../api/knowledge';
import { readFailureLine } from '../api/readFailure';
import { Button, Dialog, Input } from '../ds';
import { SetupNote } from '../deploy/SetupNote';
import { t, type MessageKey } from '../i18n';
import {
  DUMP_FILE,
  radioLabelNoted,
  radioLabelTall,
  SOURCE_KIND,
  type KnowledgeCodeDocs,
} from './labels';
import { AreaField, CodeDocsField, FieldError, MaskField, PolicyField } from './SourceFields';

type PathLocation = 'directory' | 'dump';

export interface Draft {
  kind: KnowledgeSourceKind | null;
  name: string;
  root: string | null;
  subPath: string;
  /** Typed whole when there is no root to start from (a Markdown install without roots). */
  path: string;
  collection: string;
  scope: string;
  area: KnowledgeLogicalArea;
  /** No default (K-183): the owner picks it for every source. A `git` source ignores it. */
  contentPolicy: SourceContentPolicy | null;
  maskSecrets: boolean;
  maskPersonalData: boolean;
  /** `git` only (K-202). */
  codeDocs: KnowledgeCodeDocs;
}

type Field = 'kind' | 'name' | 'path' | 'collection' | 'scope' | 'contentPolicy' | 'form';
type Errors = Partial<Record<Field, string>>;

type SourceList = Pick<
  KnowledgeSourceListResponse,
  'adapters' | 'roots' | 'dumpRoots' | 'gitRoots' | 'bankPrefix'
>;

const needsCollection = (kind: KnowledgeSourceKind | null) => kind === 'markdown' || kind === 'git';

/** The path-based location this server reads a kind from; null when there is none (yet). */
export function pathLocationOf(
  adapters: KnowledgeSourceListResponse['adapters'],
  kind: KnowledgeSourceKind | null,
): PathLocation | null {
  const adapter = adapters.find((entry) => entry.kind === kind && entry.available);
  return (
    adapter?.locations.find((type): type is PathLocation => type !== 'jira_connection') ?? null
  );
}

/**
 * The allowed roots a kind's location lies under: Markdown `roots`, Git `gitRoots` (K-200, a
 * list of its own), dumps `dumpRoots` (K-196).
 */
export function rootsOf(list: SourceList, kind: KnowledgeSourceKind | null): readonly string[] {
  if (kind === 'git') return list.gitRoots;
  if (kind === 'jira' || kind === 'confluence') return list.dumpRoots;
  return list.roots;
}

export type KindState =
  | { usable: true; location: PathLocation }
  | { usable: false; reason: 'not_yet' | 'no_git_roots' | 'no_dump_roots' };

/**
 * Whether a kind can be picked here. No adapter: "henüz yok". Git with no `gitRoots`: every git
 * source would be refused (403), so it is off and says why; a dump with no `dumpRoots` the same.
 * A Markdown install without roots keeps the typed path (the server checks it).
 */
export function kindState(list: SourceList, kind: KnowledgeSourceKind): KindState {
  const location = pathLocationOf(list.adapters, kind);
  if (location === null) return { usable: false, reason: 'not_yet' };
  if (kind === 'git' && list.gitRoots.length === 0)
    return { usable: false, reason: 'no_git_roots' };
  if (location === 'dump' && list.dumpRoots.length === 0)
    return { usable: false, reason: 'no_dump_roots' };
  return { usable: true, location };
}

/**
 * The kind the dialog opens on: Markdown when it can be picked (the cheapest, and no company dump
 * is picked by accident), otherwise the first usable kind in the server's order.
 */
export function defaultKind(list: SourceList): KnowledgeSourceKind | null {
  if (kindState(list, 'markdown').usable) return 'markdown';
  return list.adapters.find((adapter) => kindState(list, adapter.kind).usable)?.kind ?? null;
}

const UNUSABLE: Record<Exclude<KindState, { usable: true }>['reason'], MessageKey> = {
  not_yet: 'knowledge.add.notYet',
  no_git_roots: 'knowledge.add.noGitRoots',
  no_dump_roots: 'knowledge.add.noDumpRoots',
};

/** Root + optional sub-directory, `/` separated, without `.`/`..` games (the server checks, too). */
export function joinPath(root: string, subPath: string): string {
  const parts = subPath
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part !== '' && part !== '.');
  return [root.replace(/\/+$/, ''), ...parts].join('/');
}

/** The location path the draft names: an allowed root and a sub-directory, or the typed path. */
export function draftPath(draft: Draft): string {
  return draft.root !== null ? joinPath(draft.root, draft.subPath) : draft.path.trim();
}

/** What is sent, or the errors that keep it from being sent. */
export function toCreateInput(
  draft: Draft,
  location: PathLocation | null,
): { ok: true; body: CreateKnowledgeSourceInput } | { ok: false; errors: Errors } {
  const errors: Errors = {};
  const name = draft.name.trim();
  const scope = draft.scope.trim();
  const collection = draft.collection.trim();
  if (draft.kind === null || location === null) errors.kind = t('knowledge.add.errors.kind');
  if (name === '') errors.name = t('knowledge.add.errors.name');
  // A dump is always one of the dump roots (plus a sub-directory): never a typed path.
  if (location === 'dump' && draft.root === null) errors.path = t('knowledge.add.errors.path');
  const path = draftPath(draft);
  if (!path.startsWith('/') || path.split('/').includes('..'))
    errors.path = t('knowledge.add.errors.path');
  if (needsCollection(draft.kind) && !KnowledgeCollection.safeParse(collection).success)
    errors.collection = t('knowledge.add.errors.collection');
  if (!KNOWLEDGE_SCOPE_PATTERN.test(scope)) errors.scope = t('knowledge.add.errors.scope');
  const git = draft.kind === 'git';
  const contentPolicy = git ? 'local_only' : draft.contentPolicy;
  if (contentPolicy === null) errors.contentPolicy = t('knowledge.add.errors.contentPolicy');
  if (Object.keys(errors).length > 0 || draft.kind === null || location === null || !contentPolicy)
    return { ok: false, errors };
  return {
    ok: true,
    body: {
      kind: draft.kind,
      name,
      location: { type: location, path },
      ...(needsCollection(draft.kind) ? { collection } : {}),
      scope,
      area: draft.area,
      contentPolicy,
      options: {
        maskSecrets: draft.maskSecrets,
        maskPersonalData: draft.maskPersonalData,
        ...(git ? { codeDocs: draft.codeDocs } : {}),
      },
    },
  };
}

/** Why the server refused, on the field it is about; everything else is told the shared way. */
export function createErrors(cause: unknown): Errors {
  const told = { form: `${t('knowledge.add.errors.failed')}\n${readFailureLine(cause)}` };
  if (!(cause instanceof ApiClientError) || cause.kind !== 'api') return told;
  const refusal = profileRefusalReason(cause);
  if (refusal !== null) return { contentPolicy: refusal };
  if (
    cause.serverCode === 'knowledge_location_forbidden' ||
    cause.serverCode === 'knowledge_location_unsupported' ||
    cause.serverCode === 'knowledge_source_unavailable'
  )
    return { path: cause.message };
  if (cause.serverCode === 'knowledge_adapter_missing') return { kind: cause.message };
  if (cause.code === 'conflict') return { collection: cause.message };
  return told;
}

export interface AddSourceDialogProps {
  /** Adapters and allowed roots, from the source list. */
  list: SourceList;
  onClose(): void;
  onCreated(source: KnowledgeSource): void;
  /** K-317: code and code-derived content may go through Claude (from the health). */
  codeExternal?: boolean;
}

const ROOT_LEGEND: Record<KnowledgeSourceKind, MessageKey> = {
  markdown: 'knowledge.add.root',
  git: 'knowledge.add.gitRoot',
  jira: 'knowledge.add.dumpRoot',
  confluence: 'knowledge.add.dumpRoot',
};
const SUB_PATH_HINT: Record<KnowledgeSourceKind, MessageKey> = {
  markdown: 'knowledge.add.subPathHint',
  git: 'knowledge.add.gitSubPathHint',
  jira: 'knowledge.add.dumpSubPathHint',
  confluence: 'knowledge.add.dumpSubPathHint',
};

/**
 * Adds a source. Only the kinds this server can read can be picked (the others say why); a
 * location is one of the kind's allowed roots plus an optional sub-directory, never a free path
 * (a dump's file name is the adapter's, shown as it is); the content policy has no default and a
 * Git source's is fixed. Adding imports nothing: the preview comes next.
 */
export function AddSourceDialog({
  list,
  onClose,
  onCreated,
  codeExternal = false,
}: AddSourceDialogProps) {
  const formId = useId();
  const kindName = useId();
  const rootName = useId();
  const firstKind = defaultKind(list);
  const [draft, setDraft] = useState<Draft>({
    kind: firstKind,
    name: '',
    root: rootsOf(list, firstKind)[0] ?? null,
    subPath: '',
    path: '',
    collection: '',
    scope: '',
    area: 'company_general',
    contentPolicy: null,
    maskSecrets: false,
    maskPersonalData: false,
    codeDocs: 'auto',
  });
  const [errors, setErrors] = useState<Errors>({});
  const [saving, setSaving] = useState(false);
  const state = draft.kind === null ? null : kindState(list, draft.kind);
  const location = state?.usable ? state.location : null;
  const roots = rootsOf(list, draft.kind);
  const rooted = location !== null && roots.length > 0;
  const policy = draft.kind === 'git' ? 'local_only' : draft.contentPolicy;
  const dumpFile = location === 'dump' && draft.kind !== null ? DUMP_FILE[draft.kind] : undefined;

  const change = (patch: Partial<Draft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setErrors({});
  };
  const changeKind = (kind: KnowledgeSourceKind) =>
    change({ kind, root: rootsOf(list, kind)[0] ?? null, subPath: '' });

  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    const input = toCreateInput(draft, location);
    if (!input.ok) return setErrors(input.errors);
    setSaving(true);
    try {
      onCreated(await knowledgeApi.sources.create(input.body));
      onClose();
    } catch (cause) {
      setErrors(createErrors(cause));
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
      title={t('knowledge.add.title')}
      description={t('knowledge.add.description')}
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
            data-testid="knowledge-add-save"
          >
            {t('knowledge.add.save')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        noValidate
        // K-467: the fields scroll between two hairlines that run to the dialog's edges, so a
        // field cut by the scroll reads as "more below" and the buttons stand apart. A container,
        // so the option chips can line up in columns when the dialog is at its full width.
        className="@container -mx-5 flex max-h-[calc(100dvh-13rem)] flex-col gap-4 overflow-y-auto border-y border-line-subtle px-5 py-4"
        onSubmit={(event) => void save(event)}
        data-testid="knowledge-add-form"
      >
        <fieldset className="flex min-w-0 flex-col gap-1.5" disabled={saving}>
          <legend className="mb-1.5 text-xs font-medium text-fg-secondary">
            {t('knowledge.add.kind')}
          </legend>
          <div className="grid grid-cols-1 gap-1.5 @sm:grid-cols-2">
            {list.adapters.map((adapter) => {
              const kind = kindState(list, adapter.kind);
              return (
                <label key={adapter.kind} className={radioLabelNoted}>
                  <input
                    type="radio"
                    name={kindName}
                    value={adapter.kind}
                    checked={draft.kind === adapter.kind}
                    disabled={!kind.usable}
                    onChange={() => changeKind(adapter.kind)}
                    className="size-3.5 shrink-0 accent-brand"
                    data-testid={`knowledge-add-kind-${adapter.kind}`}
                    data-available={kind.usable ? 'true' : 'false'}
                    data-reason={kind.usable ? undefined : kind.reason}
                  />
                  {t(SOURCE_KIND[adapter.kind].labelKey)}
                  {kind.usable ? null : (
                    <span className="col-start-2 text-xs text-fg-muted">
                      {t(UNUSABLE[kind.reason])}
                    </span>
                  )}
                </label>
              );
            })}
          </div>
          <FieldError text={errors.kind} testId="knowledge-add-kind-error" />
        </fieldset>
        <Input
          label={t('knowledge.add.name')}
          value={draft.name}
          maxLength={120}
          error={errors.name}
          disabled={saving}
          autoComplete="off"
          onChange={(event) => change({ name: event.target.value })}
          data-testid="knowledge-add-name"
        />
        {rooted && draft.kind !== null ? (
          <fieldset className="flex min-w-0 flex-col gap-1.5" disabled={saving}>
            <legend className="mb-1.5 text-xs font-medium text-fg-secondary">
              {t(ROOT_LEGEND[draft.kind])}
            </legend>
            <div className="flex flex-col gap-1.5">
              {roots.map((root) => (
                <label key={root} className={radioLabelTall}>
                  <input
                    type="radio"
                    name={rootName}
                    value={root}
                    checked={draft.root === root}
                    onChange={() => change({ root })}
                    className="size-3.5 shrink-0 accent-brand"
                    data-testid="knowledge-add-root"
                  />
                  <span className="min-w-0 font-mono text-xs wrap-anywhere">{root}</span>
                </label>
              ))}
            </div>
            {draft.kind === 'markdown' ? (
              <p className="text-xs text-fg-muted">{t('knowledge.markdown.directoryNote')}</p>
            ) : null}
          </fieldset>
        ) : null}
        {rooted && draft.kind !== null ? (
          <Input
            label={t('knowledge.add.subPath')}
            value={draft.subPath}
            maxLength={400}
            hint={t(SUB_PATH_HINT[draft.kind])}
            error={errors.path}
            disabled={saving}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            className="font-mono"
            onChange={(event) => change({ subPath: event.target.value })}
            data-testid="knowledge-add-subpath"
          />
        ) : location === 'directory' ? (
          <Input
            label={t('knowledge.add.path')}
            value={draft.path}
            maxLength={1000}
            hint={t('knowledge.markdown.noDirectories')}
            error={errors.path}
            disabled={saving}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            className="font-mono"
            onChange={(event) => change({ path: event.target.value })}
            data-testid="knowledge-add-path"
          />
        ) : (
          <FieldError text={errors.path} testId="knowledge-add-path-error" />
        )}
        {dumpFile && draft.root !== null ? (
          <div className="flex min-w-0 flex-col gap-1.5">
            <span className="text-xs font-medium text-fg-secondary">
              {t('knowledge.add.dumpFile')}
            </span>
            <output
              className="font-mono text-xs wrap-anywhere text-fg"
              data-testid="knowledge-add-dump-file"
            >
              {`${draftPath(draft)}/${dumpFile}`}
            </output>
            <p className="text-xs text-pretty text-fg-muted">{t('knowledge.add.dumpFileNote')}</p>
          </div>
        ) : null}
        {needsCollection(draft.kind) ? (
          <Input
            label={t(
              draft.kind === 'git' ? 'knowledge.add.repository' : 'knowledge.add.collection',
            )}
            value={draft.collection}
            maxLength={60}
            hint={t(
              draft.kind === 'git'
                ? 'knowledge.add.repositoryHint'
                : 'knowledge.add.collectionHint',
            )}
            error={errors.collection}
            disabled={saving}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            className="font-mono"
            onChange={(event) => change({ collection: event.target.value })}
            data-testid="knowledge-add-collection"
          />
        ) : null}
        <SetupNote capability="localPaths" messageKey="knowledge.add.podPathNote" />
        <Input
          label={t('knowledge.sources.accessScope')}
          value={draft.scope}
          maxLength={40}
          hint={t('knowledge.add.scopeHint', {
            bank: `${list.bankPrefix}-${draft.scope.trim() || '…'}${policy === 'local_only' ? '-local' : ''}`,
          })}
          error={errors.scope}
          disabled={saving}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          className="font-mono"
          onChange={(event) => change({ scope: event.target.value })}
          data-testid="knowledge-add-scope"
        />
        <AreaField
          value={draft.area}
          onChange={(area) => change({ area })}
          disabled={saving}
          prefix="knowledge-add"
        />
        <PolicyField
          kind={draft.kind}
          value={policy}
          onChange={(contentPolicy) => change({ contentPolicy })}
          disabled={saving}
          error={errors.contentPolicy}
          prefix="knowledge-add"
          codeExternal={codeExternal}
        />
        {draft.kind === 'git' ? (
          <CodeDocsField
            value={draft.codeDocs}
            onChange={(codeDocs) => change({ codeDocs })}
            disabled={saving}
            prefix="knowledge-add"
          />
        ) : null}
        <MaskField
          value={{ maskSecrets: draft.maskSecrets, maskPersonalData: draft.maskPersonalData }}
          onChange={(mask) => change(mask)}
          disabled={saving}
          prefix="knowledge-add"
        />
        {errors.form ? (
          <p
            role="alert"
            className="text-sm whitespace-pre-line text-failure"
            data-testid="knowledge-add-error"
          >
            {errors.form}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
