import type { TestRunListItem } from '@studio/contracts';
import { screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '../../i18n';
import { RUN_PAGE_SIZE, runListApi } from '../../runs/list/adapter';
import { mountRuns, online, resetRunTests } from '../../runs/testing';
import { runFacets, runListPage } from '../../test/reports';
import { finishedRun, runCounts } from '../../test/runs';

beforeEach(online);
afterEach(resetRunTests);

const failed: TestRunListItem = {
  ...finishedRun('run-new', 'failed', {
    title: 'Sepet akışı',
    jiraKey: 'DEMO-1',
    counts: runCounts({ total: 3, passed: 2, failed: 1 }),
    finishedAt: '2026-12-19T10:05:00.000Z',
  }),
  verdict: 'failed',
  verdictLabel: 'Başarısız',
  verdictReasonCode: 'failed_tests',
  verdictReason: '1 test başarısız.',
};
const passed = finishedRun('run-old', 'passed', { title: 'Giriş akışı' });

function serve(items: TestRunListItem[], total = items.length, hasMore = false) {
  return {
    list: vi
      .spyOn(runListApi, 'list')
      .mockImplementation(async () =>
        runListPage(items, { total, hasMore, nextCursor: hasMore ? 'next' : null }),
      ),
    facets: vi.spyOn(runListApi, 'facets').mockImplementation(async () => runFacets()),
  };
}

describe('/reports (B71-01)', () => {
  it('lists the ended runs the server returns, newest first, each with its verdict, report and exports', async () => {
    const reads = serve([failed, passed], 14, true);
    await mountRuns('/reports');

    const row = await screen.findByTestId('report-row-run-new');
    // Only ended runs are asked for: the server filters, orders and counts.
    expect(reads.list).toHaveBeenCalledWith(
      { phase: 'ended', limit: String(RUN_PAGE_SIZE), includeTotal: '1' },
      { signal: expect.any(AbortSignal) },
    );
    const ids = within(screen.getByTestId('report-list'))
      .getAllByRole('listitem')
      .map((item) => item.getAttribute('data-testid'));
    expect(ids).toEqual(['report-row-run-new', 'report-row-run-old']);

    const verdict = within(row).getByTestId('report-row-verdict');
    expect(verdict.getAttribute('data-verdict')).toBe('failed');
    expect(verdict.getAttribute('title')).toBe('1 test başarısız.');
    const link = within(row).getByTestId('report-link');
    expect(link.textContent).toBe('Sepet akışı');
    expect(link.getAttribute('href')).toBe('/runs/run-new/report');
    expect(within(row).getByTestId('report-row-ended').getAttribute('datetime')).toBe(
      '2026-12-19T10:05:00.000Z',
    );
    expect(within(row).getByTestId('report-row-tests').textContent).toBe(
      t('runs.testCount', { count: 3 }),
    );
    expect(within(row).getByTestId('report-row-jira').textContent).toBe('DEMO-1');
    expect(within(row).getByTestId('report-row-json').getAttribute('href')).toBe(
      '/api/test-runs/run-new/report.json?download=1',
    );
    expect(within(row).getByTestId('report-row-html').getAttribute('href')).toBe(
      '/api/test-runs/run-new/report.html?download=1',
    );
    // A row without the server's verdict shows the recorded result, nothing invented.
    expect(
      within(screen.getByTestId('report-row-run-old')).getByTestId('run-result').dataset.result,
    ).toBe('passed');
    // The count is the server's, and the rest comes page by page.
    expect(screen.getByTestId('reports-shown').textContent).toBe(
      t('reports.shownOf', { count: 2, total: 14 }),
    );
    expect(screen.getByTestId('reports-more')).toBeTruthy();
    expect(screen.getByTestId('reports-runs-link').getAttribute('href')).toBe('/runs?phase=ended');
    // No "not ready" / phase label and no future tense.
    expect(document.body.textContent).not.toMatch(/FAZ \d|Henüz hazır değil|henüz üretilmiş/);
  });

  it('K-390 (item 12): a partial run with nothing failed is listed as "Kısmen geçti"', async () => {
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
    serve([
      partial('run-partial', { total: 2, passed: 1, blocked: 1 }),
      partial('run-failed', { total: 2, passed: 1, failed: 1 }),
    ]);
    await mountRuns('/reports');

    const verdict = within(await screen.findByTestId('report-row-run-partial')).getByTestId(
      'report-row-verdict',
    );
    expect(verdict.textContent).toBe('Kısmen geçti');
    // The verdict itself is what it was.
    expect(verdict.getAttribute('data-verdict')).toBe('inconclusive');
    expect(
      within(screen.getByTestId('report-row-run-failed')).getByTestId('report-row-verdict')
        .textContent,
    ).toBe(t('report.verdict.overall.inconclusive'));
  });

  it('says there is no report only when the server has no ended run', async () => {
    serve([]);
    await mountRuns('/reports');
    expect(await screen.findByTestId('reports-empty')).toBeTruthy();
    expect(screen.getByText(t('reports.emptyTitle'))).toBeTruthy();
    expect(screen.queryByTestId('report-list')).toBeNull();
  });
});
