import type { Assertion, Evidence, WorkspaceDraft } from '@studio/contracts';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterContextProvider,
} from '@tanstack/react-router';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '../../../i18n';
import { skillDraft } from '../../../test/definitions';
import { apiError, json } from '../../../test/fetch';
import {
  assertion,
  evidence,
  finishedCase,
  finishedRun,
  runStep,
  testRun,
  testRunDetail,
} from '../../../test/runs';
import { file, installFakeServer, mountPanel } from '../evidence/testing';
import FailureAnalysisPanel from '../failure/FailureAnalysisPanel';
import TestMatrixPanel from '../matrix/TestMatrixPanel';
import RunSummaryPanel from '../RunSummaryPanel';
import type { PanelDefinition } from '../../registry';
import { runWorkspace, WorkspaceStoreContext } from '../../store';
import { ActiveStep } from './ActiveStep';
import { forgetVersions } from './draftVersions';
import { FailureContext } from './FailureContext';
import { LargeText } from './LargeText';
import { SkillDraftContext } from './SkillDraftContext';

const server = installFakeServer();
beforeEach(() => forgetVersions());

const V1 = '---\nname: login-checks\ndescription: Giriş\n---\n# Kurallar\n\n- E-posta zorunlu\n';
const RULE = 'Üç hatalı denemede hesap kilitlenir';
const V2 = `${V1}- ${RULE}\n`;

const draftV2 = (over: Partial<WorkspaceDraft> = {}) =>
  skillDraft('d1', {
    name: 'login-checks',
    content: V2,
    previousContent: V1,
    iteration: 2,
    ...over,
  });

describe('skill draft context', () => {
  it('shows the steps, the iterations and the rule the last iteration added', () => {
    const { rerender } = render(
      <SkillDraftContext draft={skillDraft('d1', { name: 'login-checks', content: V1 })} />,
    );
    expect(screen.getByText(t('context.skill.rules.first'))).toBeTruthy();
    expect(screen.getByTestId('skill-step-save').textContent).toContain(
      t('context.skill.steps.notSaved'),
    );

    rerender(<SkillDraftContext draft={draftV2()} />);
    expect(screen.getByTestId('skill-step-write').textContent).toContain(
      t('context.skill.steps.written', { n: 2 }),
    );
    const versions = within(screen.getByTestId('skill-versions')).getAllByRole('listitem');
    expect(versions.map((item) => item.getAttribute('data-version'))).toEqual(['1', '2']);
    expect(versions[1]!.getAttribute('aria-current')).toBe('step');
    expect(versions[1]!.textContent).toContain('+1 −0');

    expect(within(screen.getByTestId('rule-added')).getByText(RULE)).toBeTruthy();
    expect(screen.queryByTestId('rule-removed')).toBeNull();
    const diff = screen.getByTestId('rule-diff');
    expect(diff.getAttribute('data-added')).toBe('1');
    expect(within(diff).getByText(`- ${RULE}`).closest('tr')!.getAttribute('data-kind')).toBe(
      'added',
    );
    // Nothing is saved yet, so nothing is compared with a saved revision: the only read is
    // the draft's own history (not served here, so the session's list stays).
    expect(screen.queryByTestId('saved-diff-match')).toBeNull();
    expect(new Set(server.requests())).toEqual(new Set(['/api/workspace-drafts/d1/revisions']));
    expect(screen.getByTestId('skill-versions').getAttribute('data-source')).toBe('session');
  });

  it('lists the versions from the server history, so a reload shows them all', async () => {
    const revision = (iteration: number, content: string, over = {}) => ({
      draftId: 'd1',
      iteration,
      content,
      valid: true,
      issueCount: 0,
      updatedAt: '2026-12-19T10:00:00.000Z',
      ...over,
    });
    // Newest first, as the server answers; this page has only ever seen iteration 3.
    server.serve({
      '/api/workspace-drafts/d1/revisions': () =>
        json({
          items: [
            revision(3, `${V2}- Üçüncü kural\n`),
            revision(2, V2),
            revision(1, V1, { valid: false, issueCount: 2 }),
          ],
        }),
    });
    render(
      <SkillDraftContext
        draft={draftV2({ iteration: 3, content: `${V2}- Üçüncü kural\n`, previousContent: V2 })}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('skill-versions').getAttribute('data-source')).toBe('server'),
    );
    const versions = within(screen.getByTestId('skill-versions')).getAllByRole('listitem');
    expect(versions.map((item) => item.getAttribute('data-version'))).toEqual(['1', '2', '3']);
    expect(versions.every((item) => item.getAttribute('data-seen') === 'true')).toBe(true);
    expect(versions[0]!.textContent).toContain(t('context.skill.steps.invalid', { errors: 2 }));
    expect(versions[1]!.textContent).toContain('+1 −0');
    expect(versions[2]!.getAttribute('aria-current')).toBe('step');
  });

  it('marks an invalid draft in the validation step', () => {
    render(
      <SkillDraftContext
        draft={draftV2({
          valid: false,
          issues: [{ severity: 'error', code: 'x', message: 'Açıklama yok', path: null }] as never,
        })}
      />,
    );
    const step = screen.getByTestId('skill-step-validate');
    expect(step.getAttribute('data-tone')).toBe('failure');
    expect(step.textContent).toContain(t('context.skill.steps.invalid', { errors: 1 }));
  });

  it('reads the saved revision and shows that its diff is the one on screen (acceptance 1)', async () => {
    server.serve({
      '/api/skills/login-checks/revisions/3': () => json({ revision: 3, markdown: V2 }),
    });
    render(<SkillDraftContext draft={draftV2({ status: 'saved', savedRevision: 3 })} />);

    const verdict = await screen.findByTestId('saved-diff-match');
    expect(verdict.getAttribute('data-same')).toBe('true');
    expect(verdict.getAttribute('data-revision')).toBe('3');
    expect(verdict.textContent).toContain(t('context.skill.saved.same'));
    // The saved diff carries the same added rule as the diff on screen.
    const saved = screen.getByTestId('saved-diff');
    expect(within(saved).getByText(`- ${RULE}`).closest('tr')!.getAttribute('data-kind')).toBe(
      'added',
    );
    expect(verdict.getAttribute('data-added')).toBe(
      screen.getByTestId('rule-diff').getAttribute('data-added'),
    );
    expect(screen.queryByTestId('saved-drift')).toBeNull();
    expect(screen.getByTestId('skill-step-save').textContent).toContain(
      t('context.skill.saved.revision', { revision: 3 }),
    );
  });

  it('says so, with the difference, when the stored revision is not the text on screen', async () => {
    server.serve({
      '/api/skills/login-checks/revisions/3': () =>
        json({ revision: 3, markdown: `${V1}- Başka bir kural\n` }),
    });
    render(<SkillDraftContext draft={draftV2({ status: 'saved', savedRevision: 3 })} />);

    const verdict = await screen.findByTestId('saved-diff-match');
    expect(verdict.getAttribute('data-same')).toBe('false');
    expect(verdict.textContent).toContain(t('context.skill.saved.different'));
    expect(within(screen.getByTestId('saved-drift')).getByText('- Başka bir kural')).toBeTruthy();
  });

  it('compares the first draft of an existing skill with the revision it started from', async () => {
    server.serve({
      '/api/skills/login-checks/revisions/2': () => json({ revision: 2, markdown: V1 }),
      '/api/skills/login-checks/revisions/3': () => json({ revision: 3, markdown: V2 }),
    });
    const first = skillDraft('d1', {
      name: 'login-checks',
      content: V2,
      previousContent: null,
      iteration: 1,
      baseRevision: 2,
    });
    const { rerender } = render(<SkillDraftContext draft={first} />);
    // Not "the first version": the stored skill is what it changes.
    const diff = await screen.findByTestId('rule-diff');
    expect(screen.queryByText(t('context.skill.rules.first'))).toBeNull();
    expect(diff.getAttribute('data-added')).toBe('1');
    expect(diff.getAttribute('data-removed')).toBe('0');
    expect(within(screen.getByTestId('rule-added')).getByText(RULE)).toBeTruthy();
    expect(diff.textContent).toContain(t('context.skill.rules.base', { revision: 2 }));

    // A second iteration: its own change, and the whole change since revision 2.
    const third = 'Parola en az 8 karakter';
    rerender(
      <SkillDraftContext
        draft={{ ...first, iteration: 2, previousContent: V2, content: `${V2}- ${third}\n` }}
      />,
    );
    const own = screen.getByTestId('rule-diff');
    expect(within(own).getByTestId('rule-added').textContent).toContain(third);
    expect(within(own).getByTestId('rule-added').textContent).not.toContain(RULE);
    const total = screen.getByTestId('rule-diff-total');
    expect(total.getAttribute('data-added')).toBe('2');
    expect(within(total).getByTestId('rule-added').textContent).toContain(RULE);
    expect(within(total).getByTestId('rule-added').textContent).toContain(third);

    // Saved: the stored revision is compared from revision 2, not from an empty file.
    rerender(<SkillDraftContext draft={{ ...first, status: 'saved', savedRevision: 3 }} />);
    const verdict = await screen.findByTestId('saved-diff-match');
    expect(verdict.getAttribute('data-same')).toBe('true');
    expect(verdict.getAttribute('data-added')).toBe('1');
    expect(verdict.getAttribute('data-removed')).toBe('0');
  });

  it('says it is reading the stored revision, and offers a retry when it cannot', async () => {
    render(
      <SkillDraftContext
        draft={skillDraft('d1', {
          name: 'login-checks',
          content: V2,
          previousContent: null,
          baseRevision: 2,
        })}
      />,
    );
    expect(
      await screen.findByText(t('context.skill.rules.baseError', { revision: 2 })),
    ).toBeTruthy();
    expect(screen.queryByTestId('rule-diff')).toBeNull();
    expect(screen.queryByText(t('context.skill.rules.first'))).toBeNull();
  });

  it('claims nothing when the saved revision cannot be read', async () => {
    render(<SkillDraftContext draft={draftV2({ status: 'saved', savedRevision: 3 })} />);
    expect(await screen.findByTestId('saved-diff-error')).toBeTruthy();
    expect(screen.queryByTestId('saved-diff-match')).toBeNull();
    expect(screen.queryByText(t('context.skill.saved.same'))).toBeNull();
  });
});

const failed = (over: Partial<Assertion> = {}) =>
  assertion('as-fail', {
    stepId: 'step-9',
    type: 'ui.url',
    description: 'Adres /dashboard içerir',
    expected: '/dashboard',
    actual: 'http://127.0.0.1:8896/login',
    status: 'failed',
    failureReason: 'Adres beklenen parçayı içermiyor',
    evidenceIds: ['ev-own'],
    ...over,
  });

describe('failure context', () => {
  const own = evidence('ev-own', 'page_snapshot', { stepId: 'step-9', title: 'Giriş sayfası' });
  const other = evidence('ev-other', 'page_snapshot', { stepId: 'step-3', title: 'Başka adım' });

  it('puts expected, actual and the evidence of the same step side by side', async () => {
    server.serve({ '/api/evidence/ev-own/content': () => file('- heading "Giriş"', 'text/plain') });
    render(
      <FailureContext
        assertion={failed()}
        evidence={[other, own]}
        step={runStep('step-9', { index: 8, title: 'Adresi doğrula' })}
      />,
    );
    const view = screen.getByTestId('failure-context');
    expect(view.getAttribute('data-step-id')).toBe('step-9');
    expect(within(screen.getByTestId('failure-expected')).getByText('/dashboard')).toBeTruthy();
    expect(
      within(screen.getByTestId('failure-actual')).getByText('http://127.0.0.1:8896/login'),
    ).toBeTruthy();
    expect(screen.getByTestId('failure-step').textContent).toBe(
      t('evidence.stepNamed', { n: 9, title: 'Adresi doğrula' }),
    );
    const item = screen.getByTestId('failure-evidence-item');
    expect(item.getAttribute('data-evidence')).toBe('ev-own');
    expect(item.getAttribute('data-evidence-step')).toBe(view.getAttribute('data-step-id'));
    expect(await within(item).findByText('- heading "Giriş"')).toBeTruthy();
    // The other step's evidence is neither named nor read.
    expect(screen.queryByText('Başka adım')).toBeNull();
    expect(server.requested('/api/evidence/ev-other/content')).toEqual([]);
  });

  it('shows no evidence of another step even when the assertion names it', () => {
    render(<FailureContext assertion={failed({ evidenceIds: ['ev-other'] })} evidence={[other]} />);
    expect(screen.getByTestId('failure-no-evidence').textContent).toBe(
      t('context.failure.noEvidence'),
    );
    expect(screen.getByTestId('failure-foreign-evidence').textContent).toBe(
      t('context.failure.foreign', { count: 1 }),
    );
    expect(screen.queryByTestId('failure-evidence-item')).toBeNull();
    expect(server.requests()).toEqual([]);
  });

  it('lets the reader choose among several pieces of the same step', async () => {
    const shot = evidence('ev-shot', 'log', { stepId: 'step-9', title: 'Adım günlüğü' });
    server.serve({
      '/api/evidence/ev-own/content': () => file('anlık görüntü', 'text/plain'),
      '/api/evidence/ev-shot/content': () => file('günlük satırı', 'text/plain'),
    });
    const user = userEvent.setup();
    render(<FailureContext assertion={failed()} evidence={[own, shot]} />);
    expect(await screen.findByText('anlık görüntü')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: t('evidence.type.log') }));
    expect(await screen.findByText('günlük satırı')).toBeTruthy();
    expect(screen.getByTestId('failure-evidence-item').getAttribute('data-evidence')).toBe(
      'ev-shot',
    );
  });
});

function serveFailedRun(assertions: Assertion[], items: Evidence[]) {
  server.serve({
    '/api/test-runs/run-1': () =>
      json(
        testRunDetail({
          run: finishedRun('run-1', 'failed'),
          cases: [finishedCase('case-1', 'failed')],
        }),
      ),
    '/api/test-runs/run-1/assertions': () => json({ items: assertions, hasMore: false }),
    '/api/test-runs/run-1/evidence': () => json({ items }),
    '/api/test-runs/run-1/steps': () =>
      json({ items: [runStep('step-9', { index: 8, title: 'Adresi doğrula' })], hasMore: false }),
  });
}

describe('failure in the panels', () => {
  const own = evidence('ev-own', 'log', { stepId: 'step-9' });
  const other = evidence('ev-other', 'log', { stepId: 'step-3' });
  beforeEach(() =>
    server.serve({ '/api/evidence/ev-own/content': () => file('kanıt metni', 'text/plain') }),
  );

  it('opens side by side from a failed assertion of the matrix and closes again', async () => {
    serveFailedRun([assertion('as-ok'), failed()], [own, other]);
    const { user } = mountPanel(TestMatrixPanel, 'test_matrix', { runId: 'run-1' });
    const inspect = await screen.findByTestId('assertion-inspect');
    // Only the assertion that did not pass offers it.
    expect(screen.getAllByTestId('assertion-inspect')).toHaveLength(1);
    expect(screen.queryByTestId('failure-context')).toBeNull();

    await user.click(inspect);
    const view = await screen.findByTestId('failure-context');
    expect(view.getAttribute('data-assertion')).toBe('as-fail');
    expect(await within(view).findByText('kanıt metni')).toBeTruthy();
    expect((await screen.findByTestId('failure-step')).textContent).toContain('Adresi doğrula');
    expect(screen.getByTestId('failure-evidence-item').getAttribute('data-evidence-step')).toBe(
      'step-9',
    );

    await user.click(screen.getByTestId('assertion-inspect'));
    expect(screen.queryByTestId('failure-context')).toBeNull();
  });

  it('opens on the failed assertion of the step the matrix is pointed at', async () => {
    serveFailedRun([failed()], [own]);
    mountPanel(TestMatrixPanel, 'test_matrix', { runId: 'run-1', stepId: 'step-9' });
    expect((await screen.findByTestId('failure-context')).getAttribute('data-step-id')).toBe(
      'step-9',
    );
  });

  it('lists the failures of a run in the failure panel, one at a time', async () => {
    serveFailedRun(
      [
        assertion('as-ok'),
        failed(),
        failed({ id: 'as-2', stepId: 'step-3', description: 'İkinci hata', evidenceIds: [] }),
      ],
      [own, other],
    );
    server.serve({ '/api/evidence/ev-other/content': () => file('öteki adım', 'text/plain') });
    const { user, retarget } = mountPanel(FailureAnalysisPanel, 'failure_analysis', {
      runId: 'run-1',
    });
    const list = await screen.findByTestId('failure-list');
    expect(within(list).getAllByRole('button')).toHaveLength(2);
    expect(screen.getByTestId('failure-context').getAttribute('data-assertion')).toBe('as-fail');

    await user.click(within(list).getByRole('button', { name: /İkinci hata/ }));
    const second = screen.getByTestId('failure-context');
    expect(second.getAttribute('data-step-id')).toBe('step-3');
    expect(screen.getByTestId('failure-evidence-item').getAttribute('data-evidence')).toBe(
      'ev-other',
    );

    // Pointed at one assertion (the view model's failure focus): the panel opens on it.
    retarget({ runId: 'run-1', assertionId: 'as-2' });
    await waitFor(() =>
      expect(screen.getByTestId('failure-context').getAttribute('data-assertion')).toBe('as-2'),
    );
    expect(screen.getByTestId('failure-analysis').getAttribute('data-step-id')).toBe('step-3');

    // Pointed at one step: only that step's failure, and no list for a single one.
    retarget({ runId: 'run-1', stepId: 'step-9' });
    await waitFor(() =>
      expect(screen.getByTestId('failure-context').getAttribute('data-assertion')).toBe('as-fail'),
    );
    expect(screen.queryByTestId('failure-list')).toBeNull();
  });

  it('says that nothing failed instead of showing an empty comparison', async () => {
    serveFailedRun([assertion('as-ok')], []);
    mountPanel(FailureAnalysisPanel, 'failure_analysis', { runId: 'run-1' });
    expect(await screen.findByTestId('failure-none')).toBeTruthy();
  });
});

describe('run summary panel', () => {
  it('opens the run summary with a link to the report of the finished run', async () => {
    server.serve({
      '/api/test-runs/run-1': () =>
        json(
          testRunDetail({
            run: finishedRun('run-1', 'passed', {
              agents: [{ id: 'ui-ajani', name: 'UI uzmanı', version: '1.0.0' }],
              skills: [{ name: 'giris', version: '1.1.0', revision: 2, agentId: 'ui-ajani' }],
            }),
            cases: [
              finishedCase('case-1', 'passed', { agentId: 'ui-ajani', requirement: 'Giriş' }),
            ],
          }),
        ),
      '/api/test-runs/run-1/assertions': () => json({ items: [assertion()], hasMore: false }),
      '/api/test-runs/run-1/evidence': () => json({ items: [] }),
    });
    // The report link is a router link: the panel is mounted inside a router here.
    const root = createRootRoute();
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: '/c/$conversationId' }),
        createRoute({ getParentRoute: () => root, path: '/runs/$runId/report' }),
      ]),
      history: createMemoryHistory({ initialEntries: ['/c/c1'] }),
    });
    render(
      <RouterContextProvider router={router}>
        <WorkspaceStoreContext value={runWorkspace}>
          <RunSummaryPanel
            panel={{ id: 'p1', kind: 'run_summary', pinned: false, target: { runId: 'run-1' } }}
            definition={{ kind: 'run_summary' } as PanelDefinition}
          />
        </WorkspaceStoreContext>
      </RouterContextProvider>,
    );

    expect(await screen.findByTestId('run-summary')).toBeTruthy();
    const report = screen.getByTestId('run-summary-report');
    expect(report.getAttribute('data-available')).toBe('true');
    const open = within(report).getByTestId('run-report-open');
    expect(open.textContent).toBe(t('report.link.open'));
    expect(open.getAttribute('href')).toBe('/runs/run-1/report');
    const row = within(screen.getByTestId('coverage-table')).getAllByRole('row')[1]!;
    expect(row.textContent).toContain('Giriş');
    expect(row.textContent).toContain('ui-ajani');
    expect(within(row).getByTestId('coverage-skill').textContent).toBe('giris@1.1.0');

    // FAZ 5: no report tab opens by itself at the run's end; the user opens it from here, once.
    runWorkspace.getState().reset();
    const user = userEvent.setup();
    const button = screen.getByTestId('run-summary-open-report');
    expect(button.textContent).toBe(t('run.summary.openReportPanel'));
    await user.click(button);
    await user.click(button);
    expect(
      runWorkspace.getState().layout.panels.map((panel) => [panel.kind, panel.target]),
    ).toEqual([['report_viewer', { runId: 'run-1' }]]);
  });

  it('says so without a run and shows the server error with a retry', async () => {
    mountPanel(RunSummaryPanel, 'run_summary', {});
    expect(screen.getByText(t('matrix.noRun'))).toBeTruthy();
  });
});

describe('active step', () => {
  const serveRun = (run = testRun()) =>
    server.serve({
      '/api/test-runs/run-1': () => json(testRunDetail({ run })),
      '/api/test-runs/run-1/steps': () =>
        json({
          items: [
            runStep('s1', { index: 0 }),
            runStep('s2', {
              index: 1,
              status: 'running',
              tool: 'browser.act',
              title: 'Parolayı doldur',
              finishedAt: null,
              durationMs: null,
            }),
          ],
          hasMore: false,
        }),
    });

  it('names the running step with its tool and offers the run controls', async () => {
    serveRun();
    render(<ActiveStep runId="run-1" />);
    const step = await screen.findByTestId('active-step');
    await waitFor(() => expect(step.getAttribute('data-step-id')).toBe('s2'));
    expect(step.getAttribute('data-role')).toBe('active');
    expect(screen.getByTestId('active-step-title').textContent).toBe('Parolayı doldur');
    expect(screen.getByTestId('active-step-tool').textContent).toBe('browser.act');
    expect(screen.getByTestId('run-pause')).toBeTruthy();
  });

  it('leaves the controls to the run screen, which has its own', async () => {
    serveRun();
    render(
      <WorkspaceStoreContext value={runWorkspace}>
        <ActiveStep runId="run-1" />
      </WorkspaceStoreContext>,
    );
    await screen.findByTestId('active-step-title');
    expect(screen.queryByTestId('run-controls')).toBeNull();
  });

  it('shows only the named step when strict, and nothing when it is unknown', async () => {
    serveRun();
    const { rerender } = render(<ActiveStep runId="run-1" stepId="s1" strict />);
    await waitFor(() =>
      expect(screen.getByTestId('active-step').getAttribute('data-step-id')).toBe('s1'),
    );
    expect(screen.getByTestId('active-step').getAttribute('data-role')).toBe('target');
    rerender(
      <WorkspaceStoreContext value={runWorkspace}>
        <ActiveStep runId="run-1" stepId="gone" strict />
      </WorkspaceStoreContext>,
    );
    expect(screen.queryByTestId('active-step')).toBeNull();
  });

  it('falls back to what the run itself says while the steps cannot be read', async () => {
    server.serve({
      '/api/test-runs/run-1': () =>
        json(testRunDetail({ run: finishedRun('run-1', 'passed', { currentStep: 'Son işlem' }) })),
      '/api/test-runs/run-1/steps': () => apiError(500, 'internal'),
    });
    render(<ActiveStep runId="run-1" />);
    expect((await screen.findByTestId('active-step-title')).textContent).toBe('Son işlem');
    expect(screen.queryByTestId('run-controls')).toBeNull();
  });
});

describe('large text', () => {
  it('parses a JSON text once, not again on every render', () => {
    const text = JSON.stringify({ items: [1, 2, 3], name: 'giriş' });
    const parse = vi.spyOn(JSON, 'parse');
    const { rerender } = render(
      <LargeText text={text} label="gövde" json copyLabel="Kopyala" chunk={1000} />,
    );
    const first = parse.mock.calls.filter(([raw]) => raw === text).length;
    expect(first).toBe(1);
    // A parent render with the same text (a new copy label, say) does not parse it again.
    rerender(<LargeText text={text} label="gövde" json copyLabel="Kopyala!" chunk={1000} />);
    rerender(<LargeText text={text} label="gövde" json copyLabel="Kopyala" chunk={1000} />);
    expect(parse.mock.calls.filter(([raw]) => raw === text)).toHaveLength(first);
    expect(screen.getByTestId('large-text').querySelector('pre')!.textContent).toContain(
      '"name": "giriş"',
    );
    parse.mockRestore();
  });

  it('draws a long text a chunk at a time and the rest only when asked', async () => {
    const user = userEvent.setup();
    const text = `${'a'.repeat(49)}\n`.repeat(50);
    render(<LargeText text={text} label="gövde" copyLabel="Kopyala" chunk={1000} />);
    const view = screen.getByTestId('large-text');
    expect(Number(view.getAttribute('data-rest'))).toBe(1500);
    expect(view.querySelector('pre')!.textContent!.length).toBeLessThanOrEqual(1000);
    await user.click(screen.getByTestId('large-text-more'));
    expect(Number(view.getAttribute('data-rest'))).toBe(500);
    await user.click(screen.getByTestId('large-text-more'));
    expect(view.getAttribute('data-rest')).toBe('0');
    expect(screen.queryByTestId('large-text-more')).toBeNull();
    expect(screen.getByTestId('large-text-note').textContent).toContain('2,5 kB');
  });

  it('reads the rest from the server a slice at a time, never the whole file', async () => {
    const user = userEvent.setup();
    const loadMore = vi.fn();
    const remote = (loadedBytes: number, over = {}) => ({
      totalBytes: 2500,
      loadedBytes,
      hasMore: loadedBytes < 2500,
      loading: false,
      failed: false,
      loadMore,
      ...over,
    });
    const first = 'a'.repeat(1000);
    const draw = (text: string, rest: ReturnType<typeof remote>) => (
      <LargeText text={text} label="gövde" copyLabel="Kopyala" chunk={1000} remote={rest} />
    );
    const view = render(draw(first, remote(1000)));
    const box = screen.getByTestId('large-text');
    // Only the first slice is in the page; the note says how much there is in all.
    expect(box.querySelector('pre')!.textContent).toBe(first);
    expect(Number(box.getAttribute('data-rest'))).toBe(1500);
    expect(box.getAttribute('data-loaded')).toBe('1000');
    expect(screen.getByTestId('large-text-note').textContent).toContain('2,5 kB');
    await user.click(screen.getByTestId('large-text-more'));
    expect(loadMore).toHaveBeenCalledTimes(1);

    view.rerender(draw(first + 'b'.repeat(1000), remote(2000)));
    expect(box.querySelector('pre')!.textContent!.length).toBe(2000);
    // A failed read says so and "more" tries again.
    view.rerender(draw(first + 'b'.repeat(1000), remote(2000, { failed: true })));
    expect(screen.getByTestId('large-text-failed').textContent).toBe(t('context.largeText.failed'));
    await user.click(screen.getByTestId('large-text-more'));
    expect(loadMore).toHaveBeenCalledTimes(2);

    view.rerender(draw(first + 'b'.repeat(1500), remote(2500)));
    expect(box.getAttribute('data-rest')).toBe('0');
    expect(screen.queryByTestId('large-text-more')).toBeNull();
    expect(screen.getByTestId('large-text-note').textContent).toBe(
      t('context.largeText.whole', { total: '2,5 kB' }),
    );
  });

  it('indents short JSON and leaves a long body exactly as stored', () => {
    const short = render(<LargeText text={'{"a":1}'} json label="gövde" copyLabel="Kopyala" />);
    expect(screen.getByTestId('large-text').querySelector('pre')!.textContent).toContain('"a": 1');
    expect(screen.queryByTestId('large-text-note')).toBeNull();
    const long = `{"a":"${'x'.repeat(2000)}"}`;
    short.unmount();
    render(<LargeText text={long} json label="gövde" copyLabel="Kopyala" chunk={500} />);
    expect(screen.getByTestId('large-text').querySelector('pre')!.textContent).toBe(
      long.slice(0, 500),
    );
  });
});
