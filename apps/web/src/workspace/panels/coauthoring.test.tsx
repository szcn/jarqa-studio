import {
  pinnedSkillRef,
  type ComposedSkill,
  type WorkspaceDraft,
  type WorkspacePanel,
  type WorkspacePanelKind,
} from '@studio/contracts';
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
import { resetChat } from '../../test/chat';
import {
  composedSkill,
  draftPin,
  draftProposal,
  graphTask,
  proposalHunk,
  ruleConflict,
  SHA_B,
  taskGraph,
} from '../../test/composition';
import { agentDraft, skillDraft } from '../../test/definitions';
import { apiError, fakeFetch, json } from '../../test/fetch';
import { asRole, ROLE_KINDS } from '../../test/roles';
import { panelRegistry, type WorkspacePanelProps } from '../registry';
import { createWorkspaceStore, WorkspaceStoreContext } from '../store';
import AgentEditorPanel from './AgentEditorPanel';
import { acceptedUnresolvedIds } from './composition/CompositionView';
import { PinnedSkillBadge } from './composition/PinnedSkillBadge';
import { headingAbove, supersededToShow } from './proposals/DraftProposals';
import SkillEditorPanel from './SkillEditorPanel';

/*
 * FAZ 8 W3 (composition panel) and W4 (co-authoring: proposals, `baseIteration`, the merge
 * offer on 409 `stale_iteration`). The server endpoints do not exist yet: every answer is a
 * contract-valid fixture (`test/composition.ts`), served from a route table.
 */

type Route = (body: unknown) => Response;
let routes: Record<string, Route> = {};
let calls: { key: string; body: unknown }[] = [];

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
  return { user: userEvent.setup() };
}

const serveDraft = (draft: WorkspaceDraft) =>
  serve({ [`GET /api/workspace-drafts/${draft.id}`]: () => json(draft) });
const serveComposition = (composition: ComposedSkill) =>
  serve({ [`GET /api/compositions/${composition.id}`]: () => json(composition) });
const button = (name: string) => screen.getByRole('button', { name });

/* ================================ W3 ================================ */

describe('composition panel (W3)', () => {
  it('shows sourced rules, merged rules, steps not applied and the mandatory checks', async () => {
    serveComposition(composedSkill('comp-1', { draftId: null, draftIteration: null }));
    mount(SkillEditorPanel, 'skill_editor', { compositionId: 'comp-1' });

    const panel = await screen.findByTestId('composition');
    expect(panel.getAttribute('data-status')).toBe('needs_resolution');
    expect(within(panel).getByText(t('composition.noDraft'))).toBeTruthy();

    // Every rule with every source it came from; knowledge with its role and verification.
    const rules = within(screen.getByTestId('composition-rules')).getAllByTestId('composed-rule');
    expect(rules.map((rule) => rule.getAttribute('data-rule-id'))).toEqual([
      'R1',
      'R2',
      'R3',
      'R5',
    ]);
    const r1 = within(rules[0]!);
    expect(r1.getByText(t('composition.rules.mandatory'))).toBeTruthy();
    expect(r1.getByTestId('rule-sources').textContent).toContain(
      t('composition.source.skillStep', { name: 'professional-qa', revision: 3, step: 2 }),
    );
    expect(r1.getByTestId('rule-sources').textContent).toContain(
      t('composition.source.skillRequired'),
    );
    expect(r1.getByTestId('rule-sources').textContent).toContain(
      t('composition.source.knowledge', {
        label: 'K1',
        role: t('composition.role.business_rule'),
        verification: t('knowledge.explorer.verification.source'),
      }),
    );
    expect(within(rules[2]!).getByTestId('rule-sources').textContent).toContain(
      t('composition.role.historical_defect'),
    );
    expect(within(rules[1]!).getByTestId('rule-sources').textContent).toBe(
      t('composition.source.jira', { criterion: 'AC-2' }),
    );

    // Merged rules: R4 is no longer its own row.
    expect(screen.getByTestId('composition-merged').textContent).toContain(
      t('composition.rules.merged', { ids: 'R4' }),
    );

    // Steps that cannot be applied here, with the reason.
    const notApplicable = screen.getByTestId('composition-not-applicable');
    expect(
      within(notApplicable).getByText(t('composition.notApplicable.code.platform_unsupported')),
    ).toBeTruthy();
    expect(within(notApplicable).getByText('Bu ortamda mobil tarayıcı yok.')).toBeTruthy();

    // Mandatory checks: preserved count, the step that went missing, the mandatory rules.
    expect(screen.getByTestId('composition-mandatory').textContent).toContain(
      t('composition.quality.mandatory', { preserved: 1, total: 2 }),
    );
    expect(screen.getByTestId('composition-missing').textContent).toContain(
      t('composition.quality.missingStep', {
        name: 'professional-qa',
        revision: 3,
        step: 5,
        title: 'Kanıt ekran görüntüsü',
      }),
    );
    expect(
      within(screen.getByTestId('composition-mandatory-rules'))
        .getAllByRole('listitem')
        .map((item) => item.getAttribute('data-rule-id')),
    ).toEqual(['R1']);

    // Real stages only: a skipped stage says so.
    const stages = screen.getByTestId('composition-stages');
    expect(stages.querySelector('[data-stage="defects"]')!.getAttribute('data-status')).toBe(
      'skipped',
    );
    expect(screen.getByText(t('composition.pinned.noGraph'))).toBeTruthy();
  });

  it('sends a conflict decision with the composition revision and shows the result', async () => {
    const composition = composedSkill('comp-1', { draftId: null, draftIteration: null });
    serveComposition(composition);
    const resolved = composedSkill('comp-1', {
      draftId: null,
      draftIteration: null,
      revision: 5,
      conflicts: [
        ruleConflict('C1', {
          resolution: {
            status: 'resolved',
            choice: 'keep_one',
            keptRuleId: 'R2',
            by: 'user',
            note: null,
            at: '2026-12-20T09:01:00.000Z',
          },
        }),
      ],
    });
    serve({ 'POST /api/compositions/comp-1/conflicts/C1/resolve': () => json(resolved) });
    const { user } = mount(SkillEditorPanel, 'skill_editor', { compositionId: 'comp-1' });

    const conflict = await screen.findByTestId('composition-conflict');
    expect(within(conflict).getByText(t('composition.conflicts.suggested'))).toBeTruthy();
    expect(conflict.querySelector('[data-suggested="true"]')!.getAttribute('data-rule-id')).toBe(
      'R2',
    );
    await user.click(
      within(conflict).getByRole('button', {
        name: t('composition.conflicts.keepOne', { rule: 'R2' }),
      }),
    );

    expect(called('POST /api/compositions/comp-1/conflicts/C1/resolve')[0]!.body).toEqual({
      choice: 'keep_one',
      keptRuleId: 'R2',
      baseRevision: 4,
    });
    await waitFor(() =>
      expect(screen.getByTestId('composition').getAttribute('data-revision')).toBe('5'),
    );
    expect(screen.getByTestId('conflict-resolution').textContent).toContain(
      t('composition.conflicts.resolved.keep_one', { rule: 'R2' }),
    );
    expect(within(screen.getByTestId('composition-conflict')).queryAllByRole('button')).toEqual([]);
    // #442: the rules of a resolved conflict no longer read as in conflict; no inner counter.
    const rule = screen
      .getAllByTestId('composed-rule')
      .find((item) => item.getAttribute('data-rule-id') === 'R2')!;
    expect(within(rule).queryByTestId('rule-conflicts')).toBeNull();
    expect(within(rule).getByTestId('rule-conflicts-resolved').textContent).toBe(
      t('composition.rules.resolvedConflicts', { ids: 'C1' }),
    );
    expect(screen.getByTestId('composition').textContent).not.toContain('revizyon');
  });

  it('cannot drop a conflict that holds a mandatory rule, and rereads a stale composition', async () => {
    const composition = composedSkill('comp-1', {
      draftId: null,
      draftIteration: null,
      conflicts: [ruleConflict('C1', { ruleIds: ['R1', 'R2'], suggestedRuleId: null })],
    });
    serveComposition(composition);
    serve({
      'POST /api/compositions/comp-1/conflicts/C1/resolve': () =>
        apiError(409, 'conflict', [
          { path: 'kind', message: 'stale_revision' },
          { path: 'currentRevision', message: '5' },
        ]),
    });
    const { user } = mount(SkillEditorPanel, 'skill_editor', { compositionId: 'comp-1' });

    await screen.findByTestId('composition-conflict');
    expect(button(t('composition.conflicts.dropAll')).matches(':disabled')).toBe(true);
    expect(screen.getByText(t('composition.conflicts.dropMandatory'))).toBeTruthy();

    await user.click(button(t('composition.conflicts.keepAll')));
    expect((await screen.findByTestId('conflict-error')).textContent).toBe(
      t('composition.conflicts.stale'),
    );
    await waitFor(() => expect(called('GET /api/compositions/comp-1').length).toBe(2));
  });

  it('shows the version the running task pinned, and that the draft moved on since', async () => {
    serveComposition(composedSkill('comp-1', { graphId: 'g1', graphTaskId: 't1' }));
    serveDraft(skillDraft('draft-skill', { iteration: 3, compositionId: 'comp-1' }));
    const library = {
      source: 'library',
      name: 'professional-qa',
      revision: 3,
      sha256: SHA_B,
    } as const;
    serve({
      'GET /api/graphs/g1': () =>
        json(
          taskGraph('g1', [
            graphTask('t1', {
              compositionId: 'comp-1',
              pinnedSkills: [draftPin('draft-skill', 2), library],
            }),
            graphTask('t2', { pinnedSkills: [draftPin('baska-taslak', 1)] }),
          ]),
        ),
    });
    mount(SkillEditorPanel, 'skill_editor', { compositionId: 'comp-1' });

    // The composition opens with its draft: the draft editor and the composition together.
    expect(await screen.findByTestId('draft-editor')).toBeTruthy();
    const pins = await screen.findByTestId('composition-pins');
    expect(
      within(pins)
        .getAllByTestId('pinned-skill')
        .map((pin) => pin.textContent),
    ).toEqual(['draft:draft-skill@2', 'professional-qa@3']);
    expect(screen.getByTestId('composition-pin-behind').textContent).toBe(
      t('composition.pinned.behind', { n: 3 }),
    );
  });

  it('says a task has pinned nothing before it starts', async () => {
    serveComposition(
      composedSkill('comp-1', {
        graphId: 'g1',
        graphTaskId: 't1',
        draftId: null,
        draftIteration: null,
      }),
    );
    serve({
      'GET /api/graphs/g1': () =>
        json(taskGraph('g1', [graphTask('t1', { status: 'pending', startedAt: null })])),
    });
    mount(SkillEditorPanel, 'skill_editor', { compositionId: 'comp-1' });
    expect(await screen.findByText(t('composition.pinned.notStarted'))).toBeTruthy();
    expect(screen.queryByTestId('pinned-skill')).toBeNull();
  });

  it('shows the composition of a skill draft opened by its id', async () => {
    serveDraft(skillDraft('draft-skill', { compositionId: 'comp-1' }));
    serveComposition(composedSkill());
    mount(SkillEditorPanel, 'skill_editor', { draftId: 'draft-skill' });
    expect(await screen.findByTestId('composition')).toBeTruthy();
    expect(screen.getByTestId('composition-library').textContent).toBe(t('composition.notSaved'));
  });

  // K-433: a Test mühendisi does not save to the library, and is not told to.
  it.each(ROLE_KINDS)('%s: what an unsaved composition says about the library', async (kind) => {
    const me = asRole(kind);
    onTestFinished(() => me.mockRestore());
    useConnection.setState({ socket: 'open' });
    serveDraft(skillDraft('draft-skill', { compositionId: 'comp-1' }));
    serveComposition(composedSkill());
    mount(SkillEditorPanel, 'skill_editor', { draftId: 'draft-skill' });
    expect(await screen.findByTestId('composition')).toBeTruthy();
    const text = screen.getByTestId('composition-library').textContent;
    expect(text).toBe(
      kind === 'tester'
        ? 'Bileşim kütüphaneye kendiliğinden yazılmaz. Kaydetmeyi yönetici yapar.'
        : 'Bileşim kütüphaneye kendiliğinden yazılmaz. Kalıcı olsun istersen taslağı kaydet; kayıt ayrı bir adımdır.',
    );
    expect(text).toBe(t(kind === 'tester' ? 'roles.compositionNotSaved' : 'composition.notSaved'));
  });
});

describe('#437 (K-311): saving a composition draft with unresolved conflicts', () => {
  it('a conflict accepted unresolved at a save reads as accepted, not as open (#442)', async () => {
    serveDraft(skillDraft('draft-skill', { compositionId: 'comp-1' }));
    serveComposition(
      composedSkill('comp-1', {
        customizations: [
          {
            id: '00000000-0000-4000-8000-0000000000a1',
            op: 'accept_unresolved_conflict',
            ruleId: null,
            conflictId: 'C1',
            by: 'user',
            reason: null,
            at: '2026-12-20T09:02:00.000Z',
          },
        ],
      }),
    );
    mount(SkillEditorPanel, 'skill_editor', { draftId: 'draft-skill' });
    const card = await screen.findByTestId('composition-conflict');
    expect(card.dataset.accepted).toBe('true');
    expect(card.dataset.resolution).toBe('unresolved');
    expect(within(card).getByTestId('conflict-accepted').textContent).toBe(
      t('composition.conflicts.acceptedUnresolved'),
    );
    expect(within(card).queryByText(t('composition.conflicts.unresolved'))).toBeNull();
    const rule = screen
      .getAllByTestId('composed-rule')
      .find((item) => item.getAttribute('data-rule-id') === 'R2')!;
    expect(within(rule).queryByTestId('rule-conflicts')).toBeNull();
    expect(within(rule).getByTestId('rule-conflicts-accepted').textContent).toBe(
      t('composition.rules.acceptedConflicts', { ids: 'C1' }),
    );
    expect(
      acceptedUnresolvedIds({
        conflicts: [ruleConflict('C1')],
        customizations: [],
      }).size,
    ).toBe(0);
  });

  const saveKey = 'POST /api/workspace-drafts/draft-skill/save';
  const savedDraft = () =>
    skillDraft('draft-skill', { compositionId: 'comp-1', status: 'saved', savedRevision: 1 });

  it('a mandatory conflict keeps "Kaydet" closed and says why', async () => {
    serveDraft(skillDraft('draft-skill', { compositionId: 'comp-1' }));
    // C1 now touches the mandatory R1.
    serveComposition(
      composedSkill('comp-1', { conflicts: [ruleConflict('C1', { ruleIds: ['R1', 'R2'] })] }),
    );
    mount(SkillEditorPanel, 'skill_editor', { draftId: 'draft-skill' });
    await screen.findByTestId('composition');
    await waitFor(() =>
      expect(button(t('drafts.actions.save')).hasAttribute('disabled')).toBe(true),
    );
    expect(button(t('drafts.actions.saveAs')).hasAttribute('disabled')).toBe(true);
    expect(screen.getByText(t('drafts.unresolved.mandatory', { ids: 'C1' }))).toBeTruthy();
    // W8: the closed save's reason is drawn like the composition's "decision waits".
    expect(screen.getByTestId('draft-save-hint').dataset.blocked).toBe('conflicts');
    expect(screen.getByTestId('draft-save-hint').className).toContain('text-warning');
    expect(called(saveKey)).toHaveLength(0);
  });

  it('optional conflicts are listed for confirmation and accepted by name', async () => {
    serveDraft(skillDraft('draft-skill', { compositionId: 'comp-1' }));
    serveComposition(composedSkill());
    serve({ [saveKey]: () => json(savedDraft()) });
    const { user } = mount(SkillEditorPanel, 'skill_editor', { draftId: 'draft-skill' });
    await screen.findByTestId('composition');
    await user.click(button(t('drafts.actions.save')));
    const confirm = await screen.findByTestId('draft-unresolved-confirm');
    expect(confirm.textContent).toContain(t('drafts.unresolved.confirmBody', { n: 1 }));
    expect(confirm.textContent).toContain(
      t('drafts.unresolved.item', { id: 'C1', summary: 'Zaman aşımı değerleri uyuşmuyor.' }),
    );
    expect(called(saveKey)).toHaveLength(0);
    // "Önce çözeyim" closes it without saving.
    await user.click(within(confirm).getByRole('button', { name: t('drafts.unresolved.keep') }));
    expect(screen.queryByTestId('draft-unresolved-confirm')).toBeNull();
    expect(called(saveKey)).toHaveLength(0);
    await user.click(button(t('drafts.actions.save')));
    await user.click(
      within(await screen.findByTestId('draft-unresolved-confirm')).getByRole('button', {
        name: t('drafts.unresolved.confirm'),
      }),
    );
    await waitFor(() => expect(called(saveKey)).toHaveLength(1));
    expect(called(saveKey)[0]!.body).toEqual({ acceptUnresolvedConflictIds: ['C1'] });
  });

  it('the server’s 409 is said in words, not as a generic failure', async () => {
    serveDraft(skillDraft('draft-skill', { compositionId: 'comp-1' }));
    // The panel still believes the conflict was resolved; the server knows better.
    serveComposition(
      composedSkill('comp-1', {
        conflicts: [
          ruleConflict('C1', {
            resolution: {
              status: 'resolved',
              choice: 'keep_one',
              keptRuleId: 'R2',
              by: 'user',
              note: null,
              at: '2026-12-20T09:00:00.000Z',
            },
          }),
        ],
      }),
    );
    serve({
      [saveKey]: () =>
        apiError(409, 'composition_unresolved_conflicts', [
          { path: 'compositionId', message: 'comp-1' },
          { path: 'conflictIds', message: 'C2' },
          { path: 'mandatoryConflictIds', message: '' },
          { path: 'mandatoryCount', message: '0' },
        ]),
    });
    const { user } = mount(SkillEditorPanel, 'skill_editor', { draftId: 'draft-skill' });
    await screen.findByTestId('composition');
    await user.click(button(t('drafts.actions.save')));
    const alert = await screen.findByTestId('draft-error');
    expect(alert.textContent).toContain(t('drafts.unresolved.refused', { ids: 'C2' }));
  });
});

describe('pinned skill badge', () => {
  it("names the version with the contract's pinnedSkillRef", () => {
    const pins = [
      draftPin('d-7', 4),
      { source: 'library', name: 'professional-qa', revision: 12, sha256: SHA_B } as const,
    ];
    render(
      <>
        {pins.map((pin) => (
          <PinnedSkillBadge key={pinnedSkillRef(pin)} pin={pin} />
        ))}
      </>,
    );
    const badges = screen.getAllByTestId('pinned-skill');
    expect(badges.map((badge) => badge.textContent)).toEqual(['draft:d-7@4', 'professional-qa@12']);
    expect(badges.map((badge) => badge.getAttribute('aria-label'))).toEqual([
      t('composition.pinned.label', { ref: 'draft:d-7@4' }),
      t('composition.pinned.label', { ref: 'professional-qa@12' }),
    ]);
  });
});

/* ================================ W4 ================================ */

describe('draft proposals (W4)', () => {
  const draft = skillDraft('draft-skill', {
    iteration: 2,
    lastEditor: 'user',
    openProposals: 1,
  });

  it('shows who wrote last and accepts one part with the iteration the user saw', async () => {
    serveDraft(draft);
    const proposal = draftProposal();
    serve({ 'GET /api/workspace-drafts/draft-skill/proposals': () => json({ items: [proposal] }) });
    serve({
      'POST /api/workspace-drafts/draft-skill/proposals/prop-1/decide': () =>
        json({
          outcome: 'merged',
          draft: { ...draft, iteration: 3, lastEditor: 'user', openProposals: 1 },
          proposal: {
            ...proposal,
            hunks: [proposalHunk('h1', { status: 'accepted' }), proposalHunk('h2')],
          },
          conflicts: [],
        }),
    });
    const { user } = mount(SkillEditorPanel, 'skill_editor', { draftId: 'draft-skill' });

    expect((await screen.findByTestId('draft-last-editor')).textContent).toBe(
      t('draftProposal.lastEditor.user'),
    );
    expect(screen.getByText(t('draftProposal.open', { n: 1 }))).toBeTruthy();
    const card = await screen.findByTestId('draft-proposal');
    // The proposal was written on iteration 1; the draft is at 2 now.
    expect(within(card).getByTestId('proposal-behind')).toBeTruthy();
    expect(within(card).getAllByTestId('proposal-hunk')).toHaveLength(2);

    const h1 = within(card)
      .getAllByTestId('proposal-hunk')
      .find((hunk) => hunk.getAttribute('data-hunk-id') === 'h1')!;
    await user.click(within(h1).getByRole('button', { name: t('draftProposal.accept') }));

    expect(called('POST /api/workspace-drafts/draft-skill/proposals/prop-1/decide')).toEqual([
      {
        key: 'POST /api/workspace-drafts/draft-skill/proposals/prop-1/decide',
        body: { decisions: [{ hunkId: 'h1', decision: 'accept' }], baseIteration: 2 },
      },
    ]);
    expect((await screen.findByTestId('proposal-outcome')).textContent).toContain(
      t('draftProposal.result.merged', { n: 3 }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('draft-editor').getAttribute('data-iteration')).toBe('3'),
    );
    const hunks = within(screen.getByTestId('draft-proposal')).getAllByTestId('proposal-hunk');
    expect(hunks.map((hunk) => hunk.getAttribute('data-status'))).toEqual(['accepted', 'pending']);
  });

  it('rejects the rest at once and reports parts that could not be applied', async () => {
    serveDraft(draft);
    const proposal = draftProposal();
    serve({ 'GET /api/workspace-drafts/draft-skill/proposals': () => json({ items: [proposal] }) });
    serve({
      'POST /api/workspace-drafts/draft-skill/proposals/prop-1/decide': () =>
        json({
          outcome: 'conflict',
          draft: { ...draft, openProposals: 0 },
          proposal: {
            ...proposal,
            status: 'conflicted',
            hunks: [proposalHunk('h1', { status: 'conflict' }), proposalHunk('h2')],
          },
          conflicts: [{ hunkId: 'h1', reason: 'overlapping_user_edit' }],
        }),
    });
    const { user } = mount(SkillEditorPanel, 'skill_editor', { draftId: 'draft-skill' });

    await user.click(await screen.findByRole('button', { name: t('draftProposal.rejectRest') }));
    expect(
      called('POST /api/workspace-drafts/draft-skill/proposals/prop-1/decide')[0]!.body,
    ).toEqual({
      decisions: [
        { hunkId: 'h1', decision: 'reject' },
        { hunkId: 'h2', decision: 'reject' },
      ],
      baseIteration: 2,
    });
    // The proposal is closed now; the outcome stays visible.
    const outcome = await screen.findByTestId('proposal-outcome');
    expect(outcome.getAttribute('data-outcome')).toBe('conflict');
    // #442: the part by its number on the card, the proposal's result as a whole.
    expect(outcome.textContent).toContain(
      t('draftProposal.conflictReason.overlapping_user_edit', { n: 1 }),
    );
    expect(screen.getByTestId('proposal-overall').textContent).toBe(
      t('draftProposal.result.closed', { status: t('draftProposal.status.conflicted') }),
    );
    expect(screen.queryByTestId('draft-proposal')).toBeNull();
  });

  it('on 409 stale_iteration reads the draft again and offers the same decision on it', async () => {
    let current = draft;
    serve({ 'GET /api/workspace-drafts/draft-skill': () => json(current) });
    const proposal = draftProposal();
    serve({ 'GET /api/workspace-drafts/draft-skill/proposals': () => json({ items: [proposal] }) });
    let refuse = true;
    serve({
      'POST /api/workspace-drafts/draft-skill/proposals/prop-1/decide': () => {
        if (refuse) {
          refuse = false;
          current = { ...draft, iteration: 4 };
          return apiError(409, 'conflict', [
            { path: 'kind', message: 'stale_iteration' },
            { path: 'currentIteration', message: '4' },
          ]);
        }
        return json({ outcome: 'no_change', draft: current, proposal, conflicts: [] });
      },
    });
    const { user } = mount(SkillEditorPanel, 'skill_editor', { draftId: 'draft-skill' });

    const card = await screen.findByTestId('draft-proposal');
    await user.click(within(card).getAllByRole('button', { name: t('draftProposal.reject') })[0]!);

    const problem = await screen.findByTestId('proposal-problem');
    expect(problem.textContent).toContain(t('draftProposal.stale', { n: 4 }));
    await waitFor(() =>
      expect(screen.getByTestId('draft-editor').getAttribute('data-iteration')).toBe('4'),
    );
    await user.click(within(problem).getByRole('button', { name: t('draftProposal.retry') }));

    const sent = called('POST /api/workspace-drafts/draft-skill/proposals/prop-1/decide');
    expect(sent.map((call) => call.body)).toEqual([
      { decisions: [{ hunkId: 'h1', decision: 'reject' }], baseIteration: 2 },
      { decisions: [{ hunkId: 'h1', decision: 'reject' }], baseIteration: 4 },
    ]);
    expect((await screen.findByTestId('proposal-outcome')).textContent).toBe(
      t('draftProposal.result.no_change'),
    );
  });

  it('#380: a proposal the agent replaced says so plainly and offers no decision', async () => {
    serveDraft(draft);
    const replaced = draftProposal('prop-1', {
      status: 'superseded',
      decidedAt: '2026-12-20T10:00:20.000Z',
    });
    const newer = draftProposal('prop-2', {
      createdAt: '2026-12-20T10:00:20.000Z',
      summary: 'Daha yeni öneri.',
    });
    serve({
      'GET /api/workspace-drafts/draft-skill/proposals': () => json({ items: [newer, replaced] }),
    });
    mount(SkillEditorPanel, 'skill_editor', { draftId: 'draft-skill' });

    const note = await screen.findByTestId('proposal-superseded');
    expect(note.textContent).toBe(t('draftProposal.supersededNote'));
    expect(note.textContent).toBe(
      'Ajan bu taslağa daha yeni bir metin yazdı; bu öneri geçersiz ve artık kabul ya da reddedilemez.',
    );
    const cards = screen.getAllByTestId('draft-proposal');
    const old = cards.find((card) => card.getAttribute('data-proposal-id') === 'prop-1')!;
    expect(old.getAttribute('data-status')).toBe('superseded');
    expect(within(old).queryAllByRole('button')).toEqual([]);
    expect(within(old).queryAllByTestId('proposal-hunk')).toEqual([]);
    // The newer one is the one to decide.
    const open = cards.find((card) => card.getAttribute('data-proposal-id') === 'prop-2')!;
    expect(within(open).getAllByRole('button', { name: t('draftProposal.accept') })).toHaveLength(
      2,
    );
  });

  it('#380: the agent’s next ordinary version closes the proposal; the card stays and says why', async () => {
    let current = draft;
    let items = [draftProposal()];
    serve({ 'GET /api/workspace-drafts/draft-skill': () => json(current) });
    serve({ 'GET /api/workspace-drafts/draft-skill/proposals': () => json({ items }) });
    mount(SkillEditorPanel, 'skill_editor', { draftId: 'draft-skill' });
    const card = await screen.findByTestId('draft-proposal');
    expect(within(card).getAllByRole('button', { name: t('draftProposal.accept') })).toHaveLength(
      2,
    );

    // `workspace.draft.proposal.updated` (superseded) and the new iteration: no proposal is open.
    current = { ...draft, iteration: 3, lastEditor: 'agent', openProposals: 0 };
    items = [draftProposal('prop-1', { status: 'superseded', decidedAt: draft.updatedAt })];
    await act(() =>
      queryClient.invalidateQueries({ queryKey: definitionKeys.draft('draft-skill') }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('draft-proposal').getAttribute('data-status')).toBe('superseded'),
    );
    expect(screen.getByTestId('proposal-superseded').textContent).toBe(
      t('draftProposal.supersededNote'),
    );
    expect(within(screen.getByTestId('draft-proposals')).queryAllByRole('button')).toEqual([]);
  });

  it('#442: parts are numbered and placed under their heading, not named by their ids', async () => {
    serveDraft(draft);
    const content = [
      '---',
      'name: x',
      '---',
      '',
      '# Başlık',
      '',
      '## İş akışı',
      '1. Adım',
      '2. Yeni adım',
    ].join('\n');
    const proposal = draftProposal('prop-1', {
      content,
      hunks: [
        proposalHunk('h1', {
          newStart: 9,
          oldStart: 9,
          oldLines: 0,
          lines: [{ kind: 'added', text: '2. Yeni adım', oldLine: null, newLine: 9 }],
        }),
      ],
    });
    serve({ 'GET /api/workspace-drafts/draft-skill/proposals': () => json({ items: [proposal] }) });
    mount(SkillEditorPanel, 'skill_editor', { draftId: 'draft-skill' });
    const hunk = await screen.findByTestId('proposal-hunk');
    expect(hunk.textContent).toContain(t('draftProposal.hunk.label', { n: 1 }));
    expect(hunk.textContent).toContain(t('draftProposal.hunk.section', { section: 'İş akışı' }));
    expect(hunk.textContent).not.toContain('h1');
    expect(within(hunk).getByRole('group').getAttribute('aria-label')).toBe(
      t('draftProposal.hunkActions', { n: 1 }),
    );
    expect(headingAbove(content, 1)).toBeNull();
    expect(headingAbove(content, 6)).toBe('Başlık');
  });

  it('#380: only the newest replaced proposal, and only until the user decides a later one', () => {
    const one = draftProposal('p1', {
      status: 'superseded',
      createdAt: '2026-12-20T10:00:01.000Z',
    });
    const two = draftProposal('p2', {
      status: 'superseded',
      createdAt: '2026-12-20T10:00:02.000Z',
    });
    const decided = draftProposal('p3', {
      status: 'partially_accepted',
      createdAt: '2026-12-20T10:00:03.000Z',
    });
    expect(supersededToShow([one, two])?.id).toBe('p2');
    expect(supersededToShow([decided, two, one])).toBeNull();
    expect(supersededToShow([draftProposal('p4')])).toBeNull();
  });

  it('asks for no proposals while the draft has none open', async () => {
    serveDraft(skillDraft('draft-skill', { openProposals: 0 }));
    mount(SkillEditorPanel, 'skill_editor', { draftId: 'draft-skill' });
    await screen.findByTestId('draft-editor');
    expect(screen.queryByTestId('draft-proposals')).toBeNull();
    expect(called('GET /api/workspace-drafts/draft-skill/proposals')).toEqual([]);
  });
});

describe('concurrent hand edit (W4)', () => {
  it('sends the iteration the edit started on, and on 409 stale_iteration offers a merge', async () => {
    const base = agentDraft('draft-agent', { iteration: 1 });
    const theirs = {
      ...base,
      iteration: 2,
      lastEditor: 'agent' as const,
      previousContent: base.content,
      content: `${base.content}Ajanın eklediği satır.\n`,
    };
    let current: WorkspaceDraft = base;
    serve({ 'GET /api/workspace-drafts/draft-agent': () => json(current) });
    let puts = 0;
    serve({
      'PUT /api/workspace-drafts/draft-agent': (body) => {
        puts += 1;
        if (puts === 1) {
          return apiError(409, 'conflict', [
            { path: 'kind', message: 'stale_iteration' },
            { path: 'currentIteration', message: '2' },
          ]);
        }
        const { content } = body as { content: string };
        current = { ...theirs, iteration: 3, lastEditor: 'user', content };
        return json(current);
      },
    });
    const { user } = mount(AgentEditorPanel, 'agent_editor', { draftId: 'draft-agent' });

    await user.click(await screen.findByRole('tab', { name: t('drafts.views.source') }));
    await user.click(await screen.findByRole('button', { name: t('drafts.edit.start') }));
    await user.type(screen.getByLabelText(t('drafts.edit.label')), 'Elle eklenen satır.');

    // The agent writes the draft while the user is still typing.
    current = theirs;
    await act(() =>
      queryClient.invalidateQueries({ queryKey: definitionKeys.draft('draft-agent') }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('draft-editor').getAttribute('data-iteration')).toBe('2'),
    );
    await user.click(button(t('drafts.edit.apply')));

    // The edit was made on iteration 1, so that is what is sent, not the 2 now shown.
    expect(called('PUT /api/workspace-drafts/draft-agent')[0]!.body).toEqual({
      content: `${base.content}Elle eklenen satır.`,
      baseIteration: 1,
    });
    const offer = await screen.findByTestId('draft-stale-merge');
    expect(offer.getAttribute('data-base-iteration')).toBe('1');
    expect(offer.getAttribute('data-current-iteration')).toBe('2');
    expect(within(offer).getByText(t('draftProposal.merge.title'))).toBeTruthy();
    // The preview shows exactly what merging adds to the current text: the user's line only.
    const added = [...offer.querySelectorAll('tr[data-kind="added"]')].map((row) =>
      row.textContent?.trim(),
    );
    expect(added.some((row) => row?.endsWith('Elle eklenen satır.'))).toBe(true);
    expect(added.some((row) => row?.includes('Ajanın eklediği satır.'))).toBe(false);

    await user.click(within(offer).getByRole('button', { name: t('draftProposal.merge.apply') }));

    const second = called('PUT /api/workspace-drafts/draft-agent')[1]!.body as {
      content: string;
      baseIteration: number;
    };
    expect(second.baseIteration).toBe(2);
    expect(second.content).toContain('Ajanın eklediği satır.');
    expect(second.content).toContain('Elle eklenen satır.');
    await waitFor(() => expect(screen.queryByTestId('draft-stale-merge')).toBeNull());
    expect(screen.getByTestId('draft-editor').getAttribute('data-iteration')).toBe('3');
  });

  it('drops the edit on request and writes nothing more', async () => {
    const base = agentDraft('draft-agent', { iteration: 1 });
    let current: WorkspaceDraft = base;
    serve({ 'GET /api/workspace-drafts/draft-agent': () => json(current) });
    serve({
      'PUT /api/workspace-drafts/draft-agent': () => {
        current = { ...base, iteration: 2, content: `${base.content}Başka satır.\n` };
        return apiError(409, 'conflict', [{ path: 'kind', message: 'stale_iteration' }]);
      },
    });
    const { user } = mount(AgentEditorPanel, 'agent_editor', { draftId: 'draft-agent' });

    await user.click(await screen.findByRole('tab', { name: t('drafts.views.source') }));
    await user.click(await screen.findByRole('button', { name: t('drafts.edit.start') }));
    await user.type(screen.getByLabelText(t('drafts.edit.label')), 'Benim satırım.');
    await user.click(button(t('drafts.edit.apply')));

    const offer = await screen.findByTestId('draft-stale-merge');
    await waitFor(() => expect(offer.getAttribute('data-current-iteration')).toBe('2'));
    await user.click(within(offer).getByRole('button', { name: t('draftProposal.merge.discard') }));
    expect(screen.queryByTestId('draft-stale-merge')).toBeNull();
    expect(called('PUT /api/workspace-drafts/draft-agent')).toHaveLength(1);
  });
});
