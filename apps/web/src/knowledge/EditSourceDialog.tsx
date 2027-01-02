import {
  KNOWLEDGE_SCOPE_PATTERN,
  type KnowledgeLogicalArea,
  type KnowledgeSource,
  type SourceContentPolicy,
} from '@studio/contracts';
import { useId, useState, type FormEvent } from 'react';
import {
  knowledgeApi,
  profileRefusalReason,
  type UpdateKnowledgeSourceInput,
} from '../api/knowledge';
import { readFailureLine } from '../api/readFailure';
import { Badge, Button, Dialog, Input } from '../ds';
import { t } from '../i18n';
import { SOURCE_KIND, type KnowledgeCodeDocs } from './labels';
import { AreaField, CodeDocsField, MaskField, PolicyField } from './SourceFields';

export interface EditDraft {
  name: string;
  scope: string;
  area: KnowledgeLogicalArea;
  contentPolicy: SourceContentPolicy;
  maskSecrets: boolean;
  maskPersonalData: boolean;
  codeDocs: KnowledgeCodeDocs;
}

type Field = 'name' | 'scope' | 'form';
type Errors = Partial<Record<Field, string>>;

export function editDraftOf(source: KnowledgeSource): EditDraft {
  return {
    name: source.name,
    scope: source.scope,
    area: source.area,
    contentPolicy: source.contentPolicy,
    maskSecrets: source.options.maskSecrets,
    maskPersonalData: source.options.maskPersonalData,
    codeDocs: source.options.codeDocs,
  };
}

/** The bank a source would land in (`knowledgeBankId`): shown, the server derives it. */
export const bankOf = (prefix: string, scope: string, policy: SourceContentPolicy) =>
  `${prefix}-${scope}${policy === 'local_only' ? '-local' : ''}`;

/**
 * What a PATCH carries: only what changed (kind, location and collection never change). The
 * options go whole, as the card's switches send them; a `git` source keeps `local_only` and is
 * the only one whose `codeDocs` is sent changed. `body: null`: nothing to save.
 */
export function toUpdateInput(
  source: KnowledgeSource,
  draft: EditDraft,
): { ok: true; body: UpdateKnowledgeSourceInput | null } | { ok: false; errors: Errors } {
  const errors: Errors = {};
  const name = draft.name.trim();
  const scope = draft.scope.trim();
  if (name === '') errors.name = t('knowledge.add.errors.name');
  if (!KNOWLEDGE_SCOPE_PATTERN.test(scope)) errors.scope = t('knowledge.add.errors.scope');
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  const git = source.kind === 'git';
  const options = {
    ...source.options,
    maskSecrets: draft.maskSecrets,
    maskPersonalData: draft.maskPersonalData,
    ...(git ? { codeDocs: draft.codeDocs } : {}),
  };
  const optionsChanged =
    options.maskSecrets !== source.options.maskSecrets ||
    options.maskPersonalData !== source.options.maskPersonalData ||
    options.codeDocs !== source.options.codeDocs;
  const body: UpdateKnowledgeSourceInput = {
    ...(name !== source.name ? { name } : {}),
    ...(scope !== source.scope ? { scope } : {}),
    ...(draft.area !== source.area ? { area: draft.area } : {}),
    ...(!git && draft.contentPolicy !== source.contentPolicy
      ? { contentPolicy: draft.contentPolicy }
      : {}),
    ...(optionsChanged ? { options } : {}),
  };
  return { ok: true, body: Object.keys(body).length === 0 ? null : body };
}

/** A refusal about the profile in the server's own words; the rest the shared way. */
export function updateFailureText(cause: unknown): string {
  return profileRefusalReason(cause) ?? `${t('knowledge.edit.failed')}\n${readFailureLine(cause)}`;
}

export interface EditSourceDialogProps {
  source: KnowledgeSource;
  bankPrefix: string;
  onClose(): void;
  onSaved(source: KnowledgeSource): void;
  /** K-317: code and code-derived content may go through Claude (from the health). */
  codeExternal?: boolean;
}

/**
 * Edits a source in place (`PATCH /api/knowledge/sources/:id`): name, access scope, area,
 * content policy (not for `git`: always `local_only`), masking and, for `git`, code documents.
 * Kind, location and collection are fixed (document ids are made from them). A refusal (409 a
 * run is going, 403 …) is told with the shared failure text and the dialog stays open.
 */
export function EditSourceDialog({
  source,
  bankPrefix,
  onClose,
  onSaved,
  codeExternal = false,
}: EditSourceDialogProps) {
  const formId = useId();
  const [draft, setDraft] = useState<EditDraft>(() => editDraftOf(source));
  const [errors, setErrors] = useState<Errors>({});
  const [saving, setSaving] = useState(false);
  const git = source.kind === 'git';
  const policy = git ? 'local_only' : draft.contentPolicy;
  const scope = draft.scope.trim();
  const nextBank = bankOf(bankPrefix, scope || '…', policy);
  const moves = KNOWLEDGE_SCOPE_PATTERN.test(scope) && nextBank !== source.bank;
  const pending = toUpdateInput(source, draft);
  const unchanged = pending.ok && pending.body === null;

  const change = (patch: Partial<EditDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setErrors({});
  };

  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    const input = toUpdateInput(source, draft);
    if (!input.ok) return setErrors(input.errors);
    if (input.body === null) return onClose();
    setSaving(true);
    try {
      onSaved(await knowledgeApi.sources.update(source.id, input.body));
      onClose();
    } catch (cause) {
      setErrors({ form: updateFailureText(cause) });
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
      title={t('knowledge.edit.title')}
      description={t('knowledge.edit.description')}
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
            disabled={unchanged}
            data-testid="knowledge-edit-save"
          >
            {t('knowledge.edit.save')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        noValidate
        // K-467: as in the add dialog (hairlines to the dialog's edges, a container for the chips).
        className="@container -mx-5 flex max-h-[calc(100dvh-13rem)] flex-col gap-4 overflow-y-auto border-y border-line-subtle px-5 py-4"
        onSubmit={(event) => void save(event)}
        data-testid="knowledge-edit-form"
        data-source-id={source.id}
      >
        <p className="flex flex-wrap items-center gap-2 text-sm text-fg-body">
          <Badge>{t(SOURCE_KIND[source.kind].labelKey)}</Badge>
          {source.location.type === 'jira_connection' ? null : (
            <span
              className="min-w-0 font-mono text-xs wrap-anywhere text-fg-secondary"
              data-testid="knowledge-edit-location"
            >
              {source.location.path}
            </span>
          )}
        </p>
        <Input
          label={t('knowledge.add.name')}
          value={draft.name}
          maxLength={120}
          error={errors.name}
          disabled={saving}
          autoComplete="off"
          onChange={(event) => change({ name: event.target.value })}
          data-testid="knowledge-edit-name"
        />
        <Input
          label={t('knowledge.sources.accessScope')}
          value={draft.scope}
          maxLength={40}
          hint={t('knowledge.add.scopeHint', { bank: nextBank })}
          error={errors.scope}
          disabled={saving}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          className="font-mono"
          onChange={(event) => change({ scope: event.target.value })}
          data-testid="knowledge-edit-scope"
        />
        <AreaField
          value={draft.area}
          onChange={(area) => change({ area })}
          disabled={saving}
          prefix="knowledge-edit"
        />
        <PolicyField
          kind={source.kind}
          value={policy}
          onChange={(contentPolicy) => change({ contentPolicy })}
          disabled={saving}
          error={undefined}
          prefix="knowledge-edit"
          codeExternal={codeExternal}
        />
        {moves ? (
          <p className="text-xs text-pretty text-warning" data-testid="knowledge-edit-bank-move">
            {t('knowledge.edit.bankMove', { from: source.bank, to: nextBank })}
          </p>
        ) : null}
        {git ? (
          <CodeDocsField
            value={draft.codeDocs}
            onChange={(codeDocs) => change({ codeDocs })}
            disabled={saving}
            prefix="knowledge-edit"
          />
        ) : null}
        <MaskField
          value={{ maskSecrets: draft.maskSecrets, maskPersonalData: draft.maskPersonalData }}
          onChange={(mask) => change(mask)}
          disabled={saving}
          prefix="knowledge-edit"
        />
        {errors.form ? (
          <p
            role="alert"
            className="text-sm whitespace-pre-line text-failure"
            data-testid="knowledge-edit-error"
          >
            {errors.form}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
