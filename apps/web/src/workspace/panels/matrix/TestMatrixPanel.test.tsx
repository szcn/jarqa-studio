import type { Assertion, Evidence, TestCase } from '@studio/contracts';
import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { t } from '../../../i18n';
import { apiError, json } from '../../../test/fetch';
import {
  aiJudgement,
  assertion,
  defectReport,
  evidence,
  failureVerification,
  finishedCase,
  finishedRun,
  testCase,
  testRunDetail,
} from '../../../test/runs';
import { mountPanel, installFakeServer } from '../evidence/testing';
import TestMatrixPanel, { verificationInfo } from './TestMatrixPanel';

const server = installFakeServer();

function serveRun(cases: TestCase[], assertions: Assertion[], evidenceItems: Evidence[] = []) {
  server.serve({
    '/api/test-runs/run-1': () => json(testRunDetail({ run: finishedRun(), cases })),
    '/api/test-runs/run-1/assertions': (url) => {
      const caseId = url.searchParams.get('caseId');
      const status = url.searchParams.get('status');
      return json({
        items: assertions.filter(
          (item) =>
            (caseId === null || item.caseId === caseId) &&
            (status === null || item.status === status),
        ),
        hasMore: false,
      });
    },
    '/api/test-runs/run-1/evidence': () => json({ items: evidenceItems }),
  });
}

const mount = (target = { runId: 'run-1' } as { runId?: string; caseId?: string }) =>
  mountPanel(TestMatrixPanel, 'test_matrix', target);

const failedAssertion = (over: Partial<Assertion> = {}) =>
  assertion('as-fail', {
    caseId: 'case-2',
    stepId: 'step-9',
    type: 'api.status',
    description: 'Sağlık ucu 404 döner',
    expected: 404,
    actual: 200,
    status: 'failed',
    failureReason: 'Durum kodu 200; 404 bekleniyordu',
    evidenceIds: ['ev-http'],
    ...over,
  });

describe('test matrix panel', () => {
  it('says so when it is not bound to a run, and reads nothing', () => {
    mount({});
    expect(screen.getByText(t('matrix.noRun'))).toBeTruthy();
    expect(server.requests()).toEqual([]);
  });

  it('lists the tests with lifecycle and result in separate columns', async () => {
    serveRun(
      [
        finishedCase('case-1', 'passed'),
        testCase('case-2', { index: 1, title: 'Hatalı parola', state: 'running' }),
      ],
      [assertion()],
    );
    mount();

    const table = await screen.findByRole('table', { name: t('matrix.label') });
    const [, first, second] = within(table).getAllByRole('row');
    expect(within(first!).getAllByText(t('run.caseState.finished')).length).toBe(2);
    expect(within(first!).getByText(t('run.result.passed'))).toBeTruthy();
    // A running test has a lifecycle and no result: never "passed" by default.
    expect(within(second!).getAllByText(t('run.caseState.running')).length).toBe(2);
    expect(within(second!).getByText(t('run.result.none'))).toBeTruthy();
    expect(within(second!).queryByText(t('run.result.passed'))).toBeNull();
  });

  it('shows expected, actual, status and the reason of a failed assertion', async () => {
    serveRun([finishedCase('case-2', 'failed', { index: 1 })], [failedAssertion()]);
    mount();

    const item = (await screen.findByText('Sağlık ucu 404 döner')).closest('li')!;
    expect(item.getAttribute('data-status')).toBe('failed');
    expect(within(item).getByTestId('assertion-expected').textContent).toContain('404');
    expect(within(item).getByTestId('assertion-actual').textContent).toContain('200');
    expect(within(item).getByTestId('assertion-status').textContent).toBe(
      t('matrix.status.failed'),
    );
    expect(within(item).getByTestId('assertion-reason').textContent).toContain(
      'Durum kodu 200; 404 bekleniyordu',
    );
    expect(within(item).getByText(t('matrix.source.deterministic'))).toBeTruthy();
  });

  it('marks an AI judgement apart from a measured assertion, whatever its status', async () => {
    serveRun([finishedCase('case-1', 'inconclusive')], [assertion(), aiJudgement()]);
    mount();

    const judged = (await screen.findByText('Hata iletisi anlaşılır')).closest('li')!;
    expect(judged.getAttribute('data-source')).toBe('ai_judgement');
    expect(judged.className).toContain('border-ai-line');
    expect(within(judged).getByText(t('matrix.source.ai_judgement')).className).toContain(
      'text-ai',
    );
    expect(within(judged).getByTestId('assertion-ai-hint').textContent).toBe(
      t('matrix.sourceHint.ai_judgement'),
    );
    // Its "passed" is not drawn as a measured pass.
    const dot = within(judged).getByTestId('assertion-status').querySelector('span')!;
    expect(dot.className).toContain('bg-ai');
    expect(dot.className).not.toContain('bg-success');

    const measured = screen.getByText('Karşılama başlığı görünür').closest('li')!;
    expect(within(measured).queryByTestId('assertion-ai-hint')).toBeNull();
    expect(
      within(measured).getByTestId('assertion-status').querySelector('span')!.className,
    ).toContain('bg-success');
  });

  it('explains an assertion that checked nothing: error, not passed, not a defect', async () => {
    serveRun(
      [finishedCase('case-1', 'error')],
      [
        assertion('as-err', {
          status: 'error',
          actual: null,
          failureReason: 'Doğrulama hiçbir şeyi sınamadı',
        }),
      ],
    );
    mount();

    const item = (await screen.findByText('Karşılama başlığı görünür')).closest('li')!;
    expect(within(item).getByTestId('assertion-status').textContent).toBe(t('matrix.status.error'));
    expect(within(item).getByTestId('assertion-error-hint').textContent).toBe(
      t('matrix.statusHint.error'),
    );
    expect(within(item).getByTestId('assertion-reason').textContent).toContain(
      'hiçbir şeyi sınamadı',
    );
    expect(
      within(item).getByTestId('assertion-status').querySelector('span')!.className,
    ).not.toContain('bg-success');
  });

  it('filters by status and by test on the server', async () => {
    serveRun(
      [finishedCase('case-1', 'passed'), finishedCase('case-2', 'failed', { index: 1 })],
      [assertion(), failedAssertion()],
    );
    const { user } = mount();
    await screen.findByText('Karşılama başlığı görünür');

    await user.click(screen.getByTestId('matrix-status-filter'));
    await user.click(await screen.findByRole('option', { name: t('matrix.status.failed') }));
    await screen.findByText('Sağlık ucu 404 döner');
    expect(screen.queryByText('Karşılama başlığı görünür')).toBeNull();
    expect(server.requested('/api/test-runs/run-1/assertions').at(-1)).toContain('status=failed');
    // Only the test that has a matching assertion keeps its section.
    expect(document.querySelectorAll('[data-case]').length).toBe(1);

    await user.click(within(screen.getByRole('table')).getByRole('button', { name: /1\./ }));
    expect(await screen.findByText(t('matrix.noMatch'))).toBeTruthy();
    const last = server.requested('/api/test-runs/run-1/assertions').at(-1)!;
    expect(last).toContain('caseId=case-1');
    expect(last).toContain('status=failed');
  });

  it("K-364: shows a test's tags and narrows the tests to a tag", async () => {
    serveRun(
      [
        finishedCase('case-1', 'passed'),
        finishedCase('case-2', 'failed', { index: 1, tags: ['security', 'owasp_a01'] }),
      ],
      [assertion(), failedAssertion()],
    );
    const { user } = mount();
    await screen.findByText('Sağlık ucu 404 döner');
    // The known tag by its name, any other as written; only on the test that carries them.
    const section = document.querySelector('[data-case="case-2"]') as HTMLElement;
    expect(
      within(section)
        .getAllByTestId('case-tag')
        .map((node) => node.textContent),
    ).toEqual([t('run.cases.tag.security'), 'owasp_a01']);
    expect(
      within(document.querySelector('[data-case="case-1"]') as HTMLElement).queryByTestId(
        'case-tag',
      ),
    ).toBeNull();

    await user.click(screen.getByTestId('matrix-tag-filter'));
    await user.click(await screen.findByRole('option', { name: t('run.cases.tag.security') }));
    expect(document.querySelectorAll('[data-case-row]').length).toBe(1);
    expect(document.querySelector('[data-case-row]')!.getAttribute('data-case-row')).toBe('case-2');
    expect(document.querySelectorAll('[data-case]').length).toBe(1);
  });

  it('K-364: without a tagged test there is no tag filter', async () => {
    serveRun([finishedCase('case-1', 'passed')], [assertion()]);
    mount();
    await screen.findByText('Karşılama başlığı görünür');
    expect(screen.queryByTestId('matrix-tag-filter')).toBeNull();
    expect(screen.queryByTestId('case-tag')).toBeNull();
  });

  it('opens on the test the panel points at and follows a new target', async () => {
    serveRun(
      [finishedCase('case-1', 'passed'), finishedCase('case-2', 'failed', { index: 1 })],
      [assertion(), failedAssertion()],
    );
    const { retarget } = mount({ runId: 'run-1', caseId: 'case-2' });

    await screen.findByText('Sağlık ucu 404 döner');
    expect(screen.queryByText('Karşılama başlığı görünür')).toBeNull();
    retarget({ runId: 'run-1', caseId: 'case-1' });
    await screen.findByText('Karşılama başlığı görünür');
    expect(screen.queryByText('Sağlık ucu 404 döner')).toBeNull();
  });

  it('names a partly reproduced failure "Kısmen doğrulandı" and keeps it unconfirmed', async () => {
    serveRun(
      [
        finishedCase('case-2', 'failed', {
          verification: failureVerification({
            attempts: 3,
            failures: 1,
            reproducibility: 'intermittent',
            classification: 'flaky',
            note: 'Bir yineleme teknik nedenle kesildi.',
          }),
        }),
      ],
      [failedAssertion()],
    );
    mount();

    const block = await screen.findByTestId('verification');
    expect(within(block).getByText('Kısmen doğrulandı')).toBeTruthy();
    expect(within(block).getByText(t('matrix.reproducibility.intermittent'))).toBeTruthy();
    expect(within(block).getByText('Bir yineleme teknik nedenle kesildi.')).toBeTruthy();
    expect(
      within(block).getByText(t('matrix.verification.attempts', { failures: 1, attempts: 3 })),
    ).toBeTruthy();
    expect(within(block).getByTestId('verification-unconfirmed')).toBeTruthy();
    expect(screen.getByTestId('case-result').textContent).toBe(t('run.result.failed'));
  });

  it('names a technical verification "Doğrulanmadı (teknik)" and a real defect with its record', async () => {
    serveRun(
      [
        finishedCase('case-1', 'failed', {
          verification: failureVerification({
            failures: 0,
            reproducibility: 'not_verified',
            classification: 'technical',
          }),
        }),
        finishedCase('case-2', 'failed', {
          index: 1,
          verification: failureVerification(),
          defect: defectReport(),
        }),
      ],
      [],
    );
    const { user, panels } = mount();

    const [technical, defect] = await screen.findAllByTestId('verification');
    expect(within(technical!).getByText('Doğrulanmadı (teknik)')).toBeTruthy();
    expect(within(technical!).getByTestId('verification-unconfirmed')).toBeTruthy();
    expect(within(defect!).getByText(t('matrix.verification.product_defect'))).toBeTruthy();
    expect(within(defect!).queryByTestId('verification-unconfirmed')).toBeNull();

    const record = screen.getByTestId('defect');
    expect(within(record).getByText('Yanlış parolada hata iletisi görünmüyor')).toBeTruthy();
    expect(within(record).getByText('Hiçbir ileti görünmedi')).toBeTruthy();
    await user.click(within(record).getByRole('button', { name: t('matrix.openEvidence') }));
    expect(panels()).toEqual([
      { kind: 'evidence_viewer', target: { runId: 'run-1', evidenceId: 'ev-1' } },
    ]);
  });

  it('says a failure was not re-verified, and that a test without assertions cannot pass', async () => {
    serveRun(
      [
        finishedCase('case-1', 'failed'),
        finishedCase('case-2', 'inconclusive', {
          index: 1,
          counts: { steps: 1, assertions: 0, passed: 0, failed: 0 },
          resultReason: 'Hiç deterministik doğrulama yok',
        }),
      ],
      [failedAssertion({ caseId: 'case-1' })],
    );
    mount();

    expect((await screen.findByTestId('verification-none')).textContent).toBe(
      t('matrix.verification.none'),
    );
    expect(screen.getByTestId('case-no-assertions').textContent).toBe(t('matrix.emptyCase'));
    expect(screen.getByTestId('case-reason').textContent).toContain(
      'Hiç deterministik doğrulama yok',
    );
  });

  it('goes from a failed assertion to its evidence and to its step', async () => {
    serveRun(
      [finishedCase('case-2', 'failed', { index: 1 })],
      [failedAssertion({ evidenceIds: ['ev-http', 'ev-shot'] })],
      [evidence('ev-http', 'http_exchange'), evidence('ev-shot', 'screenshot')],
    );
    const { user, panels } = mount();
    const item = (await screen.findByText('Sağlık ucu 404 döner')).closest('li')!;

    // The link is named by the evidence type; an HTTP exchange opens in the API inspector.
    await user.click(
      await within(item).findByRole('button', {
        name: t('matrix.openEvidenceTyped', { type: t('evidence.type.http_exchange') }),
      }),
    );
    await user.click(
      within(item).getByRole('button', {
        name: t('matrix.openEvidenceTyped', { type: t('evidence.type.screenshot') }),
      }),
    );
    await user.click(within(item).getByRole('button', { name: t('matrix.openStep') }));
    expect(panels()).toEqual([
      { kind: 'api_inspector', target: { runId: 'run-1', evidenceId: 'ev-http' } },
      { kind: 'evidence_viewer', target: { runId: 'run-1', evidenceId: 'ev-shot' } },
      { kind: 'execution_timeline', target: { runId: 'run-1', stepId: 'step-9' } },
    ]);
  });

  it('shows the error with a retry when the run cannot be read', async () => {
    server.serve({ '/api/test-runs/run-1': () => apiError(500, 'internal_error') });
    mount();
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByTestId('test-matrix')).toBeNull();
  });
});

describe('verificationInfo', () => {
  const info = (
    result: TestCase['result'],
    classification: 'product_defect' | 'flaky' | 'technical' | 'inconclusive' | null,
  ) =>
    verificationInfo({
      result,
      verification: classification === null ? null : failureVerification({ classification }),
    }).labelKey;

  it('follows the result table of the execution rules', () => {
    expect(info('failed', 'product_defect')).toBe('matrix.verification.product_defect');
    expect(info('failed', 'flaky')).toBe('matrix.verification.partial');
    // Flaky replays whose rest passed make the test inconclusive: plainly "intermittent".
    expect(info('inconclusive', 'flaky')).toBe('matrix.verification.flaky');
    expect(info('failed', 'technical')).toBe('matrix.verification.technical');
    expect(info('failed', 'inconclusive')).toBe('matrix.verification.inconclusive');
    expect(info('failed', null)).toBe('matrix.verification.none');
  });
});
