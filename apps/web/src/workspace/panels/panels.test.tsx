import type { WorkspaceDraft, WorkspacePanel, WorkspacePanelKind } from '@studio/contracts';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterContextProvider,
} from '@tanstack/react-router';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { definitionKeys } from '../../api/definitionQueries';
import { queryClient } from '../../api/queries';
import { initialConnectionState } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { TooltipProvider } from '../../ds';
import { t } from '../../i18n';
import { mockChatActions, resetChat, seedConversation } from '../../test/chat';
import {
  agentDetail,
  agentDraft,
  agentQuestion,
  agentRun,
  conversationWorkspace,
  planDraft,
  selectionDraft,
  skillDetail,
  skillDraft,
  skillSummary,
  taskSelection,
  testPlan,
} from '../../test/definitions';
import { apiError, conflict, fakeFetch, json } from '../../test/fetch';
import { asRole, ROLE_KINDS } from '../../test/roles';
import { panelRegistry, type WorkspacePanelProps } from '../registry';
import { createWorkspaceStore, WorkspaceStoreContext } from '../store';
import AgentActivityPanel from './AgentActivityPanel';
import AgentEditorPanel from './AgentEditorPanel';
import QuestionPanel, { answerText } from './QuestionPanel';
import SkillEditorPanel from './SkillEditorPanel';
import TaskSelectionPanel from './TaskSelectionPanel';
import TestPlanPanel from './TestPlanPanel';

type Route = (body: unknown) => Response;
let routes: Record<string, Route> = {};
let calls: { key: string; body: unknown }[] = [];

/** Answers `METHOD /path` from the table; anything else is a 404, as the server would. */
function serve(table: Record<string, Route>) {
  routes = { ...routes, ...table };
}

const called = (key: string) => calls.filter((call) => call.key === key);

beforeEach(() => {
  routes = {};
  calls = [];
  vi.stubGlobal(
    'fetch',
    fakeFetch((url, init) => {
      const key = `${init?.method ?? 'GET'} ${new URL(url, 'http://studio.test').pathname}`;
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      calls.push({ key, body });
      return routes[key]?.(body) ?? apiError(404, 'not_found');
    }),
  );
  queryClient.clear();
  useConnection.setState({ ...initialConnectionState, health: 'ok', socket: 'open' });
});

afterEach(() => {
  vi.unstubAllGlobals();
  queryClient.clear();
  useConnection.setState(initialConnectionState);
  resetChat();
});

function mount(
  Panel: ComponentType<WorkspacePanelProps>,
  kind: WorkspacePanelKind,
  target: WorkspacePanel['target'] = {},
) {
  const store = createWorkspaceStore();
  const panel: WorkspacePanel = { id: 'p1', kind, pinned: false, target };
  // Panels link into the library with router links: the library routes exist, on a memory
  // history that starts in a conversation.
  const root = createRootRoute();
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/c/$conversationId' }),
      createRoute({ getParentRoute: () => root, path: '/skills/$name' }),
      createRoute({ getParentRoute: () => root, path: '/agents/$agentId' }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/c/c1'] }),
  });
  render(
    <RouterContextProvider router={router}>
      <TooltipProvider>
        <WorkspaceStoreContext value={store}>
          <Panel panel={panel} definition={panelRegistry[kind]} />
        </WorkspaceStoreContext>
      </TooltipProvider>
    </RouterContextProvider>,
  );
  return { user: userEvent.setup(), store, router };
}

/** What `workspace.draft.updated` does: the draft is read again. */
const draftUpdated = (id: string) =>
  act(() => queryClient.invalidateQueries({ queryKey: definitionKeys.draft(id) }));

const serveDraft = (draft: WorkspaceDraft) =>
  serve({ [`GET /api/workspace-drafts/${draft.id}`]: () => json(draft) });

const button = (name: string) => screen.getByRole('button', { name });
const disabled = (element: HTMLElement) => element.matches(':disabled');

describe('agent draft panel', () => {
  const mountAgent = (draft: WorkspaceDraft) => {
    serveDraft(draft);
    return mount(AgentEditorPanel, 'agent_editor', { draftId: draft.id });
  };

  it('shows the definition fields, the rendered instructions and a valid state', async () => {
    mountAgent(agentDraft());

    const editor = await screen.findByTestId('draft-editor');
    expect(editor.getAttribute('data-valid')).toBe('true');
    expect(screen.getByRole('heading', { name: 'Örnek ajan' })).toBeTruthy();
    const fields = screen.getByTestId('definition-fields');
    expect(within(fields).getByText(t('drafts.fields.name'))).toBeTruthy();
    expect(within(fields).getByText('Örnek ajan')).toBeTruthy();
    // The Markdown chunk is loaded on first use: on a busy machine that takes over a second.
    expect(await screen.findByText('Örnek yönerge.', {}, { timeout: 10_000 })).toBeTruthy();
    expect(screen.getByTestId('draft-validity').textContent).toContain(
      t('drafts.validation.valid'),
    );
    expect(disabled(button(t('drafts.actions.save')))).toBe(false);
    expect(screen.queryByTestId('draft-issues')).toBeNull();
  }, 15_000);

  it('redraws live when the same draft is updated and marks what changed', async () => {
    const first = agentDraft();
    const { user } = mountAgent(first);
    await screen.findByTestId('draft-editor');
    expect(screen.getByTestId('draft-live').textContent).toBe('');

    serveDraft({
      ...first,
      iteration: 2,
      previousContent: first.content,
      content: first.content
        .replace('name: Örnek ajan', 'name: Mobil uzmanı')
        .replace('Örnek yönerge.', 'Örnek yönerge.\nMobil kontrolleri de yap.'),
    });
    await draftUpdated(first.id);

    await waitFor(() =>
      expect(screen.getByTestId('draft-editor').getAttribute('data-iteration')).toBe('2'),
    );
    expect(screen.getByTestId('draft-live').textContent).toContain(
      t('drafts.updatedLive', { n: 2 }),
    );
    const fields = screen.getByTestId('definition-fields');
    const name = fields.querySelector('[data-field="name"]')!;
    expect(name.getAttribute('data-changed')).toBe('changed');
    expect(name.textContent).toContain(t('drafts.changes.fieldChanged'));
    expect(fields.querySelector('[data-field="id"]')?.hasAttribute('data-changed')).toBe(false);

    await user.click(screen.getByRole('tab', { name: /Değişiklikler/ }));
    const diff = await screen.findByTestId('definition-diff');
    expect(diff.querySelectorAll('[data-kind="added"]')).toHaveLength(2);
    expect(diff.querySelectorAll('[data-kind="removed"]')).toHaveLength(1);

    await user.click(screen.getByRole('tab', { name: t('drafts.views.source') }));
    const source = await screen.findByTestId('definition-source');
    expect(source.querySelectorAll('[data-changed]')).toHaveLength(2);
  });

  it('shows the issues of an invalid draft and keeps saving closed', async () => {
    mountAgent(
      agentDraft('draft-agent', {
        valid: false,
        issues: [
          { severity: 'error', code: 'tools.unknown', message: 'Bilinmeyen araç: x', line: 4 },
          { severity: 'warning', code: 'skills.missing', message: 'Skill bulunamadı' },
        ],
      }),
    );

    const issues = await screen.findByTestId('draft-issues');
    expect(within(issues).getByText('Bilinmeyen araç: x')).toBeTruthy();
    expect(within(issues).getByText('tools.unknown')).toBeTruthy();
    expect(screen.getByTestId('draft-validity').textContent).toContain(
      t('drafts.validation.invalid', { errors: 1, warnings: 1 }),
    );
    expect(screen.getByTestId('draft-invalid-note')).toBeTruthy();
    expect(disabled(button(t('drafts.actions.save')))).toBe(true);
    expect(disabled(button(t('drafts.actions.saveAs')))).toBe(true);
    expect(disabled(button(t('drafts.actions.discard')))).toBe(false);
  });

  it('saves the draft and shows the revision it became', async () => {
    const draft = agentDraft();
    const { user, store, router } = mountAgent(draft);
    serve({
      'POST /api/workspace-drafts/draft-agent/save': () =>
        json({ ...draft, status: 'saved', savedRevision: 3 }),
    });

    await user.click(await screen.findByRole('button', { name: t('drafts.actions.save') }));

    const saved = await screen.findByTestId('draft-saved');
    expect(saved.textContent).toContain(t('drafts.saved', { name: 'ornek-ajan', revision: 3 }));
    // "Saved" is a success state, drawn like the draft's card in the conversation (not brand red).
    const badge = within(screen.getByTestId('draft-editor')).getByText(t('drafts.status.saved'));
    expect(badge.className).toContain('text-success');
    const link = within(saved).getByRole('link');
    expect(link.getAttribute('href')).toBe('/agents/ornek-ajan');
    expect(called('POST /api/workspace-drafts/draft-agent/save')[0]!.body).toEqual({});
    // A router link: the app moves to the library page, the document is not loaded again.
    await user.click(link);
    await waitFor(() => expect(router.state.location.pathname).toBe('/agents/ornek-ajan'));
    expect(screen.queryByTestId('draft-actions')).toBeNull();
    expect(store.getState().layout.panels).toEqual([]);
  });

  it('explains a name conflict and saves under another name', async () => {
    const draft = agentDraft();
    const { user } = mountAgent(draft);
    serve({
      'POST /api/workspace-drafts/draft-agent/save': (body) =>
        (body as { name?: string }).name === 'mobil-uzmani'
          ? json({ ...draft, name: 'mobil-uzmani', status: 'saved', savedRevision: 1 })
          : conflict('name_conflict'),
    });

    await user.click(await screen.findByRole('button', { name: t('drafts.actions.save') }));
    const error = await screen.findByTestId('draft-error');
    expect(error.getAttribute('data-conflict')).toBe('name_conflict');
    expect(error.textContent).toContain(t('drafts.conflict.name_conflict'));

    const name = screen.getByLabelText(t('drafts.saveAs.label'));
    expect((name as HTMLInputElement).value).toBe('ornek-ajan');
    await user.clear(name);
    await user.type(name, 'Geçersiz Ad');
    expect(screen.getByText(t('drafts.saveAs.invalidName'))).toBeTruthy();
    expect(disabled(button(t('drafts.saveAs.submit')))).toBe(true);
    await user.clear(name);
    await user.type(name, 'mobil-uzmani');
    await user.click(button(t('drafts.saveAs.submit')));

    expect((await screen.findByTestId('draft-saved')).textContent).toContain('mobil-uzmani');
    expect(called('POST /api/workspace-drafts/draft-agent/save')[1]!.body).toEqual({
      name: 'mobil-uzmani',
    });
  });

  it('on a stale revision closes saving and leads to discarding', async () => {
    const draft = agentDraft('draft-agent', { baseRevision: 2 });
    const { user } = mountAgent(draft);
    serve({
      'POST /api/workspace-drafts/draft-agent/save': () => conflict('stale_revision'),
      'POST /api/workspace-drafts/draft-agent/discard': () =>
        json({ ...draft, status: 'discarded' }),
    });

    await user.click(await screen.findByRole('button', { name: t('drafts.actions.save') }));

    expect((await screen.findByTestId('draft-error')).textContent).toContain(
      t('drafts.conflict.stale_revision'),
    );
    expect(screen.getByText(t('drafts.hints.stale'))).toBeTruthy();
    expect(disabled(button(t('drafts.actions.save')))).toBe(true);

    await user.click(button(t('drafts.actions.discard')));
    expect(called('POST /api/workspace-drafts/draft-agent/discard')).toHaveLength(0);
    await user.click(button(t('drafts.discard.confirm')));

    expect(await screen.findByTestId('draft-discarded')).toBeTruthy();
    expect(called('POST /api/workspace-drafts/draft-agent/discard')).toHaveLength(1);
    expect(screen.queryByTestId('draft-actions')).toBeNull();
  });

  it('says so when the server refuses an invalid draft; the draft stays a draft', async () => {
    const { user } = mountAgent(agentDraft());
    serve({
      'POST /api/workspace-drafts/draft-agent/save': () => apiError(400, 'bad_request'),
    });
    await user.click(await screen.findByRole('button', { name: t('drafts.actions.save') }));
    expect((await screen.findByTestId('draft-error')).textContent).toContain(
      t('drafts.errors.invalid'),
    );
    expect(screen.getByTestId('draft-editor').getAttribute('data-draft-status')).toBe('draft');
  });

  it('validates on the server again and closes saving when that finds errors', async () => {
    const draft = agentDraft('draft-agent', { previousContent: 'önceki' });
    const { user } = mountAgent(draft);
    // The draft's own write answers with the verdict of that text; no other endpoint is used.
    serve({
      'PUT /api/workspace-drafts/draft-agent': () =>
        json({
          ...draft,
          iteration: 2,
          valid: false,
          issues: [{ severity: 'error', code: 'skills.missing', message: 'Skill artık yok' }],
        }),
    });

    await user.click(await screen.findByRole('button', { name: t('drafts.actions.validate') }));

    expect(await screen.findByText('Skill artık yok')).toBeTruthy();
    expect(called('PUT /api/workspace-drafts/draft-agent')).toEqual([
      {
        key: 'PUT /api/workspace-drafts/draft-agent',
        body: { content: draft.content, baseIteration: draft.iteration },
      },
    ]);
    expect(called('POST /api/agents/validate')).toEqual([]);
    expect(called('POST /api/skills/validate')).toEqual([]);
    expect(screen.getByTestId('draft-checked').textContent).not.toBe('');
    expect(screen.getByTestId('draft-editor').getAttribute('data-valid')).toBe('false');
    expect(disabled(button(t('drafts.actions.save')))).toBe(true);
    // The check is this panel's own write, not an update that arrived while it was open.
    expect(screen.getByTestId('draft-live').textContent).toBe('');
  });

  it('reports a validation that could not be made and leaves the draft as it was', async () => {
    const draft = agentDraft();
    const { user } = mountAgent(draft);
    serve({ 'PUT /api/workspace-drafts/draft-agent': () => apiError(500, 'internal') });

    await user.click(await screen.findByRole('button', { name: t('drafts.actions.validate') }));

    expect(await screen.findByTestId('draft-error')).toBeTruthy();
    expect(screen.getByTestId('draft-checked').textContent).toBe('');
    expect(screen.getByTestId('draft-editor').getAttribute('data-valid')).toBe('true');
  });

  it('applies a hand edit of the source to the draft', async () => {
    const draft = agentDraft();
    const { user } = mountAgent(draft);
    const edited = `${draft.content}\nElle eklenen satır.\n`;
    serve({
      'PUT /api/workspace-drafts/draft-agent': () =>
        json({ ...draft, iteration: 2, previousContent: draft.content, content: edited }),
    });

    await user.click(await screen.findByRole('tab', { name: t('drafts.views.source') }));
    await user.click(await screen.findByRole('button', { name: t('drafts.edit.start') }));
    await user.type(screen.getByLabelText(t('drafts.edit.label')), 'Elle eklenen satır.');
    await user.click(button(t('drafts.edit.apply')));

    await waitFor(() =>
      expect(screen.getByTestId('draft-editor').getAttribute('data-iteration')).toBe('2'),
    );
    expect(called('PUT /api/workspace-drafts/draft-agent')[0]!.body).toEqual({
      content: `${draft.content}Elle eklenen satır.`,
      baseIteration: 1,
    });
  });

  it('without a draft id shows the newest agent draft of the open conversation', async () => {
    seedConversation([]);
    serve({
      'GET /api/conversations/c1/workspace': () =>
        json(conversationWorkspace({ drafts: [skillDraft(), agentDraft()] })),
    });
    mount(AgentEditorPanel, 'agent_editor');
    expect((await screen.findByTestId('draft-editor')).getAttribute('data-draft-id')).toBe(
      'draft-agent',
    );
  });

  it('says there is no draft, and reports a draft that cannot be read', async () => {
    mount(AgentEditorPanel, 'agent_editor');
    expect(screen.getByText(t('drafts.none.agent.title'))).toBeTruthy();

    mount(AgentEditorPanel, 'agent_editor', { draftId: 'yok' });
    expect(await screen.findByText(t('drafts.errors.notFound'))).toBeTruthy();
  });

  it('shows a saved agent read only', async () => {
    serve({ 'GET /api/agents/ornek-ajan': () => json(agentDetail()) });
    mount(AgentEditorPanel, 'agent_editor', { agentId: 'ornek-ajan' });

    const saved = await screen.findByTestId('saved-definition');
    expect(saved.getAttribute('data-revision')).toBe('1');
    expect(within(saved).getByRole('link').getAttribute('href')).toBe('/agents/ornek-ajan');
    expect(screen.queryByRole('button', { name: t('drafts.actions.save') })).toBeNull();
    expect(screen.queryByRole('button', { name: t('drafts.edit.start') })).toBeNull();
  });

  // K-433: a Test mühendisi is not told to edit or duplicate what only an administrator changes.
  it.each(ROLE_KINDS)('%s: the note under a saved agent', async (kind) => {
    const me = asRole(kind);
    onTestFinished(() => me.mockRestore());
    useConnection.setState({ socket: 'open' });
    serve({ 'GET /api/agents/ornek-ajan': () => json(agentDetail()) });
    mount(AgentEditorPanel, 'agent_editor', { agentId: 'ornek-ajan' });
    const note = await screen.findByTestId('saved-definition-note');
    expect(note.textContent).toBe(
      kind === 'tester'
        ? 'Kayıtlı tanım. Değişikliği yönetici yapar.'
        : 'Kayıtlı tanım. Düzenlemek için kütüphanedeki sayfasını aç.',
    );
    expect(note.textContent).toBe(
      t(kind === 'tester' ? 'roles.savedNote' : 'drafts.savedView.note'),
    );
  });

  it.each(ROLE_KINDS)('%s: the note under a saved built-in agent', async (kind) => {
    const me = asRole(kind);
    onTestFinished(() => me.mockRestore());
    useConnection.setState({ socket: 'open' });
    serve({
      'GET /api/agents/ornek-ajan': () =>
        json(agentDetail('ornek-ajan', { agent: { source: 'builtin' } })),
    });
    mount(AgentEditorPanel, 'agent_editor', { agentId: 'ornek-ajan' });
    const note = await screen.findByTestId('saved-definition-note');
    expect(note.textContent).toBe(
      kind === 'tester'
        ? 'Yerleşik tanım salt okunur. Değişikliği yönetici yapar.'
        : 'Yerleşik tanım salt okunur. Düzenlemek için kütüphanede çoğalt.',
    );
    expect(note.textContent).toBe(
      t(kind === 'tester' ? 'roles.savedBuiltinNote' : 'drafts.savedView.builtinNote'),
    );
  });
});

describe('skill draft panel', () => {
  it('shows the draft in the skill workspace, parsed by the server', async () => {
    const draft = skillDraft();
    serveDraft(draft);
    const detail = skillDetail();
    serve({
      'POST /api/skills/validate': () =>
        json({ document: detail.document, issues: [], valid: true }),
    });
    mount(SkillEditorPanel, 'skill_editor', { draftId: draft.id });

    expect(await screen.findByTestId('skill-draft-workspace')).toBeTruthy();
    expect(screen.getByTestId('draft-editor').getAttribute('data-draft-kind')).toBe('skill');
    expect(called('POST /api/skills/validate')[0]!.body).toEqual({ markdown: draft.content });
    expect(disabled(button(t('drafts.actions.save')))).toBe(false);
  });

  it('falls back to the plain document when the text cannot be parsed there', async () => {
    const draft = skillDraft('draft-skill', {
      iteration: 2,
      previousContent: skillDraft().content.replace('Örnek skill', 'Eski ad'),
    });
    serveDraft(draft);
    mount(SkillEditorPanel, 'skill_editor', { draftId: draft.id });

    const fields = await screen.findByTestId('definition-fields');
    expect(
      fields.querySelector('[data-field="metadata.studio-title"]')!.getAttribute('data-changed'),
    ).toBe('changed');
  });
});

describe('task selection panel', () => {
  it('shows agents, skills, reasons, what is missing, steps and required information', async () => {
    const selection = taskSelection('draft-selection', {
      conversationId: 'c1',
      missingCapabilities: [{ capability: 'ui_testing', impact: 'Arayüz yürütülemez.' }],
      missingSkills: [{ name: 'favori-akisi', purpose: 'Favori akışını kapsar.', draftId: 'd7' }],
      steps: [
        { title: 'Senaryoları tasarla', agentId: 'ornek-ajan', executability: 'ready', note: null },
        { title: 'Ortamı öğren', agentId: null, executability: 'pending', note: 'Adres gerekli.' },
        { title: 'Tarayıcıda yürüt', agentId: null, executability: 'blocked', note: null },
      ],
      requiredInformation: ['Test ortamının adresi'],
    });
    serveDraft(selectionDraft('draft-selection', { content: JSON.stringify(selection) }));
    const { user, store } = mount(TaskSelectionPanel, 'task_selection', {
      draftId: 'draft-selection',
    });

    const panel = await screen.findByTestId('task-selection');
    const agents = within(screen.getByTestId('selection-agents'));
    expect(agents.getByText('Örnek ajan')).toBeTruthy();
    expect(agents.getByText('Senaryoları tasarlar.')).toBeTruthy();
    expect(agents.getByText('Görev türü eşleşiyor.')).toBeTruthy();
    expect(agents.getByText('test_scenario_generation')).toBeTruthy();
    const skills = within(screen.getByTestId('selection-skills'));
    expect(skills.getByText('Örnek skill')).toBeTruthy();
    expect(skills.getByText(t('selection.usedBy', { agents: 'Örnek ajan' }))).toBeTruthy();
    const missing = within(screen.getByTestId('selection-missing'));
    expect(missing.getByText('Arayüz yürütülemez.')).toBeTruthy();
    expect(missing.getByText('favori-akisi')).toBeTruthy();
    expect(screen.getByText('Test ortamının adresi')).toBeTruthy();

    const steps = screen.getByTestId('selection-steps');
    expect(
      [...steps.querySelectorAll('[data-executability]')].map((step) =>
        step.getAttribute('data-executability'),
      ),
    ).toEqual(['ready', 'pending', 'blocked']);
    expect(within(steps).getByText(t('selection.executability.blocked'))).toBeTruthy();

    // I-UX #436: the task type is an identifier: upper-cased without the Turkish dotted İ.
    const header = within(panel).getAllByText(selection.taskType)[0]!;
    expect(header.getAttribute('lang')).toBe('en');

    // No invented success score: no percentage, no rating, no "success" tone anywhere.
    expect(panel.textContent).not.toMatch(/%|\d+\s*\/\s*\d+|skor/i);
    expect(panel.querySelector('.bg-success')).toBeNull();
    expect(screen.getByText(t('selection.noScores'))).toBeTruthy();

    await user.click(button(t('selection.openDraft')));
    expect(store.getState().layout.panels).toMatchObject([
      { kind: 'skill_editor', target: { draftId: 'd7' }, title: 'favori-akisi' },
    ]);
  });

  it('FAZ 8: shows the mode, the expert role and the short rationale of a chosen agent', async () => {
    const base = taskSelection('draft-selection');
    const selection = taskSelection('draft-selection', {
      mode: 'task_graph',
      agents: [
        {
          ...base.agents[0]!,
          agentId: 'ui-test-expert',
          rationale: {
            summary: 'Arayüz testi eşleşiyor.',
            taskTypes: ['ui_test'],
            domain: null,
            capabilities: { matched: ['ui_testing'], missing: [] },
            model: { provider: null, model: null, fit: 'default' },
            tools: { granted: [], missing: [] },
            environment: { status: 'not_needed', environmentId: null },
            permissions: { writes: false, needsApproval: false },
            skills: { compatible: [], incompatible: [] },
            performance: null,
          },
        },
      ],
    });
    serveDraft(selectionDraft('draft-selection', { content: JSON.stringify(selection) }));
    mount(TaskSelectionPanel, 'task_selection', { draftId: 'draft-selection' });

    await screen.findByTestId('task-selection');
    expect(screen.getByText(t('agentRationale.mode.task_graph'))).toBeTruthy();
    const agents = within(screen.getByTestId('selection-agents'));
    expect(agents.getByText(t('agentRationale.expertRole.ui_test_expert'))).toBeTruthy();
    expect(agents.getByTestId('agent-rationale-summary').textContent).toContain(
      'Arayüz testi eşleşiyor.',
    );
    expect(agents.getByTestId('agent-performance').textContent).toContain('henüz veri yok');
  });

  it('does not draw content that is not a selection', async () => {
    serveDraft(selectionDraft('draft-selection', { content: '{"agents": 5}' }));
    mount(TaskSelectionPanel, 'task_selection', { draftId: 'draft-selection' });
    expect(await screen.findByTestId('selection-invalid')).toBeTruthy();
    expect(screen.queryByTestId('task-selection')).toBeNull();
  });
});

describe('test plan panel', () => {
  it('shows the plan with pending and blocked scenarios and nothing as passed', async () => {
    const base = testPlan().scenarios[0]!;
    const plan = testPlan({
      assumptions: ['Kullanıcı giriş yapmış.'],
      risks: [{ text: 'Ortam kararsız.', level: 'high' }],
      scenarios: [
        base,
        { ...base, id: 'S2', title: 'Bilgi bekleyen', state: 'pending', stateReason: 'Adres yok' },
        {
          ...base,
          id: 'S3',
          title: 'Yürütme isteyen',
          state: 'blocked',
          stateReason: 'Tarayıcı aracı bu sürümde yok',
        },
      ],
    });
    serveDraft(planDraft('draft-plan', { content: JSON.stringify(plan) }));
    serve({
      'GET /api/skills': () =>
        json({ items: [skillSummary('ornek-skill', { version: '2.1.0', revision: 5 })] }),
    });
    mount(TestPlanPanel, 'test_plan', { draftId: 'draft-plan' });

    const panel = await screen.findByTestId('test-plan');
    expect(screen.getByTestId('plan-not-executed').textContent).toContain(t('plan.notExecuted'));
    expect(screen.getByTestId('plan-counts').textContent).toContain(
      t('plan.counts', { designed: 1, pending: 1, blocked: 1 }),
    );
    expect(screen.getByText('Örnek görev anlayışı.')).toBeTruthy();
    // In the requirement list, and once per covering scenario in the coverage table.
    expect(screen.getAllByText('Örnek gereksinim.')).toHaveLength(4);
    // Requirement → scenario → expert → skill version; the library gives the version.
    const coverage = within(screen.getByTestId('coverage-table')).getAllByRole('row');
    expect(coverage).toHaveLength(4);
    expect(coverage[1]!.textContent).toContain('Örnek senaryo');
    expect(coverage[1]!.textContent).toContain('ornek-ajan');
    await waitFor(() =>
      expect(within(coverage[1]!).getByTestId('coverage-skill').textContent).toBe(
        'ornek-skill@2.1.0',
      ),
    );
    expect(screen.getByText('Kullanıcı giriş yapmış.')).toBeTruthy();
    expect(screen.getByText('Ortam kararsız.')).toBeTruthy();

    const scenarios = screen.getByTestId('plan-scenarios');
    expect(
      [...scenarios.querySelectorAll('[data-scenario]')].map((item) => [
        item.getAttribute('data-scenario'),
        item.getAttribute('data-state'),
      ]),
    ).toEqual([
      ['S1', 'designed'],
      ['S2', 'pending'],
      ['S3', 'blocked'],
    ]);
    expect(within(scenarios).getByText(t('plan.state.designed'))).toBeTruthy();
    expect(within(scenarios).getByText('Tarayıcı aracı bu sürümde yok')).toBeTruthy();
    expect(scenarios.textContent).not.toMatch(/geçti|passed|başarılı|tamamlandı/i);
    expect(panel.querySelector('.bg-success')).toBeNull();
  });

  it('FAZ 8: shows the knowledge uncertainties the server wrote on the plan', async () => {
    const plan = testPlan({
      knowledgeUncertainties: [
        { kind: 'historical_only', labels: ['K1'], note: 'Yalnız eski bir hata kaydı.' },
      ],
    });
    serveDraft(planDraft('draft-plan', { content: JSON.stringify(plan) }));
    mount(TestPlanPanel, 'test_plan', { draftId: 'draft-plan' });

    const item = await screen.findByTestId('knowledge-uncertainty');
    expect(item.dataset.kind).toBe('historical_only');
    expect(within(item).getByText('Yalnız eski bir hata kaydı.')).toBeTruthy();
  });

  it('does not draw content that is not a plan, and says when there is none', async () => {
    serveDraft(
      planDraft('draft-plan', {
        content: '{',
        valid: false,
        issues: [{ severity: 'error', code: 'plan.invalid', message: 'Senaryo yok' }],
      }),
    );
    mount(TestPlanPanel, 'test_plan', { draftId: 'draft-plan' });
    expect(await screen.findByTestId('plan-invalid')).toBeTruthy();
    expect(screen.getByText('Senaryo yok')).toBeTruthy();

    mount(TestPlanPanel, 'test_plan');
    expect(screen.getByText(t('plan.noPlan.title'))).toBeTruthy();
  });
});

describe('question panel', () => {
  it('sends the answer as a message of the conversation with the question id', async () => {
    const question = agentQuestion();
    serve({ 'GET /api/questions/q1': () => json(question) });
    const { send } = mockChatActions({
      send: async () => ({
        ok: true,
        conversationId: 'c1',
        userMessageId: 'u9',
        assistantMessageId: null,
      }),
    });
    const { user } = mount(QuestionPanel, 'user_input_request', { questionId: 'q1' });

    const submit = await screen.findByRole('button', {
      name: t('panels.user_input_request.send'),
    });
    expect(screen.getByText(/Hangi ortam test edilecek\?/)).toBeTruthy();
    expect(disabled(submit)).toBe(true);

    await user.click(screen.getByRole('radio', { name: 'Ön üretim' }));
    expect(disabled(submit)).toBe(true);
    await user.type(screen.getByLabelText(t('panels.user_input_request.answer')), 'Yok');
    await user.click(submit);

    expect(send).toHaveBeenCalledWith({
      text: 'Hangi ortam test edilecek?\nÖn üretim\n\nEklemek istediğin bir şey var mı?\nYok',
      conversationId: 'c1',
      questionId: 'q1',
    });
  });

  it('shows why a send was refused and keeps the answer', async () => {
    serve({ 'GET /api/questions/q1': () => json(agentQuestion('q1', { questions: [ONE] })) });
    mockChatActions({
      send: async () => ({
        ok: false,
        error: { reason: 'busy', key: 'chat.errors.busy', detail: null },
      }),
    });
    const { user } = mount(QuestionPanel, 'user_input_request', { questionId: 'q1' });

    await user.click(await screen.findByRole('checkbox', { name: 'UI' }));
    await user.click(screen.getByRole('checkbox', { name: 'API' }));
    await user.click(button(t('panels.user_input_request.send')));

    expect((await screen.findByTestId('question-error')).textContent).toContain(
      t('chat.errors.busy'),
    );
    expect((screen.getByRole('checkbox', { name: 'API' }) as HTMLInputElement).checked).toBe(true);
  });

  it('dismisses without an answer, and shows a closed question read only', async () => {
    const question = agentQuestion();
    serve({
      'GET /api/questions/q1': () => json(question),
      'POST /api/questions/q1/dismiss': () => json({ ...question, status: 'dismissed' }),
    });
    const { user } = mount(QuestionPanel, 'user_input_request', { questionId: 'q1' });

    await user.click(
      await screen.findByRole('button', { name: t('panels.user_input_request.dismiss') }),
    );

    expect(await screen.findByText(t('panels.user_input_request.dismissedNote'))).toBeTruthy();
    expect(screen.getByTestId('question-panel').getAttribute('data-status')).toBe('dismissed');
    expect(screen.queryByRole('button', { name: t('panels.user_input_request.send') })).toBeNull();
    expect(disabled(screen.getByRole('radio', { name: 'Test' }))).toBe(true);
  });

  it('asks before closing a question a run waits for: closing it ends that run', async () => {
    const question = agentQuestion('q1', { testRunId: 'run-1' });
    let dismissed = 0;
    serve({
      'GET /api/questions/q1': () => json(question),
      'POST /api/questions/q1/dismiss': () => {
        dismissed += 1;
        return json({ ...question, status: 'dismissed' });
      },
    });
    const { user } = mount(QuestionPanel, 'user_input_request', { questionId: 'q1' });

    await user.click(await screen.findByTestId('question-panel-dismiss'));
    const confirm = screen.getByTestId('question-dismiss-confirm');
    expect(confirm.textContent).toContain(t('questions.dismissConfirm.body'));
    expect(dismissed).toBe(0);
    await user.click(screen.getByTestId('question-dismiss-confirm-cancel'));
    expect(screen.queryByTestId('question-dismiss-confirm')).toBeNull();
    expect(dismissed).toBe(0);
    expect(screen.getByTestId('question-panel').getAttribute('data-status')).toBe('open');

    await user.click(screen.getByTestId('question-panel-dismiss'));
    await user.click(screen.getByTestId('question-dismiss-confirm-accept'));
    expect(await screen.findByText(t('panels.user_input_request.dismissedNote'))).toBeTruthy();
    expect(dismissed).toBe(1);
  });

  it('without a question id shows the newest open question of the open conversation', async () => {
    seedConversation([]);
    serve({
      'GET /api/conversations/c1/workspace': () =>
        json(
          conversationWorkspace({
            questions: [agentQuestion('q1', { status: 'answered' }), agentQuestion('q2')],
          }),
        ),
    });
    mount(QuestionPanel, 'user_input_request');
    expect((await screen.findByTestId('question-panel')).getAttribute('data-question-id')).toBe(
      'q2',
    );
  });

  const ONE = {
    id: 'tur',
    text: 'Hangi katmanlar?',
    options: ['UI', 'API'],
    multiple: true,
    kind: 'text' as const,
  };

  it('writes one answer plainly and several with their questions', () => {
    const single = agentQuestion('q1', { questions: [ONE] });
    expect(answerText(single, { tur: { chosen: ['UI', 'API'], text: ' ikisi de ' } })).toBe(
      'UI, API, ikisi de',
    );
  });
});

describe('agent activity panel', () => {
  it('shows one run: skills given, tool calls with a denied one, and the result', async () => {
    serve({
      'GET /api/agent-runs/run-1': () => json(RUN),
      'GET /api/agents/runs/run-1': () => json(RUN),
      'GET /api/runs/run-1': () => json(RUN),
    });
    mount(AgentActivityPanel, 'agent_activity', { runId: 'run-1' });

    const run = await screen.findByTestId('run-activity');
    expect(run.getAttribute('data-status')).toBe('completed');
    expect(screen.getByTestId('run-skills').textContent).toContain(
      t('panels.agent_activity.run.skillRevision', { name: 'ornek-skill', revision: 3 }),
    );
    expect(screen.getByTestId('run-skipped-skills').textContent).toContain('eski-skill');
    const callRows = screen.getByTestId('run-tool-calls').querySelectorAll('[data-status]');
    expect([...callRows].map((row) => row.getAttribute('data-status'))).toEqual([
      'completed',
      'denied',
    ]);
    expect(callRows[1]!.textContent).toContain(t('panels.agent_activity.run.tool.denied'));
    expect(callRows[1]!.textContent).toContain('Ajanın bu araca izni yok');
    // "tamamlandı" says the work ended, not that anything passed: nothing here is green.
    expect(run.textContent).toContain(t('panels.agent_activity.run.status.completed'));
    expect(callRows[0]!.textContent).toContain(t('panels.agent_activity.run.tool.completed'));
    expect(run.querySelector('.bg-success')).toBeNull();
    expect(callRows[0]!.querySelector('.bg-neutral')).not.toBeNull();
    expect(await screen.findByText('Üç senaryo tasarlandı.')).toBeTruthy();
  });

  it('without a run id still shows the conversation activity', () => {
    mount(AgentActivityPanel, 'agent_activity');
    expect(screen.getByText(t('chat.activity.noConversation'))).toBeTruthy();
  });

  const RUN = agentRun('run-1', {
    status: 'completed',
    skills: [{ name: 'ornek-skill', revision: 3 }],
    skippedSkills: [{ name: 'eski-skill', reason: 'archived' }],
    output: 'Üç senaryo tasarlandı.',
    finishedAt: '2026-12-19T08:00:05.000Z',
    toolCalls: [
      {
        id: 't1',
        tool: 'skill.read',
        status: 'completed',
        summary: 'ornek-skill',
        detail: null,
        startedAt: '2026-12-19T08:00:01.000Z',
        finishedAt: '2026-12-19T08:00:02.000Z',
      },
      {
        id: 't2',
        tool: 'http.request',
        status: 'denied',
        summary: 'GET /favoriler',
        detail: 'Ajanın bu araca izni yok',
        startedAt: '2026-12-19T08:00:03.000Z',
        finishedAt: '2026-12-19T08:00:03.000Z',
      },
    ],
  });
});
