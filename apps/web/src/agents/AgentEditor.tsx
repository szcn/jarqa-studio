import type {
  AgentDefinition,
  AgentDetail,
  AgentStatus,
  DefinitionIssue,
  ValidateAgentResponse,
} from '@studio/contracts';
import { Link, useNavigate } from '@tanstack/react-router';
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  CircleCheck,
  Copy,
  Ellipsis,
  Power,
  PowerOff,
  Trash2,
} from 'lucide-react';
import { useState } from 'react';
import { agentsApi } from '../api/agents';
import { applyAgentDetail, definitionKeys } from '../api/definitionQueries';
import { queryClient } from '../api/queries';
import {
  Badge,
  Button,
  IconButton,
  Menu,
  Spinner,
  StatusIndicator,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  toast,
  type MenuEntry,
} from '../ds';
import { SharedReadOnlyNote } from '../deploy/RoleNotes';
import { useMayWriteShared } from '../deploy/useDeploymentFacts';
import { t } from '../i18n';
import { formatDateTime } from '../lib/format';
import { DuplicateAgentForm } from './AgentForms';
import {
  CapabilitiesTab,
  GeneralTab,
  MarkdownTab,
  TasksTab,
  ToolsTab,
  type DefinitionTabProps,
} from './DefinitionTabs';
import { HistoryTab } from './HistoryTab';
import {
  describeFailure,
  fieldProblems,
  rebaseDefinition,
  sameDefinition,
  type WriteFailure,
} from './model';
import { AgentStatusLabel, FailureNotice, InlineConfirm, IssueList, Notice } from './parts';
import { RunsTab, TrialTab } from './RunViews';
import { SkillsTab } from './SkillsTab';
import { useAgentPreview } from './useAgentPreview';

export const AGENT_TABS = [
  'general',
  'capabilities',
  'tasks',
  'skills',
  'tools',
  'markdown',
  'history',
  'trial',
  'runs',
] as const;
export type AgentTab = (typeof AGENT_TABS)[number];

const count = (issues: readonly DefinitionIssue[], severity: DefinitionIssue['severity']) =>
  issues.filter((issue) => issue.severity === severity).length;

/**
 * The agent page below its loading states. The form edits a structured `AgentDefinition`;
 * after every change the server renders it (`preview`) and that text, with its issues and
 * validity, is what the page shows. Saving sends the definition with the revision the edits
 * started from, so a newer save elsewhere is a named conflict instead of a silent overwrite.
 *
 * `detail` is the saved agent as the cache holds it (it changes when `agent.changed` arrives).
 */
export function AgentEditor({ detail }: { detail: AgentDetail }) {
  const navigate = useNavigate();
  // `base`: the saved agent the unsaved edits started from. `draft`: the edited definition.
  const [base, setBase] = useState(detail);
  const [draft, setDraft] = useState<AgentDefinition>(detail.definition);
  const [tab, setTab] = useState<AgentTab>('general');
  const [mode, setMode] = useState<'duplicate' | 'delete' | null>(null);
  const [saving, setSaving] = useState(false);
  const [working, setWorking] = useState(false);
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const [validation, setValidation] = useState<ValidateAgentResponse | null>(null);
  const [validating, setValidating] = useState(false);

  const dirty = !sameDefinition(draft, base.definition);
  if (!dirty && base !== detail) {
    // Nothing unsaved: follow the saved agent.
    setBase(detail);
    setDraft(detail.definition);
  }
  /** Saved elsewhere while this page holds unsaved edits. */
  const stale = dirty && detail.agent.revision !== base.agent.revision;

  const agent = base.agent;
  // K-429: a Test mühendisi reads an agent (and tries it); nothing that would change the library
  // is drawn. A built-in agent stays read-only for everybody, as before.
  const mayWrite = useMayWriteShared();
  const builtin = agent.source === 'builtin';
  const readOnly = builtin || !mayWrite;
  const problems = fieldProblems(draft);
  const sendable = Object.keys(problems).length === 0;
  const preview = useAgentPreview(dirty && sendable ? draft : null, base.markdown);

  const rendered =
    preview.state === 'ready' ? preview.result : preview.state === 'idle' ? null : preview.last;
  const markdown = dirty && rendered ? rendered.markdown : base.markdown;
  const issues = dirty && rendered ? rendered.issues : dirty ? [] : base.issues;
  const valid = dirty ? (rendered?.valid ?? false) && sendable : agent.valid;
  const previewPending = dirty && sendable && preview.state === 'pending';
  const canSave =
    dirty && sendable && preview.state === 'ready' && preview.result.valid && !stale && !saving;

  const change = (patch: Partial<AgentDefinition>) => {
    setDraft((before) => ({ ...before, ...patch }));
    setValidation(null);
    setFailure(null);
  };

  /** A write of this page other than "save": the unsaved edits move over to its result. */
  function adopt(result: AgentDetail) {
    applyAgentDetail(result);
    setDraft((before) => rebaseDefinition(before, base.definition, result.definition));
    setBase(result);
    setValidation(null);
  }

  async function save() {
    setSaving(true);
    setFailure(null);
    try {
      const result = await agentsApi.update(agent.id, {
        definition: draft,
        baseRevision: agent.revision,
      });
      applyAgentDetail(result);
      setBase(result);
      setDraft(result.definition);
      setValidation(null);
      toast({
        tone: 'success',
        title: t('agents.editor.saved', { revision: result.agent.revision }),
      });
    } catch (error) {
      const described = describeFailure(error);
      setFailure(described);
      // The newest revision is needed to offer "keep my edits" or "load the latest".
      if (described.conflict === 'stale_revision')
        void queryClient.invalidateQueries({ queryKey: definitionKeys.agent(agent.id) });
    } finally {
      setSaving(false);
    }
  }

  async function validate() {
    setValidating(true);
    setFailure(null);
    try {
      setValidation(await agentsApi.validate(markdown));
    } catch (error) {
      setFailure(describeFailure(error));
    } finally {
      setValidating(false);
    }
  }

  async function work(action: () => Promise<void>) {
    setWorking(true);
    setFailure(null);
    try {
      await action();
    } catch (error) {
      setFailure(describeFailure(error));
    } finally {
      setWorking(false);
    }
  }

  const setStatus = (status: AgentStatus) =>
    work(async () => adopt(await agentsApi.setStatus(agent.id, status)));

  const remove = () =>
    work(async () => {
      await agentsApi.remove(agent.id);
      queryClient.removeQueries({ queryKey: definitionKeys.agent(agent.id) });
      void queryClient.invalidateQueries({ queryKey: definitionKeys.agentLists });
      await navigate({ to: '/agents' });
    });

  const items: MenuEntry[] = mayWrite
    ? [
        {
          id: 'duplicate',
          label: t('agents.actions.duplicate'),
          icon: <Copy />,
          onSelect: () => setMode('duplicate'),
        },
      ]
    : [];
  if (!readOnly) {
    items.push({ separator: true, id: 'sep-status' });
    if (agent.status !== 'enabled')
      items.push({
        id: 'enable',
        label: t(
          agent.status === 'archived' ? 'agents.actions.unarchive' : 'agents.actions.enable',
        ),
        icon: agent.status === 'archived' ? <ArchiveRestore /> : <Power />,
        onSelect: () => void setStatus('enabled'),
      });
    if (agent.status === 'enabled')
      items.push({
        id: 'disable',
        label: t('agents.actions.disable'),
        icon: <PowerOff />,
        onSelect: () => void setStatus('disabled'),
      });
    if (agent.status !== 'archived')
      items.push({
        id: 'archive',
        label: t('agents.actions.archive'),
        icon: <Archive />,
        onSelect: () => void setStatus('archived'),
      });
    items.push(
      { separator: true, id: 'sep-delete' },
      {
        id: 'delete',
        label: t('agents.actions.delete'),
        icon: <Trash2 />,
        danger: true,
        onSelect: () => setMode('delete'),
      },
    );
  }

  const tabProps: DefinitionTabProps = { draft, onChange: change, readOnly, problems };
  const errorCount = count(issues, 'error');
  const warningCount = count(issues, 'warning');

  // What the state line has to show below it: a refused field, a failed preview, the issues,
  // the answer to "Doğrula". Nothing of it most of the time, and then no box is drawn.
  const stateDetails =
    !sendable || preview.state === 'error' || issues.length > 0 || validation !== null;

  return (
    // At most 80rem: the widest the title column of a section gets beside a form of reading
    // width. Header, tabs and sections share the one right edge at every width.
    <div
      className="flex max-w-7xl min-w-0 flex-col gap-5"
      data-testid="agent-editor"
      data-agent={agent.id}
      data-revision={agent.revision}
      data-dirty={dirty}
      data-source={agent.source}
    >
      {/* One header for the whole page (K-467): the way back, the agent and what can be done
          with it on a line as wide as the page; what it says below keeps a reading width. */}
      <header className="flex flex-col gap-3">
        {/* A flex line, so the link's own box sets its height: the name then starts where the
            skill page's does, and the header does not shift between the two pages. */}
        <div className="flex">
          <Link
            to="/agents"
            className="inline-flex items-center gap-1.5 rounded-xs text-sm text-fg-secondary underline-offset-2 hover:text-fg hover:underline"
            data-testid="agent-back"
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            {t('agents.editor.back')}
          </Link>
        </div>

        <div className="flex flex-wrap items-start gap-x-6 gap-y-3">
          <div className="flex min-w-0 flex-1 basis-80 flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
              {/* K-451: the agent's name is the page's one visible heading. */}
              <h1
                className="min-w-0 text-lg font-semibold tracking-tight break-words text-fg"
                data-testid="agent-name"
              >
                {draft.name.trim() === '' ? agent.name : draft.name}
              </h1>
              <span className="font-mono text-xs break-all text-fg-muted">{agent.id}</span>
              {builtin ? <Badge>{t('agents.builtin')}</Badge> : null}
            </div>
            <p className="max-w-[80ch] text-sm text-pretty text-fg-body">{draft.role}</p>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
              <AgentStatusLabel status={agent.status} />
              <span className="text-xs text-fg-secondary" data-testid="agent-revision">
                {t('agents.editor.revision', { revision: agent.revision, version: agent.version })}
              </span>
              <time dateTime={agent.updatedAt} className="text-xs text-fg-muted">
                {t('agents.editor.updated', { time: formatDateTime(agent.updatedAt) })}
              </time>
            </div>
            {/* The state of the definition as it is being edited: a quiet line under the facts
                of the saved agent. A box appears only with something to read in it. */}
            <div
              className="flex max-w-(--layout-page-w) min-w-0 flex-col gap-2.5"
              data-testid="agent-preview-state"
              data-valid={valid}
              data-preview={preview.state}
            >
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5" aria-live="polite">
                {previewPending ? (
                  <span className="inline-flex items-center gap-1.5 text-xs text-fg-secondary">
                    <Spinner className="size-3.5" />
                    {t('agents.editor.previewPending')}
                  </span>
                ) : (
                  <StatusIndicator
                    tone={valid ? 'success' : 'failure'}
                    label={t(valid ? 'agents.editor.valid' : 'agents.editor.invalid')}
                  />
                )}
                <span className="text-xs text-fg-secondary" data-testid="agent-issue-counts">
                  {t('agents.editor.issueCounts', { errors: errorCount, warnings: warningCount })}
                </span>
                <span className="text-xs text-fg-muted" data-testid="agent-dirty-state">
                  {t(
                    readOnly
                      ? 'agents.editor.stateReadOnly'
                      : dirty
                        ? 'agents.editor.stateUnsaved'
                        : 'agents.editor.stateSaved',
                  )}
                </span>
              </div>
              {stateDetails ? (
                <div className="flex flex-col gap-2.5 rounded-sm border border-line bg-panel px-3 py-2.5">
                  {!sendable ? (
                    <p className="text-sm text-failure" data-testid="agent-field-problems">
                      {t('agents.editor.fieldProblems')}
                    </p>
                  ) : null}
                  {preview.state === 'error' ? (
                    <FailureNotice failure={preview.failure} testId="agent-preview-error" />
                  ) : null}
                  <IssueList issues={issues} testId="agent-issues" />
                  {validation ? (
                    <div data-testid="agent-validation" data-valid={validation.valid}>
                      <Notice tone={validation.valid ? 'info' : 'failure'}>
                        {t(
                          validation.valid
                            ? 'agents.editor.validateOk'
                            : 'agents.editor.validateFailed',
                          {
                            errors: count(validation.issues, 'error'),
                            warnings: count(validation.issues, 'warning'),
                          },
                        )}
                      </Notice>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              icon={<CircleCheck className="size-3.5" aria-hidden="true" />}
              loading={validating}
              disabled={dirty && (!sendable || rendered === null)}
              onClick={() => void validate()}
              data-testid="agent-validate"
            >
              {t('agents.editor.validate')}
            </Button>
            {!mayWrite ? null : builtin ? (
              <Button
                variant="primary"
                icon={<Copy className="size-3.5" aria-hidden="true" />}
                onClick={() => setMode('duplicate')}
                data-testid="agent-duplicate-edit"
              >
                {t('agents.editor.duplicateAndEdit')}
              </Button>
            ) : (
              <>
                <Button
                  disabled={!dirty || saving}
                  onClick={() => {
                    setDraft(base.definition);
                    setFailure(null);
                    setValidation(null);
                  }}
                  data-testid="agent-discard"
                >
                  {t('agents.editor.discard')}
                </Button>
                <Button
                  variant="primary"
                  disabled={!canSave}
                  loading={saving}
                  onClick={() => void save()}
                  data-testid="agent-save"
                >
                  {t('agents.editor.save')}
                </Button>
              </>
            )}
            {items.length === 0 ? null : (
              <Menu
                items={items}
                trigger={
                  <IconButton
                    label={t('agents.actions.menu', { name: agent.name })}
                    variant="outline"
                    loading={working}
                    data-testid="agent-actions"
                  >
                    <Ellipsis className="size-4" aria-hidden="true" />
                  </IconButton>
                }
              />
            )}
          </div>
        </div>

        {/* Notes, the copy form and the confirmation: sentences, so at reading width. Nothing
            is drawn (and no gap is left) while there is none of them. */}
        <div className="flex max-w-(--layout-page-w) flex-col gap-3 empty:hidden">
          {!mayWrite ? (
            <SharedReadOnlyNote />
          ) : builtin ? (
            <Notice testId="agent-readonly">{t('agents.editor.readOnly')}</Notice>
          ) : null}

          {mayWrite && mode === 'duplicate' ? (
            <DuplicateAgentForm
              sourceId={agent.id}
              sourceName={agent.name}
              onCancel={() => setMode(null)}
              onDuplicated={(copy) => {
                setMode(null);
                void navigate({ to: '/agents/$agentId', params: { agentId: copy.agent.id } });
              }}
            />
          ) : null}
          {mayWrite && mode === 'delete' ? (
            <InlineConfirm
              testId="agent-delete-confirm"
              danger
              busy={working}
              title={t('agents.delete.title', { name: agent.name })}
              body={t('agents.delete.body')}
              confirmLabel={t('agents.actions.delete')}
              onConfirm={() => void remove()}
              onCancel={() => setMode(null)}
            />
          ) : null}

          {stale ? (
            <Notice
              tone="warning"
              testId="agent-stale"
              title={t('agents.editor.staleTitle', { revision: detail.agent.revision })}
              actions={
                <>
                  <Button
                    size="sm"
                    onClick={() => {
                      setBase(detail);
                      setDraft(detail.definition);
                      setFailure(null);
                    }}
                    data-testid="agent-stale-reload"
                  >
                    {t('agents.editor.staleReload')}
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() => {
                      setDraft(rebaseDefinition(draft, base.definition, detail.definition));
                      setBase(detail);
                      setFailure(null);
                    }}
                    data-testid="agent-stale-keep"
                  >
                    {t('agents.editor.staleKeep')}
                  </Button>
                </>
              }
            >
              {t('agents.editor.staleBody')}
            </Notice>
          ) : null}

          {failure ? <FailureNotice failure={failure} testId="agent-error" /> : null}
        </div>
      </header>

      <Tabs
        value={tab}
        onValueChange={(value) => setTab(value as AgentTab)}
        className="flex min-w-0 flex-col gap-5"
      >
        <div className="overflow-x-auto border-b border-line-subtle">
          <TabList className="h-9" aria-label={t('agents.tabs.label')}>
            {AGENT_TABS.map((id) => (
              <Tab key={id} value={id} data-testid={`agent-tab-${id}-trigger`}>
                {t(`agents.tabs.${id}`)}
                {id === 'skills' ? (
                  <span className="font-mono text-2xs text-fg-muted">{agent.skills.length}</span>
                ) : null}
              </Tab>
            ))}
          </TabList>
        </div>
        <TabPanel value="general">
          <GeneralTab {...tabProps} />
        </TabPanel>
        <TabPanel value="capabilities">
          <CapabilitiesTab {...tabProps} />
        </TabPanel>
        <TabPanel value="tasks">
          <TasksTab {...tabProps} />
        </TabPanel>
        <TabPanel value="skills">
          <SkillsTab detail={base} readOnly={readOnly} copyHint={mayWrite} onAssigned={adopt} />
        </TabPanel>
        <TabPanel value="tools">
          <ToolsTab {...tabProps} />
        </TabPanel>
        <TabPanel value="markdown">
          <MarkdownTab
            markdown={markdown}
            issues={issues}
            pending={previewPending}
            unsaved={dirty}
          />
        </TabPanel>
        <TabPanel value="history">
          <HistoryTab
            detail={base}
            readOnly={readOnly}
            unsaved={dirty}
            onRolledBack={(result) => {
              // Going back replaces the definition: unsaved edits do not survive it.
              applyAgentDetail(result);
              setBase(result);
              setDraft(result.definition);
              setValidation(null);
            }}
          />
        </TabPanel>
        {/* Kept mounted: the trial run in view must survive a look at another tab. */}
        <TabPanel value="trial" keepMounted>
          <TrialTab detail={base} unsaved={dirty} />
        </TabPanel>
        <TabPanel value="runs">
          <RunsTab agentId={agent.id} />
        </TabPanel>
      </Tabs>
    </div>
  );
}
