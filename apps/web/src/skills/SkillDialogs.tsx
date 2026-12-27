import { DefinitionName, type SkillDetail, type SkillSummary } from '@studio/contracts';
import { useId, useRef, useState, type FormEvent } from 'react';
import { conflictKind } from '../api/conflict';
import { applySkillDetail, definitionKeys } from '../api/definitionQueries';
import { queryClient } from '../api/queries';
import { skillsApi, type SkillEditOpInput } from '../api/skills';
import { Button, Dialog, Input, Textarea } from '../ds';
import { t } from '../i18n';
import { describeFailure, type Failure } from './errors';
import { IssueList } from './parts';
import { readImportFile, type ImportPayload } from './transfer';
import type { DefinitionIssue } from '@studio/contracts';

/** Failure of a dialog action, announced when it appears. */
function FailureNote({ failure, testId }: { failure: Failure | null; testId: string }) {
  if (failure === null) return null;
  return (
    <div
      role="alert"
      data-testid={testId}
      className="rounded-sm border border-line bg-failure-soft px-3 py-2 text-sm text-fg"
    >
      <p className="font-medium">{failure.message}</p>
      {failure.details.length > 0 ? (
        <ul className="mt-1 list-disc pl-4 text-fg-body">
          {failure.details.map((detail, index) => (
            <li key={index} className="break-words">
              {detail}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

const nameError = (name: string): string | undefined =>
  name === '' || DefinitionName.safeParse(name).success ? undefined : t('skills.name.invalid');

/** Plain YAML scalars that would not be read back as the same string. */
const YAML_WORDS = new Set(['true', 'false', 'null', 'yes', 'no', 'on', 'off', 'y', 'n']);

/**
 * The smallest file a new skill can start from: front matter with the (already validated) name
 * and nothing else. Title, description and the first section are then written into it by the
 * server through edit operations, like every other change.
 */
export function seedMarkdown(name: string): string {
  const scalar = /^[a-z][a-z0-9-]*$/.test(name) && !YAML_WORDS.has(name) ? name : `"${name}"`;
  return `---\nname: ${scalar}\ndescription: ${scalar}\n---\n`;
}

export function NewSkillDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  onCreated(detail: SkillDetail): void;
}) {
  const formId = useId();
  const [name, setName] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [purpose, setPurpose] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [issues, setIssues] = useState<DefinitionIssue[]>([]);
  const [taken, setTaken] = useState<string | null>(null);

  const invalidName = nameError(name);
  const ready = name !== '' && !invalidName && description.trim() !== '' && purpose.trim() !== '';

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setFailure(null);
    setIssues([]);
    setTaken(null);
    try {
      const ops: SkillEditOpInput[] = [
        { op: 'set_metadata', field: 'description', value: description.trim() },
        ...(title.trim() === ''
          ? []
          : [{ op: 'set_metadata', field: 'title', value: title.trim() } as const]),
        {
          op: 'add_section',
          kind: 'purpose',
          heading: t('skills.sectionKind.purpose'),
          markdown: purpose,
        },
      ];
      const preview = await skillsApi.previewEdit(seedMarkdown(name), ops);
      if (!preview.valid) {
        setIssues(preview.issues);
        setFailure({ message: t('skills.new.invalid'), details: [] });
        return;
      }
      const created = await skillsApi.create({ markdown: preview.markdown });
      applySkillDetail(created);
      onCreated(created);
    } catch (error) {
      if (conflictKind(error) === 'name_conflict') setTaken(name);
      else setFailure(describeFailure(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('skills.new.title')}
      description={t('skills.new.body')}
      closeLabel={t('common.close')}
      footer={
        <>
          <Button onClick={() => onOpenChange(false)} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="primary"
            disabled={!ready}
            loading={busy}
            data-testid="new-skill-submit"
          >
            {t('skills.new.submit')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        onSubmit={(event) => void submit(event)}
        className="flex flex-col gap-3"
        data-testid="new-skill-form"
      >
        <Input
          label={t('skills.fields.name')}
          hint={t('skills.name.hint')}
          error={taken === name && name !== '' ? t('skills.conflict.name_conflict') : invalidName}
          value={name}
          onChange={(event) => setName(event.target.value.trim())}
          maxLength={64}
          className="font-mono"
          autoComplete="off"
          spellCheck={false}
          required
        />
        <Input
          label={t('skills.fields.title')}
          hint={t('skills.new.titleHint')}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          maxLength={120}
        />
        <Textarea
          label={t('skills.fields.description')}
          hint={t('skills.fields.descriptionHint')}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          maxLength={1024}
          rows={2}
          required
        />
        <Textarea
          label={t('skills.new.purpose')}
          hint={t('skills.new.purposeHint')}
          value={purpose}
          onChange={(event) => setPurpose(event.target.value)}
          rows={3}
          required
        />
        <FailureNote failure={failure} testId="new-skill-error" />
        <IssueList issues={issues} />
      </form>
    </Dialog>
  );
}

export function DuplicateSkillDialog({
  skill,
  onOpenChange,
  onDuplicated,
}: {
  /** The skill to copy; null keeps the dialog closed. */
  skill: SkillSummary | null;
  onOpenChange(open: boolean): void;
  onDuplicated(detail: SkillDetail): void;
}) {
  return (
    <Dialog
      open={skill !== null}
      onOpenChange={onOpenChange}
      title={t('skills.duplicate.title')}
      description={
        skill === null
          ? undefined
          : skill.source === 'builtin'
            ? t('skills.duplicate.bodyBuiltin', { title: skill.title })
            : t('skills.duplicate.body', { title: skill.title })
      }
      closeLabel={t('common.close')}
    >
      {skill === null ? null : (
        <DuplicateForm
          key={skill.name}
          skill={skill}
          onCancel={() => onOpenChange(false)}
          onDuplicated={onDuplicated}
        />
      )}
    </Dialog>
  );
}

function DuplicateForm({
  skill,
  onCancel,
  onDuplicated,
}: {
  skill: SkillSummary;
  onCancel(): void;
  onDuplicated(detail: SkillDetail): void;
}) {
  const [name, setName] = useState(`${skill.name}-kopya`.slice(0, 64));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [taken, setTaken] = useState<string | null>(null);
  const invalidName = nameError(name);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (name === '' || invalidName) return;
    setBusy(true);
    setFailure(null);
    try {
      const copy = await skillsApi.duplicate(skill.name, name);
      applySkillDetail(copy);
      onDuplicated(copy);
    } catch (error) {
      if (conflictKind(error) === 'name_conflict') setTaken(name);
      else setFailure(describeFailure(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(event) => void submit(event)}
      className="flex flex-col gap-3"
      data-testid="duplicate-form"
    >
      <Input
        label={t('skills.duplicate.nameLabel')}
        hint={t('skills.name.hint')}
        error={taken === name ? t('skills.conflict.name_conflict') : invalidName}
        value={name}
        onChange={(event) => setName(event.target.value.trim())}
        maxLength={64}
        className="font-mono"
        autoComplete="off"
        spellCheck={false}
        required
      />
      <FailureNote failure={failure} testId="duplicate-error" />
      <div className="flex justify-end gap-2 pt-2">
        <Button onClick={onCancel} disabled={busy}>
          {t('common.cancel')}
        </Button>
        <Button
          type="submit"
          variant="primary"
          disabled={name === '' || invalidName !== undefined}
          loading={busy}
          data-testid="duplicate-submit"
        >
          {t('skills.duplicate.submit')}
        </Button>
      </div>
    </form>
  );
}

export function DeleteSkillDialog({
  skill,
  onOpenChange,
  onDeleted,
}: {
  skill: SkillSummary | null;
  onOpenChange(open: boolean): void;
  onDeleted(name: string): void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);

  const remove = async () => {
    if (skill === null) return;
    setBusy(true);
    setFailure(null);
    try {
      await skillsApi.remove(skill.name);
      queryClient.removeQueries({ queryKey: definitionKeys.skill(skill.name) });
      void queryClient.invalidateQueries({ queryKey: definitionKeys.skillLists });
      void queryClient.invalidateQueries({ queryKey: definitionKeys.agents });
      onDeleted(skill.name);
    } catch (error) {
      setFailure(describeFailure(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={skill !== null}
      onOpenChange={(open) => {
        if (!open) setFailure(null);
        onOpenChange(open);
      }}
      title={t('skills.delete.title')}
      description={skill === null ? undefined : t('skills.delete.body', { title: skill.title })}
      closeLabel={t('common.close')}
      footer={
        <>
          <Button onClick={() => onOpenChange(false)} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button
            variant="danger"
            loading={busy}
            onClick={() => void remove()}
            data-testid="delete-accept"
          >
            {t('skills.delete.accept')}
          </Button>
        </>
      }
    >
      {skill !== null && skill.assignedAgents.length > 0 ? (
        <p className="text-sm text-warning" data-testid="delete-assigned">
          {t('skills.delete.assigned', { agents: skill.assignedAgents.join(', ') })}
        </p>
      ) : null}
      <FailureNote failure={failure} testId="delete-error" />
    </Dialog>
  );
}

interface ImportConflict {
  kind: 'name_conflict' | 'version_conflict';
  payload: ImportPayload;
}

export function ImportSkillDialog({
  open,
  onOpenChange,
  onImported,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  onImported(detail: SkillDetail): void;
}) {
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [fileName, setFileName] = useState<string | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [conflict, setConflict] = useState<ImportConflict | null>(null);
  const [newName, setNewName] = useState('');
  const invalidName = nameError(newName);

  const reset = () => {
    setFailure(null);
    setConflict(null);
    setFileName(null);
    setNewName('');
  };

  const send = async (
    payload: ImportPayload,
    resolution?: { onConflict: 'rename'; newName: string } | { onConflict: 'new_revision' },
  ) => {
    setBusy(true);
    setFailure(null);
    try {
      const imported = await skillsApi.import({ ...payload, ...resolution });
      applySkillDetail(imported);
      reset();
      onImported(imported);
    } catch (error) {
      const kind = conflictKind(error);
      if ((kind === 'name_conflict' || kind === 'version_conflict') && !resolution)
        setConflict({ kind, payload });
      else setFailure(describeFailure(error));
    } finally {
      setBusy(false);
    }
  };

  const choose = async (file: File | undefined) => {
    if (!file) return;
    reset();
    setFileName(file.name);
    const result = await readImportFile(file);
    // The same file can be chosen again after it has been fixed.
    if (input.current) input.current.value = '';
    if (!result.ok) {
      setFailure({ message: result.message, details: [] });
      return;
    }
    await send(result.payload);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
      title={t('skills.import.title')}
      description={t('skills.import.body')}
      closeLabel={t('common.close')}
      footer={
        <Button onClick={() => onOpenChange(false)} disabled={busy}>
          {t('common.close')}
        </Button>
      }
    >
      <div className="flex flex-col gap-3" data-testid="import-dialog">
        <div className="flex flex-col gap-1.5">
          <label htmlFor={inputId} className="text-xs font-medium text-fg-secondary">
            {t('skills.import.fileLabel')}
          </label>
          <input
            ref={input}
            id={inputId}
            type="file"
            accept=".md,.markdown,.json,text/markdown,application/json"
            disabled={busy}
            onChange={(event) => void choose(event.target.files?.[0])}
            className="text-sm text-fg-body file:mr-3 file:h-8 file:rounded-sm file:border file:border-line file:bg-panel file:px-3 file:text-sm file:font-medium file:text-fg"
            data-testid="import-file"
          />
          <p className="text-xs text-fg-muted">{t('skills.import.fileHint')}</p>
        </div>
        {busy ? (
          <p className="text-sm text-fg-secondary" role="status">
            {t('skills.import.working', { file: fileName ?? '' })}
          </p>
        ) : null}
        {failure !== null ? (
          <>
            <FailureNote failure={failure} testId="import-error" />
            <p className="text-sm text-fg-secondary">{t('skills.import.untouched')}</p>
          </>
        ) : null}
        {conflict !== null ? (
          <div
            role="alert"
            className="flex flex-col gap-3 rounded-sm border border-line bg-warning-soft px-3 py-2.5"
            data-testid="import-conflict"
            data-kind={conflict.kind}
          >
            <p className="text-sm font-medium text-fg">
              {t(`skills.import.conflict.${conflict.kind}`)}
            </p>
            <form
              className="flex items-end gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (newName !== '' && !invalidName)
                  void send(conflict.payload, { onConflict: 'rename', newName });
              }}
            >
              <div className="min-w-0 flex-1">
                <Input
                  label={t('skills.import.renameLabel')}
                  error={invalidName}
                  value={newName}
                  onChange={(event) => setNewName(event.target.value.trim())}
                  maxLength={64}
                  className="font-mono"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                />
              </div>
              <Button
                type="submit"
                disabled={busy || newName === '' || invalidName !== undefined}
                data-testid="import-rename"
              >
                {t('skills.import.rename')}
              </Button>
            </form>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 flex-1 basis-48 text-sm text-pretty text-fg-body">
                {t('skills.import.newRevisionBody')}
              </p>
              <Button
                disabled={busy}
                onClick={() => void send(conflict.payload, { onConflict: 'new_revision' })}
                data-testid="import-new-revision"
              >
                {t('skills.import.newRevision')}
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}
