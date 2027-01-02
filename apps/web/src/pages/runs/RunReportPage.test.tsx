import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { appBuildWarningText, SNAPSHOT_CAPTURE_FAILED_NOTE } from '@studio/contracts';
import type { BrandOrganisation, ReportCase, RunNarrative, RunReport } from '@studio/contracts';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { brandApi } from '../../api/brand';
import { evidenceApi } from '../../api/evidence';
import { fixApi } from '../../api/fixes';
import { reportExportApi } from '../../api/reportExport';
import { rerunApi } from '../../api/rerun';
import { runReportApi } from '../../api/runReport';
import { testRunsApi } from '../../api/testRuns';
import { initialConnectionState } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { ToastProvider, TooltipProvider } from '../../ds';
import { t } from '../../i18n';
import { notFound, online, READ_FAILURES, refusal, resetRunTests } from '../../runs/testing';
import { appBuildInfo, runAppBuild } from '../../test/appBuilds';
import {
  defectCase,
  defectReportExample,
  narrativeStatement,
  reportAssertion,
  reportCase,
  reportEvidence,
  reportExchange,
  reportFailure,
  reportWarning,
  runNarrative,
  runReport,
  runSnapshot,
  snapshotDefinition,
} from '../../test/reports';
import { rerunPlan } from '../../test/rerun';
import { evidence, runAt, testRun, testRunDetail } from '../../test/runs';
import RunReportPage from './RunReportPage';

beforeEach(online);
afterEach(resetRunTests);

function serve(
  report: RunReport | null,
  narrative: RunNarrative = runNarrative(),
  organisation: BrandOrganisation | null = null,
) {
  return {
    brand: vi.spyOn(brandApi, 'brand').mockResolvedValue({ organisation }),
    report: vi.spyOn(runReportApi, 'report').mockImplementation(async () => {
      if (report === null) throw notFound();
      return report;
    }),
    // K-462: only what the whole request came to is taken from it.
    detail: vi.spyOn(testRunsApi, 'get').mockResolvedValue(testRunDetail()),
    narrative: vi.spyOn(runReportApi, 'narrative').mockResolvedValue(narrative),
    generate: vi.spyOn(runReportApi, 'generateNarrative'),
    // K-446: no development agent here (`reports/fix/ReportFix.test.tsx`).
    fix: vi.spyOn(fixApi, 'status').mockResolvedValue({
      agent: { state: 'absent', seenAt: null },
      blocker: 'no_agent',
      failed: [],
      runIds: [],
      fix: null,
      retestOf: null,
    }),
    // The export bar measures both files; no test here depends on the sizes.
    exportInfo: vi.spyOn(reportExportApi, 'info').mockImplementation(async (_runId, format) => ({
      format,
      sizeBytes: 1024,
      mediaType: format === 'json' ? 'application/json' : 'text/html',
      scriptless: false,
    })),
  };
}

/** `record`: also open the complete record (K-386), which starts closed. */
async function mount(
  id = 'run-1',
  { record = true, search = '' }: { record?: boolean; search?: string } = {},
) {
  const root = createRootRoute({
    component: () => (
      <TooltipProvider>
        <ToastProvider closeLabel={t('common.close')}>
          <div className="@container">
            <Outlet />
          </div>
        </ToastProvider>
      </TooltipProvider>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/runs' }),
      createRoute({ getParentRoute: () => root, path: '/runs/$runId' }),
      createRoute({ getParentRoute: () => root, path: '/runs/$runId/compare/$otherId' }),
      createRoute({
        getParentRoute: () => root,
        path: '/runs/$runId/report',
        component: RunReportPage,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: [`/runs/${id}/report${search}`] }),
  });
  await act(async () => {
    render(<RouterProvider router={router} />);
    await router.load();
  });
  const user = userEvent.setup();
  if (record) await user.click(await screen.findByTestId('report-record-toggle'));
  return { router, user };
}

const count = (result: string) => {
  const item = screen.getByTestId(`report-count-${result}`);
  return `${item.getAttribute('data-count')}/${item.getAttribute('data-total')}`;
};
const metric = (id: string) => screen.getByTestId(`report-metric-${id}`);

describe('K-462: what the whole request came to', () => {
  const request = {
    verdict: 'inconclusive' as const,
    verdictLabel: 'Belirsiz',
    verdictReason:
      '"Arayüz" koşusu yarım kalan önceki istekte başarısızdı, aynı adla bir daha koşulmadı.',
    run: null,
  };

  it('stands under the run’s own result at the head of the report', async () => {
    const reads = serve(runReport('run-1'));
    reads.detail.mockResolvedValue(testRunDetail({ request }));
    await mount('run-1', { record: false });
    const line = await screen.findByTestId('request-result');
    expect(line.textContent).toBe(`İsteğin bütünü: Belirsiz ${request.verdictReason}`);
    expect(
      screen.getByTestId('report-outcome').compareDocumentPosition(line) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(reads.detail).toHaveBeenCalledTimes(1);
  });

  it('is not there when it is the run’s own, and not read while the run goes on', async () => {
    const same = serve(runReport('run-1'));
    await mount('run-1', { record: false });
    expect(await screen.findByTestId('report-outcome')).toBeTruthy();
    await waitFor(() => expect(same.detail).toHaveBeenCalled());
    expect(screen.queryByTestId('request-result')).toBeNull();
    cleanup();
    same.detail.mockClear();
    const working = runReport('run-2', {
      technical: { state: 'running', final: false, endedNormally: false, label: 'Çalışıyor' },
    });
    same.report.mockResolvedValue(working);
    await mount('run-2', { record: false });
    expect(await screen.findByTestId('report-live')).toBeTruthy();
    expect(same.detail).not.toHaveBeenCalled();
  });
});

describe('/runs/$runId/report — one read, nothing derived', () => {
  it('reads the server’s report once and none of the run’s raw records', async () => {
    const reads = serve(defectReportExample());
    const raw = [
      vi.spyOn(testRunsApi, 'summary'),
      vi.spyOn(testRunsApi, 'steps'),
      vi.spyOn(testRunsApi, 'assertions'),
      vi.spyOn(testRunsApi, 'evidence'),
      vi.spyOn(testRunsApi, 'list'),
    ];
    await mount();
    expect(await screen.findByTestId('report-verdict')).toBeTruthy();
    expect(reads.report).toHaveBeenCalledTimes(1);
    expect(reads.report).toHaveBeenCalledWith('run-1', { signal: expect.any(AbortSignal) });
    for (const spy of raw) expect(spy).not.toHaveBeenCalled();
    expect(screen.getByTestId('report-page').getAttribute('data-verdict')).toBe('failed');
  });
});

describe('/runs/$runId/report — the header above everything', () => {
  it('shows JARQA and, on the right, the organisation logo the server sends', async () => {
    const logo = `data:image/svg+xml;base64,${btoa('<svg xmlns="http://www.w3.org/2000/svg"/>')}`;
    const reads = serve(defectReportExample(), runNarrative(), { name: 'Örnek A.Ş.', logo });
    await mount('run-1', { record: false });
    const header = await screen.findByTestId('report-brand');
    const page = screen.getByTestId('report-page');
    expect(page.firstElementChild).toBe(header);
    expect(within(header).getByTestId('report-brand-jarqa').textContent).toBe('JARQA Studio');
    const picture = await within(header).findByRole('img', { name: 'Örnek A.Ş.' });
    expect(picture.getAttribute('src')).toBe(logo);
    expect(reads.brand).toHaveBeenCalledTimes(1);
  });

  it('keeps the right side empty when the server has no organisation logo', async () => {
    const reads = serve(defectReportExample());
    await mount('run-1', { record: false });
    const header = await screen.findByTestId('report-brand');
    await waitFor(() => expect(reads.brand).toHaveBeenCalledTimes(1));
    expect(within(header).getByTestId('report-brand-jarqa')).toBeTruthy();
    expect(within(header).queryByRole('img')).toBeNull();
  });
});

describe('/runs/$runId/report — the record under the reader’s part (K-386)', () => {
  it('starts closed and reads nothing of its own until it is opened', async () => {
    const reads = serve(defectReportExample());
    const { user } = await mount('run-1', { record: false });
    const toggle = await screen.findByTestId('report-record-toggle');
    expect(screen.getByTestId('report-overview')).toBeTruthy();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('report-verdict')).toBeNull();
    expect(reads.narrative).not.toHaveBeenCalled();
    expect(reads.exportInfo).not.toHaveBeenCalled();
    await user.click(toggle);
    for (const part of ['report-header', 'report-verdict', 'report-trace', 'report-sections'])
      expect(await screen.findByTestId(part)).toBeTruthy();
    for (const part of ['report-failures', 'report-export', 'report-narrative'])
      expect(await screen.findByTestId(part)).toBeTruthy();
    expect(reads.narrative).toHaveBeenCalled();
    await user.click(toggle);
    expect(screen.queryByTestId('report-record')).toBeNull();
  });

  it('is left as it was found: its state is in the address, without a history step', async () => {
    serve(defectReportExample());
    const { router, user } = await mount('run-1', { record: false });
    const steps = router.history.length;
    const toggle = await screen.findByTestId('report-record-toggle');
    await user.click(toggle);
    expect(router.state.location.href).toBe('/runs/run-1/report?record=open');
    await user.click(toggle);
    expect(router.state.location.href).toBe('/runs/run-1/report');
    expect(router.history.length).toBe(steps);
    cleanup();
    await mount('run-1', { record: false, search: '?record=open' });
    expect(await screen.findByTestId('report-record')).toBeTruthy();
  });

  it('opens at the entry of the test somebody asked about', async () => {
    serve(defectReportExample());
    const seen: string[] = [];
    // jsdom has no layout; only which element is asked for matters.
    Element.prototype.scrollIntoView = function (this: Element) {
      seen.push(this.getAttribute('data-testid') ?? '');
    };
    const { user } = await mount('run-1', { record: false });
    await screen.findByTestId('report-overview');
    // A failed test has its own entry among the failures, any other one in the list of tests.
    for (const [id, entry] of [
      ['case-2', 'report-failure-case-2'],
      ['case-1', 'report-case-case-1'],
    ] as const) {
      const row = screen.getByTestId(`report-row-${id}`);
      await user.click(within(row).getAllByRole('button')[0]!);
      await user.click(within(row).getByTestId('report-row-record'));
      expect(screen.getByTestId('report-record')).toBeTruthy();
      expect(seen.at(-1)).toBe(entry);
    }
  });
});

describe('/runs/$runId/report — verdict, counts, metrics, warnings', () => {
  it('shows technical ending and test verdict in two boxes, each from its own field', async () => {
    serve(defectReportExample());
    await mount();
    const technical = await screen.findByTestId('report-technical');
    // The run ended in order …
    expect(technical.getAttribute('data-state')).toBe('completed');
    expect(within(technical).getByTestId('report-technical-state').textContent).toBe(
      t('run.state.completed'),
    );
    // … and the verdict, apart from it, is "failed", with the server's reason.
    const decision = screen.getByTestId('report-decision');
    expect(decision.getAttribute('data-verdict')).toBe('failed');
    expect(within(decision).getByTestId('report-verdict-overall').textContent).toBe(
      t('report.verdict.overall.failed'),
    );
    const reason = within(decision).getByTestId('report-verdict-reasons').querySelector('li')!;
    expect(reason.getAttribute('data-code')).toBe('failed_tests');
    expect(reason.textContent).toContain(t('report.verdict.reasonCode.failed_tests'));
    expect(reason.textContent).toContain('2 testten 1 tanesi başarısız oldu.');
    expect(screen.getByText(t('report.verdict.apartNote'))).toBeTruthy();
  });

  it('shows every result count over the total, zero included', async () => {
    serve(defectReportExample());
    await mount();
    await screen.findByTestId('report-counts');
    expect(count('passed')).toBe('1/2');
    expect(count('failed')).toBe('1/2');
    for (const result of ['blocked', 'skipped', 'inconclusive', 'error', 'cancelled', 'open'])
      expect(count(result)).toBe('0/2');
  });

  it('shows each metric as the server sent it: numerator, denominator and explanation', async () => {
    serve(defectReportExample());
    await mount();
    const attempts = await waitFor(() => metric('verification_attempts'));
    expect(attempts.getAttribute('data-numerator')).toBe('2');
    expect(attempts.getAttribute('data-denominator')).toBe('2');
    expect(attempts.textContent).toContain('Yeniden doğrulama yinelemesi');
    expect(attempts.textContent).toContain('2 / 2');
    expect(attempts.textContent).toContain(t('report.metrics.unit.attempt'));
    expect(attempts.textContent).toContain('Test sayılarına dahil değildir.');
    // A metric without a denominator is a count: no "/ n", and no ratio is made up.
    const judgements = metric('ai_judgements');
    expect(judgements.getAttribute('data-denominator')).toBe('');
    expect(judgements.textContent).not.toContain('/');
    expect(document.body.textContent).not.toContain('%');
  });

  it('titles the server’s warnings by their code and shows the server’s message', async () => {
    serve(
      defectReportExample('run-1', {
        warnings: [
          reportWarning('missing_required_check', '"Geçerli giriş" testinde zorunlu kontrol yok.', {
            caseId: 'case-1',
          }),
          reportWarning('evidence_missing', '1 kanıtın dosyası artık yok.', {
            evidenceId: 'ev-title',
          }),
          reportWarning('plan_absent', 'Bu koşu için gönderilmiş test planı yok.'),
        ],
      }),
    );
    await mount();
    const check = await screen.findByTestId('report-warning-missing_required_check');
    expect(check.getAttribute('role')).toBe('alert');
    expect(check.textContent).toContain(t('report.warning.missing_required_check'));
    expect(check.textContent).toContain('"Geçerli giriş" testinde zorunlu kontrol yok.');
    expect(check.textContent).toContain('Geçerli giriş');
    const missing = screen.getByTestId('report-warning-evidence_missing');
    expect(within(missing).getByTestId('report-evidence').getAttribute('data-evidence')).toBe(
      'ev-title',
    );
    // What the record does not hold is a note, not an alarm.
    expect(screen.getByTestId('report-warning-plan_absent').getAttribute('role')).toBe('note');
  });

  it('never turns a run without tests into a pass', async () => {
    serve(
      runReport('run-1', {
        run: { kind: 'none' },
        cases: [],
        counts: { total: 0, passed: 0 },
        metrics: [],
        verdict: {
          overall: 'no_tests',
          label: 'Test yok',
          result: 'inconclusive',
          reasons: [{ code: 'no_tests', message: 'Koşuda hiç test yok.' }],
        },
        sections: { ui: null, api: null, mixed: null },
        warnings: [reportWarning('no_tests', 'Koşuda hiç test yok.')],
      }),
    );
    await mount();
    const decision = await screen.findByTestId('report-decision');
    expect(within(decision).getByTestId('report-verdict-overall').textContent).toBe(
      t('report.verdict.overall.no_tests'),
    );
    expect(screen.getByTestId('report-warning-no_tests').getAttribute('role')).toBe('alert');
    expect(count('passed')).toBe('0/0');
    expect(screen.getByTestId('report-metrics-empty')).toBeTruthy();
    expect(screen.getByTestId('report-sections-empty')).toBeTruthy();
    expect(decision.textContent).not.toContain(t('report.verdict.overall.passed'));
  });

  it('keeps a stopped run apart from a verdict about the product', async () => {
    serve(
      runReport('run-1', {
        technical: {
          state: 'cancelled',
          endedNormally: false,
          reason: 'Kullanıcı koşuyu durdurdu.',
          label: 'Durduruldu',
        },
        verdict: {
          overall: 'cancelled',
          label: 'İptal edildi',
          result: null,
          reasons: [{ code: 'run_cancelled', message: 'Koşu bitmeden durduruldu.' }],
        },
        cases: [reportCase('case-1', { result: 'cancelled', category: 'cancelled' })],
        counts: { total: 1, passed: 0, cancelled: 1 },
      }),
    );
    await mount();
    const technical = await screen.findByTestId('report-technical');
    expect(technical.getAttribute('data-state')).toBe('cancelled');
    expect(screen.getByTestId('report-state-reason').textContent).toContain(
      'Kullanıcı koşuyu durdurdu.',
    );
    expect(screen.getByTestId('report-decision').getAttribute('data-verdict')).toBe('cancelled');
    expect(count('cancelled')).toBe('1/1');
    expect(screen.getByTestId('report-failures-none')).toBeTruthy();
  });

  it('says which lists the server cut', async () => {
    serve(runReport('run-1', { truncated: { steps: true, assertions: false, evidence: true } }));
    await mount();
    expect((await screen.findByTestId('report-truncated')).textContent).toBe(
      t('report.verdict.truncated', {
        max: 5000,
        parts: `${t('report.verdict.truncatedPart.steps')}, ${t('report.verdict.truncatedPart.evidence')}`,
      }),
    );
  });
});

describe('/runs/$runId/report — the application that was tested', () => {
  it('names every build installed for the run, from the report itself', async () => {
    const warning = { code: 'yorumdakinden_yeni' as const, buildNumbers: [11409] };
    const { report } = serve(
      runReport('run-1', {
        run: {
          appBuilds: [
            runAppBuild({ warnings: [warning] }),
            runAppBuild({ appBuildId: 'app-build-2', build: appBuildInfo({ buildNumber: 11940 }) }),
          ],
        },
      }),
    );
    await mount();
    const row = await screen.findByTestId('report-app-builds');
    // One label, although the run's own page puts a heading over the same cards.
    expect(row.textContent!.split(t('appBuilds.run.title'))).toHaveLength(2);
    const [first, second] = within(row).getAllByTestId('run-app-build');
    for (const text of ['ornek-android #11937', '6.1.8 (579)', 'com.ornek.test', 'ORN-42'])
      expect(first!.textContent).toContain(text);
    expect(first!.textContent).toContain(appBuildWarningText(warning));
    expect(second!.textContent).toContain('ornek-android #11940');
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('has no such row for a run without a mobile build', async () => {
    for (const appBuilds of [undefined, []]) {
      serve(runReport('run-1', { run: { appBuilds } }));
      await mount();
      expect(await screen.findByTestId('report-environment')).toBeTruthy();
      expect(screen.queryByTestId('report-app-builds')).toBeNull();
      cleanup();
    }
  });
});

describe('/runs/$runId/report — failures', () => {
  it('calls a failure a product defect only when the server classified it so', async () => {
    serve(defectReportExample());
    await mount();
    const failure = await screen.findByTestId('report-failure-case-2');
    expect(failure.getAttribute('data-category')).toBe('product_defect');
    expect(within(failure).getByTestId('report-category').textContent).toBe(
      'Ürün hatası (tutarlı yinelendi)',
    );
    expect(within(failure).queryByTestId('report-failure-not-defect')).toBeNull();
    expect(within(failure).getByTestId('report-failure-expected').textContent).toContain(
      'Başlık "Vitrin"',
    );
    expect(within(failure).getByTestId('report-failure-actual').textContent).toContain(
      'Başlık "İlanlar"',
    );
    const repro = within(failure).getByTestId('report-failure-repro');
    expect(repro.textContent).toContain(t('report.failure.reproSource.defect_report'));
    expect(
      within(repro)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['/listings sayfasını aç', 'Sayfa başlığını oku']);
    // The failed assertion, with what it expected and what it read.
    const assertions = within(failure).getByTestId('report-failure-assertions');
    expect(assertions.textContent).toContain('Sayfa başlığı "Vitrin" olur');
    expect(assertions.textContent).toContain('İlanlar');
    expect(screen.getByTestId('report-failures').textContent).toContain(
      t('report.failure.count', { count: 1, total: 2 }),
    );
  });

  it('lists the first execution and each repeat as attempts of one test, the first failure kept', async () => {
    serve(defectReportExample());
    await mount();
    const failure = await screen.findByTestId('report-failure-case-2');
    const attempts = [
      ...within(failure).getByTestId('report-attempt-list').querySelectorAll(':scope > li'),
    ] as HTMLElement[];
    expect(
      attempts.map(
        (item) => `${item.getAttribute('data-attempt')}#${item.getAttribute('data-ordinal')}`,
      ),
    ).toEqual(['first#1', 'verification#1', 'verification#2']);
    expect(attempts[0]!.textContent).toContain(t('report.failure.attempt.first'));
    expect(attempts[0]!.textContent).toContain('Beklenen "Vitrin", sayfada okunan "İlanlar".');
    expect(attempts[1]!.textContent).toContain(t('report.failure.outcome.reproduced'));
    expect(within(attempts[1]!).getByTestId('report-evidence').getAttribute('data-evidence')).toBe(
      'ev-repeat',
    );
    expect(within(failure).getByTestId('report-first-failure').textContent).toContain(
      t('report.failure.firstFailure'),
    );
    // The server's own numbers of the repeats; the repeats are not tests.
    const repeats = within(failure).getByTestId('report-failure-repeats');
    expect(repeats.getAttribute('data-failures')).toBe('2');
    expect(repeats.getAttribute('data-count')).toBe('2');
    expect(repeats.textContent).toContain('yinelemenin hepsinde aynı doğrulamada');
    expect(within(failure).getByText(t('report.failure.attemptsNote'))).toBeTruthy();
    expect(count('failed')).toBe('1/2');
    expect(within(failure).getByTestId('report-failure-history').textContent).toContain(
      t('report.failure.cause.verified'),
    );
  });

  it('never labels a technical failure, an unverified failure or a withdrawn test as a product defect', async () => {
    const technical = reportCase('case-t', { index: 0, result: 'error', category: 'technical' });
    const unverified = defectCase('case-u', {
      index: 1,
      category: 'unverified_failure',
      verification: null,
      defect: null,
    });
    const withdrawn = defectCase('case-w', {
      index: 2,
      result: 'inconclusive',
      category: 'test_error',
      retracted: true,
    });
    serve(
      runReport('run-1', {
        cases: [technical, unverified, withdrawn],
        counts: { total: 3, passed: 0, failed: 1, error: 1, inconclusive: 1 },
        verdict: {
          overall: 'failed',
          label: 'Başarısız',
          result: 'failed',
          reasons: [{ code: 'failed_tests', message: '3 testten 1 tanesi başarısız.' }],
        },
        failures: [
          reportFailure('case-t', {
            index: 0,
            title: 'Geçerli giriş',
            category: 'technical',
            productDefect: false,
            label: 'Teknik arıza',
            actual: 'Tarayıcı çöktü.',
            reproductionSource: 'recorded_steps',
            failedAssertionIds: [],
            attempts: null,
            evidenceIds: [],
          }),
          reportFailure('case-u', {
            category: 'unverified_failure',
            productDefect: false,
            label: 'Doğrulanmamış başarısızlık',
            attempts: null,
          }),
          reportFailure('case-w', {
            index: 2,
            category: 'test_error',
            productDefect: false,
            label: 'Test hatası',
            retracted: true,
            reason: 'Geri çekildi: beklenen değer yanlış yazılmıştı.',
          }),
        ],
      }),
    );
    await mount();
    for (const [id, category] of [
      ['case-t', 'technical'],
      ['case-u', 'unverified_failure'],
      ['case-w', 'test_error'],
    ] as const) {
      const failure = await screen.findByTestId(`report-failure-${id}`);
      expect(failure.getAttribute('data-product-defect')).toBe('false');
      expect(within(failure).getByTestId('report-category').textContent).toBe(
        t(`report.category.${category}`),
      );
      expect(within(failure).getByTestId('report-failure-not-defect').textContent).toBe(
        t(`report.failure.note.${category}`),
      );
      expect(failure.textContent).not.toContain('Ürün hatası (tutarlı yinelendi)');
    }
    const unverifiedBox = screen.getByTestId('report-failure-case-u');
    expect(within(unverifiedBox).getByTestId('report-failure-repeats').textContent).toContain(
      t('report.failure.repeatNone'),
    );
    expect(screen.getByTestId('report-failure-case-w').textContent).toContain(
      'Geri çekildi: beklenen değer yanlış yazılmıştı.',
    );
    expect(
      within(screen.getByTestId('report-failure-case-t')).getByTestId('report-failure-repro')
        .textContent,
    ).toContain(t('report.failure.reproSource.recorded_steps'));
  });

  it('links an execution in a rerun to that run’s report', async () => {
    const withRerun = defectCase('case-2', {
      attempts: [
        ...defectCase().attempts,
        {
          kind: 'rerun',
          ordinal: 1,
          at: runAt(300),
          result: 'passed',
          outcome: null,
          actual: null,
          assertionIds: [],
          evidenceIds: [],
          runId: 'run-again',
          caseId: 'case-again',
        },
      ],
    });
    serve(defectReportExample('run-1', { cases: [reportCase(), withRerun] }));
    await mount();
    const link = await screen.findByTestId('report-attempt-run');
    expect(link.getAttribute('href')).toBe('/runs/run-again/report');
  });
});

describe('/runs/$runId/report — header from the start snapshot', () => {
  it('shows what ran as it was recorded when the run started', async () => {
    serve(
      defectReportExample('run-1', {
        run: {
          rerunOf: 'run-0',
          rerunOfTitle: 'İlk koşu',
          agentSummary: 'Betikli koşu tamamlandı.',
          reruns: [
            {
              id: 'run-2',
              title: 'Yeniden koşu',
              createdAt: runAt(500),
              state: 'completed',
              result: 'passed',
            },
            {
              id: 'run-3',
              title: 'Süren tekrar',
              createdAt: runAt(900),
              state: 'running',
              result: null,
            },
          ],
        },
        snapshot: runSnapshot('run-1', {
          scope: { inScope: ['Giriş', 'İlan listesi'], outOfScope: [] },
          skills: [
            snapshotDefinition('skill', 'form-validation', {
              version: '1.0.0',
              revision: 1,
              drift: 'changed',
              currentRevision: 3,
            }),
            snapshotDefinition('skill', 'eski-skill', {
              title: null,
              version: null,
              revision: null,
              source: 'unavailable',
              drift: 'deleted',
              note: 'anlık görüntü yok (FAZ 6 öncesi koşu)',
              sha256: null,
            }),
          ],
        }),
      }),
    );
    await mount();
    const header = await screen.findByTestId('report-header');
    expect(within(header).getByTestId('report-task').textContent).toContain(
      'Giriş sayfasını ve ilan başlığını test et.',
    );
    expect(within(header).getByTestId('report-scope').textContent).toContain(
      'Giriş · İlan listesi',
    );
    expect(within(header).getByTestId('report-environment').textContent).toContain(
      'http://127.0.0.1:8895',
    );
    expect(within(header).getByTestId('report-agents').textContent).toContain(
      'ui-test-expert@1.0.0',
    );
    expect(within(header).getByTestId('report-provider').textContent).toBe('claude-local · alpha');

    // The recorded version stays r1 although the definition is r3 today; that is said, not hidden.
    const skill = header.querySelector('[data-definition="form-validation"]')!;
    expect(skill.getAttribute('data-revision')).toBe('1');
    expect(skill.textContent).toContain('form-validation@1.0.0');
    expect(skill.textContent).toContain(t('report.header.source_.recorded'));
    expect(skill.textContent).toContain(t('report.header.drift.changedTo', { revision: 3 }));
    const gone = header.querySelector('[data-definition="eski-skill"]')!;
    expect(gone.textContent).toContain(t('report.header.source_.unavailable'));
    expect(gone.textContent).toContain(t('report.header.drift.deleted'));
    expect(gone.textContent).toContain('anlık görüntü yok (FAZ 6 öncesi koşu)');

    const source = within(header).getByTestId('report-source-link');
    expect(source.textContent).toBe('İlk koşu');
    expect(source.getAttribute('href')).toBe('/runs/run-0/report');
    const reruns = within(header).getAllByTestId('report-rerun');
    expect(reruns.map((item) => item.textContent)).toEqual(['Yeniden koşu', 'Süren tekrar']);
    // An ended rerun opens on its report, a live one on its run screen.
    expect(reruns.map((item) => item.getAttribute('href'))).toEqual([
      '/runs/run-2/report',
      '/runs/run-3',
    ]);
    expect(within(header).getByTestId('report-agent-summary').textContent).toContain(
      t('report.header.agentSummaryNote'),
    );
  });

  it.each([
    ['before_faz6', 'anlık görüntü yok (FAZ 6 öncesi koşu)'],
    ['capture_failed', SNAPSHOT_CAPTURE_FAILED_NOTE],
  ] as const)('says why there is no start snapshot: %s', async (absentReason, note) => {
    serve(
      runReport('run-1', {
        snapshot: runSnapshot('run-1', { status: 'absent', absentReason, note, capturedAt: null }),
      }),
    );
    await mount();
    const reason = await screen.findByTestId('report-snapshot-absent-reason');
    expect(reason.dataset.reason).toBe(absentReason);
    expect(reason.textContent).toBe(t(`report.header.snapshotAbsentReason.${absentReason}`));
    expect(screen.getByTestId('report-snapshot-absent').textContent).toContain(note);
  });

  it('says so when the run has no start snapshot, no scope and no reruns', async () => {
    serve(
      runReport('run-1', {
        snapshot: runSnapshot('run-1', {
          status: 'absent',
          note: 'anlık görüntü yok (FAZ 6 öncesi koşu)',
          capturedAt: null,
        }),
      }),
    );
    await mount();
    expect((await screen.findByTestId('report-snapshot-absent')).textContent).toContain(
      'anlık görüntü yok (FAZ 6 öncesi koşu)',
    );
    expect(screen.getByTestId('report-scope-none')).toBeTruthy();
    expect(screen.getByTestId('report-reruns-none')).toBeTruthy();
    expect(screen.getByTestId('report-source').textContent).toBe(
      `${t('report.header.source')}${t('report.header.sourceNone')}`,
    );
  });
});

describe('/runs/$runId/report — traceability', () => {
  it('shows no percentage when there are no acceptance criteria, and the server’s reason', async () => {
    serve(defectReportExample());
    await mount();
    const coverage = await screen.findByTestId('report-trace-coverage');
    expect(coverage.getAttribute('data-available')).toBe('false');
    expect(within(coverage).getByTestId('report-trace-no-percent').textContent).toBe(
      t('report.trace.noPercent'),
    );
    expect(coverage.textContent).toContain('kapsam yüzdesi hesaplanmadı');
    expect(screen.queryByTestId('report-trace-percent')).toBeNull();
    expect(screen.getByTestId('report-trace').textContent).not.toContain('%');

    // Requirement → test → assertion → evidence, under the status the server gave.
    const requirement = screen.getByTestId('report-trace-D1');
    expect(requirement.getAttribute('data-status')).toBe('failed');
    expect(requirement.textContent).toContain('Geçerli giriş');
    expect(requirement.textContent).toContain('Sayfa başlığı "Vitrin" olur');
    expect(
      within(requirement)
        .getAllByTestId('report-evidence')
        .map((item) => item.getAttribute('data-evidence')),
    ).toEqual(['ev-url', 'ev-title']);
  });

  it('groups the requirements by the five statuses and shows coverage only as the server sent it', async () => {
    const requirement = (
      id: string,
      status: RunReport['traceability']['requirements'][number]['status'],
    ) => ({
      id,
      text: `Gereksinim ${id}`,
      testable: true,
      status,
      scenarioIds: status === 'not_covered' ? [] : ['S1'],
      caseIds: [],
      assertionIds: [],
      evidenceIds: [],
    });
    serve(
      defectReportExample('run-1', {
        traceability: {
          source: 'plan',
          note: null,
          requirements: [
            requirement('R1', 'verified'),
            requirement('R2', 'failed'),
            requirement('R3', 'executed_unverified'),
            requirement('R4', 'planned_not_run'),
            requirement('R5', 'not_covered'),
          ],
          scenarios: [
            {
              id: 'S1',
              title: 'Giriş senaryosu',
              covers: ['R1', 'R2'],
              plannedState: 'planned',
              status: 'executed',
              caseIds: ['case-1'],
            },
            {
              id: 'S2',
              title: 'Çıkış senaryosu',
              covers: ['R4'],
              plannedState: 'planned',
              status: 'not_run',
              caseIds: [],
            },
          ],
          unlinkedCaseIds: ['case-2'],
          unknownReferences: [{ caseId: 'case-1', reference: 'R99' }],
          coverage: { numerator: 1, denominator: 4 },
          coverageReason: null,
        },
      }),
    );
    await mount();
    await screen.findByTestId('report-trace');
    for (const status of [
      'verified',
      'failed',
      'executed_unverified',
      'planned_not_run',
      'not_covered',
    ] as const) {
      const group = screen.getByTestId(`report-trace-group-${status}`);
      expect(group.getAttribute('data-count')).toBe('1');
      expect(group.textContent).toContain(t(`report.trace.status.${status}`));
    }
    const coverage = screen.getByTestId('report-trace-coverage');
    expect(coverage.getAttribute('data-available')).toBe('true');
    expect(coverage.textContent).toContain(
      t('report.trace.coverageOf', { numerator: 1, denominator: 4 }),
    );
    expect(screen.getByTestId('report-trace-percent').textContent).toContain('%25');
    expect(screen.getByTestId('report-trace-R5').textContent).toContain(
      t('report.trace.noScenario'),
    );
    expect(
      screen.getByTestId('report-trace-scenarios').querySelector('[data-scenario="S2"]')!
        .textContent,
    ).toContain(t('report.trace.scenarioStatus.not_run'));
    expect(screen.getByTestId('report-trace-unlinked').textContent).toContain(
      'İlan sayfası başlığı',
    );
    expect(screen.getByTestId('report-trace-unknown').textContent).toContain('R99');
  });
});

describe('/runs/$runId/report — sections by kind, evidence', () => {
  it('gives a UI run its steps and screenshots and says the other kinds are not in this run', async () => {
    serve(defectReportExample());
    const { user } = await mount();
    const ui = await screen.findByTestId('report-section-ui');
    expect(ui.getAttribute('data-present')).toBe('true');
    await user.click(
      within(screen.getByTestId('report-ui-case-case-2')).getByText('İlan sayfası başlığı'),
    );
    expect(screen.getByTestId('report-step-step-2').textContent).toContain(
      '/listings sayfasını aç',
    );
    expect(
      within(screen.getByTestId('report-screenshots'))
        .getAllByTestId('report-evidence')
        .map((item) => item.getAttribute('data-evidence')),
    ).toEqual(['ev-url', 'ev-title']);
    for (const absent of ['report-section-api', 'report-consistency']) {
      expect(screen.getByTestId(absent).getAttribute('data-present')).toBe('false');
      expect(screen.getByTestId(absent).textContent).toContain(t('report.sections.absent'));
    }
    // Every test, with the class the server gave it.
    expect(screen.getByTestId('report-case-case-2').getAttribute('data-category')).toBe(
      'product_defect',
    );
    expect(screen.getByTestId('report-case-case-1').getAttribute('data-category')).toBe('passed');
  });

  it('gives an API run its masked exchanges and the contract difference', async () => {
    const apiCase = reportCase('case-1', { kind: 'api', title: 'İlan listesi' });
    serve(
      runReport('run-1', {
        run: { kind: 'api' },
        cases: [apiCase],
        evidence: [
          reportEvidence('ev-http', { type: 'http_exchange', title: 'GET /api/listings' }),
        ],
        assertions: [reportAssertion('as-openapi', { type: 'api.openapi', status: 'failed' })],
        sections: {
          ui: null,
          api: {
            caseIds: ['case-1'],
            exchanges: [
              reportExchange('ev-http'),
              reportExchange('ev-gone', {
                title: 'Silinmiş kayıt',
                unavailable: 'missing',
                method: null,
                url: null,
                status: null,
                durationMs: null,
                requestHeaders: null,
                responseHeaders: null,
                responseBody: null,
              }),
            ],
            contractDifferences: [
              {
                assertionId: 'as-openapi',
                caseId: 'case-1',
                type: 'api.openapi',
                description: 'Yanıt OpenAPI şemasına uyar',
                status: 'failed',
                difference: 'items[0].price: sayı bekleniyordu, metin geldi',
                evidenceIds: ['ev-http'],
                stepId: 'step-1',
                method: 'GET',
                url: 'http://127.0.0.1:8899/api/listings',
                path: '/api/listings',
                responseStatus: 200,
                operation: 'GET /api/listings',
                errors: [{ location: '/items/0/price', message: 'must be number' }],
                expected: { type: 'number' },
                actual: '12,50',
              },
            ],
            contractChecked: true,
          },
          mixed: null,
        },
      }),
    );
    const { user } = await mount();
    const api = await screen.findByTestId('report-section-api');
    expect(api.getAttribute('data-present')).toBe('true');
    const [exchange, gone] = within(api).getAllByTestId('report-exchange');
    expect(exchange!.textContent).toContain('GET');
    expect(within(exchange!).getByTestId('report-exchange-status').textContent).toBe('HTTP 200');
    // The body is the report's own (already masked); nothing is read from the evidence file.
    expect(within(exchange!).queryByTestId('report-exchange-body')).toBeNull();
    await user.click(within(exchange!).getByTestId('report-exchange-toggle'));
    expect(within(exchange!).getByTestId('report-exchange-body').textContent).toContain('"***"');
    expect(within(exchange!).getByText(t('report.api.maskedNote'))).toBeTruthy();
    expect(within(gone!).getByTestId('report-exchange-unavailable').textContent).toBe(
      t('report.api.unavailable.missing'),
    );
    // An evidence id the report has no record of is named, not linked.
    expect(within(gone!).getByTestId('report-evidence').getAttribute('data-known')).toBe('false');

    const diff = screen.getByTestId('report-contract-diff');
    expect(diff.getAttribute('data-checked')).toBe('true');
    expect(diff.textContent).toContain('items[0].price: sayı bekleniyordu, metin geldi');
    // Where the difference is: the operation, the status, and each schema error in a table.
    expect(within(diff).getByTestId('report-contract-where').textContent).toContain(
      'GET /api/listings',
    );
    expect(within(diff).getByTestId('report-contract-where').textContent).toContain('HTTP 200');
    const cells = within(within(diff).getByTestId('report-contract-errors'))
      .getAllByRole('cell')
      .map((cell) => cell.textContent);
    expect(cells).toEqual(['/items/0/price', 'must be number']);
    expect(within(diff).getByTestId('report-contract-expected').textContent).toContain('number');
    expect(within(diff).getByTestId('report-contract-actual').textContent).toBe('12,50');
    expect(screen.getByTestId('report-section-ui').getAttribute('data-present')).toBe('false');
  });

  it('says the contract was not compared instead of showing "no difference"', async () => {
    serve(
      runReport('run-1', {
        run: { kind: 'api' },
        sections: {
          ui: null,
          api: {
            caseIds: ['case-1'],
            exchanges: [],
            contractDifferences: [],
            contractChecked: false,
          },
          mixed: null,
        },
      }),
    );
    await mount();
    const diff = await screen.findByTestId('report-contract-diff');
    expect(diff.textContent).toContain(t('report.sections.contractNotChecked'));
    expect(diff.textContent).not.toContain(t('report.sections.contractNoDifference'));
  });

  it('gives a mixed run its UI/API consistency comparisons', async () => {
    serve(
      runReport('run-1', {
        run: { kind: 'mixed' },
        cases: [reportCase('case-1', { kind: 'ui_api' })],
        sections: {
          ui: null,
          api: null,
          mixed: {
            caseIds: ['case-1'],
            comparisons: [
              {
                assertionId: 'as-cmp',
                caseId: 'case-1',
                description: 'İlan sayısı arayüzde ve API’de aynı',
                status: 'failed',
                match: 'equals',
                uiValue: 12,
                apiValue: 14,
                reason: 'Arayüz 12, API 14 ilan gösteriyor.',
                evidenceIds: [],
              },
            ],
          },
        },
      }),
    );
    await mount();
    const mixed = await screen.findByTestId('report-consistency');
    expect(mixed.getAttribute('data-present')).toBe('true');
    expect(mixed.textContent).toContain('İlan sayısı arayüzde ve API’de aynı');
    expect(mixed.textContent).toContain('12');
    expect(mixed.textContent).toContain('14');
    expect(mixed.textContent).toContain('Arayüz 12, API 14 ilan gösteriyor.');
    expect(screen.getByTestId('report-page').getAttribute('data-kind')).toBe('mixed');
  });

  it('marks evidence whose file is gone and previews evidence without leaving the report', async () => {
    serve(
      defectReportExample('run-1', {
        evidence: [
          reportEvidence('ev-url'),
          reportEvidence('ev-title', {
            missing: true,
            export: 'omitted_missing',
            caseId: 'case-2',
          }),
          reportEvidence('ev-repeat', { type: 'log', caseId: 'case-2', stepId: 'step-2' }),
        ],
      }),
    );
    const read = vi
      .spyOn(evidenceApi, 'get')
      .mockResolvedValue(evidence('ev-repeat', 'log', { runId: 'run-1', caseId: 'case-2' }));
    const plan = vi.spyOn(rerunApi, 'plan').mockResolvedValue(rerunPlan());
    // The rerun dialog reads the run's tests (the run screen's own read).
    vi.spyOn(testRunsApi, 'get').mockResolvedValue(testRunDetail({ run: testRun('run-1') }));
    const { user, router } = await mount();
    const failure = await screen.findByTestId('report-failure-case-2');
    const links = within(within(failure).getByTestId('report-failure-evidence')).getAllByTestId(
      'report-evidence',
    );
    expect(links[0]!.getAttribute('data-missing')).toBe('true');
    expect(within(links[0]!).getByTestId('report-evidence-missing')).toBeTruthy();

    // One click: the drawer, on the report page, with the SERVER's ids of the record.
    await user.click(within(links[1]!).getByTestId('report-evidence-link'));
    const preview = await screen.findByTestId('report-evidence-preview');
    expect(router.state.location.pathname).toBe('/runs/run-1/report');
    expect(preview.getAttribute('data-evidence-id')).toBe('ev-repeat');
    expect(preview.getAttribute('data-case-id')).toBe('case-2');
    expect(preview.getAttribute('data-step-id')).toBe('step-2');
    expect(read).toHaveBeenCalledWith('ev-repeat');

    // From the evidence to a rerun of exactly its test (R4), started from the report.
    const rerun = within(preview).getByTestId('rerun-open');
    expect(rerun.getAttribute('data-from')).toBe('report');
    expect(rerun.getAttribute('data-run-id')).toBe('run-1');
    expect(plan).not.toHaveBeenCalled();
    await user.click(rerun);
    await screen.findByTestId('rerun-dialog');
    await waitFor(() => expect(plan).toHaveBeenCalled());
    expect(JSON.stringify(plan.mock.calls[0])).toContain('case-2');

    // "Koşu ekranında aç" carries the same ids in the address and in the workspace target.
    const open = within(preview).getByTestId('report-evidence-open-run');
    expect(open.getAttribute('href')).toBe(
      '/runs/run-1#evidence=ev-repeat&case=case-2&step=step-2',
    );
  });

  it('offers no rerun from evidence that is not tied to a test', async () => {
    serve(
      defectReportExample('run-1', {
        evidence: [
          reportEvidence('ev-url'),
          reportEvidence('ev-title', { caseId: null, stepId: null }),
          reportEvidence('ev-repeat'),
        ],
      }),
    );
    vi.spyOn(evidenceApi, 'get').mockResolvedValue(evidence('ev-title', 'screenshot'));
    const { user } = await mount();
    const failure = await screen.findByTestId('report-failure-case-2');
    await user.click(
      within(within(failure).getByTestId('report-failure-evidence')).getAllByTestId(
        'report-evidence-link',
      )[0]!,
    );
    const preview = await screen.findByTestId('report-evidence-preview');
    expect(preview.getAttribute('data-evidence-id')).toBe('ev-title');
    expect(within(preview).queryByTestId('rerun-open')).toBeNull();
  });

  it('places the export bar on the report, fed by the report itself', async () => {
    const reads = serve(
      defectReportExample('run-1', {
        evidence: [
          reportEvidence('ev-url'),
          reportEvidence('ev-title', { sensitive: true, export: 'omitted_sensitive' }),
          reportEvidence('ev-repeat', { type: 'log', export: 'referenced' }),
        ],
      }),
    );
    await mount();
    const bar = await screen.findByTestId('report-export');
    expect(bar.getAttribute('data-run-id')).toBe('run-1');
    expect(within(bar).getByTestId('report-export-json-download').getAttribute('href')).toBe(
      '/api/test-runs/run-1/report.json?download=1',
    );
    expect(within(bar).getByTestId('report-export-html-download').getAttribute('href')).toBe(
      '/api/test-runs/run-1/report.html?download=1',
    );
    const omitted = within(bar).getAllByTestId('report-export-omitted-item');
    expect(omitted.map((item) => item.getAttribute('data-evidence-id'))).toEqual(['ev-title']);
    // Inside the report the omitted file's name opens the same drawer.
    expect(within(omitted[0]!).getByTestId('report-evidence-link').tagName).toBe('BUTTON');
    await waitFor(() => expect(reads.exportInfo).toHaveBeenCalledTimes(2));
    expect(reads.report).toHaveBeenCalledTimes(1);
  });

  it('links a rerun to the comparison with its source, and each ended rerun to its comparison', async () => {
    serve(
      runReport('run-2', {
        run: {
          rerunOf: 'run-1',
          rerunOfTitle: 'Kaynak koşu',
          reruns: [
            {
              id: 'run-3',
              title: 'Üçüncü',
              state: 'completed',
              result: 'passed',
              createdAt: runAt(300),
            },
            { id: 'run-4', title: 'Süren', state: 'running', result: null, createdAt: runAt(400) },
          ],
        },
      }),
    );
    await mount('run-2');
    const source = within(await screen.findByTestId('report-source')).getByTestId('compare-link');
    expect(source.getAttribute('href')).toBe('/runs/run-2/compare/run-1');
    expect(source.textContent).toBe(t('compare.link'));
    const reruns = within(screen.getByTestId('report-reruns')).getAllByTestId('compare-link');
    // A rerun that is still live has no final record to compare.
    expect(reruns.map((link) => link.getAttribute('href'))).toEqual(['/runs/run-2/compare/run-3']);
    expect(reruns[0]!.textContent).toBe(t('report.header.compareRerun'));
  });

  it('shows no comparison link on a run that is nobody’s rerun and was never rerun', async () => {
    serve(defectReportExample());
    await mount();
    await screen.findByTestId('report-header');
    expect(screen.queryByTestId('compare-link')).toBeNull();
  });
});

describe('/runs/$runId/report — narrative and page states', () => {
  it('opens the whole report while the narrative cannot even be read', async () => {
    const reads = serve(defectReportExample());
    reads.narrative.mockRejectedValue(new Error('yok'));
    await mount();
    expect(await screen.findByTestId('report-narrative-unread')).toBeTruthy();
    for (const id of [
      'report-header',
      'report-verdict',
      'report-trace',
      'report-sections',
      'report-failures',
    ])
      expect(screen.getByTestId(id)).toBeTruthy();
    expect(reads.generate).not.toHaveBeenCalled();
  });

  it('writes a narrative only after the confirmation, then follows it until it is ready', async () => {
    const reads = serve(defectReportExample());
    reads.generate.mockResolvedValue(runNarrative('run-1', { status: 'generating' }));
    const { user } = await mount();
    await user.click(await screen.findByTestId('report-narrative-generate'));
    expect(reads.generate).not.toHaveBeenCalled();

    reads.narrative.mockResolvedValue(
      runNarrative('run-1', {
        status: 'ready',
        providerKind: 'claude-local',
        generatedAt: runAt(200),
        summary: [
          narrativeStatement('İlan sayfasının başlığı beklenenden farklı.', [
            { kind: 'evidence', id: 'ev-title', label: 'Doğrulama: başlık' },
          ]),
        ],
      }),
    );
    await user.click(screen.getByTestId('report-narrative-confirm-accept'));
    expect(reads.generate).toHaveBeenCalledWith('run-1', {});
    // `generating` is read again until the server says it is done; no event announces it.
    const summary = await screen.findByTestId('report-narrative-summary');
    expect(summary.textContent).toContain('İlan sayfasının başlığı beklenenden farklı.');
    expect(within(summary).getByTestId('report-evidence').getAttribute('data-evidence')).toBe(
      'ev-title',
    );
    expect(reads.report).toHaveBeenCalledTimes(1);
  });

  it('shows the reason and keeps the button open when the server answers that the provider is unavailable', async () => {
    const reads = serve(defectReportExample());
    reads.generate.mockResolvedValue(
      runNarrative('run-1', {
        status: 'provider_unavailable',
        providerKind: 'claude-local',
        error: 'Claude oturumu açık değil.',
      }),
    );
    const { user } = await mount();
    await user.click(await screen.findByTestId('report-narrative-generate'));
    await user.click(screen.getByTestId('report-narrative-confirm-accept'));
    expect((await screen.findByTestId('report-narrative-reason')).textContent).toBe(
      'Claude oturumu açık değil.',
    );
    // Asking again stays possible; the server answers the same while the provider is away.
    expect((screen.getByTestId('report-narrative-generate') as HTMLButtonElement).disabled).toBe(
      false,
    );
    await user.click(screen.getByTestId('report-narrative-generate'));
    await user.click(screen.getByTestId('report-narrative-confirm-accept'));
    expect(reads.generate).toHaveBeenCalledTimes(2);
    expect((await screen.findByTestId('report-narrative-reason')).textContent).toBe(
      'Claude oturumu açık değil.',
    );
    // The report above is untouched.
    expect(screen.getByTestId('report-decision').getAttribute('data-verdict')).toBe('failed');
  });

  it('shows the server’s refusal when a narrative cannot be asked for', async () => {
    const reads = serve(defectReportExample());
    reads.generate.mockRejectedValue(refusal('Koşu bitmeden anlatım üretilemez'));
    const { user } = await mount();
    await user.click(await screen.findByTestId('report-narrative-generate'));
    await user.click(screen.getByTestId('report-narrative-confirm-accept'));
    expect((await screen.findByTestId('report-narrative-error')).textContent).toContain(
      'Koşu bitmeden anlatım üretilemez',
    );
  });

  const inProgress = (cases?: ReportCase[]) =>
    runReport('run-1', {
      technical: { state: 'running', final: false, endedNormally: false, label: 'Çalışıyor' },
      verdict: {
        overall: 'in_progress',
        label: 'Sürüyor',
        result: null,
        reasons: [{ code: 'run_in_progress', message: 'Koşu henüz bitmedi.' }],
      },
      ...(cases === undefined ? {} : { cases }),
    });

  // K-430: this page used to show only "the run is going" until the run ended.
  it('K-430: shows what is known of a run that is still going, says so, and offers nothing only a finished report has', async () => {
    const reads = serve(
      inProgress([
        reportCase('case-1', { title: 'Giriş yapılır' }),
        reportCase('case-2', {
          index: 1,
          title: 'Çıkış yapılır',
          state: 'running',
          result: null,
          category: 'open',
          durationMs: null,
        }),
      ]),
    );
    const { user } = await mount('run-1', { record: false });
    expect((await screen.findByTestId('report-live')).textContent).toContain('Koşu sürüyor');
    expect(screen.getByTestId('report-live-progress').textContent?.trim()).toBe(
      '1 / 2 test bitti.',
    );
    expect(screen.getByTestId('report-live-open').getAttribute('href')).toBe('/runs/run-1');
    expect(screen.getAllByTestId('report-title')).toHaveLength(1);
    // The unfinished test is not "left open": the run has not ended.
    expect(screen.getByTestId('report-row-case-2').textContent).toContain('Henüz bitmedi');
    expect(screen.getByTestId('report-tests').textContent).not.toContain('Kapanmadı');
    await user.click(within(screen.getByTestId('report-row-case-1')).getByRole('button'));
    expect(screen.getByTestId('report-row-body')).toBeTruthy();
    for (const id of [
      'report-row-record',
      'report-download',
      'report-record-toggle',
      'report-verdict',
      'report-narrative',
    ])
      expect(screen.queryByTestId(id)).toBeNull();
    expect(reads.narrative).not.toHaveBeenCalled();
  });

  it('K-430: before the first test is recorded the live report says the agent is at work', async () => {
    serve(inProgress([]));
    await mount('run-1', { record: false });
    expect((await screen.findByTestId('report-tests-none')).textContent).toBe(
      'Henüz kaydedilen test yok; ajan çalışıyor.',
    );
    expect(screen.queryByTestId('report-live-progress')).toBeNull();
  });

  it('K-430: a test opened while the run goes stays open when the report is read again', async () => {
    const reads = serve(inProgress([reportCase('case-1', { title: 'Giriş yapılır' })]));
    const { user } = await mount('run-1', { record: false });
    await user.click(within(await screen.findByTestId('report-row-case-1')).getByRole('button'));
    reads.report.mockResolvedValue(
      inProgress([
        reportCase('case-1', { title: 'Giriş yapılır' }),
        reportCase('case-2', { index: 1, title: 'Çıkış yapılır' }),
      ]),
    );
    await screen.findByTestId('report-row-case-2');
    expect(screen.getAllByTestId('report-row-body')).toHaveLength(1);
    reads.report.mockResolvedValue(runReport('run-1', { cases: [reportCase('case-1')] }));
    await screen.findByTestId('report-record-toggle');
    expect(screen.queryByTestId('report-live')).toBeNull();
    expect(screen.getAllByTestId('report-row-body')).toHaveLength(1);
  });

  it('K-395: with the event channel down the page asks again and turns into the report when the run ends', async () => {
    const reads = serve(
      runReport('run-1', {
        technical: { state: 'running', final: false, endedNormally: false, label: 'Çalışıyor' },
        verdict: {
          overall: 'in_progress',
          label: 'Sürüyor',
          result: null,
          reasons: [{ code: 'run_in_progress', message: 'Koşu henüz bitmedi.' }],
        },
      }),
    );
    await mount('run-1', { record: false });
    expect(await screen.findByTestId('report-live')).toBeTruthy();
    // No event arrives (no channel in this test): the read is repeated on its own.
    await waitFor(() => expect(reads.report.mock.calls.length).toBeGreaterThan(2));
    reads.report.mockResolvedValue(runReport('run-1'));
    await waitFor(() =>
      expect(screen.getByTestId('report-page').getAttribute('data-final')).toBe('true'),
    );
    expect(screen.queryByTestId('report-live')).toBeNull();
    // A finished report is not read on a timer.
    const calls = reads.report.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(reads.report.mock.calls.length).toBe(calls);
  });

  it('says so when the run does not exist', async () => {
    serve(null);
    await mount('run-yok', { record: false });
    expect(await screen.findByTestId('report-missing')).toBeTruthy();
    expect(screen.getByText(t('run.missingTitle'))).toBeTruthy();
  });

  it('shows a report that cannot be read as a failure, with a retry', async () => {
    const reads = serve(defectReportExample());
    reads.report.mockRejectedValue(new Error('bozuk'));
    const { user } = await mount('run-1', { record: false });
    expect(await screen.findByTestId('report-error')).toBeTruthy();
    reads.report.mockResolvedValue(defectReportExample());
    await user.click(screen.getByRole('button', { name: t('common.retry') }));
    expect(await screen.findByTestId('report-overview')).toBeTruthy();
  });

  it('says the report cannot be read while the server is unreachable', async () => {
    useConnection.setState(initialConnectionState);
    const reads = serve(defectReportExample());
    await mount('run-1', { record: false });
    expect(await screen.findByTestId('report-offline')).toBeTruthy();
    expect(screen.getByText(t('report.offlineNoData'))).toBeTruthy();
    expect(reads.report).not.toHaveBeenCalled();
  });
});

describe('/runs/$runId/report — K-136', () => {
  it('a passed test row shows the made-up technical step failure as a quiet note', async () => {
    const reason = '1 adım teknik hatayla bitti; sonraki başarılı doğrulama sonucu belirledi.';
    serve(
      runReport('run-1', {
        cases: [
          reportCase('case-1', { result: 'passed', category: 'passed', resultReason: reason }),
        ],
      }),
    );
    await mount();
    const row = await screen.findByTestId('report-case-case-1');
    expect(within(row).getByTestId('report-case-pass-note').textContent).toContain(reason);
  });
  it.each(READ_FAILURES)(
    'tells a $name failure of the report the shared way (#211)',
    async (failure) => {
      const reads = serve(defectReportExample());
      reads.report.mockRejectedValue(failure.error());
      await mount('run-1', { record: false });
      if (failure.name === '404') {
        expect(await screen.findByTestId('report-missing')).toBeTruthy();
        expect(screen.queryByTestId('report-error')).toBeNull();
        return;
      }
      const shown = await screen.findByTestId('report-error');
      expect(shown.textContent).toContain(t('report.loadError'));
      expect(shown.textContent).toContain(failure.summary);
      expect(shown.textContent).toContain(failure.detail);
    },
  );

  it.each(READ_FAILURES)(
    'tells a $name failure of the narrative the shared way (#211)',
    async (failure) => {
      const reads = serve(defectReportExample());
      reads.narrative.mockRejectedValue(failure.error());
      await mount();
      expect((await screen.findByTestId('report-narrative-unread')).textContent).toContain(
        `${t('report.narrative.readError')} ${failure.summary}`,
      );
    },
  );
});
