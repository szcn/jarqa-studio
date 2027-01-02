import type { AgentDetail } from '@studio/contracts';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { agentsApi } from '../api/agents';
import { applyAgentDetail } from '../api/definitionQueries';
import { Button, Input, Panel, Textarea } from '../ds';
import { t } from '../i18n';
import { blankDefinition, describeFailure, isValidId, suggestId, type WriteFailure } from './model';
import { FailureNotice } from './parts';

function idError(id: string, touched: boolean): string | undefined {
  if (!touched || id === '') return undefined;
  return isValidId(id) ? undefined : t('agents.form.idInvalid');
}

/**
 * Creates an agent from four fields. The interface sends a structured definition; the server
 * writes the `AGENT.md`. Everything else is filled in the editor afterwards.
 */
export function CreateAgentForm({
  onCreated,
  onCancel,
}: {
  onCreated(detail: AgentDetail): void;
  onCancel(): void;
}) {
  const [name, setName] = useState('');
  const [id, setId] = useState('');
  // Until the user types an id of their own, it follows the name.
  const [idTouched, setIdTouched] = useState(false);
  const [role, setRole] = useState('');
  const [description, setDescription] = useState('');
  const [instructions, setInstructions] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  useEffect(() => nameRef.current?.focus(), []);

  const effectiveId = idTouched ? id : suggestId(name);
  const ready =
    name.trim() !== '' &&
    role.trim() !== '' &&
    description.trim() !== '' &&
    instructions.trim() !== '' &&
    isValidId(effectiveId);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      const detail = await agentsApi.create({
        definition: blankDefinition({ id: effectiveId, name, role, description, instructions }),
      });
      applyAgentDetail(detail);
      onCreated(detail);
    } catch (error) {
      setFailure(describeFailure(error));
      setBusy(false);
    }
  }

  return (
    <Panel title={t('agents.create.title')} data-testid="agent-create-form">
      <form className="flex flex-col gap-4" onSubmit={(event) => void submit(event)}>
        <p className="text-sm text-pretty text-fg-secondary">{t('agents.create.body')}</p>
        <div className="grid grid-cols-1 gap-4 @2xl:grid-cols-2">
          <Input
            ref={nameRef}
            label={t('agents.form.name')}
            value={name}
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
            data-testid="agent-create-name"
          />
          <Input
            label={t('agents.form.id')}
            hint={t('agents.form.idHint')}
            error={idError(effectiveId, idTouched || name !== '')}
            value={effectiveId}
            maxLength={64}
            spellCheck={false}
            autoCapitalize="none"
            className="font-mono"
            onChange={(event) => {
              setIdTouched(true);
              setId(event.target.value);
            }}
            data-testid="agent-create-id"
          />
        </div>
        <Input
          label={t('agents.form.role')}
          hint={t('agents.form.roleHint')}
          value={role}
          maxLength={200}
          onChange={(event) => setRole(event.target.value)}
          data-testid="agent-create-role"
        />
        <Textarea
          label={t('agents.form.description')}
          hint={t('agents.form.descriptionHint')}
          value={description}
          maxLength={600}
          rows={2}
          onChange={(event) => setDescription(event.target.value)}
          data-testid="agent-create-description"
        />
        <Textarea
          label={t('agents.editor.instructions')}
          hint={t('agents.create.instructionsHint')}
          value={instructions}
          rows={4}
          className="font-mono"
          onChange={(event) => setInstructions(event.target.value)}
          data-testid="agent-create-instructions"
        />
        {failure ? <FailureNotice failure={failure} testId="agent-create-error" /> : null}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button type="button" onClick={onCancel} data-testid="agent-create-cancel">
            {t('common.cancel')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={!ready}
            loading={busy}
            data-testid="agent-create-submit"
          >
            {t('agents.create.submit')}
          </Button>
        </div>
      </form>
    </Panel>
  );
}

/** Asks for the id of the copy, then duplicates. Works for built-in agents as well. */
export function DuplicateAgentForm({
  sourceId,
  sourceName,
  onDuplicated,
  onCancel,
}: {
  sourceId: string;
  sourceName: string;
  onDuplicated(detail: AgentDetail): void;
  onCancel(): void;
}) {
  const [id, setId] = useState(`${sourceId}-kopya`.slice(0, 64));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!isValidId(id) || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      const detail = await agentsApi.duplicate(sourceId, id);
      applyAgentDetail(detail);
      onDuplicated(detail);
    } catch (error) {
      setFailure(describeFailure(error));
      setBusy(false);
    }
  }

  return (
    <form
      className="flex max-w-xl flex-col gap-3 rounded-sm border border-line bg-panel px-3 py-3"
      onSubmit={(event) => void submit(event)}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onCancel();
        }
      }}
      data-testid="agent-duplicate-form"
    >
      <p className="text-sm text-pretty text-fg-body">
        {t('agents.duplicate.body', { name: sourceName })}
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1 basis-64">
          <Input
            ref={inputRef}
            label={t('agents.duplicate.idLabel')}
            hint={t('agents.form.idHint')}
            error={idError(id, true)}
            value={id}
            maxLength={64}
            spellCheck={false}
            autoCapitalize="none"
            className="font-mono"
            onChange={(event) => setId(event.target.value)}
            data-testid="agent-duplicate-id"
          />
        </div>
      </div>
      {failure ? <FailureNotice failure={failure} testId="agent-duplicate-error" /> : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button type="button" size="sm" onClick={onCancel} data-testid="agent-duplicate-cancel">
          {t('common.cancel')}
        </Button>
        <Button
          type="submit"
          size="sm"
          variant="primary"
          disabled={!isValidId(id)}
          loading={busy}
          data-testid="agent-duplicate-submit"
        >
          {t('agents.duplicate.submit')}
        </Button>
      </div>
    </form>
  );
}
