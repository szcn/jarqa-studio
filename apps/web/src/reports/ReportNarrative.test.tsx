import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterContextProvider,
} from '@tanstack/react-router';
import type { RunNarrative } from '@studio/contracts';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { t } from '../i18n';
import { refusal } from '../runs/testing';
import { defectReportExample, narrativeStatement, runNarrative } from '../test/reports';
import { ReportLookupContext, reportLookup } from './lookup';
import { ReportNarrative, type NarrativeRead, type NarrativeRequest } from './ReportNarrative';

const lookup = reportLookup(defectReportExample());

function mount(
  data: RunNarrative | undefined,
  options: {
    read?: Partial<NarrativeRead>;
    request?: Partial<NarrativeRequest>;
    online?: boolean;
  } = {},
) {
  const root = createRootRoute();
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/runs/$runId' }),
      createRoute({ getParentRoute: () => root, path: '/runs/$runId/report' }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/runs/run-1/report'] }),
  });
  const generate = vi.fn();
  const refetch = vi.fn();
  render(
    <RouterContextProvider router={router}>
      <ReportLookupContext.Provider value={lookup}>
        <ReportNarrative
          narrative={{ data, isError: false, error: null, refetch, ...options.read }}
          request={{ generate, isPending: false, error: null, ...options.request }}
          online={options.online ?? true}
        />
      </ReportLookupContext.Provider>
    </RouterContextProvider>,
  );
  return {
    box: screen.getByTestId('report-narrative'),
    generate,
    refetch,
    user: userEvent.setup(),
  };
}

const button = () => screen.getByTestId('report-narrative-generate') as HTMLButtonElement;

describe('report narrative', () => {
  it('is titled as Claude’s reading and says the report does not depend on it', () => {
    const { box } = mount(runNarrative());
    expect(box.getAttribute('data-status')).toBe('none');
    expect(within(box).getByRole('heading', { level: 2 }).textContent).toBe(
      t('report.narrative.title'),
    );
    expect(within(box).getByText(t('report.narrative.none.title'))).toBeTruthy();
    expect(screen.getByTestId('report-narrative-note').textContent).toBe(
      t('report.narrative.independent'),
    );
  });

  it('asks before it calls the model: a real call that counts against the quota', async () => {
    const { generate, user } = mount(runNarrative());
    expect(button().textContent).toBe(t('report.narrative.generate'));
    await user.click(button());
    // Nothing is sent by the first click; the confirmation says what the call costs.
    expect(generate).not.toHaveBeenCalled();
    const confirm = screen.getByTestId('report-narrative-confirm');
    expect(confirm.textContent).toContain(t('report.narrative.confirmTitle'));
    expect(confirm.textContent).toContain(t('report.narrative.confirmBody'));
    expect(button().getAttribute('aria-expanded')).toBe('true');

    await user.click(screen.getByTestId('report-narrative-confirm-cancel'));
    expect(screen.queryByTestId('report-narrative-confirm')).toBeNull();
    expect(generate).not.toHaveBeenCalled();

    await user.click(button());
    await user.click(screen.getByTestId('report-narrative-confirm-accept'));
    expect(generate).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('report-narrative-confirm')).toBeNull();
  });

  it('keeps the button open and gives the reason when the provider cannot be used', async () => {
    const { user, generate } = mount(
      runNarrative('run-1', {
        status: 'provider_unavailable',
        providerKind: 'claude-local',
        error: 'Model sağlayıcısına ulaşılamıyor.',
      }),
    );
    expect(screen.getByText(t('report.narrative.provider_unavailable.title'))).toBeTruthy();
    expect(screen.getByTestId('report-narrative-reason').textContent).toBe(
      'Model sağlayıcısına ulaşılamıyor.',
    );
    // Asking is always allowed: the provider may be back, and the server answers either way.
    expect(button().disabled).toBe(false);
    expect(button().textContent).toBe(t('report.narrative.generate'));
    expect(screen.getByTestId('report-narrative-retry-note').textContent).toBe(
      t('report.narrative.retryUnavailable'),
    );
    await user.click(button());
    expect(generate).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('report-narrative-confirm-accept'));
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('says a narrative is being written, without a button to ask again', () => {
    const { box } = mount(runNarrative('run-1', { status: 'generating' }));
    expect(within(box).getByRole('status').textContent).toContain(
      t('report.narrative.generating.title'),
    );
    expect(screen.queryByTestId('report-narrative-generate')).toBeNull();
  });

  it('keeps the previous narrative on screen, marked as such, while a new one is written', () => {
    const { box } = mount(
      runNarrative('run-1', {
        status: 'generating',
        summary: [
          narrativeStatement('Önceki özet.', [{ kind: 'case', id: 'case-1', label: 'Test 1' }]),
        ],
        generatedAt: '2026-12-01T10:00:00.000Z',
      }),
    );
    expect(within(box).getByTestId('report-narrative-renewing').textContent).toBe(
      t('report.narrative.renewing'),
    );
    expect(within(box).getByTestId('report-narrative-summary').textContent).toContain(
      'Önceki özet.',
    );
    expect(within(box).queryByTestId('report-narrative-generate')).toBeNull();
  });

  it('shows the earlier narrative with the error when writing it again failed', () => {
    const { box } = mount(
      runNarrative('run-1', {
        status: 'ready',
        error: 'Model yanıt vermedi.',
        summary: [
          narrativeStatement('Önceki özet.', [{ kind: 'case', id: 'case-1', label: 'Test 1' }]),
        ],
      }),
    );
    const failed = within(box).getByTestId('report-narrative-regenerate-failed');
    expect(failed.getAttribute('role')).toBe('alert');
    expect(failed.textContent).toContain(t('report.narrative.regenerateFailed'));
    expect(failed.textContent).toContain('Model yanıt vermedi.');
    expect(within(box).getByTestId('report-narrative-summary').textContent).toContain(
      'Önceki özet.',
    );
    expect(
      (within(box).getByTestId('report-narrative-generate') as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it('announces a failed narrative as an alert, with the server’s reason and a way to try again', () => {
    mount(runNarrative('run-1', { status: 'failed', error: 'zaman aşımı' }));
    const state = screen.getByTestId('report-narrative-state');
    expect(state.getAttribute('role')).toBe('alert');
    expect(state.textContent).toContain(t('report.narrative.failed.title'));
    expect(state.textContent).toContain('zaman aşımı');
    expect(button().disabled).toBe(false);
    expect(button().textContent).toBe(t('report.narrative.regenerate'));
  });

  it('shows a ready narrative as plain text, every statement with the records it refers to', () => {
    const { box } = mount(
      runNarrative('run-1', {
        status: 'ready',
        providerKind: 'claude-local',
        model: 'alpha',
        generatedAt: '2026-12-19T10:05:00.000Z',
        summary: [
          narrativeStatement('Başlık <b>yanlış</b>: "İlanlar" okunuyor.', [
            { kind: 'evidence', id: 'ev-title', label: 'Doğrulama: başlık' },
            { kind: 'case', id: 'case-2', label: 'İlan sayfası başlığı' },
          ]),
        ],
        recommendations: [
          narrativeStatement(
            'Başlık metnini gereksinimle karşılaştırın.',
            [{ kind: 'assertion', id: 'as-title', label: 'Sayfa başlığı "Vitrin" olur' }],
            1,
          ),
        ],
        droppedStatements: 2,
      }),
    );
    expect(box.getAttribute('data-status')).toBe('ready');
    const summary = screen.getByTestId('report-narrative-summary');
    // Text, never markup: the tag is shown as it was written.
    expect(summary.textContent).toContain('Başlık <b>yanlış</b>: "İlanlar" okunuyor.');
    expect(summary.querySelector('b')).toBeNull();

    const citations = within(summary).getAllByTestId('report-citation');
    expect(citations.map((item) => item.getAttribute('data-kind'))).toEqual(['evidence', 'case']);
    // An evidence citation is the report's evidence link; the others carry the server's label.
    const link = within(citations[0]!).getByTestId('report-evidence-link');
    expect(link.textContent).toBe('Doğrulama: başlık');
    expect(link.getAttribute('href')).toBe('/runs/run-1#evidence=ev-title&case=case-2&step=step-2');
    expect(citations[1]!.textContent).toContain('İlan sayfası başlığı');

    const advice = screen.getByTestId('report-narrative-recommendations');
    expect(advice.textContent).toContain(t('report.narrative.droppedCitations', { count: 1 }));
    expect(screen.getByTestId('report-narrative-dropped').textContent).toBe(
      t('report.narrative.droppedStatements', { count: 2 }),
    );
    expect(box.textContent).toContain('claude-local · alpha');
    expect(screen.queryByTestId('report-narrative-stale')).toBeNull();
  });

  it('says so when the results changed after the narrative was written', () => {
    mount(
      runNarrative('run-1', {
        status: 'ready',
        stale: true,
        summary: [
          narrativeStatement('Eski sonuç.', [{ kind: 'case', id: 'case-2', label: 'Başlık' }]),
        ],
      }),
    );
    expect(screen.getByTestId('report-narrative-stale').textContent).toBe(
      t('report.narrative.stale'),
    );
    expect(button().textContent).toBe(t('report.narrative.regenerate'));
  });

  it('says when no statement survived instead of showing an empty narrative', () => {
    mount(runNarrative('run-1', { status: 'ready', droppedStatements: 3 }));
    expect(screen.getByTestId('report-narrative-empty').textContent).toBe(
      t('report.narrative.empty'),
    );
  });

  it('shows a refused request with the server’s reason, and a failed read with a retry', async () => {
    mount(runNarrative(), { request: { error: refusal('Koşu bitmeden anlatım üretilemez') } });
    expect(screen.getByTestId('report-narrative-error').textContent).toContain(
      'Koşu bitmeden anlatım üretilemez',
    );
  });

  it('offers a retry when the narrative could not be read, and waits quietly while it loads', async () => {
    const { refetch, user, box } = mount(undefined, { read: { isError: true } });
    expect(box.getAttribute('data-status')).toBe('unread');
    expect(screen.getByTestId('report-narrative-unread').textContent).toContain(
      t('report.narrative.readError'),
    );
    await user.click(screen.getByRole('button', { name: t('common.retry') }));
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('report-narrative-generate')).toBeNull();
  });

  it('cannot ask for a narrative while the server is unreachable', () => {
    mount(runNarrative(), { online: false });
    expect(button().disabled).toBe(true);
  });
});
