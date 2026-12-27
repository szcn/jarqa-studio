import { ReviewReport, type CaseReview, type ReviewFinding } from '@studio/contracts';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../../api/client';
import { queryClient } from '../../../api/queries';
import { runKeys, staleRunKeysForEvent } from '../../../api/runQueries';
import { t } from '../../../i18n';
import { apiError, json } from '../../../test/fetch';
import { runAt, runEvent, testCase, testRunDetail } from '../../../test/runs';
import { installFakeServer, mountPanel } from '../evidence/testing';
import ReviewFindingsPanel, { StartReview } from './ReviewFindingsPanel';

const server = installFakeServer();

function finding(id: string, over: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    id,
    check: 'evidence_completeness',
    severity: 'medium',
    title: `Bulgu ${id}`,
    detail: 'Ekran görüntüsü yok.',
    caseIds: ['case-1'],
    assertionIds: [],
    evidenceIds: [],
    requirementIds: ['R1'],
    knowledgeRefs: ['K2'],
    recommendation: null,
    status: 'open',
    ...over,
  };
}

function caseReview(caseId: string, over: Partial<CaseReview> = {}): CaseReview {
  return {
    caseId,
    engineResult: 'passed',
    verdict: 'confirmed',
    reason: '',
    evidenceCount: 2,
    reviewedResult: 'passed',
    suggestRetract: false,
    ...over,
  };
}

/** Contract-valid: every fixture goes through the schema the server writes with. */
function report(over: Partial<ReviewReport> = {}): ReviewReport {
  return ReviewReport.parse({
    id: 'rv-1',
    testRunId: 'run-1',
    conversationId: 'c1',
    graphId: null,
    graphTaskId: null,
    reviewerAgentId: 'qa-reviewer',
    reviewerAgentRunId: 'ar-9',
    round: 1,
    status: 'submitted',
    verdict: 'rejected',
    checks: [
      { check: 'acceptance_coverage', status: 'checked', findingCount: 0 },
      { check: 'evidence_completeness', status: 'checked', findingCount: 1 },
      { check: 'false_positive', status: 'not_checked', findingCount: 0 },
    ],
    findings: [
      finding('F1', { severity: 'low', caseIds: ['case-2'] }),
      finding('F2', { severity: 'critical', check: 'false_positive', recommendation: 'Yinele.' }),
    ],
    cases: [
      caseReview('case-1'),
      caseReview('case-2', {
        engineResult: 'failed',
        verdict: 'disputed',
        reviewedResult: 'failed',
        suggestRetract: true,
        reason: 'Beklenti yanlış olabilir.',
      }),
      caseReview('case-3', { evidenceCount: 0, reviewedResult: 'inconclusive' }),
    ],
    coverage: {
      criteria: [
        { requirementId: 'R1', status: 'covered', caseIds: ['case-1'] },
        { requirementId: 'R2', status: 'uncovered', caseIds: [] },
      ],
      criteriaCounts: { total: 2, covered: 1, partial: 0, uncovered: 1 },
      regression: { candidates: 3, covered: 1 },
      uiApi: { pairs: 2, consistent: 1, inconsistent: 1, unchecked: 0 },
    },
    reverify: [
      {
        id: 'rf-1',
        round: 1,
        caseIds: ['case-2'],
        findingIds: ['F2'],
        reason: 'Tekrar bak.',
        status: 'done',
        refusedCode: null,
        requestedBy: 'server',
        results: [{ caseId: 'case-2', reproducibility: 'consistent', attempts: 2 }],
        requestedAt: runAt(30),
        finishedAt: runAt(40),
      },
      {
        id: 'rf-2',
        round: 2,
        caseIds: ['case-1'],
        findingIds: [],
        reason: 'Bir daha.',
        status: 'refused',
        refusedCode: 'side_effects',
        results: [],
        requestedAt: runAt(50),
        finishedAt: null,
      },
    ],
    summary: 'İki bulgu var.',
    createdAt: runAt(20),
    submittedAt: runAt(60),
    ...over,
  });
}

const detail = () =>
  testRunDetail({
    cases: [
      testCase('case-1', { title: 'Favoriye ekleme' }),
      testCase('case-2', { title: 'Favoriden çıkarma' }),
    ],
  });

describe('review_findings panel', () => {
  it('shows the review: status, verdict, all nine checks, coverage, findings by severity', async () => {
    server.serve({
      '/api/reviews/rv-1': () => json(report()),
      '/api/test-runs/run-1': () => json(detail()),
    });
    mountPanel(ReviewFindingsPanel, 'review_findings', { reviewId: 'rv-1' });

    const panel = await screen.findByTestId('review-findings-panel');
    expect(panel.getAttribute('data-run-id')).toBe('run-1');
    expect(screen.getByTestId('review-status').getAttribute('data-status')).toBe('submitted');
    expect(
      within(screen.getByTestId('review-verdict')).getByText(t('review.verdict.rejected')),
    ).toBeTruthy();
    expect(screen.getByTestId('review-engine-note').textContent).toBe(t('review.engineNote'));

    // A check the report does not list was not checked.
    const checks = within(screen.getByTestId('review-checks')).getAllByRole('listitem');
    expect(checks).toHaveLength(9);
    const status = (check: string) =>
      checks.find((item) => item.dataset.check === check)?.dataset.status;
    expect(status('acceptance_coverage')).toBe('checked');
    expect(status('false_positive')).toBe('not_checked');
    expect(status('regression_coverage')).toBe('not_checked');

    expect(screen.getByTestId('review-coverage-criteria').textContent).toBe(
      t('review.coverage.criteria', { covered: 1, partial: 0, uncovered: 1, total: 2 }),
    );
    expect(screen.getByTestId('review-coverage-regression').textContent).toContain('3');

    const findings = screen.getAllByTestId('review-finding');
    expect(findings.map((item) => item.dataset.finding)).toEqual(['F2', 'F1']);
    expect(within(findings[0]!).getByText(/Yinele\./)).toBeTruthy();
    expect(within(findings[0]!).getByText('K2')).toBeTruthy();
  });

  it('keeps the engine result: failed stays failed, a pass without evidence is inconclusive', async () => {
    server.serve({
      '/api/reviews/rv-1': () => json(report()),
      '/api/test-runs/run-1': () => json(detail()),
    });
    mountPanel(ReviewFindingsPanel, 'review_findings', { reviewId: 'rv-1' });

    const rows = await screen.findAllByTestId('review-case');
    const row = (id: string) => rows.find((item) => item.dataset.case === id)!;
    expect(row('case-1').dataset.reviewed).toBe('passed');
    expect(row('case-2').dataset.engine).toBe('failed');
    expect(row('case-2').dataset.reviewed).toBe('failed');
    expect(within(row('case-2')).getByTestId('review-case-retract')).toBeTruthy();
    expect(row('case-3').dataset.reviewed).toBe('inconclusive');
    expect(within(row('case-3')).getByText(t('review.cases.noEvidence'))).toBeTruthy();
    // Case titles come from the run.
    expect(await within(row('case-1')).findByText('Favoriye ekleme')).toBeTruthy();
  });

  it('never shows a pass the rule forbids, even when the record says passed', async () => {
    const tampered = report({
      cases: [caseReview('case-1', { evidenceCount: 0, reviewedResult: 'passed' })],
    });
    server.serve({ '/api/reviews/rv-1': () => json(tampered) });
    mountPanel(ReviewFindingsPanel, 'review_findings', { reviewId: 'rv-1' });

    const row = await screen.findByTestId('review-case');
    expect(row.dataset.reviewed).toBe('inconclusive');
    expect(row.dataset.mismatch).toBe('true');
    expect(within(row).getByTestId('review-case-mismatch')).toBeTruthy();
  });

  it('shows each re-verification round and why a round was refused', async () => {
    server.serve({ '/api/reviews/rv-1': () => json(report()) });
    mountPanel(ReviewFindingsPanel, 'review_findings', { reviewId: 'rv-1' });

    const rounds = await screen.findAllByTestId('review-reverify-round');
    expect(rounds.map((item) => item.dataset.status)).toEqual(['done', 'refused']);
    expect(within(rounds[0]!).getByText(t('matrix.reproducibility.consistent'))).toBeTruthy();
    expect(within(rounds[0]!).getByTestId('review-reverify-by-server').textContent).toBe(
      t('review.reverify.byServer'),
    );
    expect(within(rounds[1]!).queryByTestId('review-reverify-by-server')).toBeNull();
    expect(within(rounds[1]!).getByTestId('review-reverify-refused').dataset.code).toBe(
      'side_effects',
    );
    expect(screen.getByText(t('review.reverify.limits', { rounds: 2, cases: 5 }))).toBeTruthy();
  });

  it('reads the newest review of a run and focuses one case', async () => {
    const older = report({ id: 'rv-0', round: 1, verdict: 'accepted' });
    const newest = report({ id: 'rv-2', round: 2, status: 'running', verdict: null });
    server.serve({
      '/api/test-runs/run-1/reviews': () => json({ items: [newest, older] }),
      '/api/test-runs/run-1': () => json(detail()),
    });
    mountPanel(ReviewFindingsPanel, 'review_findings', { runId: 'run-1', caseId: 'case-2' });

    const panel = await screen.findByTestId('review-findings-panel');
    expect(panel.dataset.reviewId).toBe('rv-2');
    expect(screen.getByTestId('review-status').dataset.status).toBe('running');
    expect(within(screen.getByTestId('review-verdict')).getByText(t('review.verdict.none')));
    expect(screen.getByText(t('review.running'))).toBeTruthy();
    expect(screen.getAllByTestId('review-case').map((row) => row.dataset.case)).toEqual(['case-2']);
    expect(screen.getAllByTestId('review-finding').map((row) => row.dataset.finding)).toEqual([
      'F1',
    ]);
    expect(screen.getByTestId('review-case-focus')).toBeTruthy();
  });

  it('names the tests of a finding and of a criterion by their titles, not their ids (I-UX #435)', async () => {
    server.serve({
      '/api/reviews/rv-1': () => json(report()),
      '/api/test-runs/run-1': () => json(detail()),
    });
    mountPanel(ReviewFindingsPanel, 'review_findings', { reviewId: 'rv-1' });
    const f1 = await screen.findByText('Bulgu F1');
    const card = f1.closest<HTMLElement>('[data-testid="review-finding"]')!;
    await waitFor(() => expect(card.textContent).toContain('Favoriden çıkarma'));
    expect(card.textContent).not.toContain('case-2');
    const r1 = screen
      .getByTestId('review-criteria')
      .querySelector<HTMLElement>('[data-requirement="R1"]')!;
    expect(r1.textContent).toContain('Favoriye ekleme');
    expect(r1.textContent).not.toContain('case-1');
  });

  it('says so when a run has no review, a review is missing, or nothing is named', async () => {
    server.serve({ '/api/test-runs/run-1/reviews': () => json({ items: [] }) });
    const first = mountPanel(ReviewFindingsPanel, 'review_findings', { runId: 'run-1' });
    expect(await screen.findByText(t('review.none'))).toBeTruthy();
    first.unmount();

    server.serve({ '/api/reviews/rv-x': () => apiError(404, 'not_found') });
    const second = mountPanel(ReviewFindingsPanel, 'review_findings', { reviewId: 'rv-x' });
    expect(await screen.findByText(t('review.notFound'))).toBeTruthy();
    second.unmount();

    mountPanel(ReviewFindingsPanel, 'review_findings', {});
    expect(screen.getByText(t('review.noTarget'))).toBeTruthy();
  });

  it('follows the newest run of the conversation when only the conversation is named', async () => {
    server.serve({
      '/api/test-runs': () => json({ items: [{ ...detail().run, id: 'run-1' }] }),
      '/api/test-runs/run-1/reviews': () => json({ items: [report()] }),
    });
    mountPanel(ReviewFindingsPanel, 'review_findings', { conversationId: 'c1' });
    expect((await screen.findByTestId('review-findings-panel')).dataset.reviewId).toBe('rv-1');
    expect(server.requests()).toContain('/api/test-runs?conversationId=c1&limit=1');
  });

  it('is refreshed by review.updated (the run reviews and the review itself)', () => {
    const keys = staleRunKeysForEvent(
      runEvent({
        type: 'review.updated',
        payload: {
          reviewId: 'rv-1',
          testRunId: 'run-1',
          conversationId: 'c1',
          graphId: null,
          status: 'submitted',
          verdict: 'accepted',
          round: 1,
          counts: { findings: 0, confirmed: 1, disputed: 0, inconclusive: 0, reverifyRequested: 0 },
        },
      }),
    );
    expect(keys).toEqual([runKeys.reviews('run-1'), runKeys.review('rv-1')]);
  });
});

describe('İncelemeyi başlat (paket F; unit only until the server is in main)', () => {
  const refused = (status: number, code: string, details?: { path: string; message: string }[]) =>
    new ApiClientError('api', `${code} metni`, {
      status,
      code: code as never,
      ...(details ? { details } : {}),
    });

  it('offers the start on a run without a review and sends one request key', async () => {
    server.serve({ '/api/test-runs/run-1/reviews': () => json({ items: [] }) });
    mountPanel(ReviewFindingsPanel, 'review_findings', { runId: 'run-1' });
    expect(await screen.findByTestId('review-start')).toBeTruthy();

    const started = report({ id: 'rv-new', status: 'running', verdict: null });
    const start = vi.fn().mockResolvedValue(started);
    render(<StartReview runId="run-1" api={{ start }} />);
    const user = userEvent.setup();
    await user.click(screen.getAllByTestId('review-start').at(-1)!);
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    const [runId, body] = start.mock.calls[0]!;
    expect(runId).toBe('run-1');
    expect((body as { clientRequestId: string }).clientRequestId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    await waitFor(() =>
      expect(queryClient.getQueryData(runKeys.review('rv-new'))).toEqual(started),
    );
  });

  it('says why the server refused: round limit, not a reviewer, run not ended', async () => {
    const start = vi
      .fn()
      .mockRejectedValueOnce(
        refused(409, 'conflict', [{ path: 'kind', message: 'review_round_limit' }]),
      )
      .mockRejectedValueOnce(refused(400, 'bad_request'))
      .mockRejectedValueOnce(refused(409, 'conflict'));
    render(<StartReview runId="run-1" again api={{ start }} />);
    const user = userEvent.setup();
    const button = screen.getByTestId('review-start');
    expect(button.textContent).toBe(t('review.start.again'));

    await user.click(button);
    expect((await screen.findByTestId('review-start-error')).textContent).toContain(
      t('review.start.roundLimit', { max: 2 }),
    );
    await user.click(button);
    await waitFor(() =>
      expect(screen.getByTestId('review-start-error').textContent).toContain(
        t('review.start.notReviewer'),
      ),
    );
    expect(screen.getByTestId('review-start-error').textContent).toContain('bad_request metni');
    await user.click(button);
    await waitFor(() =>
      expect(screen.getByTestId('review-start-error').textContent).toContain(
        t('review.start.conflict'),
      ),
    );
    // Each refusal was final: every click was a request of its own.
    const keys = start.mock.calls.map(
      (call) => (call[1] as { clientRequestId: string }).clientRequestId,
    );
    expect(new Set(keys).size).toBe(3);
  });

  it('keeps the request key for a retry after the server could not be reached', async () => {
    const start = vi
      .fn()
      .mockRejectedValueOnce(new ApiClientError('network', 'Server unreachable'))
      .mockResolvedValueOnce(report({ id: 'rv-3', status: 'running', verdict: null }));
    render(<StartReview runId="run-1" api={{ start }} />);
    const user = userEvent.setup();
    await user.click(screen.getByTestId('review-start'));
    await screen.findByTestId('review-start-error');
    await user.click(screen.getByTestId('review-start'));
    await waitFor(() => expect(start).toHaveBeenCalledTimes(2));
    expect(start.mock.calls[0]![1]).toEqual(start.mock.calls[1]![1]);
  });

  it('offers no new round while a review runs or when the rounds are used up', async () => {
    server.serve({
      '/api/test-runs/run-1/reviews': () =>
        json({ items: [report({ round: 2, status: 'submitted' })] }),
    });
    mountPanel(ReviewFindingsPanel, 'review_findings', { runId: 'run-1' });
    await screen.findByTestId('review-findings-panel');
    expect(screen.queryByTestId('review-start')).toBeNull();
  });
});
