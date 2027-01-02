/** K-446: the report's way to the development agent, and what became of the findings there. */
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import type { FixState, RunFix, RunFixStatus } from '@studio/contracts';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { brandApi } from '../../api/brand';
import { fixApi, fixKey } from '../../api/fixes';
import { queryClient } from '../../api/queries';
import { runReportApi } from '../../api/runReport';
import { ToastProvider, TooltipProvider } from '../../ds';
import { t } from '../../i18n';
import RunReportPage from '../../pages/runs/RunReportPage';
import { online, refusal, resetRunTests } from '../../runs/testing';
import { runReport } from '../../test/reports';
import { runAt } from '../../test/runs';

beforeEach(online);
afterEach(resetRunTests);

const FAILED = ['Fiyat boş bırakılınca uyarı çıkar', 'İlan yayına alınır'];
const runFix = (over: Partial<RunFix> = {}): RunFix => ({
  id: 'fix-1',
  state: 'waiting',
  jiraKey: 'PROJE-1',
  runId: 'run-1',
  runIds: ['run-1'],
  openedBy: 'person',
  note: null,
  failed: FAILED,
  message: null,
  pullRequests: [],
  retest: null,
  createdAt: runAt(200),
  updatedAt: runAt(200),
  ...over,
});
const status = (over: Partial<RunFixStatus> = {}): RunFixStatus => ({
  agent: { state: 'connected', seenAt: runAt(190) },
  blocker: null,
  failed: FAILED,
  runIds: ['run-1'],
  fix: null,
  retestOf: null,
  ...over,
});
const at = (state: FixState, over: Partial<RunFix> = {}, rest: Partial<RunFixStatus> = {}) =>
  status({ blocker: 'already_open', failed: [], fix: runFix({ state, ...over }), ...rest });

async function mount(first: RunFixStatus, over: Parameters<typeof runReport>[1] = {}) {
  const now = { status: first };
  vi.spyOn(brandApi, 'brand').mockResolvedValue({ organisation: null });
  vi.spyOn(runReportApi, 'report').mockResolvedValue(
    runReport('run-1', { ...over, run: { jiraKey: 'PROJE-1', ...over.run } }),
  );
  const read = vi.spyOn(fixApi, 'status').mockImplementation(async () => now.status);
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
      createRoute({ getParentRoute: () => root, path: '/c/$conversationId' }),
      createRoute({
        getParentRoute: () => root,
        path: '/runs/$runId/report',
        component: RunReportPage,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/runs/run-1/report'] }),
  });
  await act(async () => {
    render(<RouterProvider router={router} />);
    await router.load();
  });
  await screen.findByTestId('report-overview');
  return { now, read, user: userEvent.setup() };
}
const strip = () => screen.findByTestId('report-fix');

describe('K-446: sending the findings', () => {
  it('shows what goes, takes a note and puts the reader at what became of it', async () => {
    const { now, user } = await mount(status());
    const sent = vi.spyOn(fixApi, 'send').mockImplementation(async (_runId, body) => {
      now.status = at('waiting', { note: body.note ?? null });
      return now.status.fix!;
    });
    await user.click(await screen.findByTestId('report-fix-send'));
    const dialog = await screen.findByRole('dialog', { name: t('report.fix.dialog.title') });
    expect(within(dialog).getByText(t('report.fix.dialog.body', { key: 'PROJE-1' }))).toBeTruthy();
    expect(
      within(screen.getByTestId('report-fix-tests'))
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(FAILED);
    expect(screen.getByTestId('report-fix-goes').textContent).toBe(t('report.fix.dialog.goesNote'));
    expect(screen.queryByTestId('report-fix-silent')).toBeNull();
    await user.type(screen.getByTestId('report-fix-note'), '  Önce fiyat ');
    await user.click(screen.getByTestId('report-fix-confirm'));
    expect(sent).toHaveBeenCalledWith('run-1', { note: 'Önce fiyat' });
    expect((await strip()).textContent).toContain(t('report.fix.state.waiting'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByTestId('report-fix-send')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('report-fix')));
  });

  it('K-456: says that the other runs of the same test go with it, once they have ended', async () => {
    const { now, user } = await mount(status({ blocker: 'request_not_finished', failed: [] }));
    expect(screen.queryByTestId('report-fix-send')).toBeNull();
    expect(screen.queryByTestId('report-fix')).toBeNull();
    // The last run ends; nobody reloads the page.
    now.status = status({ runIds: ['run-1', 'run-2'] });
    await user.click(await screen.findByTestId('report-fix-send'));
    expect((await screen.findByTestId('report-fix-goes')).textContent).toBe(
      `${t('report.fix.dialog.runs', { count: 2 })} ${t('report.fix.dialog.goesNote')}`,
    );
  });

  it('an empty note is not sent, and a refusal stays in the dialog', async () => {
    const { user } = await mount(status({ agent: { state: 'silent', seenAt: runAt(1) } }));
    const sent = vi.spyOn(fixApi, 'send').mockRejectedValue(refusal('Zaten gönderilmiş.'));
    await user.click(await screen.findByTestId('report-fix-send'));
    // The agent has not asked for a while: said before sending, not a reason not to.
    expect(await screen.findByTestId('report-fix-silent')).toBeTruthy();
    await user.click(screen.getByTestId('report-fix-confirm'));
    expect((await screen.findByTestId('report-fix-error')).textContent).toContain(
      'Zaten gönderilmiş.',
    );
    expect(sent).toHaveBeenCalledWith('run-1', {});
    await user.click(screen.getByRole('button', { name: t('common.cancel') }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('is not offered where the server says it cannot be sent, nor asked for without an issue', async () => {
    await mount(
      status({ blocker: 'no_agent', failed: [], agent: { state: 'absent', seenAt: null } }),
    );
    expect(screen.queryByTestId('report-fix-send')).toBeNull();
    expect(screen.queryByTestId('report-fix')).toBeNull();
  });

  it('a run without a Jira issue, or still going, is not asked about', async () => {
    const { read } = await mount(status(), { run: { jiraKey: null } });
    expect(read).not.toHaveBeenCalled();
    expect(screen.queryByTestId('report-fix-send')).toBeNull();
  });

  it('says when another run of the issue is already there', async () => {
    await mount(status({ blocker: 'already_open', failed: [] }));
    expect((await screen.findByTestId('report-fix-elsewhere')).textContent).toContain(
      t('report.fix.elsewhere'),
    );
    expect(screen.queryByTestId('report-fix-send')).toBeNull();
  });
});

describe('K-446: what became of it', () => {
  it('follows the request until it ends, without a reload', async () => {
    const { now, read } = await mount(at('taken', { message: 'Sırada: 2. iş' }));
    expect((await strip()).textContent).toContain('Sırada: 2. iş');
    now.status = at('ready', { pullRequests: ['https://git.example.test/ornek/web/pulls/7'] });
    const link = await screen.findByRole('link', {
      name: 'git.example.test/ornek/web/pulls/7',
    });
    expect(link.getAttribute('href')).toBe('https://git.example.test/ornek/web/pulls/7');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect((await strip()).textContent).toContain(t('report.fix.hint.ready'));

    now.status = at('retesting', {
      message: 'Yeniden test bir soru sordu; yanıtı sohbette bekliyor.',
      retest: { runId: 'run-2', verdict: null },
    });
    await waitFor(async () => expect((await strip()).dataset.state).toBe('retesting'));
    expect(screen.getByTestId('report-fix-chat').getAttribute('href')).toBe('/c/c1');
    expect(screen.getByTestId('report-fix-retest').getAttribute('href')).toBe('/runs/run-2/report');

    now.status = at(
      'passed',
      { retest: { runId: 'run-2', verdict: 'passed' } },
      { blocker: null, failed: FAILED },
    );
    await waitFor(async () => expect((await strip()).dataset.state).toBe('passed'));
    // Over: nothing is asked for any more, and these findings are not sent a second time.
    const reads = read.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(read.mock.calls.length).toBe(reads);
    expect(screen.queryByTestId('report-fix-send')).toBeNull();
  });

  it('is taken back while the agent has not got it; too late is said', async () => {
    const { now, user } = await mount(
      at('waiting', {}, { agent: { state: 'silent', seenAt: runAt(1) } }),
    );
    expect((await strip()).textContent).toContain(t('report.fix.hint.waitingSilent'));
    const cancel = vi.spyOn(fixApi, 'cancel').mockImplementationOnce(async () => {
      now.status = at('taken');
      throw refusal('Geliştirme ajanı işi aldı.');
    });
    await user.click(screen.getByTestId('report-fix-cancel'));
    await waitFor(async () => expect((await strip()).dataset.state).toBe('taken'));
    expect(screen.getByTestId('report-fix-cancel-error').textContent).toContain(
      'Geliştirme ajanı işi aldı.',
    );

    now.status = at('waiting');
    await waitFor(async () => expect((await strip()).dataset.state).toBe('waiting'));
    cancel.mockImplementationOnce(async () => {
      now.status = status({ fix: runFix({ state: 'cancelled' }) });
      return now.status.fix!;
    });
    await user.click(screen.getByTestId('report-fix-cancel'));
    // As if it had never been sent.
    expect((await screen.findByTestId('report-fix-send')).textContent).toBe(t('report.fix.send'));
    expect(screen.queryByTestId('report-fix')).toBeNull();
  });

  it.each([
    ['declined', true],
    ['failed', false],
    // K-469: closed without a verdict, it has no retest report to be sent from (#682 (4)).
    ['unverified', true],
  ] as const)('%s: says why; sending again is offered: %s', async (state, again) => {
    await mount(at(state, { message: 'Neden' }, { blocker: null, failed: FAILED }));
    const shown = await strip();
    expect(shown.textContent).toContain(t(`report.fix.state.${state}`));
    expect(shown.textContent).toContain('Neden');
    expect(within(shown).getByRole('alert')).toBeTruthy();
    expect(screen.queryByTestId('report-fix-send')?.textContent ?? null).toBe(
      again ? t('report.fix.again') : null,
    );
  });

  it('the retest’s own report says what the fix came to, not only what its tests did', async () => {
    const first = { runId: 'run-0', retest: { runId: 'run-1', verdict: 'passed' } } as const;
    const over = (state: FixState, message: string | null = null) =>
      status({
        blocker: 'no_failed_tests',
        failed: [],
        retestOf: runFix({ ...first, state, message }),
      });
    const { now, read } = await mount(over('retesting'));
    const retest = () => screen.findByTestId('report-retest');
    expect((await retest()).textContent).toContain(t('report.fix.state.retesting'));
    expect((await retest()).textContent).toContain(t('report.fix.retestOf', { key: 'PROJE-1' }));
    expect(screen.getByTestId('report-retest-first').getAttribute('href')).toBe(
      '/runs/run-0/report',
    );

    // Read again until it is closed.
    now.status = over('unverified', 'Kalan testlerden 1 tanesi koşulmadı.');
    await waitFor(async () => expect((await retest()).dataset.state).toBe('unverified'));
    expect(within(await retest()).getByRole('alert').textContent).toContain(
      'Kalan testlerden 1 tanesi koşulmadı.',
    );
    const reads = read.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(read.mock.calls.length).toBe(reads);
    expect(screen.queryByTestId('report-fix')).toBeNull();
  });

  it('what failed in the retest is sent from its report; from then on that is what is told', async () => {
    const retestOf = runFix({ state: 'failed', runId: 'run-0', message: '1 test hâlâ kalıyor.' });
    const { now } = await mount(status({ retestOf }));
    expect((await screen.findByTestId('report-retest')).dataset.state).toBe('failed');
    expect(screen.getByTestId('report-fix-send')).toBeTruthy();
    now.status = at('waiting', {}, { retestOf });
    await queryClient.invalidateQueries({ queryKey: fixKey('run-1') });
    expect((await strip()).dataset.state).toBe('waiting');
    expect(screen.queryByTestId('report-retest')).toBeNull();
  });

  it("an administrator looks at somebody else's and changes nothing", async () => {
    await mount(at('waiting', {}, { blocker: 'not_owner' }));
    expect(await strip()).toBeTruthy();
    expect(screen.queryByTestId('report-fix-cancel')).toBeNull();
    expect(screen.queryByTestId('report-fix-send')).toBeNull();
  });
});
