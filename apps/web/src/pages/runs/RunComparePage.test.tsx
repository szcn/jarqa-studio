import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import { rerunApi } from '../../api/rerun';
import { t } from '../../i18n';
import { CompareLink } from '../../reports/compare';
import { mountAt } from '../../runs/rerun/testing';
import { notFound, online, READ_FAILURES, resetRunTests } from '../../runs/testing';
import { runWorkspace } from '../../workspace/store';
import { comparisonSide, runComparison, runSnapshot, snapshotDefinition } from '../../test/rerun';
import { runAt, runCounts } from '../../test/runs';

const failing = (caseId: string) =>
  comparisonSide(caseId, {
    index: 1,
    title: 'İlan sayfası başlığı',
    result: 'failed',
    resultReason: 'Başlık "Vitrin" değil.',
    category: 'unverified_failure',
    failedAssertionIds: [`${caseId}-as`],
    evidenceIds: [`${caseId}-ev`],
  });

const comparison = runComparison({
  items: [
    {
      key: 'k-pass',
      classification: 'unchanged_pass',
      reason: null,
      base: comparisonSide('a1'),
      target: comparisonSide('b1'),
    },
    {
      key: 'k-fail',
      classification: 'unchanged_fail',
      reason: null,
      base: failing('a2'),
      target: failing('b2'),
    },
    {
      key: 'k-fixed',
      classification: 'fixed',
      reason: null,
      base: failing('a3'),
      target: comparisonSide('b3', { title: 'İlan sayfası başlığı' }),
    },
    {
      key: 'k-new',
      classification: 'new_failure',
      reason: null,
      base: comparisonSide('a4'),
      target: failing('b4'),
    },
    {
      key: 'k-none',
      classification: 'not_comparable',
      reason: 'Test yalnız taban koşuda var.',
      base: comparisonSide('a5', { title: 'Yalnız eski test' }),
      target: null,
    },
  ],
  counts: { new_failure: 1, fixed: 1, unchanged_pass: 1, unchanged_fail: 1, not_comparable: 1 },
});

function mockReads(answer = comparison) {
  return {
    compare: vi.spyOn(rerunApi, 'compare').mockResolvedValue(answer),
    snapshot: vi.spyOn(rerunApi, 'snapshot').mockImplementation(async (id) =>
      id === 'run-1'
        ? runSnapshot('run-1')
        : runSnapshot('run-2', {
            provider: { kind: null, model: null },
            inheritedFrom: 'run-1',
            skills: [snapshotDefinition({ sha256: 'd'.repeat(64), version: '1.1.0', revision: 2 })],
          }),
    ),
  };
}

beforeEach(() => {
  resetRunTests();
  online();
});
afterEach(cleanup);

describe('RunComparePage', () => {
  it('shows every test in the class the server gave it, with the server counts', async () => {
    mockReads();
    await mountAt('/runs/run-1/compare/run-2');
    const page = await screen.findByTestId('compare-page');
    await screen.findByTestId('compare-summary');
    expect(page.dataset.base).toBe('run-1');
    expect(page.dataset.target).toBe('run-2');
    for (const name of [
      'new_failure',
      'fixed',
      'unchanged_fail',
      'unchanged_pass',
      'not_comparable',
    ])
      expect(screen.getByTestId(`compare-count-${name}`).dataset.count).toBe('1');
    expect(
      screen.getAllByTestId('compare-item').map((row) => [row.dataset.class, row.dataset.key]),
    ).toEqual([
      ['new_failure', 'k-new'],
      ['fixed', 'k-fixed'],
      ['unchanged_fail', 'k-fail'],
      ['unchanged_pass', 'k-pass'],
      ['not_comparable', 'k-none'],
    ]);
    expect(screen.getByTestId('compare-relation').textContent).toContain(
      t('compare.relation.rerun'),
    );
    expect(screen.getByTestId('compare-readonly').textContent).toBe(t('compare.readOnly'));
  });

  it('puts both runs results side by side with their evidence, and names what is not comparable', async () => {
    mockReads();
    const { user } = await mountAt('/runs/run-1/compare/run-2');
    const fixed = within(await screen.findByTestId('compare-group-fixed')).getByTestId(
      'compare-item',
    );
    const before = within(fixed).getByTestId('compare-side-base');
    const after = within(fixed).getByTestId('compare-side-target');
    expect(before.dataset.result).toBe('failed');
    expect(before.textContent).toContain('Başlık "Vitrin" değil.');
    expect(before.textContent).toContain(t('report.category.unverified_failure'));
    expect(after.dataset.result).toBe('passed');
    expect(within(after).getByTestId('compare-evidence-none')).toBeTruthy();

    const lone = within(screen.getByTestId('compare-group-not_comparable')).getByTestId(
      'compare-item',
    );
    expect(within(lone).getByTestId('compare-item-reason').textContent).toContain(
      'Test yalnız taban koşuda var.',
    );
    expect(within(lone).getByTestId('compare-side-target').textContent).toContain(
      t('compare.item.absent'),
    );

    // The evidence link leads into the run it belongs to, with the viewer on that file.
    const evidence = within(before).getByTestId('compare-evidence');
    expect(evidence.getAttribute('href')).toBe('/runs/run-1');
    await user.click(evidence);
    expect(
      runWorkspace
        .getState()
        .layout.panels.some(
          (panel) =>
            panel.kind === 'evidence_viewer' &&
            panel.target.runId === 'run-1' &&
            panel.target.evidenceId === 'a3-ev',
        ),
    ).toBe(true);
  });

  it('names evidence by the title and type the server gives, and by its number when it gives none', async () => {
    mockReads(
      runComparison({
        items: [
          {
            key: 'k',
            classification: 'unchanged_fail',
            reason: null,
            base: comparisonSide('a1', {
              result: 'failed',
              category: 'unverified_failure',
              evidenceIds: ['ev-1', 'ev-2'],
              evidence: [{ evidenceId: 'ev-1', kind: 'screenshot', title: 'Doğrulama: başlık' }],
            }),
            target: comparisonSide('b1', {
              result: 'failed',
              category: 'unverified_failure',
              evidenceIds: ['ev-3'],
            }),
          },
        ],
        counts: { unchanged_fail: 1 },
      }),
    );
    await mountAt('/runs/run-1/compare/run-2');
    const item = await screen.findByTestId('compare-item');
    const before = within(within(item).getByTestId('compare-side-base')).getAllByTestId(
      'compare-evidence',
    );
    expect(before[0]!.textContent).toBe('Doğrulama: başlık');
    expect(before[0]!.dataset.kind).toBe('screenshot');
    expect(before[0]!.parentElement!.textContent).toContain(t('evidence.type.screenshot'));
    // Not in the report's list (cut): only its number can be said.
    expect(before[1]!.textContent).toBe(t('compare.item.evidence', { index: 2 }));
    expect(
      within(within(item).getByTestId('compare-side-target')).getByTestId('compare-evidence')
        .textContent,
    ).toBe(t('compare.item.evidence', { index: 1 }));
  });

  it('offers a rerun only for what still fails in the newer run', async () => {
    mockReads();
    await mountAt('/runs/run-1/compare/run-2');
    await screen.findByTestId('compare-summary');
    const withRerun = screen
      .getAllByTestId('compare-item')
      .filter((row) => within(row).queryByTestId('rerun-open') !== null)
      .map((row) => row.dataset.key);
    expect(withRerun).toEqual(['k-new', 'k-fail']);
    const button = within(screen.getByTestId('compare-group-unchanged_fail')).getByTestId(
      'rerun-open',
    );
    expect(button.dataset.runId).toBe('run-2');
  });

  it('shows what each run was started with and marks the recorded differences', async () => {
    mockReads();
    await mountAt('/runs/run-1/compare/run-2');
    const section = await screen.findByTestId('compare-snapshot');
    const rows = await within(section).findAllByTestId('compare-snapshot-definition');
    expect(rows.map((row) => row.dataset.differs)).toEqual(['false', 'true']);
    expect(rows[1]!.textContent).toContain(t('rerun.definitions.version', { version: '1.0.0' }));
    expect(rows[1]!.textContent).toContain(t('rerun.definitions.version', { version: '1.1.0' }));
    expect(within(section).getByTestId('compare-snapshot-environment').dataset.differs).toBe(
      'false',
    );
    const model = within(section).getByTestId('compare-snapshot-model');
    expect(model.dataset.differs).toBe('true');
    expect(model.textContent).toContain(t('compare.snapshot.noModel'));
    expect(within(section).getByTestId('compare-inherited')).toBeTruthy();
  });

  it('K-316: shows the proxy each run went through and marks a changed one', async () => {
    const tunnel = { kind: 'socks5', host: '127.0.0.1', port: 1080 } as const;
    const reads = mockReads();
    reads.snapshot.mockImplementation(async (id) => {
      const base = runSnapshot(id);
      return id === 'run-1'
        ? base
        : { ...base, environment: { ...base.environment, proxy: tunnel } };
    });
    await mountAt('/runs/run-1/compare/run-2');
    const section = await screen.findByTestId('compare-snapshot');
    const environment = await within(section).findByTestId('compare-snapshot-environment');
    expect(environment.dataset.differs).toBe('true');
    const lines = within(environment).getAllByTestId('environment-proxy-line');
    expect(lines.map((line) => line.textContent)).toEqual([
      t('environments.proxyVia', { address: 'socks5://127.0.0.1:1080' }),
    ]);
  });

  it('keeps technical end and verdict apart on each run card', async () => {
    mockReads(
      runComparison({
        target: { verdict: 'passed', counts: runCounts({ total: 2, passed: 2 }) },
      }),
    );
    await mountAt('/runs/run-1/compare/run-2');
    const target = await screen.findByTestId('compare-run-target');
    expect(target.dataset.verdict).toBe('passed');
    expect(within(target).getByTestId('compare-run-verdict').textContent).toBe(
      t('report.verdict.overall.passed'),
    );
    expect(within(target).getByTestId('run-state').dataset.state).toBe('completed');
    expect(
      within(screen.getByTestId('compare-run-base')).getByTestId('compare-run-verdict').textContent,
    ).toBe(t('report.verdict.overall.failed'));
    expect(screen.getByTestId('compare-empty').textContent).toBe(t('compare.empty'));
  });

  it('reads the older run as "before" whichever id the address names first', async () => {
    const backwards = runComparison({
      base: { runId: 'run-2', createdAt: runAt(600) },
      target: { runId: 'run-1', createdAt: runAt(0) },
    });
    const reads = mockReads();
    reads.compare.mockImplementation(async (base) => (base === 'run-2' ? backwards : comparison));
    await mountAt('/runs/run-2/compare/run-1');
    await screen.findByTestId('compare-summary');
    expect(screen.getByTestId('compare-page').dataset.base).toBe('run-1');
    expect(screen.getByTestId('compare-run-target').dataset.runId).toBe('run-2');
  });

  it('says so when a run is not known, when the two are the same, and when the read failed', async () => {
    const compare = vi.spyOn(rerunApi, 'compare').mockRejectedValue(notFound());
    await mountAt('/runs/run-1/compare/yok');
    expect(await screen.findByTestId('compare-missing')).toBeTruthy();
    cleanup();
    resetRunTests();
    online();

    vi.spyOn(rerunApi, 'compare').mockRejectedValue(
      new ApiClientError('api', 'Bir koşu kendisiyle karşılaştırılamaz', {
        status: 400,
        code: 'validation_failed',
        serverCode: 'validation_failed',
      }),
    );
    await mountAt('/runs/run-1/compare/run-1');
    const invalid = await screen.findByTestId('compare-error');
    expect(invalid.textContent).toContain(t('compare.invalid'));
    expect(invalid.textContent).toContain('Bir koşu kendisiyle karşılaştırılamaz');
    expect(within(invalid).queryByRole('button')).toBeNull();
    expect(compare).toHaveBeenCalled();
    cleanup();
    resetRunTests();
    online();

    vi.spyOn(rerunApi, 'compare').mockRejectedValue(new Error('ağ yok'));
    await mountAt('/runs/run-1/compare/run-2');
    const failed = await screen.findByTestId('compare-error');
    expect(failed.textContent).toContain(t('compare.loadError'));
    expect(within(failed).getByRole('button').textContent).toBe(t('common.retry'));
  });

  it('CompareLink leads to the comparison of the two runs', async () => {
    await mountAt('/', <CompareLink runId="run-2" otherId="run-1" />);
    const link = screen.getByTestId('compare-link');
    expect(link.getAttribute('href')).toBe('/runs/run-2/compare/run-1');
    expect(link.textContent).toBe(t('compare.link'));
  });
  it.each(READ_FAILURES)(
    'tells a $name failure of the comparison the shared way (#211)',
    async (failure) => {
      vi.spyOn(rerunApi, 'compare').mockRejectedValue(failure.error());
      await mountAt('/runs/run-1/compare/run-2');
      if (failure.name === '404') {
        expect(await screen.findByTestId('compare-missing')).toBeTruthy();
        expect(screen.queryByTestId('compare-error')).toBeNull();
        return;
      }
      const shown = await screen.findByTestId('compare-error');
      expect(shown.textContent).toContain(t('compare.loadError'));
      expect(shown.textContent).toContain(failure.summary);
      expect(shown.textContent).toContain(failure.detail);
    },
  );

  it.each(READ_FAILURES)(
    'tells a $name failure of the snapshots the shared way (#211)',
    async (failure) => {
      const reads = mockReads();
      reads.snapshot.mockRejectedValue(failure.error());
      await mountAt('/runs/run-1/compare/run-2');
      const shown = await screen.findByTestId('compare-snapshot-error');
      expect(shown.textContent).toContain(t('compare.snapshot.error'));
      expect(shown.textContent).toContain(failure.summary);
    },
  );
});
