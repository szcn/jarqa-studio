import {
  AgentCapability,
  TaskType,
  type AgentDefinition,
  type DefinitionIssue,
  type ProviderKind,
  type StudioTool,
  type ToolInfo,
} from '@studio/contracts';
import { useId, useState, type ReactNode } from 'react';
import { useTools } from '../api/definitionQueries';
import { Badge, CodeBlock, Input, listCard, Select, Skeleton, Spinner, Textarea } from '../ds';
import type { SelectOption } from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { SetupNote } from '../deploy/SetupNote';
import { useMayWriteShared } from '../deploy/useDeploymentFacts';
import { parseLines, toggleIn, type DefinitionField } from './model';
import { IssueList, Notice, Section } from './parts';

export interface DefinitionTabProps {
  draft: AgentDefinition;
  onChange(patch: Partial<AgentDefinition>): void;
  readOnly: boolean;
  /** Client-side schema problems by field. */
  problems: Partial<Record<DefinitionField, string>>;
}

/**
 * The card around a list of `CheckRow`s. Every row draws the hairline under it and the last
 * ones fall under the card's own edge (`-mb-px` inside the clipping card), so the same rows can
 * stand in two columns without a rule for "the last row of each column".
 */
export function CheckList({
  columns = false,
  testId,
  children,
}: {
  /** Short rows (a name and its key): two columns from the container width of 48rem on. */
  columns?: boolean;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <div className={listCard} data-testid={testId}>
      <div
        className={cx(
          '-mb-px grid grid-cols-1',
          columns && '@3xl:grid-cols-2 @3xl:[&>*:nth-child(odd)]:border-r',
        )}
      >
        {children}
      </div>
    </div>
  );
}

/** A labelled checkbox row with an optional description and trailing badges. */
export function CheckRow({
  checked,
  onChange,
  disabled,
  label,
  description,
  clampDescription = false,
  trailing,
  mono,
  testId,
}: {
  checked: boolean;
  onChange(checked: boolean): void;
  disabled?: boolean;
  label: string;
  description?: ReactNode;
  /**
   * The description is a paragraph that has a page of its own (a skill's): the row shows its
   * first line, two on a narrow page. It stays whole for a screen reader (`aria-describedby`).
   */
  clampDescription?: boolean;
  trailing?: ReactNode;
  mono?: boolean;
  testId?: string;
}) {
  const id = useId();
  return (
    <div className="flex min-w-0 items-start gap-2.5 border-b border-line-subtle px-4 py-2.5">
      <input
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-describedby={description ? `${id}-description` : undefined}
        onChange={(event) => onChange(event.target.checked)}
        className="mt-0.5 size-4 shrink-0 accent-brand-fill disabled:cursor-not-allowed"
        data-testid={testId}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <label
          htmlFor={id}
          className={cx('text-sm text-fg', mono && 'font-mono', disabled && 'cursor-not-allowed')}
        >
          {label}
        </label>
        {description ? (
          <p
            id={`${id}-description`}
            className={cx(
              'text-sm text-pretty text-fg-secondary',
              clampDescription && 'line-clamp-2 @3xl:line-clamp-1',
            )}
          >
            {description}
          </p>
        ) : null}
      </div>
      {trailing ? (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">{trailing}</div>
      ) : null}
    </div>
  );
}

/**
 * A list of short texts edited one per line. The text is kept as typed (a trailing empty line
 * must survive while typing) and re-read from `value` only when that changes from outside.
 */
function LineListField({
  label,
  hint,
  value,
  onChange,
  disabled,
  error,
  testId,
}: {
  label: string;
  hint?: string;
  value: readonly string[];
  onChange(value: string[]): void;
  disabled: boolean;
  error?: string;
  testId: string;
}) {
  const [text, setText] = useState(value.join('\n'));
  const [seen, setSeen] = useState(value);
  if (seen !== value) {
    setSeen(value);
    if (parseLines(text).join('\n') !== value.join('\n')) setText(value.join('\n'));
  }
  return (
    <Textarea
      label={label}
      hint={hint ?? t('agents.editor.onePerLine')}
      error={error}
      value={text}
      rows={3}
      disabled={disabled}
      onChange={(event) => {
        setText(event.target.value);
        onChange(parseLines(event.target.value));
      }}
      data-testid={testId}
    />
  );
}

const DEFAULT_PROVIDER = 'default';
type ProviderChoice = ProviderKind | typeof DEFAULT_PROVIDER;

/** Identity, instructions, output expectations, provider and limits. */
export function GeneralTab({ draft, onChange, readOnly, problems }: DefinitionTabProps) {
  const providerOptions: SelectOption<ProviderChoice>[] = [
    { value: DEFAULT_PROVIDER, label: t('agents.editor.providerDefault') },
    { value: 'claude-local', label: t('connections.claudeLocalTitle') },
    { value: 'anthropic-api', label: t('connections.anthropicApiTitle') },
  ];
  const providerLabelId = useId();
  // K-433: "duplicate the agent" is not a Test mühendisi's to do; they read the fact alone.
  const mayWrite = useMayWriteShared();
  return (
    <div className="flex flex-col gap-6" data-testid="agent-tab-general">
      <Section title={t('agents.editor.identity')}>
        <div className="grid grid-cols-1 gap-4 @2xl:grid-cols-2">
          <Input
            label={t('agents.form.name')}
            value={draft.name}
            maxLength={80}
            disabled={readOnly}
            error={problems.name ? t('agents.editor.required') : undefined}
            onChange={(event) => onChange({ name: event.target.value })}
            data-testid="agent-field-name"
          />
          <Input
            label={t('agents.form.id')}
            hint={t(mayWrite ? 'agents.editor.idFixed' : 'roles.agentIdFixed')}
            value={draft.id}
            readOnly
            disabled
            className="font-mono"
            data-testid="agent-field-id"
          />
        </div>
        <Input
          label={t('agents.form.role')}
          hint={t('agents.form.roleHint')}
          value={draft.role}
          maxLength={200}
          disabled={readOnly}
          error={problems.role ? t('agents.editor.required') : undefined}
          onChange={(event) => onChange({ role: event.target.value })}
          data-testid="agent-field-role"
        />
        <Textarea
          label={t('agents.form.description')}
          hint={t('agents.form.descriptionHint')}
          value={draft.description}
          maxLength={600}
          rows={2}
          disabled={readOnly}
          error={problems.description ? t('agents.editor.required') : undefined}
          onChange={(event) => onChange({ description: event.target.value })}
          data-testid="agent-field-description"
        />
        <LineListField
          label={t('agents.editor.expertise')}
          value={draft.expertise}
          disabled={readOnly}
          error={problems.expertise}
          onChange={(expertise) => onChange({ expertise })}
          testId="agent-field-expertise"
        />
      </Section>

      {/* The one long, monospaced editor of the form: it keeps the whole column. */}
      <Section
        measure="column"
        title={t('agents.editor.instructions')}
        description={t('agents.editor.instructionsBody')}
      >
        <Textarea
          aria-label={t('agents.editor.instructions')}
          value={draft.instructions}
          rows={8}
          maxHeight={480}
          disabled={readOnly}
          error={problems.instructions}
          className="font-mono"
          onChange={(event) => onChange({ instructions: event.target.value })}
          data-testid="agent-field-instructions"
        />
      </Section>

      <Section title={t('agents.editor.contract')} description={t('agents.editor.contractBody')}>
        <div className="grid grid-cols-1 gap-4 @2xl:grid-cols-2">
          <LineListField
            label={t('agents.editor.inputs')}
            value={draft.inputs}
            disabled={readOnly}
            error={problems.inputs}
            onChange={(inputs) => onChange({ inputs })}
            testId="agent-field-inputs"
          />
          <LineListField
            label={t('agents.editor.outputFormat')}
            value={draft.outputFormat}
            disabled={readOnly}
            error={problems.outputFormat}
            onChange={(outputFormat) => onChange({ outputFormat })}
            testId="agent-field-output-format"
          />
          <LineListField
            label={t('agents.editor.qualityCriteria')}
            value={draft.qualityCriteria}
            disabled={readOnly}
            error={problems.qualityCriteria}
            onChange={(qualityCriteria) => onChange({ qualityCriteria })}
            testId="agent-field-quality"
          />
          <LineListField
            label={t('agents.editor.evidenceRequirements')}
            value={draft.evidenceRequirements}
            disabled={readOnly}
            error={problems.evidenceRequirements}
            onChange={(evidenceRequirements) => onChange({ evidenceRequirements })}
            testId="agent-field-evidence"
          />
        </div>
      </Section>

      <Section title={t('agents.editor.runtime')} description={t('agents.editor.runtimeBody')}>
        <div className="grid grid-cols-1 gap-4 @2xl:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-1.5">
            <span id={providerLabelId} className="text-xs font-medium text-fg-secondary">
              {t('agents.editor.provider')}
            </span>
            <Select
              value={draft.provider ?? DEFAULT_PROVIDER}
              onValueChange={(value) =>
                onChange({ provider: value === DEFAULT_PROVIDER ? null : value })
              }
              options={providerOptions}
              disabled={readOnly}
              aria-labelledby={providerLabelId}
              data-testid="agent-field-provider"
            />
          </div>
          <Input
            label={t('agents.editor.model')}
            hint={t('agents.editor.modelHint')}
            value={draft.model ?? ''}
            maxLength={200}
            disabled={readOnly}
            spellCheck={false}
            className="font-mono"
            onChange={(event) =>
              onChange({ model: event.target.value.trim() === '' ? null : event.target.value })
            }
            data-testid="agent-field-model"
          />
          <Input
            label={t('agents.editor.maxTurns')}
            hint={t('agents.editor.maxTurnsHint')}
            type="number"
            inputMode="numeric"
            min={1}
            max={60}
            value={Number.isFinite(draft.limits.maxTurns) ? draft.limits.maxTurns : ''}
            disabled={readOnly}
            error={problems.limits ? t('agents.editor.limitsInvalid') : undefined}
            onChange={(event) =>
              onChange({ limits: { ...draft.limits, maxTurns: event.target.valueAsNumber } })
            }
            data-testid="agent-field-max-turns"
          />
          <Input
            label={t('agents.editor.maxDuration')}
            hint={t('agents.editor.maxDurationHint')}
            type="number"
            inputMode="numeric"
            min={10}
            max={3600}
            value={
              Number.isFinite(draft.limits.maxDurationMs) ? draft.limits.maxDurationMs / 1000 : ''
            }
            disabled={readOnly}
            error={problems.limits ? t('agents.editor.limitsInvalid') : undefined}
            onChange={(event) =>
              onChange({
                limits: { ...draft.limits, maxDurationMs: event.target.valueAsNumber * 1000 },
              })
            }
            data-testid="agent-field-max-duration"
          />
          <Input
            label={t('agents.editor.version')}
            hint={t('agents.editor.versionHint')}
            value={draft.version}
            disabled={readOnly}
            spellCheck={false}
            className="font-mono"
            error={problems.version ? t('agents.editor.versionInvalid') : undefined}
            onChange={(event) => onChange({ version: event.target.value })}
            data-testid="agent-field-version"
          />
        </div>
      </Section>
    </div>
  );
}

/** Capabilities: chosen from the closed `AgentCapability` set. */
export function CapabilitiesTab({ draft, onChange, readOnly }: DefinitionTabProps) {
  return (
    <div className="flex flex-col gap-3" data-testid="agent-tab-capabilities">
      <Section
        measure="column"
        title={t('agents.capabilities.title')}
        description={t('agents.capabilities.body', { count: draft.capabilities.length })}
      >
        <CheckList columns>
          {AgentCapability.options.map((capability) => (
            <CheckRow
              key={capability}
              label={t(`agents.capability.${capability}`)}
              trailing={<span className="font-mono text-xs text-fg-muted">{capability}</span>}
              checked={draft.capabilities.includes(capability)}
              disabled={readOnly}
              onChange={(on) =>
                onChange({ capabilities: toggleIn(draft.capabilities, capability, on) })
              }
              testId={`agent-capability-${capability}`}
            />
          ))}
        </CheckList>
        {/* FAZ 10 (K-342, paket #6): on a pod, say which of this agent's declared capabilities the
            deployment cannot run locally. Each note shows only when the agent declares that work
            AND the pod lacks the local resource it needs; nothing shows in the local install.
            Inside the section, so the notes stand under the list and not under its title. */}
        {draft.capabilities.includes('mobile_testing') ? (
          <SetupNote capability="localMobile" messageKey="deployment.mobileNote" />
        ) : null}
        {draft.capabilities.includes('ui_testing') ? (
          <SetupNote capability="visibleBrowser" messageKey="deployment.visibleBrowserNote" />
        ) : null}
      </Section>
    </div>
  );
}

/** Task types the agent takes: chosen from the closed `TaskType` set. */
export function TasksTab({ draft, onChange, readOnly }: DefinitionTabProps) {
  return (
    <div className="flex flex-col gap-3" data-testid="agent-tab-tasks">
      <Section
        measure="column"
        title={t('agents.tasks.title')}
        description={t('agents.tasks.body', { count: draft.supportedTasks.length })}
      >
        <CheckList columns>
          {TaskType.options.map((task) => (
            <CheckRow
              key={task}
              label={t(`agents.taskType.${task}`)}
              trailing={<span className="font-mono text-xs text-fg-muted">{task}</span>}
              checked={draft.supportedTasks.includes(task)}
              disabled={readOnly}
              onChange={(on) =>
                onChange({ supportedTasks: toggleIn(draft.supportedTasks, task, on) })
              }
              testId={`agent-task-${task}`}
            />
          ))}
        </CheckList>
      </Section>
    </div>
  );
}

function ToolRow({
  tool,
  allowed,
  readOnly,
  onToggle,
}: {
  tool: ToolInfo;
  allowed: boolean;
  readOnly: boolean;
  onToggle(on: boolean): void;
}) {
  return (
    <CheckRow
      mono
      label={tool.id}
      description={
        <>
          <span className="text-fg-body">{tool.title}</span>
          {tool.title && tool.description ? ' · ' : ''}
          {tool.description}
        </>
      }
      trailing={
        <>
          {tool.mutating ? <Badge tone="warning">{t('agents.tools.mutating')}</Badge> : null}
          {tool.available ? null : (
            <Badge>
              {tool.turnedOff
                ? t('agents.tools.turnedOff')
                : tool.plannedPhase === null
                  ? t('agents.tools.unavailable')
                  : `${t('agents.tools.unavailable')} · ${t('common.phase', { n: tool.plannedPhase })}`}
            </Badge>
          )}
          <span
            className={cx('text-xs', allowed ? 'text-success' : 'text-fg-muted')}
            data-testid={`agent-tool-state-${tool.id}`}
          >
            {t(allowed ? 'agents.tools.allowed' : 'agents.tools.denied')}
          </span>
        </>
      }
      checked={allowed}
      disabled={readOnly}
      onChange={onToggle}
      testId={`agent-tool-${tool.id}`}
    />
  );
}

/**
 * The permission ceiling: tools from the server's catalogue the agent may use. Whatever is not
 * ticked is refused at run time; a tool this version does not have is never offered.
 */
export function ToolsTab({ draft, onChange, readOnly }: DefinitionTabProps) {
  const tools = useTools();
  const allowed = new Set<StudioTool>(draft.allowedTools);
  return (
    <div className="flex flex-col gap-4" data-testid="agent-tab-tools">
      <Section
        measure="column"
        title={t('agents.tools.title')}
        description={t('agents.tools.body')}
      >
        {tools.isPending ? (
          <div className="flex flex-col gap-2" aria-busy="true">
            <Skeleton className="h-4 w-56" />
            <Skeleton className="h-4 w-72 max-w-full" />
          </div>
        ) : tools.isError ? (
          <Notice tone="failure" testId="agent-tools-error">
            {t('agents.tools.loadError')}
          </Notice>
        ) : (
          <>
            <p className="text-sm text-fg-secondary" data-testid="agent-tools-summary">
              {t('agents.tools.summary', {
                allowed: tools.data.items.filter((tool) => allowed.has(tool.id)).length,
                denied: tools.data.items.filter((tool) => !allowed.has(tool.id)).length,
              })}
            </p>
            {tools.data.items.some((tool) => allowed.has(tool.id) && !tool.available) ? (
              <Notice tone="warning" testId="agent-tools-unavailable">
                {t('agents.tools.unavailableNote')}
              </Notice>
            ) : null}
            <CheckList>
              {tools.data.items.map((tool) => (
                <ToolRow
                  key={tool.id}
                  tool={tool}
                  allowed={allowed.has(tool.id)}
                  readOnly={readOnly}
                  onToggle={(on) =>
                    onChange({ allowedTools: toggleIn(draft.allowedTools, tool.id, on) })
                  }
                />
              ))}
            </CheckList>
          </>
        )}
      </Section>
    </div>
  );
}

/** The `AGENT.md` text as the server renders it: read-only, never produced here. */
export function MarkdownTab({
  markdown,
  issues,
  pending,
  unsaved,
}: {
  markdown: string;
  issues: readonly DefinitionIssue[];
  pending: boolean;
  unsaved: boolean;
}) {
  return (
    <div className="flex flex-col gap-4" data-testid="agent-tab-markdown">
      <div className="flex flex-wrap items-center gap-2 text-sm text-fg-secondary">
        <span>{t(unsaved ? 'agents.markdown.preview' : 'agents.markdown.saved')}</span>
        {pending ? (
          <span className="inline-flex items-center gap-1.5 text-fg-muted">
            <Spinner className="size-3.5" />
            {t('agents.editor.previewPending')}
          </span>
        ) : null}
      </div>
      <IssueList issues={issues} testId="agent-markdown-issues" />
      <div data-testid="agent-markdown">
        <CodeBlock
          code={markdown}
          label="AGENT.md"
          copyLabel={t('common.copy')}
          copiedLabel={t('common.copied')}
          maxHeightClass="max-h-[32rem]"
        />
      </div>
    </div>
  );
}
