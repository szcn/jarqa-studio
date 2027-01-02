import type { ExecutionEvent, TestRun, TestRunFacets, TestRunListItem } from '@studio/contracts';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryClient } from '../../api/queries';
import { startRunSync } from '../../api/runQueries';
import { initialConnectionState } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { t } from '../../i18n';
import { RUN_PAGE_SIZE, runListApi, type RunListParams } from '../../runs/list/adapter';
import { mountRuns, online, READ_FAILURES, resetRunTests } from '../../runs/testing';
import { runFacets, runListPage } from '../../test/reports';
import { finishedRun, runCounts, runEvent, testRun } from '../../test/runs';

const row = (id: string) => screen.findByTestId(`run-row-${id}`);
const rowIds = () =>
  within(screen.getByTestId('run-list'))
    .getAllByRole('listitem')
    .map((item) => item.getAttribute('data-testid'));

const apiRun = finishedRun('run-api', 'failed', {
  title: 'API sözleşmesi',
  counts: runCounts({ total: 2, passed: 1, failed: 1 }),
  agents: [{ id: 'api-ajani', name: 'API ajanı', version: '2.1.0' }],
  skills: [{ name: 'api-sozlesme', version: null, revision: 4, agentId: 'api-ajani' }],
});

/**
 * The server, as far as the page can tell: it answers each query with what `answer` says. The
 * page filters nothing, so a test states what the server returns for the query it expects.
 */
function serve(
  answer: (params: RunListParams) => TestRun[] | ReturnType<typeof runListPage>,
  facets: TestRunFacets = runFacets(),
) {
  return {
    list: vi.spyOn(runListApi, 'list').mockImplementation(async (params) => {
      const given = answer(params);
      return Array.isArray(given) ? runListPage(given) : given;
    }),
    facets: vi.spyOn(runListApi, 'facets').mockImplementation(async () => facets),
  };
}

/** A server that cuts `runs` into pages; the cursor is the index of the next row. */
const paged = (runs: TestRun[]) => (params: RunListParams) => {
  const start = Number(params.cursor ?? 0);
  const limit = Number(params.limit);
  const hasMore = start + limit < runs.length;
  return runListPage(runs.slice(start, start + limit), {
    hasMore,
    nextCursor: hasMore ? String(start + limit) : null,
    total: runs.length,
  });
};

const lastQuery = (reads: ReturnType<typeof serve>) => reads.list.mock.calls.at(-1)![0];
const box = (group: string, name: string) =>
  within(screen.getByTestId(group)).getByRole('checkbox', { name }) as HTMLInputElement;

beforeEach(online);
afterEach(resetRunTests);

describe('/runs', () => {
  it('#504: a row tells an agent’s own verdict apart from a verified one', async () => {
    serve(() => [
      finishedRun('run-agent', 'passed', { title: 'Skill koşusu', verdictSource: 'agent' }),
      finishedRun('run-engine', 'failed', { title: 'Doğrulanmış koşu', verdictSource: 'engine' }),
    ]);
    await mountRuns();
    expect(
      within(await row('run-agent'))
        .getByTestId('verdict-source')
        .getAttribute('data-source'),
    ).toBe('agent');
    expect(within(await row('run-agent')).getByTestId('verdict-source').textContent).toBe(
      'Ajan kararı (skill)',
    );
    expect(within(await row('run-engine')).getByTestId('verdict-source').textContent).toBe(
      t('run.verdictSource.engine'),
    );
  });

  it('K-316: a run that went through a proxy says so beside its environment', async () => {
    const direct = testRun('run-live');
    serve(() => [
      testRun('run-tunnel', {
        environment: {
          ...direct.environment,
          proxy: { kind: 'socks5', host: '::1', port: 9050 },
        },
      }),
    ]);
    await mountRuns();
    const environment = within(await row('run-tunnel')).getByTestId('run-row-environment');
    expect(within(environment).getByTestId('environment-proxy-line').textContent).toBe(
      t('environments.proxyVia', { address: 'socks5://[::1]:9050' }),
    );
  });

  it('lists what the server returns: lifecycle and result apart, agent, skill versions, environment, tests, time', async () => {
    const reads = serve(() => [testRun('run-live'), apiRun]);
    await mountRuns();

    const live = await row('run-live');
    // One page is asked for, with the total; no filter, no client-side window.
    expect(reads.list).toHaveBeenCalledWith(
      { limit: String(RUN_PAGE_SIZE), includeTotal: '1' },
      { signal: expect.any(AbortSignal) },
    );
    expect(within(live).getByTestId('run-link').textContent).toBe('Giriş akışı');
    expect(within(live).getByTestId('run-state').textContent).toBe(t('run.state.running'));
    // A live run has no result, and none is invented.
    expect(within(live).getByTestId('run-result').textContent).toBe(t('run.result.none'));
    expect(within(live).getByTestId('run-row-agent').textContent).toContain('Örnek UI ajanı');
    expect(within(live).getByTestId('run-row-skills').textContent).toContain('1.0.0 · r1');
    expect(within(live).getByTestId('run-row-environment').textContent).toContain(
      'http://127.0.0.1:8895',
    );
    // K-316: a direct environment shows no proxy line.
    expect(within(live).queryByTestId('environment-proxy-line')).toBeNull();
    expect(within(live).getByTestId('run-row-tests').textContent).toContain(
      t('runs.openCount', { count: 1 }),
    );

    const bad = await row('run-api');
    // `completed` is the lifecycle; the result is its own badge and says failed.
    expect(within(bad).getByTestId('run-state').textContent).toBe(t('run.state.completed'));
    expect(within(bad).getByTestId('run-result').getAttribute('data-result')).toBe('failed');
    expect(within(bad).getByTestId('run-duration').textContent).toBe('59 sn');
    // The counts are the server's own, each beside its label.
    const tests = within(bad).getByTestId('run-row-tests');
    expect(tests.textContent).toContain(t('runs.testCount', { count: 2 }));
    expect(tests.querySelector('[data-count="failed"]')?.textContent).toContain('1');
    expect(tests.querySelector('[data-count="passed"]')?.textContent).toContain('1');
    // A skill without a version is shown by its recorded revision, not by a made-up version.
    expect(within(bad).getByTestId('run-row-skills').querySelector('dd')?.textContent).toBe(
      'api-sozlesmer4',
    );
    // "2 of 2": the total is the server's count of the matches.
    expect(screen.getByTestId('runs-shown').textContent).toBe(
      t('runs.list.shownOf', { count: 2, total: 2 }),
    );
    expect(screen.queryByTestId('runs-limit')).toBeNull();
  });

  it('shows the server’s verdict (as the report does) with its reason, and the recorded result beside it', async () => {
    // A run that opened no test: the record holds `inconclusive`, the report says "Test yok".
    const empty: TestRunListItem = {
      ...finishedRun('run-empty', 'inconclusive', { counts: runCounts({ total: 0 }) }),
      verdict: 'no_tests',
      verdictLabel: 'Test yok',
      verdictReasonCode: 'no_tests',
      verdictReason: 'Koşu hiç test açmadı.',
    };
    serve(() => [empty, apiRun]);
    await mountRuns();

    const shown = await row('run-empty');
    expect(shown.getAttribute('data-verdict')).toBe('no_tests');
    expect(shown.getAttribute('data-result')).toBe('inconclusive');
    const verdict = within(shown).getByTestId('run-verdict');
    expect(verdict.textContent).toBe(t('report.verdict.overall.no_tests'));
    expect(verdict.getAttribute('title')).toBe('Koşu hiç test açmadı.');
    expect(within(shown).getByTestId('run-result').textContent).toBe(
      t('runs.list.recordedResult', { result: t('run.result.inconclusive') }),
    );
    // A row without a verdict (an older server) shows the recorded result as its only badge.
    const plain = await row('run-api');
    expect(plain.getAttribute('data-verdict')).toBe('none');
    expect(within(plain).queryByTestId('run-verdict')).toBeNull();
    expect(within(plain).getByTestId('run-result').getAttribute('data-result')).toBe('failed');
  });

  it('K-390 (item 12): a partial run with nothing failed is "Kısmen geçti", without the recorded result line', async () => {
    const partial = (id: string, counts: Parameters<typeof runCounts>[0]): TestRunListItem => ({
      ...finishedRun(id, 'inconclusive', {
        counts: runCounts(counts),
        verdictSource: 'agent',
        agentVerdict: { verdict: 'partial', notes: null, evidenceRefs: [] },
      }),
      verdict: 'inconclusive',
      verdictLabel: 'Kısmen geçti',
      verdictReasonCode: 'agent_partial_pass',
      verdictReason: '2 testten 1 tanesi geçti, 1 tanesi engellendi.',
    });
    serve(() => [
      partial('run-partial', { total: 2, passed: 1, blocked: 1 }),
      partial('run-failed', { total: 2, passed: 1, failed: 1 }),
      // An older server (no verdict): the only badge carries the name too.
      finishedRun('run-old', 'inconclusive', {
        counts: runCounts({ total: 2, passed: 1, skipped: 1 }),
        verdictSource: 'agent',
        agentVerdict: { verdict: 'partial', notes: null, evidenceRefs: [] },
      }),
    ]);
    await mountRuns();

    const shown = await row('run-partial');
    // The record and the verdict are what they were (the filters match them).
    expect(shown.getAttribute('data-verdict')).toBe('inconclusive');
    expect(shown.getAttribute('data-result')).toBe('inconclusive');
    const verdict = within(shown).getByTestId('run-verdict');
    expect(verdict.textContent).toBe('Kısmen geçti');
    expect(verdict.getAttribute('title')).toBe('2 testten 1 tanesi geçti, 1 tanesi engellendi.');
    expect(within(shown).queryByTestId('run-result')).toBeNull();
    expect(shown.textContent).not.toContain(t('run.result.inconclusive'));
    expect(within(shown).getByTestId('verdict-source').getAttribute('data-source')).toBe('agent');

    const failed = await row('run-failed');
    expect(within(failed).getByTestId('run-verdict').textContent).toBe(
      t('report.verdict.overall.inconclusive'),
    );
    expect(within(failed).getByTestId('run-result').textContent).toBe(
      t('runs.list.recordedResult', { result: t('run.result.inconclusive') }),
    );

    const old = await row('run-old');
    expect(within(old).getByTestId('run-result').textContent).toBe('Kısmen geçti');
    expect(within(old).getByTestId('run-result').getAttribute('data-result')).toBe('inconclusive');
  });

  it('opens a run that is going on the live run screen and an ended run on its report', async () => {
    serve(() => [testRun('run-live'), apiRun, testRun('run-stopped', { state: 'cancelled' })]);
    await mountRuns();

    const live = await row('run-live');
    expect(live.getAttribute('data-opens')).toBe('live');
    expect(within(live).getByTestId('run-link').getAttribute('href')).toBe('/runs/run-live');
    expect(within(live).getByTestId('run-workspace-link').getAttribute('href')).toBe('/c/c1');
    // A run that is still going keeps what it had: no report action, no second run link.
    expect(within(live).queryByTestId('run-report-link')).toBeNull();
    expect(within(live).queryByTestId('run-screen-link')).toBeNull();

    const ended = await row('run-api');
    expect(ended.getAttribute('data-opens')).toBe('report');
    expect(within(ended).getByTestId('run-link').getAttribute('href')).toBe('/runs/run-api/report');
    expect(within(ended).getByTestId('run-screen-link').getAttribute('href')).toBe('/runs/run-api');
    // K-391 (2): the row's actions are "Raporu aç" first, "Koşuyu aç" second. K-467: a page has
    // one filled button at most and this is a list of rows, so the first is the bordered
    // default button and the second the quiet one.
    const report = within(ended).getByTestId('run-report-link');
    const screenLink = within(ended).getByTestId('run-screen-link');
    expect(report.getAttribute('href')).toBe('/runs/run-api/report');
    expect(report.textContent).toBe('Raporu aç');
    expect(report.getAttribute('aria-label')).toBe(
      t('runs.list.reportNamed', { title: 'API sözleşmesi' }),
    );
    expect(screenLink.textContent).toBe('Koşuyu aç');
    expect(screenLink.getAttribute('aria-label')!.startsWith('Koşuyu aç')).toBe(true);
    expect(report.compareDocumentPosition(screenLink) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(
      0,
    );
    expect(report.className).toContain('bg-panel');
    expect(report.className).not.toContain('bg-brand-fill');
    expect(screenLink.className).toContain('bg-transparent');
    expect(screenLink.className).not.toContain('bg-brand-fill');
    // Stopped without a result: ended all the same, so it opens on the report.
    expect(
      within(await row('run-stopped'))
        .getByTestId('run-link')
        .getAttribute('href'),
    ).toBe('/runs/run-stopped/report');
  });

  it('names the source of a rerun by the title the server put in the row', async () => {
    serve(() => [
      finishedRun('run-again', 'passed', {
        mode: 'replay',
        rerunOf: 'run-api',
        rerunOfTitle: 'API sözleşmesi',
      }),
      // The source no longer exists: the server sends no title, and none is guessed.
      finishedRun('run-orphan', 'passed', { rerunOf: 'run-gone', rerunOfTitle: null }),
      apiRun,
    ]);
    await mountRuns();
    const source = within(await row('run-again')).getByTestId('run-source-link');
    expect(source.textContent).toBe('API sözleşmesi');
    expect(source.getAttribute('href')).toBe('/runs/run-api/report');
    expect(within(await row('run-orphan')).getByTestId('run-source-link').textContent).toBe(
      'run-gone',
    );
    expect(within(await row('run-api')).queryByTestId('run-source-link')).toBeNull();
  });

  it('says so honestly when there are no runs', async () => {
    serve(() => [], runFacets({ environments: [], agents: [], skills: [], totalRuns: 0 }));
    await mountRuns();
    expect(await screen.findByTestId('runs-empty')).toBeTruthy();
    expect(screen.getByText(t('runs.emptyTitle'))).toBeTruthy();
    expect(screen.queryByTestId('run-list')).toBeNull();
    expect(screen.queryByTestId('runs-filters')).toBeNull();
  });

  it('sends each filter to the server, writes it to the address, and shows only what comes back', async () => {
    const reads = serve((params) =>
      params.result === 'passed'
        ? []
        : params.agentId === 'api-ajani'
          ? [apiRun]
          : params.phase === 'ended'
            ? [finishedRun('run-ok', 'passed'), apiRun]
            : [testRun('run-live'), finishedRun('run-ok', 'passed'), apiRun],
    );
    const { user, router } = await mountRuns();
    await row('run-live');

    await user.click(screen.getByTestId('runs-filter-phase'));
    await user.click(await screen.findByRole('option', { name: t('runs.filter.phase.ended') }));
    await waitFor(() => expect(screen.queryByTestId('run-row-run-live')).toBeNull());
    expect(router.state.location.search).toEqual({ phase: 'ended' });
    expect(lastQuery(reads)).toMatchObject({ phase: 'ended' });

    // The options are the server's facets, each with its run count.
    await user.click(screen.getByTestId('runs-filter-agent'));
    await user.click(
      await screen.findByRole('option', {
        name: t('runs.filter.optionCount', { name: 'API ajanı', count: 1 }),
      }),
    );
    await waitFor(() => expect(rowIds()).toEqual(['run-row-run-api']));
    expect(router.state.location.search).toEqual({ phase: 'ended', agentId: 'api-ajani' });
    expect(lastQuery(reads)).toMatchObject({ phase: 'ended', agentId: 'api-ajani' });
    expect(screen.getByTestId('runs-filter-active').textContent).toBe(
      t('runs.filter.active', { count: 2 }),
    );

    await user.click(box('runs-filter-result', t('run.result.passed')));
    expect(await screen.findByTestId('runs-empty-filter')).toBeTruthy();
    expect(lastQuery(reads)).toMatchObject({ result: 'passed' });

    await user.click(screen.getByTestId('runs-empty-clear'));
    expect(await row('run-live')).toBeTruthy();
    expect(router.state.location.search).toEqual({});
    expect(lastQuery(reads)).toEqual({ limit: String(RUN_PAGE_SIZE), includeTotal: '1' });
  });

  it('takes several states and several results at once, "no result" among them', async () => {
    const reads = serve(() => [apiRun]);
    const { user, router } = await mountRuns();
    await row('run-api');

    await user.click(box('runs-filter-state', t('run.state.cancelled')));
    await user.click(box('runs-filter-state', t('run.state.completed')));
    await waitFor(() =>
      expect(router.state.location.search).toEqual({ state: 'completed,cancelled' }),
    );
    await user.click(box('runs-filter-result', t('runs.filter.resultNone')));
    await user.click(box('runs-filter-result', t('run.result.failed')));
    await waitFor(() =>
      expect(lastQuery(reads)).toMatchObject({
        state: 'completed,cancelled',
        result: 'failed,none',
      }),
    );

    await user.click(box('runs-filter-state', t('run.state.cancelled')));
    await waitFor(() => expect(lastQuery(reads)).toMatchObject({ state: 'completed' }));
  });

  it('a link opens the same list, and back / forward step through the filters', async () => {
    const reads = serve(() => [apiRun]);
    const { user, router } = await mountRuns('/runs?state=completed,cancelled&result=failed&q=api');

    expect(await row('run-api')).toBeTruthy();
    expect(reads.list.mock.calls[0]![0]).toEqual({
      q: 'api',
      state: 'completed,cancelled',
      result: 'failed',
      limit: String(RUN_PAGE_SIZE),
      includeTotal: '1',
    });
    // The controls show what the address asked for.
    expect((screen.getByTestId('runs-search') as HTMLInputElement).value).toBe('api');
    expect(box('runs-filter-state', t('run.state.completed')).checked).toBe(true);
    expect(box('runs-filter-state', t('run.state.cancelled')).checked).toBe(true);
    expect(box('runs-filter-state', t('run.state.running')).checked).toBe(false);
    expect(box('runs-filter-result', t('run.result.failed')).checked).toBe(true);

    await user.click(box('runs-filter-result', t('run.result.failed')));
    await waitFor(() =>
      expect(router.state.location.search).toEqual({ q: 'api', state: 'completed,cancelled' }),
    );

    act(() => router.history.back());
    await waitFor(() =>
      expect(box('runs-filter-result', t('run.result.failed')).checked).toBe(true),
    );
    act(() => router.history.forward());
    await waitFor(() =>
      expect(box('runs-filter-result', t('run.result.failed')).checked).toBe(false),
    );
  });

  it('searches on the server once typing rests, and follows the address back', async () => {
    const reads = serve((params) =>
      params.q === undefined ? [testRun('run-live'), apiRun] : [apiRun],
    );
    const { user, router } = await mountRuns();
    await row('run-live');

    await user.type(screen.getByTestId('runs-search'), 'SÖZLEŞME');
    await waitFor(() => expect(router.state.location.search).toEqual({ q: 'SÖZLEŞME' }));
    await waitFor(() => expect(rowIds()).toEqual(['run-row-run-api']));
    // The text goes as typed; case and Turkish letters are folded by the server.
    expect(lastQuery(reads)).toMatchObject({ q: 'SÖZLEŞME' });

    await user.click(screen.getByTestId('runs-search-clear'));
    expect(await row('run-live')).toBeTruthy();
    expect(router.state.location.search).toEqual({});
    expect((screen.getByTestId('runs-search') as HTMLInputElement).value).toBe('');
  });

  it('sends a day range as UTC instants of the viewer’s days, and names an inverted range', async () => {
    const reads = serve((params) => (params.from === undefined ? [apiRun] : []));
    const { router } = await mountRuns('/runs?to=2026-12-10');
    expect(await row('run-api')).toBeTruthy();
    // The last day is included: the bound is local midnight after it, as an instant.
    expect(lastQuery(reads)).toMatchObject({ to: new Date(2026, 11, 11).toISOString() });
    expect(lastQuery(reads).from).toBeUndefined();

    fireEvent.change(screen.getByTestId('runs-filter-from'), { target: { value: '2026-12-25' } });
    await waitFor(() => expect(router.state.location.search).toMatchObject({ from: '2026-12-25' }));
    expect(await screen.findByText(t('runs.filter.rangeInverted'))).toBeTruthy();
    await waitFor(() =>
      expect(lastQuery(reads)).toMatchObject({ from: new Date(2026, 11, 25).toISOString() }),
    );
    expect(await screen.findByTestId('runs-empty-filter')).toBeTruthy();
  });

  it('keeps a filter value from a link visible even when no recorded run has it', async () => {
    const reads = serve(() => []);
    await mountRuns('/runs?agentId=silinmis-ajan');
    expect(await screen.findByTestId('runs-empty-filter')).toBeTruthy();
    expect(lastQuery(reads)).toMatchObject({ agentId: 'silinmis-ajan' });
    // The select carries its name inside, in front of the value (K-467).
    await waitFor(() =>
      expect(screen.getByTestId('runs-filter-agent').textContent).toBe(
        t('runs.filter.agentLabel') + t('runs.filter.unknownOption', { value: 'silinmis-ajan' }),
      ),
    );
  });

  it('filters by the Jira key of the address and shows the key on a linked run', async () => {
    const reads = serve(() => [{ ...apiRun, jiraKey: 'QA-1' }]);
    await mountRuns('/runs?jira=QA-1');
    const linked = await row('run-api');
    const jira = screen.getByTestId('runs-filter-jira') as HTMLInputElement;
    expect(jira.disabled).toBe(false);
    expect(jira.value).toBe('QA-1');
    expect(lastQuery(reads)).toMatchObject({ jira: 'QA-1' });
    const key = within(linked).getByTestId('run-jira');
    expect(key.textContent).toBe('QA-1');
    expect(key.getAttribute('href')).toContain('jira=QA-1');
  });

  it('sends a typed Jira key only once it is a whole key, and says so before', async () => {
    const reads = serve(() => [apiRun]);
    const { user } = await mountRuns();
    await row('run-api');
    expect(within(await row('run-api')).queryByTestId('run-jira')).toBeNull();
    const jira = screen.getByTestId('runs-filter-jira');
    await user.type(jira, 'demo-');
    expect(screen.getByText(t('runs.filter.jiraIncomplete'))).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(lastQuery(reads).jira).toBeUndefined();
    await user.type(jira, '7');
    await waitFor(() => expect(lastQuery(reads)).toMatchObject({ jira: 'DEMO-7' }));
    await user.clear(jira);
    await waitFor(() => expect(lastQuery(reads).jira).toBeUndefined());
  });

  it('folds the filters behind one button for narrow screens', async () => {
    serve(() => [apiRun]);
    const { user } = await mountRuns();
    await row('run-api');
    const toggle = screen.getByTestId('runs-filters-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toBe(t('runs.filter.show'));
    await user.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(toggle.getAttribute('aria-controls')!)).toBeTruthy();
  });

  // K-467: the dates, the Jira key and the two groups of choices are behind the button at every
  // width. A filter that is set must not be out of sight.
  it('arrives with the folded filters open when the address sets one of them, and counts them on the button', async () => {
    serve(() => [apiRun]);
    await mountRuns('/runs?result=failed&phase=ended');
    await row('run-api');
    const toggle = screen.getByTestId('runs-filters-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(box('runs-filter-result', t('run.result.failed')).checked).toBe(true);
    // Two filters are set; the button counts the one behind it, not the select beside it.
    expect(screen.getByTestId('runs-filters-toggle-count').textContent).toBe('1');
    expect(toggle.textContent).toBe(
      `${t('runs.filter.hide')}1, ${t('runs.filter.foldActive', { count: 1 })}`,
    );
    expect(screen.getByTestId('runs-filter-active').textContent).toBe(
      t('runs.filter.active', { count: 2 }),
    );
  });

  it('opens the folded filters when a link sets one of them, also after they were closed by hand', async () => {
    serve(() => [{ ...apiRun, jiraKey: 'QA-1' }]);
    // A select is beside the button: it opens nothing and the button counts nothing.
    const { user } = await mountRuns('/runs?phase=ended');
    const toggle = screen.getByTestId('runs-filters-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('runs-filters-toggle-count')).toBeNull();
    // A choice of the block, then closed by hand: it stays closed and keeps its count.
    await user.click(toggle);
    await user.click(box('runs-filter-result', t('run.result.failed')));
    await user.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByTestId('runs-filters-toggle-count').textContent).toBe('1');
    // The Jira key of a row replaces the filters with one of the block: it opens again.
    await user.click(within(await row('run-api')).getByTestId('run-jira'));
    await waitFor(() => expect(toggle.getAttribute('aria-expanded')).toBe('true'));
    expect((screen.getByTestId('runs-filter-jira') as HTMLInputElement).value).toBe('QA-1');
    expect(screen.getByTestId('runs-filters-toggle-count').textContent).toBe('1');
  });

  it('pages with the server’s cursor: more on request, and a new filter starts at its first page', async () => {
    const many = Array.from({ length: 45 }, (_, index) =>
      finishedRun(`run-${String(index).padStart(2, '0')}`, 'passed'),
    );
    const reads = serve(paged(many));
    const { user } = await mountRuns();
    await row('run-00');

    expect(rowIds()).toHaveLength(RUN_PAGE_SIZE);
    expect(screen.getByTestId('runs-shown').textContent).toBe(
      t('runs.list.shownOf', { count: 20, total: 45 }),
    );
    await user.click(screen.getByTestId('runs-more'));
    await waitFor(() => expect(rowIds()).toHaveLength(40));
    // The second page was asked for with the first page's `nextCursor`, as given.
    expect(lastQuery(reads)).toMatchObject({ cursor: '20' });
    await user.click(screen.getByTestId('runs-more'));
    await waitFor(() => expect(rowIds()).toHaveLength(45));
    expect(new Set(rowIds()).size).toBe(45);
    expect(screen.queryByTestId('runs-more')).toBeNull();
    expect(screen.getByTestId('runs-shown').textContent).toBe(
      t('runs.list.shownOf', { count: 45, total: 45 }),
    );

    await user.click(box('runs-filter-result', t('run.result.passed')));
    await waitFor(() => expect(rowIds()).toHaveLength(RUN_PAGE_SIZE));
    expect(lastQuery(reads)).toMatchObject({ result: 'passed' });
    expect(lastQuery(reads).cursor).toBeUndefined();
  });

  it('keeps the rows it has when the next page cannot be read, and says so', async () => {
    const many = Array.from({ length: 30 }, (_, index) => finishedRun(`run-${index}`, 'passed'));
    const reads = serve(paged(many));
    const { user } = await mountRuns();
    await row('run-0');
    // Every retry fails too: only then is the failure shown.
    reads.list.mockRejectedValue(new Error('bozuk'));
    await user.click(screen.getByTestId('runs-more'));
    expect(await screen.findByTestId('runs-more-error')).toBeTruthy();
    expect(rowIds()).toHaveLength(RUN_PAGE_SIZE);
  });

  it('is live: run.created and run.state read the list and the filter options again', async () => {
    const listeners = new Set<(event: ExecutionEvent) => void>();
    const stop = startRunSync(
      {
        onEvent: (listener: (event: ExecutionEvent) => void) => {
          listeners.add(listener);
          return () => void listeners.delete(listener);
        },
        onSyncNeeded: () => () => {},
        onBootChanged: () => () => {},
      } as unknown as Parameters<typeof startRunSync>[0],
      queryClient,
    );
    const reads = serve(() => [], runFacets({ totalRuns: 0 }));
    await mountRuns();
    await screen.findByTestId('runs-empty');

    reads.list.mockResolvedValue(runListPage([testRun('run-new')]));
    reads.facets.mockResolvedValue(runFacets({ totalRuns: 1 }));
    act(() =>
      listeners.forEach((listener) =>
        listener(
          runEvent({ type: 'run.created', payload: { runId: 'run-new', conversationId: 'c1' } }),
        ),
      ),
    );
    expect((await row('run-new')).getAttribute('data-opens')).toBe('live');
    expect(reads.facets).toHaveBeenCalledTimes(2);

    // The run ends: the same row now opens on the report.
    reads.list.mockResolvedValue(runListPage([finishedRun('run-new', 'passed')]));
    act(() =>
      listeners.forEach((listener) =>
        listener(
          runEvent({
            type: 'run.state',
            payload: {
              runId: 'run-new',
              conversationId: 'c1',
              state: 'completed',
              pausePending: false,
              result: 'passed',
            },
          }),
        ),
      ),
    );
    await waitFor(async () =>
      expect(
        within(await row('run-new'))
          .getByTestId('run-link')
          .getAttribute('href'),
      ).toBe('/runs/run-new/report'),
    );
    stop();
  });

  it('shows a load failure as a failure, with a retry that reads again', async () => {
    const reads = serve(() => [apiRun]);
    // Every retry fails too: only then is the failure shown.
    reads.list.mockRejectedValue(new Error('bozuk'));
    const { user } = await mountRuns();
    expect(await screen.findByTestId('runs-error')).toBeTruthy();
    expect(screen.getByText(t('runs.loadError'))).toBeTruthy();
    reads.list.mockResolvedValue(runListPage([apiRun]));

    await user.click(screen.getByRole('button', { name: t('common.retry') }));
    expect(await row('run-api')).toBeTruthy();
  });

  it('still lists and filters when the filter options cannot be read', async () => {
    const reads = serve(() => [apiRun]);
    reads.facets.mockRejectedValue(new Error('bozuk'));
    await mountRuns('/runs?agentId=api-ajani');
    expect(await row('run-api')).toBeTruthy();
    // Without options the control shows the value the address carries, as it is (after its
    // own name, which the select carries inside since K-467).
    expect(screen.getByTestId('runs-filter-agent').textContent).toBe(
      t('runs.filter.agentLabel') + 'api-ajani',
    );
  });

  it('says the server is unreachable: nothing to list, or the last list read', async () => {
    useConnection.setState(initialConnectionState);
    const reads = serve(() => [apiRun]);
    await mountRuns();
    expect(await screen.findByTestId('runs-offline')).toBeTruthy();
    expect(screen.getByText(t('runs.offline'))).toBeTruthy();
    expect(reads.list).not.toHaveBeenCalled();

    act(() => online());
    expect(await row('run-api')).toBeTruthy();
    act(() => useConnection.setState(initialConnectionState));
    expect(await screen.findByText(t('runs.list.offlineStale'))).toBeTruthy();
    expect(screen.getByTestId('run-row-run-api')).toBeTruthy();
  });
  it.each(READ_FAILURES)(
    'tells a $name failure of the list the shared way (#211)',
    async (failure) => {
      const reads = serve(() => [apiRun]);
      reads.list.mockRejectedValue(failure.error());
      await mountRuns();
      const shown = await screen.findByTestId('runs-error');
      expect(shown.textContent).toContain(t('runs.loadError'));
      expect(shown.textContent).toContain(failure.summary);
      expect(shown.textContent).toContain(failure.detail);
    },
  );
});
