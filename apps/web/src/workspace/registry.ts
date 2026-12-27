import type { WorkspacePanel, WorkspacePanelKind } from '@studio/contracts';
import {
  Activity,
  ArrowLeftRight,
  Bot,
  Bug,
  ChartGantt,
  ClipboardCheck,
  FileImage,
  FileText,
  Globe,
  Library,
  ListChecks,
  MessageCircleQuestion,
  Network,
  SearchCheck,
  ShieldCheck,
  Split,
  SquarePen,
  Table2,
  Ticket,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import { lazy, type ComponentType, type LazyExoticComponent } from 'react';
import type { MessageKey } from '../i18n';
import { PANEL_TARGETS, type TargetKey } from './panelSpec';

export interface WorkspacePanelProps {
  panel: WorkspacePanel;
  definition: PanelDefinition;
}

export interface PanelDefinition {
  kind: WorkspacePanelKind;
  /** i18n key of the default tab title (a panel may override it with its own `title`). */
  titleKey: MessageKey;
  /** i18n key of the one-sentence description of what the panel shows. */
  bodyKey: MessageKey;
  icon: LucideIcon;
  component: LazyExoticComponent<ComponentType<WorkspacePanelProps>>;
  /** Narrowest width in px at which the panel is usable; the workspace never goes below it. */
  minWidth: number;
  /** Roadmap phase that delivers the real panel (docs/ROADMAP.md). */
  phase: number;
  /**
   * The references a panel of this kind can show (`panelSpec.ts`). A layout definition that
   * points the panel at anything else is refused before the component is ever mounted.
   */
  targetKeys: readonly TargetKey[];
}

/**
 * A kind without its real panel renders the same honest "not built yet" panel. Each phase
 * replaces `component` for the kinds it delivers; nothing else in the workspace changes.
 */
const placeholder = lazy(() => import('./panels/PlaceholderPanel'));
type PanelComponent = PanelDefinition['component'];

function define(
  kind: WorkspacePanelKind,
  icon: LucideIcon,
  phase: number,
  minWidth = 360,
  component: PanelComponent = placeholder,
): PanelDefinition {
  return {
    kind,
    icon,
    phase,
    minWidth,
    titleKey: `panels.${kind}.title`,
    bodyKey: `panels.${kind}.body`,
    component,
    targetKeys: PANEL_TARGETS[kind].allowed,
  };
}

const reviewFindingsPanel = lazy(() => import('./panels/review/ReviewFindingsPanel'));

/** Closed catalogue: one entry for every `WorkspacePanelKind`, enforced by the Record type. */
export const panelRegistry: Record<WorkspacePanelKind, PanelDefinition> = {
  live_browser: define(
    'live_browser',
    Globe,
    4,
    480,
    lazy(() => import('./panels/live/LiveBrowserPanel')),
  ),
  skill_editor: define(
    'skill_editor',
    SquarePen,
    3,
    420,
    lazy(() => import('./panels/SkillEditorPanel')),
  ),
  agent_editor: define(
    'agent_editor',
    Bot,
    3,
    420,
    lazy(() => import('./panels/AgentEditorPanel')),
  ),
  workflow_graph: define(
    'workflow_graph',
    Workflow,
    8,
    480,
    lazy(() => import('./panels/graph/WorkflowGraphPanel')),
  ),
  test_plan: define(
    'test_plan',
    ListChecks,
    3,
    360,
    lazy(() => import('./panels/TestPlanPanel')),
  ),
  task_selection: define(
    'task_selection',
    Split,
    3,
    360,
    lazy(() => import('./panels/TaskSelectionPanel')),
  ),
  agent_activity: define(
    'agent_activity',
    Activity,
    2,
    360,
    lazy(() => import('./panels/AgentActivityPanel')),
  ),
  execution_timeline: define(
    'execution_timeline',
    ChartGantt,
    4,
    420,
    lazy(() => import('./panels/timeline/ExecutionTimelinePanel')),
  ),
  api_inspector: define(
    'api_inspector',
    ArrowLeftRight,
    4,
    420,
    lazy(() => import('./panels/api/ApiInspectorPanel')),
  ),
  test_matrix: define(
    'test_matrix',
    Table2,
    4,
    480,
    lazy(() => import('./panels/matrix/TestMatrixPanel')),
  ),
  evidence_viewer: define(
    'evidence_viewer',
    FileImage,
    4,
    420,
    lazy(() => import('./panels/evidence/EvidenceViewerPanel')),
  ),
  // FAZ 8 (#426): the run report in the workspace (the `completed` view's first panel).
  report_viewer: define(
    'report_viewer',
    FileText,
    6,
    420,
    lazy(() => import('./panels/ReportViewerPanel')),
  ),
  jira_viewer: define(
    'jira_viewer',
    Ticket,
    7,
    420,
    lazy(() => import('./panels/jira/JiraIssuePanel')),
  ),
  user_input_request: define(
    'user_input_request',
    MessageCircleQuestion,
    3,
    360,
    lazy(() => import('./panels/QuestionPanel')),
  ),
  approval_request: define('approval_request', ShieldCheck, 3),
  failure_analysis: define(
    'failure_analysis',
    Bug,
    5,
    420,
    lazy(() => import('./panels/failure/FailureAnalysisPanel')),
  ),
  run_summary: define(
    'run_summary',
    ClipboardCheck,
    5,
    360,
    lazy(() => import('./panels/RunSummaryPanel')),
  ),
  knowledge_sources: define(
    'knowledge_sources',
    Library,
    7.4,
    360,
    lazy(() => import('./panels/knowledge/KnowledgeSourcesPanel')),
  ),
  // FAZ 8 (C0): contract only; the panels arrive with the UI session (W1, W6). Until then the
  // placeholder says what the panel will show ("henüz yok").
  multi_agent: define(
    'multi_agent',
    Network,
    8,
    480,
    lazy(() => import('./panels/graph/MultiAgentPanel')),
  ),
  review_findings: define('review_findings', SearchCheck, 8, 420, reviewFindingsPanel),
};

export const panelKinds = Object.keys(panelRegistry) as WorkspacePanelKind[];
