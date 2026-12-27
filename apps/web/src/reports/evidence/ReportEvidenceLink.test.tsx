import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { t } from '../../i18n';
import { evidence } from '../../test/runs';
import { apiError, json } from '../../test/fetch';
import { file, installFakeServer } from '../../workspace/panels/evidence/testing';
import { runWorkspace } from '../../workspace/store';
import { ReportEvidenceLink, ReportEvidenceProvider } from './ReportEvidenceLink';
import { evidenceHash, parseEvidenceHash } from './target';
import { mountReport, reportEvidence } from './testing';

const server = installFakeServer();
afterEach(() => runWorkspace.getState().reset());

const content = (id: string) => `/api/evidence/${id}/content`;

async function openPreview(user: Awaited<ReturnType<typeof mountReport>>['user']) {
  await user.click(screen.getByTestId('report-evidence-link'));
  return screen.findByTestId('report-evidence-preview');
}

describe('ReportEvidenceLink', () => {
  it('carries the evidence, test and step ids of the record and opens the preview in place', async () => {
    const record = reportEvidence('ev-shot', 'screenshot', { caseId: 'case-7', stepId: 'step-9' });
    server.serve({
      '/api/evidence/ev-shot': () =>
        json(evidence('ev-shot', 'screenshot', { caseId: 'case-7', stepId: 'step-9' })),
    });
    const { router, user } = await mountReport(
      <ReportEvidenceProvider
        runId="run-1"
        evidence={[record]}
        cases={[{ id: 'case-7', index: 2, title: 'Hatalı giriş' }]}
        steps={[{ id: 'step-9', index: 4, title: 'Giriş düğmesine bas' }]}
        actions={(target) => (
          <span data-testid="slot">{`${target.runId}|${target.evidenceId}|${target.caseId}|${target.stepId}`}</span>
        )}
      >
        {/* The caller's ids never replace the record's own. */}
        <ReportEvidenceLink evidenceId="ev-shot" caseId="case-other" stepId="step-other" />
      </ReportEvidenceProvider>,
    );
    const link = screen.getByTestId('report-evidence-link');
    expect(link.getAttribute('data-evidence-id')).toBe('ev-shot');
    expect(link.getAttribute('data-case-id')).toBe('case-7');
    expect(link.getAttribute('data-step-id')).toBe('step-9');

    const preview = await openPreview(user);
    expect(router.state.location.pathname).toBe('/runs/run-1/report');
    expect(preview.getAttribute('data-evidence-id')).toBe('ev-shot');
    expect(preview.getAttribute('data-case-id')).toBe('case-7');
    expect(preview.getAttribute('data-step-id')).toBe('step-9');
    expect(within(preview).getByTestId('report-evidence-id-run').textContent).toContain('run-1');
    expect(within(preview).getByTestId('report-evidence-id-case').textContent).toContain('case-7');
    expect(within(preview).getByTestId('report-evidence-id-step').textContent).toContain('step-9');
    expect(within(preview).getByTestId('slot').textContent).toContain(
      'run-1|ev-shot|case-7|step-9',
    );
    expect(preview.textContent).toContain('Test 3: Hatalı giriş');
    expect(preview.textContent).toContain('Adım 5: Giriş düğmesine bas');
    const image = await within(preview).findByTestId('evidence-image');
    expect(image.getAttribute('src')).toBe(content('ev-shot'));
  });

  it('"Koşu ekranında aç" goes to the run screen with the same ids in the address and the panel', async () => {
    const record = reportEvidence('ev-shot', 'screenshot', { caseId: 'case-7', stepId: 'step-9' });
    server.serve({
      '/api/evidence/ev-shot': () =>
        json(evidence('ev-shot', 'screenshot', { caseId: 'case-7', stepId: 'step-9' })),
    });
    const { router, user } = await mountReport(
      <ReportEvidenceProvider runId="run-1" evidence={[record]}>
        <ReportEvidenceLink evidenceId="ev-shot" />
      </ReportEvidenceProvider>,
    );
    const preview = await openPreview(user);
    await user.click(within(preview).getByTestId('report-evidence-open-run'));
    await screen.findByTestId('run-screen');
    expect(router.state.location.pathname).toBe('/runs/run-1');
    expect(parseEvidenceHash(router.state.location.hash, 'run-1')).toEqual({
      runId: 'run-1',
      evidenceId: 'ev-shot',
      caseId: 'case-7',
      stepId: 'step-9',
    });
    const { layout } = runWorkspace.getState();
    const panel = layout.panels.find((item) => item.id === layout.activePanelId);
    expect(panel?.kind).toBe('evidence_viewer');
    expect(panel?.target).toEqual({
      runId: 'run-1',
      evidenceId: 'ev-shot',
      caseId: 'case-7',
      stepId: 'step-9',
    });
  });

  it('keeps a sensitive file behind the gate: nothing of it is requested before the user asks', async () => {
    const record = reportEvidence('ev-secret', 'log', {
      sensitive: true,
      export: 'omitted_sensitive',
    });
    server.serve({
      '/api/evidence/ev-secret': () => json(evidence('ev-secret', 'log', { sensitive: true })),
      [content('ev-secret')]: () => file('gizli satır', 'text/plain', { sensitive: true }),
    });
    const { user } = await mountReport(
      <ReportEvidenceProvider runId="run-1" evidence={[record]}>
        <ReportEvidenceLink evidenceId="ev-secret" />
      </ReportEvidenceProvider>,
    );
    const preview = await openPreview(user);
    await within(preview).findByTestId('evidence-sensitive-gate');
    expect(server.requested(content('ev-secret'))).toEqual([]);
    expect(preview.textContent).not.toContain('gizli satır');
    expect(within(preview).getByTestId('report-evidence-export-mode').textContent).toContain(
      t('report.export.modeShort.omitted_sensitive'),
    );

    await user.click(within(preview).getByTestId('evidence-sensitive-show'));
    await waitFor(() => expect(preview.textContent).toContain('gizli satır'));
    expect(server.requested(content('ev-secret'))).toHaveLength(1);
  });

  it('says honestly that a file is gone when the read answers 410', async () => {
    const record = reportEvidence('ev-log', 'log');
    server.serve({
      '/api/evidence/ev-log': () => json(evidence('ev-log', 'log')),
      [content('ev-log')]: () => apiError(410, 'not_found'),
    });
    const { user } = await mountReport(
      <ReportEvidenceProvider runId="run-1" evidence={[record]}>
        <ReportEvidenceLink evidenceId="ev-log" />
      </ReportEvidenceProvider>,
    );
    const preview = await openPreview(user);
    await within(preview).findByTestId('evidence-gone');
    expect(within(preview).queryByTestId('evidence-content-error')).toBeNull();
  });

  it('requests nothing for evidence the report marks missing, and offers no download', async () => {
    const record = reportEvidence('ev-gone', 'screenshot', {
      missing: true,
      export: 'omitted_missing',
    });
    const { user } = await mountReport(
      <ReportEvidenceProvider runId="run-1" evidence={[record]}>
        <ReportEvidenceLink evidenceId="ev-gone" />
      </ReportEvidenceProvider>,
    );
    const preview = await openPreview(user);
    expect(within(preview).getByTestId('evidence-gone')).not.toBeNull();
    expect(within(preview).queryByTestId('report-evidence-download')).toBeNull();
    expect(within(preview).queryByTestId('evidence-image')).toBeNull();
    expect(server.requests()).toEqual([]);
    // The way to the run screen stays: the record is still there.
    expect(within(preview).getByTestId('report-evidence-open-run')).not.toBeNull();
  });

  it('does not draw evidence that belongs to another run', async () => {
    server.serve({
      '/api/evidence/ev-x': () => json(evidence('ev-x', 'log', { runId: 'run-2' })),
    });
    const { user } = await mountReport(
      <ReportEvidenceProvider runId="run-1" evidence={[reportEvidence('ev-x', 'log')]}>
        <ReportEvidenceLink evidenceId="ev-x" />
      </ReportEvidenceProvider>,
    );
    const preview = await openPreview(user);
    await within(preview).findByTestId('report-evidence-other-run');
    expect(server.requested(content('ev-x'))).toEqual([]);
  });

  it('is not a link for an id the report has no record of', async () => {
    await mountReport(
      <ReportEvidenceProvider runId="run-1" evidence={[]}>
        <ReportEvidenceLink evidenceId="ev-nope" />
      </ReportEvidenceProvider>,
    );
    expect(screen.queryByTestId('report-evidence-link')).toBeNull();
    expect(screen.getByTestId('report-evidence-unknown').textContent).toContain(
      t('report.evidence.unknown', { id: 'ev-nope' }),
    );
  });

  it('outside a provider is a link to the run screen with the ids', async () => {
    const record = reportEvidence('ev-1', 'log', { caseId: null, stepId: null });
    await mountReport(
      <ReportEvidenceLink evidenceId="ev-1" runId="run-1" fallback={record} caseId="case-3" />,
    );
    const link = screen.getByTestId('report-evidence-link');
    expect(link.getAttribute('href')).toBe('/runs/run-1#evidence=ev-1&case=case-3');
    expect(link.getAttribute('data-case-id')).toBe('case-3');
    expect(link.getAttribute('data-step-id')).toBe('');
  });
});

describe('evidenceHash', () => {
  it('round-trips the ids and leaves out what the record does not have', () => {
    const target = { runId: 'r', evidenceId: 'e 1', caseId: null, stepId: 's&1' };
    expect(parseEvidenceHash(`#${evidenceHash(target)}`, 'r')).toEqual(target);
    expect(parseEvidenceHash('#section', 'r')).toBeNull();
  });
});
