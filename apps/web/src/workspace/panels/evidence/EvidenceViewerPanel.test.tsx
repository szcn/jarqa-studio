import type { Evidence, WorkspacePanel } from '@studio/contracts';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { queryClient } from '../../../api/queries';
import { runKeys } from '../../../api/runQueries';
import { t } from '../../../i18n';
import { apiError, json } from '../../../test/fetch';
import {
  consoleContent,
  evidence,
  finishedCase,
  finishedRun,
  networkContent,
  runStep,
  testRunDetail,
} from '../../../test/runs';
import { createWorkspaceStore } from '../../store';
import EvidenceViewerPanel from './EvidenceViewerPanel';
import { formatBytes, formatMs, prettyJson, showRunPanel } from './shared';
import { file, gone, mountPanel, installFakeServer } from './testing';

const server = installFakeServer();
const content = (id: string) => `/api/evidence/${id}/content`;

function serveRun(items: Evidence[]) {
  server.serve({
    '/api/test-runs/run-1': () =>
      json(testRunDetail({ run: finishedRun(), cases: [finishedCase('case-1', 'passed')] })),
    '/api/test-runs/run-1/evidence': (url) => {
      const stepId = url.searchParams.get('stepId');
      return json({ items: items.filter((item) => stepId === null || item.stepId === stepId) });
    },
    '/api/test-runs/run-1/steps': () =>
      json({ items: [runStep('step-1', { index: 2 })], hasMore: false }),
  });
}

const mount = (target: WorkspacePanel['target'] = { runId: 'run-1' }) =>
  mountPanel(EvidenceViewerPanel, 'evidence_viewer', target);

const row = (id: string) =>
  within(screen.getByTestId('evidence-list'))
    .getAllByRole('button')
    .find((button) => button.getAttribute('data-evidence') === id)!;

describe('evidence viewer panel', () => {
  it('says so when it has no target, and reads nothing', () => {
    mount({});
    expect(screen.getByText(t('evidence.noTarget'))).toBeTruthy();
    expect(server.requests()).toEqual([]);
  });

  it('lists evidence with type, step, time and size, and reads no file until one is chosen', async () => {
    serveRun([
      evidence('ev-1', 'screenshot', { title: 'Giriş sonrası', sizeBytes: 20_480 }),
      evidence('ev-2', 'console', { stepId: null }),
    ]);
    mount();

    const list = await screen.findByTestId('evidence-list');
    await waitFor(() =>
      expect(row('ev-1').textContent).toContain(t('evidence.stepNumber', { n: 3 })),
    );
    expect(row('ev-1').textContent).toContain(t('evidence.type.screenshot'));
    expect(row('ev-1').textContent).toContain('Giriş sonrası');
    expect(row('ev-1').textContent).toContain(formatBytes(20_480));
    expect(row('ev-2').textContent).not.toContain(t('evidence.stepNumber', { n: 3 }));
    expect(within(list).getAllByRole('button').length).toBe(2);
    expect(screen.getByText(t('evidence.selectHint'))).toBeTruthy();
    expect(server.requests().some((request) => request.includes('/content'))).toBe(false);
  });

  it('draws a screenshot as a same-origin image, with a download link', async () => {
    serveRun([evidence('ev-1', 'screenshot', { title: 'Giriş sonrası' })]);
    const { user } = mount();
    await user.click(row(await screen.findByTestId('evidence-list').then(() => 'ev-1')));

    const image = screen.getByTestId('evidence-image');
    expect(image.getAttribute('src')).toBe(content('ev-1'));
    expect(image.getAttribute('alt')).toBe(t('evidence.screenshotAlt', { title: 'Giriş sonrası' }));
    const link = screen.getByTestId('evidence-download');
    expect(link.getAttribute('href')).toBe(`${content('ev-1')}?download=1`);
    // The picture is the browser's request, not a fetch into memory.
    expect(server.requested(content('ev-1'))).toEqual([]);
    expect(document.querySelector('iframe, object, embed')).toBeNull();
  });

  it('zooms the screenshot from the keyboard: the control is a button with aria-pressed', async () => {
    serveRun([evidence('ev-1', 'screenshot')]);
    const { user } = mount({ runId: 'run-1', evidenceId: 'ev-1' });

    const zoom = await screen.findByRole('button', { name: t('evidence.zoomIn') });
    expect(zoom.getAttribute('aria-pressed')).toBe('false');
    zoom.focus();
    await user.keyboard('{Enter}');
    expect(
      screen.getByRole('button', { name: t('evidence.zoomOut') }).getAttribute('aria-pressed'),
    ).toBe('true');
  });

  it('tells a removed file (410) from a failed one when the image does not load', async () => {
    serveRun([evidence('ev-1', 'screenshot'), evidence('ev-2', 'screenshot')]);
    server.serve({
      [content('ev-1')]: gone,
      [content('ev-2')]: () => apiError(500, 'internal_error'),
    });
    const { user } = mount({ runId: 'run-1', evidenceId: 'ev-1' });

    fireEvent.error(await screen.findByTestId('evidence-image'));
    expect(await screen.findByTestId('evidence-gone')).toBeTruthy();
    expect(screen.getByText(t('evidence.gone.title'))).toBeTruthy();

    await user.click(row('ev-2'));
    fireEvent.error(await screen.findByTestId('evidence-image'));
    expect(await screen.findByTestId('evidence-content-error')).toBeTruthy();
    expect(screen.queryByTestId('evidence-gone')).toBeNull();
  });

  it('shows a page snapshot as text only, markup included', async () => {
    serveRun([evidence('ev-snap', 'page_snapshot')]);
    const yaml = '- heading "Pazar" [level=1]\n- text: <img src=x onerror=alert(1)>';
    server.serve({ [content('ev-snap')]: () => file(yaml, 'text/plain; charset=utf-8') });
    mount({ runId: 'run-1', evidenceId: 'ev-snap' });

    const code = await screen.findByText((_, node) => node?.tagName === 'CODE');
    expect(code.textContent).toBe(yaml);
    expect(screen.getByTestId('evidence-preview').querySelector('img')).toBeNull();
  });

  it('indents a JSON file and keeps a non-JSON one as it is', async () => {
    serveRun([evidence('ev-def', 'test_definition')]);
    server.serve({
      [content('ev-def')]: () =>
        file('{"case":{"title":"Giriş"},"actions":[]}', 'application/json'),
    });
    mount({ runId: 'run-1', evidenceId: 'ev-def' });

    const code = await screen.findByText((_, node) => node?.tagName === 'CODE');
    expect(code.textContent).toBe(
      JSON.stringify({ case: { title: 'Giriş' }, actions: [] }, null, 2),
    );
    expect(prettyJson('düz metin')).toBeNull();
    expect(prettyJson('{"kesik":')).toBeNull();
  });

  it('shows console entries as rows with their level', async () => {
    serveRun([evidence('ev-con', 'console')]);
    server.serve({ [content('ev-con')]: () => json(consoleContent()) });
    mount({ runId: 'run-1', evidenceId: 'ev-con' });

    const table = await screen.findByTestId('evidence-console');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((item) => item.getAttribute('data-level'))).toEqual([
      'error',
      'warning',
      'info',
    ]);
    expect(within(rows[0]!).getByText(t('evidence.console.level.error'))).toBeTruthy();
    expect(within(rows[0]!).getByText('Uncaught TypeError: sepet is undefined')).toBeTruthy();
  });

  it('shows network entries as rows: status, outcome, a blocked request without a status', async () => {
    serveRun([evidence('ev-net', 'network')]);
    server.serve({ [content('ev-net')]: () => json(networkContent()) });
    mount({ runId: 'run-1', evidenceId: 'ev-net' });

    const table = await screen.findByTestId('evidence-network');
    const [ok, failed, blocked] = within(table).getAllByRole('row').slice(1);
    expect(ok!.textContent).toContain('200');
    expect(ok!.textContent).toContain(formatMs(40));
    expect(failed!.textContent).toContain(`500 · ${t('evidence.network.outcome.http_error')}`);
    expect(blocked!.getAttribute('data-outcome')).toBe('blocked');
    expect(blocked!.textContent).toContain(t('evidence.network.outcome.blocked'));
    expect(blocked!.textContent).toContain('https://disarida.example/izleme.js');
  });

  it('says a file does not fit its format instead of drawing it', async () => {
    serveRun([evidence('ev-con', 'console')]);
    server.serve({ [content('ev-con')]: () => json({ entries: [{ level: 'fatal' }] }) });
    mount({ runId: 'run-1', evidenceId: 'ev-con' });

    const error = await screen.findByTestId('evidence-content-error');
    expect(error.textContent).toContain(t('evidence.contentInvalid'));
  });

  it('offers a trace and a downloaded file only as a download', async () => {
    serveRun([evidence('ev-trace', 'trace'), evidence('ev-dl', 'download')]);
    const { user } = mount({ runId: 'run-1', evidenceId: 'ev-trace' });

    expect(await screen.findByTestId('evidence-download-only')).toBeTruthy();
    expect(screen.getByTestId('evidence-download').getAttribute('href')).toBe(
      `${content('ev-trace')}?download=1`,
    );
    await user.click(row('ev-dl'));
    expect(screen.getByTestId('evidence-download-only')).toBeTruthy();
    expect(screen.queryByTestId('evidence-preview')).toBeNull();
    expect(server.requests().some((request) => request.includes('/content'))).toBe(false);
  });

  it('shows "the file is gone" for a 410 and for a record marked missing', async () => {
    serveRun([evidence('ev-log', 'log'), evidence('ev-old', 'summary', { missing: true })]);
    server.serve({ [content('ev-log')]: gone });
    const { user } = mount({ runId: 'run-1', evidenceId: 'ev-log' });

    expect(await screen.findByTestId('evidence-gone')).toBeTruthy();
    expect(screen.queryByTestId('evidence-content-error')).toBeNull();

    await user.click(row('ev-old'));
    expect(screen.getByTestId('evidence-gone')).toBeTruthy();
    // A record that says its file is gone is not asked for, and offers no download.
    expect(server.requested(content('ev-old'))).toEqual([]);
    expect(screen.queryByTestId('evidence-download')).toBeNull();
    expect(row('ev-old').textContent).toContain(t('evidence.goneBadge'));
  });

  it('keeps sensitive evidence closed until asked: no image, no request', async () => {
    serveRun([
      evidence('ev-secret', 'screenshot', { sensitive: true }),
      evidence('ev-secret-log', 'log', { sensitive: true }),
    ]);
    server.serve({
      [content('ev-secret-log')]: () =>
        file('parola alanı dolduruldu', 'text/plain', { sensitive: true }),
    });
    const { user } = mount({ runId: 'run-1', evidenceId: 'ev-secret' });

    expect(await screen.findByTestId('evidence-sensitive-gate')).toBeTruthy();
    expect(screen.getByText(t('evidence.sensitive.title'))).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
    expect(row('ev-secret').textContent).toContain(t('evidence.sensitive.badge'));

    await user.click(screen.getByRole('button', { name: t('evidence.sensitive.show') }));
    expect(screen.getByTestId('evidence-image').getAttribute('src')).toBe(content('ev-secret'));
    await user.click(screen.getByRole('button', { name: t('evidence.sensitive.hide') }));
    expect(document.querySelector('img')).toBeNull();

    // Another sensitive piece starts closed again, and its file is not read before the click.
    await user.click(row('ev-secret-log'));
    expect(screen.getByTestId('evidence-sensitive-gate')).toBeTruthy();
    expect(server.requested(content('ev-secret-log'))).toEqual([]);
    await user.click(screen.getByRole('button', { name: t('evidence.sensitive.show') }));
    expect(await screen.findByText('parola alanı dolduruldu')).toBeTruthy();
    expect(server.requested(content('ev-secret-log')).length).toBe(1);
  });

  it('forgets the text of sensitive evidence when it is hidden again, and when the panel closes', async () => {
    serveRun([
      evidence('ev-secret-log', 'log', { sensitive: true }),
      evidence('ev-plain-log', 'log'),
    ]);
    server.serve({
      [content('ev-secret-log')]: () => file('parola: Gizli-9f3a', 'text/plain'),
      [content('ev-plain-log')]: () => file('sıradan kayıt', 'text/plain'),
    });
    const cached = () =>
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state),
      );
    const { user, unmount } = mount({ runId: 'run-1', evidenceId: 'ev-secret-log' });

    await user.click(await screen.findByRole('button', { name: t('evidence.sensitive.show') }));
    expect(await screen.findByText('parola: Gizli-9f3a')).toBeTruthy();
    expect(cached()).toContain('Gizli-9f3a');

    // "Gizle": gone from the screen AND from the query cache.
    await user.click(screen.getByRole('button', { name: t('evidence.sensitive.hide') }));
    expect(screen.getByTestId('evidence-sensitive-gate')).toBeTruthy();
    expect(cached()).not.toContain('Gizli-9f3a');
    expect(
      queryClient.getQueryData(runKeys.evidenceContent('ev-secret-log', 'text')),
    ).toBeUndefined();

    // Shown again it is read again (nothing was kept), and closing the panel drops it too.
    await user.click(screen.getByRole('button', { name: t('evidence.sensitive.show') }));
    expect(await screen.findByText('parola: Gizli-9f3a')).toBeTruthy();
    expect(server.requested(content('ev-secret-log')).length).toBe(2);
    // Evidence that is not sensitive stays cached as before (a file is written once).
    await user.click(row('ev-plain-log'));
    expect(await screen.findByText('sıradan kayıt')).toBeTruthy();
    expect(cached()).not.toContain('Gizli-9f3a');
    unmount();
    expect(cached()).not.toContain('Gizli-9f3a');
    expect(cached()).toContain('sıradan kayıt');
  });

  it('goes to the related step, the related test and the API inspector', async () => {
    serveRun([evidence('ev-http', 'http_exchange')]);
    server.serve({ [content('ev-http')]: () => file('{}', 'application/json') });
    const { user, panels } = mount({ runId: 'run-1', evidenceId: 'ev-http' });

    await user.click(
      await screen.findByRole('button', {
        name: t('evidence.stepNamed', { n: 3, title: 'Giriş düğmesine tıkla' }),
      }),
    );
    await user.click(
      screen.getByRole('button', {
        name: t('evidence.caseNamed', { title: 'Geçerli bilgilerle giriş' }),
      }),
    );
    await user.click(screen.getByRole('button', { name: t('evidence.openInApi') }));
    expect(panels()).toEqual([
      { kind: 'execution_timeline', target: { runId: 'run-1', stepId: 'step-1' } },
      { kind: 'test_matrix', target: { runId: 'run-1', caseId: 'case-1' } },
      { kind: 'api_inspector', target: { runId: 'run-1', evidenceId: 'ev-http' } },
    ]);
  });

  it('filters the list by type', async () => {
    serveRun([evidence('ev-1', 'screenshot'), evidence('ev-2', 'console')]);
    const { user } = mount();
    await screen.findByTestId('evidence-list');

    await user.click(screen.getByTestId('evidence-type-filter'));
    await user.click(await screen.findByRole('option', { name: t('evidence.type.console') }));
    const buttons = within(screen.getByTestId('evidence-list')).getAllByRole('button');
    expect(buttons.map((button) => button.getAttribute('data-evidence'))).toEqual(['ev-2']);
  });

  it('finds its run from the evidence alone, and follows a new target', async () => {
    serveRun([evidence('ev-1', 'log'), evidence('ev-2', 'summary')]);
    server.serve({
      '/api/evidence/ev-1': () => json(evidence('ev-1', 'log')),
      [content('ev-1')]: () => file('günlük satırı', 'text/plain'),
      [content('ev-2')]: () => file('özet metni', 'text/plain'),
    });
    const { retarget } = mount({ evidenceId: 'ev-1' });

    expect(await screen.findByText('günlük satırı')).toBeTruthy();
    retarget({ runId: 'run-1', evidenceId: 'ev-2' });
    expect(await screen.findByText('özet metni')).toBeTruthy();
    expect(screen.getByTestId('evidence-detail').getAttribute('data-evidence')).toBe('ev-2');
  });

  it('says so when the evidence it points at does not exist', async () => {
    serveRun([evidence('ev-1', 'log')]);
    mount({ runId: 'run-1', evidenceId: 'ev-yok' });
    expect((await screen.findByTestId('evidence-not-found')).textContent).toBe(
      t('evidence.notFound'),
    );
  });

  it('says there is no evidence yet', async () => {
    serveRun([]);
    mount();
    expect(await screen.findByText(t('evidence.empty'))).toBeTruthy();
  });
});

describe('shared helpers', () => {
  it('formats sizes and durations in the unit a person reads', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2 kB');
    expect(formatBytes(1_440_000)).toBe('1,4 MB');
    expect(formatMs(42)).toBe('42 ms');
    expect(formatMs(1250)).toBe('1,25 sn');
  });

  it('keeps one panel of a kind and points it at the new target', () => {
    const store = createWorkspaceStore();
    const first = showRunPanel(store, 'evidence_viewer', 'run-1', { evidenceId: 'ev-1' });
    const second = showRunPanel(store, 'evidence_viewer', 'run-1', { evidenceId: 'ev-2' });
    showRunPanel(store, 'execution_timeline', 'run-1', { stepId: 'step-1' });
    expect(second).toBe(first);
    const { layout } = store.getState();
    expect(layout.panels.map((panel) => [panel.kind, panel.target])).toEqual([
      ['evidence_viewer', { runId: 'run-1', evidenceId: 'ev-2' }],
      ['execution_timeline', { runId: 'run-1', stepId: 'step-1' }],
    ]);
    showRunPanel(store, 'evidence_viewer', 'run-1', { evidenceId: 'ev-2' });
    expect(store.getState().layout.activePanelId).toBe(first);
    expect(store.getState().layout.mode).toBe('split');
  });
});
