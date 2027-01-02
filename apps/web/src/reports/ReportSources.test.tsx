import type { RunSource } from '@studio/contracts';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { runReport } from '../test/reports';
import { ReportSources } from './ReportSources';
import { ReportReader } from './view/ReportReader';

const SOURCES: RunSource[] = [
  {
    id: 'a-31001',
    issueKey: 'SRC-1',
    kind: 'sheet',
    origin: 'attachment',
    name: 'fiyat-tablosu.xlsx',
    state: 'read',
    reason: null,
    format: 'xlsx',
    sizeBytes: 5120,
  },
  {
    id: 'f-1',
    issueKey: 'SRC-1',
    kind: 'figma',
    origin: 'description',
    name: 'Ödeme akışı',
    state: 'unreadable',
    reason: 'not_connected',
    sizeBytes: null,
  },
  {
    id: 'a-31002',
    issueKey: 'SRC-1',
    kind: 'other',
    origin: 'attachment',
    name: 'eski-liste.xls',
    state: 'unreadable',
    reason: 'unsupported_type',
    format: 'xls',
    sizeBytes: null,
  },
];

describe('ReportSources', () => {
  it('lists each source with its kind, where it came from and whether it was read', () => {
    render(<ReportSources sources={SOURCES} />);
    const section = screen.getByTestId('report-sources');
    expect(within(section).getByRole('heading', { level: 2 }).textContent).toBe('Kaynaklar');
    expect(screen.getByTestId('report-sources-summary').textContent).toContain(
      '3 kaynak: 1 okundu, 2 okunamadı',
    );
    const rows = within(section).getAllByRole('listitem');
    expect(rows.map((row) => row.getAttribute('data-state'))).toEqual([
      'read',
      'unreadable',
      'unreadable',
    ]);
    expect(rows[0]!.textContent).toBe('fiyat-tablosu.xlsxTablo · EkOkundu');
    expect(rows[1]!.textContent).toBe(
      'Ödeme akışıFigma · Açıklamadaki bağlantıOkunamadı: Figma bağlı değil',
    );
    expect(rows[2]!.textContent).toContain('Okunamadı: Bu tür okunmuyor (xls)');
    // The list is named by the section's heading.
    expect(within(section).getByRole('list').getAttribute('aria-labelledby')).toBe(
      'report-sources-title',
    );
  });

  it('an earlier test report was passed over on purpose: no warning', () => {
    render(
      <ReportSources
        sources={[
          { ...SOURCES[2]!, id: 'a-9', name: 'Test Raporu.html', reason: 'test_report' },
          SOURCES[0]!,
        ]}
      />,
    );
    expect(screen.getByTestId('report-sources-summary').textContent).toContain(
      '2 kaynak: 1 okundu, 0 okunamadı, 1 bilerek okunmadı',
    );
    const row = screen.getByTestId('report-source-SRC-1-a-9');
    expect(row.getAttribute('data-state')).toBe('left_out');
    expect(row.textContent).toContain('Bilerek okunmadı: önceki bir test raporu');
  });

  it('says so when the issue as a whole could not be read, also without a single source', () => {
    render(
      <ReportSources
        sources={[]}
        notes={[{ issueKey: 'SRC-1', state: 'failed', reason: 'rate_limited' }]}
      />,
    );
    const section = screen.getByTestId('report-sources');
    expect(within(section).getByRole('heading', { level: 2 }).textContent).toBe('Kaynaklar');
    const note = screen.getByTestId('report-source-note-SRC-1-failed');
    expect(note.getAttribute('data-state')).toBe('failed');
    expect(note.textContent).toBe('Kaynaklar okunamadı: Jira hız sınırına ulaşıldı');
    // No source: no empty list is left in the page.
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.queryByTestId('report-sources-summary')).toBeNull();
  });

  it('a note stands above the sources that were read', () => {
    render(
      <ReportSources
        sources={SOURCES}
        notes={[{ issueKey: 'SRC-1', state: 'incomplete', reason: null }]}
      />,
    );
    expect(screen.getByTestId('report-source-note-SRC-1-incomplete').textContent).toContain(
      'Kaynakların tamamı okunamadı',
    );
    expect(within(screen.getByTestId('report-sources')).getAllByRole('listitem')).toHaveLength(3);
  });

  it('draws nothing for a run that looked at no source', () => {
    const { container } = render(<ReportSources sources={[]} />);
    expect(container.innerHTML).toBe('');
  });
});

describe('the report reader', () => {
  it('shows the section after the tests when the run has sources, and not otherwise', () => {
    const withSources = render(
      <ReportReader
        report={runReport('run-1', { run: { sources: SOURCES } })}
        onOpenRecord={vi.fn()}
      />,
    );
    expect(screen.getByTestId('report-source-SRC-1-f-1')).toBeTruthy();
    withSources.unmount();
    render(<ReportReader report={runReport('run-2')} onOpenRecord={vi.fn()} />);
    expect(screen.queryByTestId('report-sources')).toBeNull();
  });
});
