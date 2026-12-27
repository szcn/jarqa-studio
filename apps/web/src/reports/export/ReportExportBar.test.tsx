import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { t } from '../../i18n';
import { installFakeServer } from '../../workspace/panels/evidence/testing';
import { mountReport, reportEvidence } from '../evidence/testing';
import { ReportExportBar, type ReportExportBarProps } from './ReportExportBar';

const server = installFakeServer();

const REPORT_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox";
const APP_CSP = "default-src 'self'; script-src 'self'; frame-ancestors 'none'";

const answer = (mediaType: string, length: number, policy: string) => () =>
  new Response(null, {
    status: 200,
    headers: {
      'content-type': mediaType,
      'content-length': String(length),
      'content-security-policy': policy,
    },
  });

function report(
  over: Partial<ReportExportBarProps['report']> = {},
): ReportExportBarProps['report'] {
  return {
    run: { id: 'run-1' } as ReportExportBarProps['report']['run'],
    technical: {
      state: 'completed',
      final: true,
      endedNormally: true,
      reason: null,
      label: 'Tamamlandı',
    },
    evidence: [],
    limits: {
      embedMaxBytes: 2_000_000,
      embedTotalMaxBytes: 20_000_000,
      exchangeBodyMaxChars: 20_000,
      maxItems: 2000,
    },
    truncated: { steps: false, assertions: false, evidence: false },
    ...over,
  };
}

function serveExports(htmlPolicy = REPORT_CSP) {
  server.serve({
    '/api/test-runs/run-1/report.json': answer('application/json; charset=utf-8', 48_200, APP_CSP),
    '/api/test-runs/run-1/report.html': answer('text/html; charset=utf-8', 1_400_000, htmlPolicy),
  });
}

describe('ReportExportBar', () => {
  it('offers both files as same-origin downloads and never frames the exported HTML', async () => {
    serveExports();
    await mountReport(<ReportExportBar report={report()} />);
    expect(screen.getByTestId('report-export-json-download').getAttribute('href')).toBe(
      '/api/test-runs/run-1/report.json?download=1',
    );
    expect(screen.getByTestId('report-export-html-download').getAttribute('href')).toBe(
      '/api/test-runs/run-1/report.html?download=1',
    );
    await waitFor(() =>
      expect(screen.getByTestId('report-export-html-size').textContent).toContain('1,4 MB'),
    );
    expect(screen.getByTestId('report-export-json-size').textContent).toContain('48,2 kB');
    // No embedded preview at all: no frame, no srcdoc, no object/embed, and the file's markup
    // is never read into this document (only HEAD requests were made).
    expect(document.querySelector('iframe, object, embed, [srcdoc]')).toBeNull();
    expect(screen.getByTestId('report-export-no-preview').textContent).toContain(
      t('report.export.noPreview'),
    );
    expect(screen.getByTestId('report-export-warning').textContent).toContain(
      t('report.export.warning'),
    );
  });

  it('opens the HTML in a tab only when the server answer forbids script and sandboxes it', async () => {
    serveExports();
    await mountReport(<ReportExportBar report={report()} />);
    const open = await screen.findByTestId('report-export-html-open');
    expect(open.getAttribute('href')).toBe('/api/test-runs/run-1/report.html');
    expect(open.getAttribute('target')).toBe('_blank');
    expect(open.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('offers only the download when the answer does not carry the scriptless policy', async () => {
    serveExports(APP_CSP);
    await mountReport(<ReportExportBar report={report()} />);
    await waitFor(() =>
      expect(screen.getByTestId('report-export-html-size').textContent).toContain('1,4 MB'),
    );
    expect(screen.queryByTestId('report-export-html-open')).toBeNull();
    expect(screen.getByTestId('report-export-html-download')).not.toBeNull();
  });

  it('lists each evidence under the export mode the server gave it', async () => {
    serveExports();
    await mountReport(
      <ReportExportBar
        report={report({
          evidence: [
            reportEvidence('ev-a', 'screenshot'),
            reportEvidence('ev-b', 'log'),
            reportEvidence('ev-c', 'log'),
            reportEvidence('ev-s', 'console', { sensitive: true, export: 'omitted_sensitive' }),
            reportEvidence('ev-l1', 'screenshot', {
              export: 'omitted_large',
              sizeBytes: 9_000_000,
            }),
            reportEvidence('ev-l2', 'screenshot', { export: 'omitted_large' }),
            reportEvidence('ev-m', 'screenshot', { missing: true, export: 'omitted_missing' }),
          ],
        })}
      />,
    );
    const count = (mode: string) =>
      screen.getByTestId(`report-export-mode-${mode}`).getAttribute('data-count');
    expect(count('embedded')).toBe('1');
    expect(count('referenced')).toBe('2');
    expect(count('omitted_sensitive')).toBe('1');
    expect(count('omitted_large')).toBe('2');
    expect(count('omitted_missing')).toBe('1');
    expect(screen.getByTestId('report-export-mode-omitted_large').textContent).toContain(
      t('report.export.count', { count: 2 }),
    );

    const omitted = screen.getAllByTestId('report-export-omitted-item');
    expect(omitted.map((item) => item.getAttribute('data-evidence-id'))).toEqual([
      'ev-s',
      'ev-l1',
      'ev-l2',
      'ev-m',
    ]);
    expect(omitted[0]!.textContent).toContain(t('report.export.modeShort.omitted_sensitive'));
    expect(omitted[1]!.textContent).toContain('9 MB');
    expect(omitted[3]!.textContent).toContain(t('report.export.modeShort.omitted_missing'));
    // Each one leads to its evidence with one click.
    expect(
      within(omitted[3]!).getByTestId('report-evidence-link').getAttribute('data-evidence-id'),
    ).toBe('ev-m');
    expect(screen.queryByTestId('report-export-omitted-none')).toBeNull();
  });

  it('shows the server`s own totals per mode when the report carries them', async () => {
    serveExports();
    await mountReport(
      <ReportExportBar
        report={report({
          // The list is cut (`truncated.evidence`): the totals are not the list's length.
          evidence: [reportEvidence('ev-a', 'screenshot')],
          truncated: { steps: false, assertions: false, evidence: true },
          export: {
            counts: {
              embedded: 40,
              referenced: 7,
              omitted_sensitive: 3,
              omitted_large: 0,
              omitted_missing: 2,
            },
            total: 52,
          },
        })}
      />,
    );
    const count = (mode: string) =>
      screen.getByTestId(`report-export-mode-${mode}`).getAttribute('data-count');
    expect(count('embedded')).toBe('40');
    expect(count('referenced')).toBe('7');
    expect(count('omitted_sensitive')).toBe('3');
    expect(count('omitted_large')).toBe('0');
    expect(count('omitted_missing')).toBe('2');
  });

  it('says so when nothing is left out, when the list is cut and when the run is not final', async () => {
    serveExports();
    await mountReport(
      <ReportExportBar
        report={report({
          evidence: [reportEvidence('ev-a', 'screenshot')],
          truncated: { steps: false, assertions: false, evidence: true },
          technical: {
            state: 'running',
            final: false,
            endedNormally: false,
            reason: null,
            label: '',
          },
        })}
      />,
    );
    expect(screen.getByTestId('report-export-omitted-none')).not.toBeNull();
    expect(screen.getByTestId('report-export-truncated')).not.toBeNull();
    expect(screen.getByTestId('report-export-not-final')).not.toBeNull();
  });

  it('shows no size it could not read', async () => {
    // No export route answers: the size is unknown, the download stays.
    await mountReport(<ReportExportBar report={report()} />);
    await waitFor(() =>
      expect(screen.getByTestId('report-export-html-size').textContent).toContain(
        t('report.export.sizeUnknown'),
      ),
    );
    expect(screen.getByTestId('report-export-evidence-none')).not.toBeNull();
  });
});
