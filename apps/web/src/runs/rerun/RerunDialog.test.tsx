import type { RerunCasePrediction } from '@studio/contracts';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import { rerunApi, type RerunSelection } from '../../api/rerun';
import { runListApi } from '../list/adapter';
import { testRunsApi } from '../../api/testRuns';
import { t } from '../../i18n';
import { planDefinition, rerunPlan } from '../../test/rerun';
import { finishedCase, finishedRun, runCounts, testRun, testRunDetail } from '../../test/runs';
import { online, refusal, resetRunTests } from '../testing';
import { RerunButton } from './RerunButton';
import { mountAt } from './testing';

const source = testRunDetail({
  run: finishedRun('run-1', 'failed', { counts: runCounts({ total: 3, passed: 1, failed: 2 }) }),
  cases: [
    finishedCase('case-1', 'passed', { index: 0, title: 'Geçerli giriş' }),
    finishedCase('case-2', 'failed', { index: 1, title: 'İlan sayfası başlığı' }),
    finishedCase('case-3', 'error', { index: 2, title: 'İlan ekleme', hasSideEffects: true }),
  ],
});

function mockPlan(answer: (selection: RerunSelection) => ReturnType<typeof rerunPlan>) {
  vi.spyOn(testRunsApi, 'get').mockResolvedValue(source);
  return vi.spyOn(rerunApi, 'plan').mockImplementation(async (_id, selection) => answer(selection));
}

async function open(props: { caseIds?: string[]; from?: 'report' | 'run' } = {}) {
  const mounted = await mountAt('/', <RerunButton runId="run-1" {...props} />);
  await mounted.user.click(screen.getByTestId('rerun-open'));
  await screen.findByTestId('rerun-dialog');
  return mounted;
}

beforeEach(() => {
  resetRunTests();
  online();
});
afterEach(cleanup);

describe('RerunDialog', () => {
  it('shows the plan of the server: tests, recorded versions, permission, and no blocker', async () => {
    const plan = mockPlan(() =>
      rerunPlan({ cases: { selected: 3, withSideEffects: 1, willBeBlocked: 1 } }),
    );
    await open({ from: 'report' });
    expect(await screen.findByTestId('rerun-plan')).toBeTruthy();
    expect(plan).toHaveBeenCalledWith(
      'run-1',
      { scope: 'all', allowSideEffects: false },
      expect.anything(),
    );
    expect(screen.getByTestId('rerun-dialog').dataset.from).toBe('report');
    expect(screen.getAllByTestId('rerun-test').map((row) => row.dataset.caseId)).toEqual([
      'case-1',
      'case-2',
      'case-3',
    ]);
    expect(screen.getByTestId('rerun-plan-counts').textContent).toBe(
      t('rerun.plan.counts', { selected: 3, withSideEffects: 1, willBeBlocked: 1 }),
    );
    const definition = screen.getByTestId('rerun-definition');
    expect(definition.dataset.status).toBe('recorded_available');
    expect(definition.textContent).toContain('ornek-skill');
    expect(definition.textContent).toContain(t('rerun.definitions.version', { version: '1.0.0' }));
    expect(definition.textContent).toContain('kayıtlı revizyon 1 güncel tanımla aynı');
    expect(screen.queryByTestId('rerun-missing-definitions')).toBeNull();
    expect(screen.queryByTestId('rerun-blocker')).toBeNull();
    expect(screen.getByTestId('rerun-credentials').textContent).toBe(t('rerun.credentials'));
    expect((screen.getByTestId('rerun-start') as HTMLButtonElement).disabled).toBe(false);
  });

  it('says plainly when a recorded version no longer exists and waits for the acknowledgement', async () => {
    mockPlan(() =>
      rerunPlan({
        hasMissingDefinitions: true,
        definitions: [
          planDefinition({
            status: 'recorded_missing',
            drift: 'deleted',
            currentRevision: null,
            message: 'Skill "ornek-skill" (revizyon 1) artık kitaplıkta yok.',
          }),
        ],
      }),
    );
    const { user } = await open();
    const warning = await screen.findByTestId('rerun-missing-definitions');
    expect(warning.getAttribute('role')).toBe('alert');
    expect(warning.textContent).toContain(t('rerun.definitions.missingTitle'));
    expect(screen.getByTestId('rerun-definition').textContent).toContain('artık kitaplıkta yok');
    expect(screen.getByTestId('rerun-definition').textContent).toContain(
      t('rerun.definitions.status.recorded_missing'),
    );
    const start = screen.getByTestId('rerun-start') as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    await user.click(screen.getByTestId('rerun-missing-ack'));
    expect(start.disabled).toBe(false);
  });

  it('offers the server`s options for a missing version instead of the acknowledgement, and sends the choice', async () => {
    const missing = (applied: 'replay_recorded' | 'exclude_cases') =>
      rerunPlan({
        hasMissingDefinitions: true,
        definitions: [planDefinition({ status: 'recorded_missing', drift: 'deleted' })],
        cases:
          applied === 'exclude_cases'
            ? { selected: 3, withSideEffects: 0, willBeBlocked: 0, excluded: 2 }
            : { selected: 3, withSideEffects: 0, willBeBlocked: 0, excluded: 0 },
        missingVersion: {
          applied,
          options: [
            {
              value: 'replay_recorded',
              label: 'Kayıtlı adımlarla yinele',
              excludesCaseIds: [],
              note: 'Tanım okunmaz; eksik sürüm sonucu etkilemez.',
            },
            {
              value: 'exclude_cases',
              label: 'Bu testleri dışarıda bırak',
              excludesCaseIds: ['case-2', 'case-3'],
              note: 'Eksik sürümlü tanımın testleri yeniden koşuya alınmaz.',
            },
          ],
        },
      });
    const plan = mockPlan((selection) => missing(selection.onMissingVersion ?? 'replay_recorded'));
    const start = vi
      .spyOn(rerunApi, 'start')
      .mockResolvedValue({ run: testRun('run-9', { rerunOf: 'run-1' }) });
    const { user } = await open();
    const options = await screen.findAllByTestId('rerun-missing-option');
    expect(options.map((option) => option.dataset.value)).toEqual([
      'replay_recorded',
      'exclude_cases',
    ]);
    // The server's default is shown as chosen; no acknowledgement is asked for.
    expect((options[0] as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByTestId('rerun-missing-ack')).toBeNull();
    expect((screen.getByTestId('rerun-start') as HTMLButtonElement).disabled).toBe(false);
    const group = screen.getByTestId('rerun-missing-version');
    expect(group.textContent).toContain('Bu testleri dışarıda bırak');
    expect(group.textContent).toContain(t('rerun.missingVersion.excludes', { count: 2 }));
    expect(screen.queryByTestId('rerun-plan-excluded')).toBeNull();

    await user.click(options[1]!);
    await waitFor(() =>
      expect(plan).toHaveBeenLastCalledWith(
        'run-1',
        { scope: 'all', allowSideEffects: false, onMissingVersion: 'exclude_cases' },
        expect.anything(),
      ),
    );
    expect((await screen.findByTestId('rerun-plan-excluded')).textContent).toBe(
      t('rerun.plan.excluded', { count: 2 }),
    );
    await user.click(screen.getByTestId('rerun-start'));
    await waitFor(() =>
      expect(start).toHaveBeenCalledWith(
        'run-1',
        { scope: 'all', allowSideEffects: false, onMissingVersion: 'exclude_cases' },
        expect.any(String),
      ),
    );
  });

  it('shows, test by test, what the server predicts: will run, will be blocked with the reason, left out', async () => {
    const prediction = (
      caseId: string,
      index: number,
      over: Partial<RerunCasePrediction>,
    ): RerunCasePrediction => ({
      caseId,
      index,
      title: caseId,
      outcome: 'will_run',
      code: null,
      reason: null,
      setupCaseIds: [],
      setupCaseId: null,
      secretNames: [],
      ...over,
    });
    mockPlan(() =>
      rerunPlan({
        cases: { selected: 3, withSideEffects: 1, willBeBlocked: 1, excluded: 1 },
        predictions: [
          prediction('case-1', 0, {}),
          prediction('case-2', 1, {
            outcome: 'will_be_blocked',
            code: 'setup_blocked',
            reason: 'Kurulum testi yinelenemiyor.',
            setupCaseId: 'case-0',
            setupCode: 'masked_value',
          }),
          prediction('case-3', 2, {
            outcome: 'excluded',
            code: 'definition_missing',
            reason: 'Tanım sürümü eksik.',
            secretNames: ['PAROLA'],
          }),
        ],
      }),
    );
    await open();
    await screen.findByTestId('rerun-plan');
    const rows = screen.getAllByTestId('rerun-test');
    const shown = rows.map((row) => within(row).getByTestId('rerun-prediction'));
    expect(shown.map((item) => item.dataset.outcome)).toEqual([
      'will_run',
      'will_be_blocked',
      'excluded',
    ]);
    expect(shown[0]!.textContent).toBe(t('rerun.prediction.will_run'));
    expect(shown[1]!.dataset.code).toBe('setup_blocked');
    // The reason is the engine's own sentence, not a guess of the interface.
    expect(within(shown[1]!).getByTestId('rerun-prediction-reason').textContent).toBe(
      'Kurulum testi yinelenemiyor.',
    );
    // Blocked by its setup: the setup's own code is named as well.
    const setupCode = within(shown[1]!).getByTestId('rerun-prediction-setup-code');
    expect(setupCode.dataset.code).toBe('masked_value');
    expect(setupCode.textContent).toBe(
      t('rerun.prediction.setupCode', { code: t('rerun.blockCode.masked_value') }),
    );
    expect(within(shown[0]!).queryByTestId('rerun-prediction-setup-code')).toBeNull();
    expect(shown[2]!.textContent).toContain(t('rerun.prediction.excluded'));
    // Only the NAME of a missing secret is ever shown.
    expect(within(shown[2]!).getByTestId('rerun-prediction-secrets').textContent).toBe(
      t('rerun.prediction.secretNames', { names: 'PAROLA' }),
    );
    // With per-test predictions the general "cannot be told in advance" note is not shown.
    expect(screen.queryByTestId('rerun-credentials')).toBeNull();
  });

  it('judges the side-effect permission again when the user grants it', async () => {
    const plan = mockPlan((selection) =>
      rerunPlan({
        sideEffects: selection.allowSideEffects
          ? {
              requested: true,
              environmentAllowsWrites: false,
              effective: false,
              note: 'Ortam ŞU AN yazmaya izin vermiyor (koşu anında veriyordu).',
            }
          : {},
        cases: { selected: 3, withSideEffects: 1, willBeBlocked: 1 },
      }),
    );
    const { user } = await open();
    await screen.findByTestId('rerun-plan');
    expect(within(screen.getByTestId('rerun-side-effects-verdict')).getByRole('note')).toBeTruthy();

    await user.click(screen.getByTestId('rerun-allow-side-effects'));
    await waitFor(() =>
      expect(plan).toHaveBeenLastCalledWith(
        'run-1',
        { scope: 'all', allowSideEffects: true },
        expect.anything(),
      ),
    );
    // Asked for, but the environment as it is NOW does not allow it: a warning, in the server's words.
    const verdict = await within(screen.getByTestId('rerun-side-effects-verdict')).findByRole(
      'alert',
    );
    expect(verdict.textContent).toContain('Ortam ŞU AN yazmaya izin vermiyor');
    expect(verdict.textContent).toContain(
      t('rerun.sideEffects.now', {
        kind: t('environments.kind.local'),
        writes: t('environments.writes.readOnly'),
      }),
    );
    expect(screen.getByTestId('rerun-plan').dataset.sideEffects).toBe('off');
  });

  it('does not start a rerun the server says cannot start', async () => {
    mockPlan(() =>
      rerunPlan({ blocker: 'Koşunun ortamı artık kayıtlı değil; yeniden koşu başlatılamaz.' }),
    );
    const start = vi.spyOn(rerunApi, 'start');
    const { user } = await open();
    expect((await screen.findByTestId('rerun-blocker')).textContent).toContain(
      'artık kayıtlı değil',
    );
    await user.click(screen.getByTestId('rerun-start'));
    expect(start).not.toHaveBeenCalled();
  });

  it('reruns only the failed tests the user left selected and goes to the new run', async () => {
    const plan = mockPlan(() => rerunPlan({ cases: { selected: 1 } }));
    const started = testRun('run-9', { mode: 'replay', rerunOf: 'run-1', agentRunId: null });
    const start = vi.spyOn(rerunApi, 'start').mockResolvedValue({ run: started });
    const { user, router } = await open();
    await user.click(await screen.findByTestId('rerun-scope-failed'));
    expect(screen.getAllByTestId('rerun-test').map((row) => row.dataset.caseId)).toEqual([
      'case-2',
      'case-3',
    ]);
    // case-3 is taken out: exactly one failed test is asked for, by name.
    await user.click(
      within(screen.getAllByTestId('rerun-test')[1]!).getByTestId('rerun-test-pick'),
    );
    const selection = { scope: 'failed', caseIds: ['case-2'], allowSideEffects: false };
    await waitFor(() =>
      expect(plan).toHaveBeenLastCalledWith('run-1', selection, expect.anything()),
    );
    await waitFor(() =>
      expect((screen.getByTestId('rerun-start') as HTMLButtonElement).disabled).toBe(false),
    );
    await user.click(screen.getByTestId('rerun-start'));
    expect(start).toHaveBeenCalledWith('run-1', selection, expect.any(String));
    await waitFor(() => expect(router.state.location.pathname).toBe('/runs/run-9'));
  });

  it('#160: a second rerun of a live one is refused (409); the dialog offers the live rerun', async () => {
    mockPlan(() => rerunPlan({ cases: { selected: 3 } }));
    const start = vi.spyOn(rerunApi, 'start').mockRejectedValue(
      new ApiClientError('api', 'Bu koşunun yeniden yürütmesi hâlâ sürüyor', {
        status: 409,
        code: 'conflict',
      }),
    );
    vi.spyOn(runListApi, 'list').mockResolvedValue({
      items: [testRun('run-7', { rerunOf: 'run-1', state: 'running' })],
    });
    const { user, router } = await open();
    await waitFor(() =>
      expect((screen.getByTestId('rerun-start') as HTMLButtonElement).disabled).toBe(false),
    );
    await user.click(screen.getByTestId('rerun-start'));
    expect(start).toHaveBeenCalledWith('run-1', expect.anything(), expect.any(String));
    expect((await screen.findByTestId('rerun-live')).dataset.runId).toBe('run-7');
    expect(screen.queryByTestId('rerun-error')).toBeNull();
    await user.click(screen.getByTestId('rerun-live-open'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/runs/run-7'));
  });

  it('asks for a test before it asks for a plan when none is left selected', async () => {
    const plan = mockPlan(() => rerunPlan());
    const { user } = await open();
    await user.click(await screen.findByTestId('rerun-scope-failed'));
    for (const row of screen.getAllByTestId('rerun-test'))
      await user.click(within(row).getByTestId('rerun-test-pick'));
    expect(screen.getByTestId('rerun-none-picked').textContent).toBe(t('rerun.tests.nonePicked'));
    expect(screen.queryByTestId('rerun-plan')).toBeNull();
    expect((screen.getByTestId('rerun-start') as HTMLButtonElement).disabled).toBe(true);
    expect(plan.mock.calls.some(([, selection]) => selection.caseIds?.length === 0)).toBe(false);
  });

  it('reruns exactly the tests it was opened for', async () => {
    const plan = mockPlan(() => rerunPlan({ cases: { selected: 1 } }));
    await open({ caseIds: ['case-2'] });
    await screen.findByTestId('rerun-plan');
    expect(screen.getByTestId('rerun-open').textContent).toBe(t('rerun.openCase'));
    expect(screen.queryByTestId('rerun-scope-all')).toBeNull();
    expect(screen.getAllByTestId('rerun-test').map((row) => row.dataset.caseId)).toEqual([
      'case-2',
    ]);
    expect(plan).toHaveBeenCalledWith(
      'run-1',
      { scope: 'all', caseIds: ['case-2'], allowSideEffects: false },
      expect.anything(),
    );
  });

  it('shows the refusal of the server in its own words and stays open', async () => {
    mockPlan(() => rerunPlan());
    vi.spyOn(rerunApi, 'start').mockRejectedValue(refusal('Koşu hâlâ sürüyor'));
    const { user, router } = await open();
    await screen.findByTestId('rerun-plan');
    await user.click(screen.getByTestId('rerun-start'));
    const error = await screen.findByTestId('rerun-error');
    expect(error.dataset.refused).toBe('true');
    expect(error.textContent).toContain('Koşu hâlâ sürüyor');
    expect(router.state.location.pathname).toBe('/');
  });

  it('shows a plan that could not be read as an error, never as an empty plan', async () => {
    vi.spyOn(testRunsApi, 'get').mockResolvedValue(source);
    vi.spyOn(rerunApi, 'plan').mockRejectedValue(new Error('ağ yok'));
    await open();
    expect((await screen.findByTestId('rerun-plan-error')).textContent).toContain(
      t('rerun.plan.error'),
    );
    expect((screen.getByTestId('rerun-start') as HTMLButtonElement).disabled).toBe(true);
  });
});
