import type { McpConnection } from '@studio/contracts';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { mcpConnectionsApi } from '../../api/mcpConnections';
import { applyMcpConnection, refreshMcpConnections } from '../../api/mcpQueries';
import { Button, Input, Textarea, toast } from '../../ds';
import { SetupNote } from '../../deploy/SetupNote';
import { t } from '../../i18n';
import {
  draftOf,
  MCP_TRANSPORTS,
  saveErrors,
  toSaveInput,
  type McpDraft,
  type McpFieldErrors,
} from './model';

const choiceClass =
  'flex h-8 cursor-pointer items-center gap-2 rounded-sm border border-line px-2.5 text-sm text-fg-body transition-colors motion-fast hover:border-line-strong hover:bg-hover has-checked:border-line-strong has-checked:bg-raised has-checked:text-fg has-disabled:cursor-not-allowed pointer-coarse:h-10';

/** A row of radio choices in the look of the environment form's. */
function Choices<V extends string>({
  legend,
  value,
  options,
  onChange,
  disabled,
  testId,
}: {
  legend: string;
  value: V;
  options: readonly { value: V; label: string }[];
  onChange(value: V): void;
  disabled: boolean;
  testId: string;
}) {
  const name = useId();
  return (
    <fieldset className="flex min-w-0 flex-col gap-1.5" disabled={disabled} data-testid={testId}>
      <legend className="mb-1.5 text-xs font-medium text-fg-secondary">{legend}</legend>
      <div className="flex flex-wrap gap-1.5">
        {options.map((option) => (
          <label key={option.value} className={choiceClass}>
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={value === option.value}
              onChange={() => onChange(option.value)}
              className="size-3.5 shrink-0 accent-brand"
              data-testid={`${testId}-${option.value}`}
            />
            {option.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function Check({
  label,
  checked,
  onChange,
  disabled,
  testId,
}: {
  label: string;
  checked: boolean;
  onChange(checked: boolean): void;
  disabled: boolean;
  testId: string;
}) {
  const id = useId();
  return (
    <label
      htmlFor={id}
      className="flex items-center gap-2.5 text-sm text-fg has-disabled:cursor-not-allowed has-disabled:text-fg-muted"
    >
      <input
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        className="size-3.5 shrink-0 accent-brand"
        data-testid={testId}
      />
      {label}
    </label>
  );
}

/**
 * The whole record of an MCP connection: add (`POST`, 201) or edit (`PUT`, the record is
 * replaced). No secret VALUE is typed here: only names (`secretEnv`); values are entered on the
 * connection's row once it is saved. A secret-looking plain `env` / header value is refused by
 * the server and told on its field together with where it belongs.
 */
export function McpConnectionForm({
  connection,
  onDone,
  onCancel,
}: {
  /** The connection being edited; null adds one. */
  connection: McpConnection | null;
  onDone(saved: McpConnection): void;
  onCancel(): void;
}) {
  const titleId = useId();
  const [draft, setDraft] = useState<McpDraft>(() => draftOf(connection));
  const [errors, setErrors] = useState<McpFieldErrors>({});
  const [saving, setSaving] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  // A refused submit takes focus to the first field it marked (B71-11).
  const [refusals, setRefusals] = useState(0);
  useEffect(() => {
    if (refusals === 0) return;
    form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [refusals]);
  const stdio = draft.transport === 'stdio';
  const testId = connection ? `mcp-edit-${connection.id}` : 'mcp-add';

  const change = (patch: Partial<McpDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setErrors({});
  };
  const refuse = (found: McpFieldErrors) => {
    setErrors(found);
    setRefusals((count) => count + 1);
  };

  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    const input = toSaveInput(draft);
    if (!input.ok) return refuse(input.errors);
    setSaving(true);
    try {
      const saved = connection
        ? await mcpConnectionsApi.update(connection.id, input.body)
        : await mcpConnectionsApi.create(input.body);
      applyMcpConnection(saved);
      toast({ title: t('mcp.saved'), tone: 'success' });
      onDone(saved);
    } catch (cause) {
      const found = saveErrors(cause, input.body.name);
      if (found.form === t('mcp.errors.notFound')) refreshMcpConnections();
      refuse(found);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      ref={form}
      // K-467: at the cards' left edge (past their icon column), so the form and the list read as one.
      className="flex flex-col gap-4 border-b border-line-subtle bg-sunken px-4 py-4 @2xl:pl-16"
      aria-labelledby={titleId}
      onSubmit={(event) => void save(event)}
      autoComplete="off"
      noValidate
      data-testid={`${testId}-form`}
    >
      <h3 id={titleId} className="text-sm font-medium text-fg">
        {t(connection ? 'mcp.dialog.editTitle' : 'mcp.dialog.addTitle')}
      </h3>
      {connection?.origin === 'file' ? (
        <p className="text-xs text-pretty text-warning" data-testid={`${testId}-file-note`}>
          {t('mcp.origin.fileNote')}
        </p>
      ) : null}
      <div className="grid grid-cols-1 gap-3 @2xl:grid-cols-2">
        <Input
          label={t('mcp.field.name')}
          hint={t('mcp.field.nameHint')}
          error={errors.name}
          value={draft.name}
          maxLength={40}
          disabled={saving}
          autoCapitalize="off"
          spellCheck={false}
          className="font-mono"
          onChange={(event) => change({ name: event.target.value })}
          data-testid="mcp-field-name"
        />
        <Input
          label={t('mcp.field.title')}
          error={errors.title}
          value={draft.title}
          maxLength={80}
          disabled={saving}
          onChange={(event) => change({ title: event.target.value })}
          data-testid="mcp-field-title"
        />
      </div>
      <Input
        label={t('mcp.field.description')}
        hint={t('mcp.field.descriptionHint')}
        error={errors.description}
        value={draft.description}
        maxLength={300}
        disabled={saving}
        onChange={(event) => change({ description: event.target.value })}
        data-testid="mcp-field-description"
      />
      <Choices
        legend={t('mcp.field.transport')}
        value={draft.transport}
        options={MCP_TRANSPORTS.map((value) => ({ value, label: t(`mcp.transport.${value}`) }))}
        onChange={(transport) => change({ transport })}
        disabled={saving}
        testId="mcp-field-transport"
      />
      {stdio ? (
        <>
          <div className="grid grid-cols-1 gap-3 @2xl:grid-cols-2">
            <Input
              label={t('mcp.field.command')}
              hint={t('mcp.field.commandHint')}
              error={errors.command}
              value={draft.command}
              maxLength={500}
              disabled={saving}
              autoCapitalize="off"
              spellCheck={false}
              className="font-mono"
              onChange={(event) => change({ command: event.target.value })}
              data-testid="mcp-field-command"
            />
            <Input
              label={t('mcp.field.cwd')}
              hint={t('mcp.field.cwdHint')}
              error={errors.cwd}
              value={draft.cwd}
              maxLength={500}
              disabled={saving}
              autoCapitalize="off"
              spellCheck={false}
              className="font-mono"
              onChange={(event) => change({ cwd: event.target.value })}
              data-testid="mcp-field-cwd"
            />
          </div>
          <Textarea
            label={t('mcp.field.args')}
            hint={t('mcp.field.argsHint')}
            error={errors.args}
            value={draft.args}
            rows={2}
            maxHeight={160}
            disabled={saving}
            spellCheck={false}
            className="font-mono"
            onChange={(event) => change({ args: event.target.value })}
            data-testid="mcp-field-args"
          />
          <Textarea
            label={t('mcp.field.env')}
            hint={t('mcp.field.envHint')}
            error={errors.env}
            value={draft.env}
            rows={2}
            maxHeight={160}
            disabled={saving}
            spellCheck={false}
            className="font-mono"
            onChange={(event) => change({ env: event.target.value })}
            data-testid="mcp-field-env"
          />
          <SetupNote capability="localPaths" messageKey="mcp.field.podPathNote" />
        </>
      ) : (
        <>
          <Input
            label={t('mcp.field.url')}
            hint={t('mcp.field.urlHint')}
            error={errors.url}
            value={draft.url}
            maxLength={2000}
            disabled={saving}
            inputMode="url"
            autoCapitalize="off"
            spellCheck={false}
            className="font-mono"
            onChange={(event) => change({ url: event.target.value })}
            data-testid="mcp-field-url"
          />
          <Textarea
            label={t('mcp.field.headers')}
            hint={t('mcp.field.headersHint')}
            error={errors.headers}
            value={draft.headers}
            rows={2}
            maxHeight={160}
            disabled={saving}
            spellCheck={false}
            className="font-mono"
            onChange={(event) => change({ headers: event.target.value })}
            data-testid="mcp-field-headers"
          />
        </>
      )}
      <Textarea
        label={t('mcp.field.secretEnv')}
        hint={t('mcp.field.secretEnvHint')}
        error={errors.secretEnv}
        value={draft.secretEnv}
        rows={1}
        maxHeight={120}
        disabled={saving}
        spellCheck={false}
        className="font-mono"
        onChange={(event) => change({ secretEnv: event.target.value })}
        data-testid="mcp-field-secret-env"
      />
      <div className="flex flex-col gap-2">
        <Choices
          legend={t('mcp.field.scope')}
          value={draft.scopeMode}
          options={[
            { value: 'executors', label: t('mcp.field.scopeExecutors') },
            { value: 'list', label: t('mcp.field.scopeList') },
          ]}
          onChange={(scopeMode) => change({ scopeMode })}
          disabled={saving}
          testId="mcp-field-scope"
        />
        {draft.scopeMode === 'list' ? (
          <Input
            label={t('mcp.field.scopeAgents')}
            hint={t('mcp.field.scopeAgentsHint')}
            error={errors.scope}
            value={draft.scopeAgents}
            disabled={saving}
            autoCapitalize="off"
            spellCheck={false}
            className="font-mono"
            onChange={(event) => change({ scopeAgents: event.target.value })}
            data-testid="mcp-field-scope-agents"
          />
        ) : errors.scope ? (
          <p role="alert" className="text-xs text-failure">
            {errors.scope}
          </p>
        ) : null}
        <Check
          label={t('mcp.field.orchestrator')}
          checked={draft.orchestrator}
          onChange={(orchestrator) => change({ orchestrator })}
          disabled={saving}
          testId="mcp-field-orchestrator"
        />
      </div>
      <div className="flex flex-col gap-2">
        <Choices
          legend={t('mcp.field.tools')}
          value={draft.toolsMode}
          options={[
            { value: 'all', label: t('mcp.field.toolsAll') },
            { value: 'list', label: t('mcp.field.toolsList') },
          ]}
          onChange={(toolsMode) => change({ toolsMode })}
          disabled={saving}
          testId="mcp-field-tools"
        />
        {draft.toolsMode === 'list' ? (
          <Textarea
            label={t('mcp.field.toolsAllow')}
            hint={t('mcp.field.toolsAllowHint')}
            error={errors.toolsAllow}
            value={draft.toolsAllow}
            rows={2}
            maxHeight={160}
            disabled={saving}
            spellCheck={false}
            className="font-mono"
            onChange={(event) => change({ toolsAllow: event.target.value })}
            data-testid="mcp-field-tools-allow"
          />
        ) : errors.toolsAllow ? (
          <p role="alert" className="text-xs text-failure">
            {errors.toolsAllow}
          </p>
        ) : null}
      </div>
      <Check
        label={t('mcp.field.enabled')}
        checked={draft.enabled}
        onChange={(enabled) => change({ enabled })}
        disabled={saving}
        testId="mcp-field-enabled"
      />
      {errors.form ? (
        <p
          role="alert"
          className="text-sm whitespace-pre-line text-failure"
          data-testid="mcp-form-error"
        >
          {errors.form}
        </p>
      ) : null}
      <div className="flex items-center gap-2">
        <Button type="submit" variant="primary" loading={saving} data-testid="mcp-save">
          {t('mcp.dialog.save')}
        </Button>
        <Button disabled={saving} onClick={onCancel} data-testid="mcp-cancel">
          {t('common.cancel')}
        </Button>
      </div>
    </form>
  );
}
