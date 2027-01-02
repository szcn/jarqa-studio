/**
 * The live skill workspace: eleven tabbed views over ONE `SKILL.md` text and its parsed form.
 * Used by the skill page (`/skills/$name`, mode `saved`) and by the skill draft panel of the
 * conversation workspace (mode `draft`).
 *
 * PROPS (fixed for the other lines of work):
 *
 *   mode               'saved' | 'draft'
 *   definitionMarkdown the `SKILL.md` text shown: the saved file, an unsaved preview, or the
 *                      draft's `content`
 *   definition         its parsed form (`SkillDocument`): `SkillDetail.document`, or the
 *                      `document` of `skillsApi.validate` / `skillsApi.previewEdit`
 *   issues             validation findings of that text
 *   onEditOp?          visual-editor changes as `SkillEditOp`s. The OWNER applies them on the
 *                      server (`skillsApi.previewEdit(markdown, ops)`) and passes the answer
 *                      back as the three props above; resolve true when applied, false when
 *                      refused. Absent: nothing is editable.
 *   readOnly?          true hides every edit control even when `onEditOp` is given (built-in
 *                      skill)
 *
 * Optional:
 *   saved?             facts only a saved skill has: `{ skill, markdown, revisions, files,
 *                      onRollback? }`. Feeds the version history, the diff of revisions and
 *                      the agents view. `markdown` is the text on disk (differs from
 *                      `definitionMarkdown` while there are unsaved changes).
 *   previousMarkdown?  draft mode: the draft's previous iteration, for the diff view
 *   linkAgent?         wraps an agent name in a link to its page (the page passes a router
 *                      link; a panel may leave it out)
 *   tab? / onTabChange? controlled tab; uncontrolled when left out
 *
 * This component never writes `SKILL.md` text itself: it shows the text it is given and
 * describes changes as operations. Unknown front matter keys, comments and the user's own
 * sections are therefore kept by construction (the server edits the text locally).
 */
import type {
  DefinitionIssue,
  DefinitionRevision,
  SkillDocument,
  SkillFile,
  SkillSummary,
} from '@studio/contracts';
import { useState, type ReactNode } from 'react';
import type { SkillEditOpInput } from '../api/skills';
import { CodeBlock, Tab, TabList, TabPanel, Tabs } from '../ds';
import { t } from '../i18n';
import { AgentsView, ToolsView } from './AgentsToolsViews';
import { DiffView } from './DiffView';
import { DiffTab, HistoryView, WORKING, type Comparison } from './HistoryDiffViews';
import { textDiff } from './lineDiff';
import { OverviewView } from './OverviewView';
import { IssueList, ViewBlock } from './parts';
import { SectionsView } from './SectionsView';
import { WorkflowEditor } from './WorkflowEditor';

export const SKILL_TABS = [
  'overview',
  'instructions',
  'workflow',
  'agents',
  'tools',
  'rules',
  'inputs',
  'outputs',
  'markdown',
  'history',
  'diff',
] as const;
export type SkillTab = (typeof SKILL_TABS)[number];

/** Resolves true when the operations were applied to the text, false when they were refused. */
export type SkillEditHandler = (ops: SkillEditOpInput[]) => Promise<boolean>;

export interface SavedSkillContext {
  skill: SkillSummary;
  /** The text on disk. */
  markdown: string;
  revisions: readonly DefinitionRevision[];
  files: readonly SkillFile[];
  /** Writes an old revision as a new one. Resolve true when done. */
  onRollback?: (revision: number) => Promise<boolean>;
}

export interface SkillWorkspaceProps {
  mode: 'saved' | 'draft';
  definitionMarkdown: string;
  definition: SkillDocument;
  issues: readonly DefinitionIssue[];
  onEditOp?: SkillEditHandler;
  readOnly?: boolean;
  saved?: SavedSkillContext;
  previousMarkdown?: string | null;
  linkAgent?: (agentId: string, label: ReactNode) => ReactNode;
  tab?: SkillTab;
  onTabChange?: (tab: SkillTab) => void;
}

export function SkillWorkspace({
  mode,
  definitionMarkdown,
  definition,
  issues,
  onEditOp,
  readOnly = false,
  saved,
  previousMarkdown,
  linkAgent,
  tab: controlledTab,
  onTabChange,
}: SkillWorkspaceProps) {
  const [ownTab, setOwnTab] = useState<SkillTab>('overview');
  const tab = controlledTab ?? ownTab;
  const setTab = (next: SkillTab) => {
    setOwnTab(next);
    onTabChange?.(next);
  };

  // One operation at a time: the next one must be applied to the text the last one produced.
  const [pending, setPending] = useState(false);
  const apply: SkillEditHandler | undefined =
    onEditOp && !readOnly
      ? async (ops) => {
          if (pending) return false;
          setPending(true);
          try {
            return await onEditOp(ops);
          } finally {
            setPending(false);
          }
        }
      : undefined;

  const current = saved?.skill.revision ?? 1;
  const dirty = saved !== undefined && saved.markdown !== definitionMarkdown;
  const [chosen, setChosen] = useState<Comparison | null>(null);
  const comparison: Comparison =
    chosen ??
    (dirty ? { from: current, to: WORKING } : { from: Math.max(1, current - 1), to: current });

  const errorCount = issues.filter((issue) => issue.severity === 'error').length;

  return (
    <Tabs
      value={tab}
      onValueChange={(value) => setTab(value as SkillTab)}
      // A container of its own: the views put their blocks in two columns by the width of the
      // workspace, which is the whole page on `/skills/$name` and a narrow panel beside a
      // conversation (where the page's container would say "wide").
      className="@container flex min-h-0 min-w-0 flex-col gap-4"
      data-testid="skill-workspace"
      data-mode={mode}
    >
      <div className="overflow-x-auto border-b border-line">
        <TabList className="h-9" aria-label={t('skills.tabs.label')}>
          {SKILL_TABS.map((id) => (
            <Tab key={id} value={id} data-testid={`skill-tab-${id}`}>
              {t(`skills.tabs.${id}`)}
              {id === 'overview' && errorCount > 0 ? (
                <span className="font-mono text-2xs text-failure">
                  {t('skills.tabs.errorCount', { n: errorCount })}
                </span>
              ) : null}
            </Tab>
          ))}
        </TabList>
      </div>

      <TabPanel value="overview">
        <OverviewView
          definition={definition}
          issues={issues}
          skill={saved?.skill}
          files={saved?.files}
          apply={apply}
          pending={pending}
        />
      </TabPanel>
      <TabPanel value="instructions">
        <SectionsView view="instructions" definition={definition} apply={apply} pending={pending} />
      </TabPanel>
      <TabPanel value="workflow">
        <WorkflowEditor steps={definition.workflow} apply={apply} pending={pending} />
      </TabPanel>
      <TabPanel value="agents">
        <AgentsView
          definition={definition}
          skillName={saved?.skill.name ?? null}
          apply={apply}
          pending={pending}
          linkAgent={linkAgent}
        />
      </TabPanel>
      <TabPanel value="tools">
        <ToolsView definition={definition} apply={apply} pending={pending} />
      </TabPanel>
      <TabPanel value="rules">
        <SectionsView view="rules" definition={definition} apply={apply} pending={pending} />
      </TabPanel>
      <TabPanel value="inputs">
        <SectionsView view="inputs" definition={definition} apply={apply} pending={pending} />
      </TabPanel>
      <TabPanel value="outputs">
        <SectionsView view="outputs" definition={definition} apply={apply} pending={pending} />
      </TabPanel>

      <TabPanel value="markdown">
        <div className="flex flex-col gap-3" data-testid="skill-view-markdown">
          <p className="text-sm text-pretty text-fg-secondary">
            {dirty
              ? t('skills.markdown.preview')
              : mode === 'draft'
                ? t('skills.markdown.draft')
                : t('skills.markdown.saved')}
          </p>
          <IssueList issues={issues} />
          <CodeBlock
            code={definitionMarkdown}
            label="SKILL.md"
            copyLabel={t('common.copy')}
            copiedLabel={t('common.copied')}
            maxHeightClass="max-h-[70vh]"
          />
        </div>
      </TabPanel>

      <TabPanel value="history">
        {saved ? (
          <HistoryView
            name={saved.skill.name}
            revisions={saved.revisions}
            current={current}
            onRollback={readOnly ? undefined : saved.onRollback}
            dirty={dirty}
            onCompare={(revision) => {
              setChosen({ from: revision, to: current });
              setTab('diff');
            }}
          />
        ) : (
          <div data-testid="skill-view-history">
            <ViewBlock title={t('skills.history.title')} description={t('skills.history.draft')} />
          </div>
        )}
      </TabPanel>

      <TabPanel value="diff">
        {saved ? (
          <DiffTab
            name={saved.skill.name}
            revisions={saved.revisions}
            current={current}
            savedMarkdown={saved.markdown}
            workingMarkdown={definitionMarkdown}
            comparison={comparison}
            onComparisonChange={setChosen}
          />
        ) : (
          <div className="flex flex-col gap-4" data-testid="skill-view-diff">
            {typeof previousMarkdown === 'string' ? (
              <DiffView
                diff={textDiff(previousMarkdown, definitionMarkdown)}
                beforeLabel={t('skills.diff.previousDraft')}
                afterLabel={t('skills.diff.currentDraft')}
              />
            ) : (
              <ViewBlock title={t('skills.diff.title')} description={t('skills.diff.firstDraft')} />
            )}
          </div>
        )}
      </TabPanel>
    </Tabs>
  );
}
