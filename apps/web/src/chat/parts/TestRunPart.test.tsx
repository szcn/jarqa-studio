import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiClientError } from '../../api/client';
import { queryClient } from '../../api/queries';
import { runKeys } from '../../api/runQueries';
import { t } from '../../i18n';
import { finishedRun, runCounts, testRun, testRunDetail } from '../../test/runs';
import { TestRunPart } from './TestRunPart';

/*
 * The connection is not up in these tests, so nothing is fetched: each test puts into the
 * cache what the server would have answered.
 */
async function mount(runId = 'run-1') {
  const root = createRootRoute();
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: '/',
        component: () => <TestRunPart part={{ type: 'test_run', testRunId: runId }} />,
      }),
      createRoute({ getParentRoute: () => root, path: '/runs/$runId' }),
      createRoute({ getParentRoute: () => root, path: '/runs/$runId/report' }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  await act(async () => {
    render(<RouterProvider router={router} />);
    await router.load();
  });
  return screen.getByTestId('test-run');
}

afterEach(() => queryClient.clear());

describe('test run part', () => {
  it('shows a working run with its lifecycle, no result, and the way to its screen', async () => {
    queryClient.setQueryData(
      runKeys.detail('run-1'),
      testRunDetail({ run: testRun('run-1', { title: 'Giriş testleri', state: 'running' }) }),
    );
    const card = await mount();
    // Two runs of one answer are told apart by name.
    expect(card.getAttribute('aria-label')).toBe('Test koşusu: Giriş testleri');
    expect(card.getAttribute('data-state')).toBe('running');
    expect(card.getAttribute('data-result')).toBe('none');
    expect(within(card).getByTestId('test-run-title').textContent).toBe('Giriş testleri');
    expect(within(card).getByTestId('run-state').textContent).toBe(t('run.state.running'));
    // A run that works has no result, and none is implied.
    expect(within(card).getByTestId('run-result').textContent).toBe(t('run.result.none'));
    const open = within(card).getByTestId('test-run-open');
    expect(open.getAttribute('href')).toBe('/runs/run-1');
    expect(open.getAttribute('aria-label')).toBe(
      t('chat.parts.testRun.openNamed', { title: 'Giriş testleri' }),
    );
    // The accessible name starts with what the link shows (WCAG 2.5.3).
    expect(open.getAttribute('aria-label')!.startsWith(open.textContent!)).toBe(true);
    // A run that is still going has no report to open: the run screen is its only action.
    expect(within(card).queryByTestId('test-run-report')).toBeNull();
    expect(within(card).getAllByRole('link')).toHaveLength(1);
  });

  it('a finished run leads to its report first and to the run screen second', async () => {
    queryClient.setQueryData(
      runKeys.detail('run-1'),
      testRunDetail({ run: finishedRun('run-1', 'failed', { title: 'Giriş testleri' }) }),
    );
    const card = await mount();
    const [report, open] = within(card).getAllByRole('link');
    expect(within(card).getAllByRole('link')).toHaveLength(2);
    expect(report).toBe(within(card).getByTestId('test-run-report'));
    expect(report!.textContent).toBe('Raporu aç');
    expect(report!.getAttribute('href')).toBe('/runs/run-1/report');
    expect(report!.getAttribute('aria-label')).toBe(
      t('chat.parts.testRun.reportNamed', { title: 'Giriş testleri' }),
    );
    expect(report!.getAttribute('aria-label')!.startsWith(report!.textContent!)).toBe(true);
    expect(open).toBe(within(card).getByTestId('test-run-open'));
    expect(open!.textContent).toBe('Koşuyu aç');
    expect(open!.getAttribute('href')).toBe('/runs/run-1');
    // The report is the primary action, the run screen the secondary one.
    expect(report!.className).toContain('bg-brand-fill');
    expect(open!.className).not.toContain('bg-brand-fill');
  });

  it.each(['cancelled', 'failed', 'error'] as const)(
    'a run that ended as %s offers its report as well',
    async (state) => {
      queryClient.setQueryData(
        runKeys.detail('run-1'),
        testRunDetail({ run: testRun('run-1', { state }) }),
      );
      const card = await mount();
      expect(within(card).getByTestId('test-run-report').getAttribute('href')).toBe(
        '/runs/run-1/report',
      );
    },
  );

  it('K-462: a passed run says what its request came to, and opens the run that decided it', async () => {
    const run = finishedRun('run-1', 'passed', { title: 'API testleri' });
    queryClient.setQueryData(
      runKeys.detail('run-1'),
      testRunDetail({
        run,
        request: {
          verdict: 'failed',
          verdictLabel: 'Başarısız',
          verdictReason: '4 testten 1 tanesi başarısız oldu.',
          run: { id: 'run-0', title: 'Arayüz testleri' },
        },
      }),
    );
    const card = await mount();
    // The run's own result stays what it is.
    expect(within(card).getByTestId('run-result').textContent).toBe(t('run.result.passed'));
    const whole = within(card).getByTestId('request-result');
    expect(whole.textContent).toBe(
      'İsteğin bütünü: Başarısız 4 testten 1 tanesi başarısız oldu. Kararı veren koşu: Arayüz testleri',
    );
    expect(whole.getAttribute('data-verdict')).toBe('failed');
    expect(within(whole).getByTestId('request-result-run').getAttribute('href')).toBe(
      '/runs/run-0/report',
    );
  });

  it('K-462: no other run to open, the reason says it; the same result is not said twice', async () => {
    const run = finishedRun('run-1', 'passed');
    const reason =
      '"Arayüz" koşusu yarım kalan önceki istekte başarısızdı, aynı adla bir daha koşulmadı.';
    queryClient.setQueryData(
      runKeys.detail('run-1'),
      testRunDetail({
        run,
        request: {
          verdict: 'inconclusive',
          verdictLabel: 'Belirsiz',
          verdictReason: reason,
          run: null,
        },
      }),
    );
    const card = await mount();
    expect(within(card).getByTestId('request-result').textContent).toBe(
      `İsteğin bütünü: Belirsiz ${reason}`,
    );
    cleanup();
    queryClient.setQueryData(runKeys.detail('run-1'), testRunDetail({ run, request: null }));
    expect(within(await mount()).queryByTestId('request-result')).toBeNull();
  });

  it('keeps lifecycle and result apart for a finished run', async () => {
    queryClient.setQueryData(
      runKeys.detail('run-1'),
      testRunDetail({ run: finishedRun('run-1', 'failed') }),
    );
    const card = await mount();
    expect(card.getAttribute('data-state')).toBe('completed');
    expect(card.getAttribute('data-result')).toBe('failed');
    expect(within(card).getByTestId('run-state').textContent).toBe(t('run.state.completed'));
    expect(within(card).getByTestId('run-result').textContent).toBe(t('run.result.failed'));
  });

  it('K-390 (item 12): a partial run with nothing failed is "Kısmen geçti"; with a failed test, as before', async () => {
    const partial = (counts: Parameters<typeof runCounts>[0]) =>
      testRunDetail({
        run: finishedRun('run-1', 'inconclusive', {
          counts: runCounts(counts),
          verdictSource: 'agent',
          agentVerdict: { verdict: 'partial', notes: null, evidenceRefs: [] },
        }),
      });
    queryClient.setQueryData(runKeys.detail('run-1'), partial({ total: 2, passed: 1, blocked: 1 }));
    const card = await mount();
    // The record's result is what it was; only its name differs.
    expect(card.getAttribute('data-result')).toBe('inconclusive');
    expect(within(card).getByTestId('run-result').textContent).toBe('Kısmen geçti');
    expect(within(card).getByTestId('run-result').getAttribute('data-result')).toBe('inconclusive');
    cleanup();

    queryClient.setQueryData(runKeys.detail('run-1'), partial({ total: 2, passed: 1, failed: 1 }));
    const other = await mount();
    expect(within(other).getByTestId('run-result').textContent).toBe(t('run.result.inconclusive'));
  });

  it('says so when the run no longer exists, and offers no link to it', async () => {
    const query = queryClient.getQueryCache().build(queryClient, {
      queryKey: runKeys.detail('run-1'),
    });
    query.setState({
      status: 'error',
      fetchStatus: 'idle',
      error: new ApiClientError('api', 'yok', {
        status: 404,
        code: 'not_found',
        serverCode: 'not_found',
      }),
    });
    const card = await mount();
    expect(within(card).getByTestId('test-run-error').textContent).toBe(
      t('chat.parts.testRun.missing'),
    );
    expect(within(card).queryByTestId('test-run-open')).toBeNull();
    expect(within(card).queryByTestId('test-run-report')).toBeNull();
    expect(within(card).queryByTestId('run-result')).toBeNull();
  });
});
