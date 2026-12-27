import type { WorkspacePanel } from '@studio/contracts';
import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { t } from '../../i18n';
import { json } from '../../test/fetch';
import { runReport } from '../../test/reports';
import { installFakeServer } from './evidence/testing';
import { renderWithRouter } from './knowledge/testing';
import ReportViewerPanel from './ReportViewerPanel';
import { panelRegistry } from '../registry';

const server = installFakeServer();

function mount(target: WorkspacePanel['target']) {
  const panel: WorkspacePanel = {
    id: 'report_viewer-1',
    kind: 'report_viewer',
    pinned: false,
    target,
  };
  return renderWithRouter(() => (
    <ReportViewerPanel panel={panel} definition={panelRegistry.report_viewer} />
  ));
}

describe('report_viewer panel (#426)', () => {
  it('shows the run report: title, verdict, counts, downloads and links', async () => {
    const report = runReport('run-1');
    server.serve({ '/api/test-runs/run-1/report': () => json(report) });
    mount({ runId: 'run-1' });
    const view = await screen.findByTestId('report-viewer');
    expect(view.dataset.runId).toBe('run-1');
    expect(view.dataset.verdict).toBe(report.verdict.overall);
    expect(screen.getByTestId('report-viewer-title').textContent).toBe(report.run.title);
    expect(screen.getByTestId('report-verdict')).toBeTruthy();
    expect(screen.getByTestId('report-export')).toBeTruthy();
    expect(screen.getByTestId('report-viewer-open-report').getAttribute('href')).toBe(
      '/runs/run-1/report',
    );
    expect(screen.getByTestId('report-viewer-open-run').getAttribute('href')).toBe('/runs/run-1');
    // The HTML report is a download, never a frame.
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('follows the newest run of the conversation, and says so when there is none', async () => {
    server.serve({
      '/api/test-runs': () => json({ items: [] }),
    });
    mount({ conversationId: 'c1' });
    expect(await screen.findByText(t('reportViewer.noRunTitle'))).toBeTruthy();
  });
});
