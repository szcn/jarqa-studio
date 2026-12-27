import type { Assertion, Evidence, HttpExchangeContent, WorkspacePanel } from '@studio/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { queryClient } from '../../../api/queries';
import { t } from '../../../i18n';
import { json } from '../../../test/fetch';
import {
  assertion,
  evidence,
  failedHttpExchangeContent,
  httpExchangeContent,
  TARGET_URL,
} from '../../../test/runs';
import { formatMs } from '../evidence/shared';
import { gone, mountPanel, installFakeServer } from '../evidence/testing';
import ApiInspectorPanel, { statusClass } from './ApiInspectorPanel';

const server = installFakeServer();
const content = (id: string) => `/api/evidence/${id}/content`;

const exchange = (
  id: string,
  method: string,
  path: string,
  status: number | null,
  over: Partial<Evidence> = {},
) =>
  evidence(id, 'http_exchange', {
    title: `${method} ${path}`,
    stepId: `step-${id}`,
    metadata: { method, url: `${TARGET_URL}${path}`, status, durationMs: 42 },
    ...over,
  });

function serveRun(
  items: Evidence[],
  contents: Record<string, HttpExchangeContent> = {},
  assertions: Assertion[] = [],
) {
  server.serve({
    '/api/test-runs/run-1/evidence': (url) =>
      json({ items: items.filter((item) => item.type === url.searchParams.get('type')) }),
    '/api/test-runs/run-1/assertions': () => json({ items: assertions, hasMore: false }),
  });
  for (const [id, body] of Object.entries(contents)) {
    server.serve({ [content(id)]: () => json(body) });
  }
}

const mount = (target: WorkspacePanel['target'] = { runId: 'run-1' }) =>
  mountPanel(ApiInspectorPanel, 'api_inspector', target);

const listed = () =>
  within(screen.getByTestId('api-list'))
    .getAllByRole('button')
    .map((button) => button.getAttribute('data-evidence'));

const ITEMS = [
  exchange('ev-a', 'GET', '/api/listings?page=1', 200),
  exchange('ev-b', 'POST', '/api/favorites', 401),
  exchange('ev-c', 'GET', '/api/health', 404),
  exchange('ev-d', 'GET', '/api/yavas', null),
];

describe('API inspector panel', () => {
  it('says so when it has no target, and when the run sent no request', async () => {
    mount({});
    expect(screen.getByText(t('apiInspector.noTarget'))).toBeTruthy();
    expect(server.requests()).toEqual([]);
  });

  it('says the run has no HTTP request yet', async () => {
    serveRun([evidence('ev-1', 'screenshot')]);
    mount();
    expect(await screen.findByText(t('apiInspector.empty'))).toBeTruthy();
  });

  it('lists the exchanges from their metadata without reading any file', async () => {
    serveRun(ITEMS);
    mount();

    const list = await screen.findByTestId('api-list');
    const [first, , , last] = within(list).getAllByRole('button');
    expect(first!.textContent).toContain('GET');
    expect(first!.textContent).toContain('200');
    expect(first!.textContent).toContain('/api/listings?page=1');
    expect(first!.textContent).toContain(formatMs(42));
    expect(first!.getAttribute('title')).toBe(`${TARGET_URL}/api/listings?page=1`);
    expect(last!.textContent).toContain(t('apiInspector.noResponse'));
    expect(server.requested('/api/test-runs/run-1/evidence')).toEqual([
      '/api/test-runs/run-1/evidence?type=http_exchange&limit=200',
    ]);
    expect(server.requests().some((request) => request.includes('/content'))).toBe(false);
    expect(screen.getByText(t('apiInspector.selectHint'))).toBeTruthy();
  });

  it('filters by method and by status class', async () => {
    serveRun(ITEMS);
    const { user } = mount();
    await screen.findByTestId('api-list');

    await user.click(screen.getByTestId('api-method-filter'));
    await user.click(await screen.findByRole('option', { name: 'GET' }));
    expect(listed()).toEqual(['ev-a', 'ev-c', 'ev-d']);

    await user.click(screen.getByTestId('api-status-filter'));
    await user.click(await screen.findByRole('option', { name: '4xx' }));
    expect(listed()).toEqual(['ev-c']);

    await user.click(screen.getByTestId('api-status-filter'));
    await user.click(
      await screen.findByRole('option', { name: t('apiInspector.filter.status.none') }),
    );
    expect(listed()).toEqual(['ev-d']);

    await user.click(screen.getByTestId('api-method-filter'));
    await user.click(await screen.findByRole('option', { name: 'POST' }));
    expect(screen.getByText(t('apiInspector.filter.none'))).toBeTruthy();
  });

  it('shows the request and the answer, with the JSON body indented', async () => {
    serveRun(ITEMS, {
      'ev-b': httpExchangeContent({
        request: {
          method: 'POST',
          url: `${TARGET_URL}/api/favorites`,
          headers: { 'content-type': 'application/json' },
          body: '{"listingId":7}',
        },
        response: {
          status: 401,
          statusText: 'Unauthorized',
          headers: { 'content-type': 'application/json' },
          body: '{"error":{"code":"unauthorized"}}',
          sizeBytes: 33,
          truncated: false,
        },
        durationMs: 18,
      }),
    });
    const { user } = mount();
    await user.click(
      (await within(await screen.findByTestId('api-list')).findAllByRole('button'))[1]!,
    );

    const request = await screen.findByTestId('api-request');
    expect(request.textContent).toContain('POST');
    expect(request.textContent).toContain(`${TARGET_URL}/api/favorites`);
    expect(request.querySelector('code')!.textContent).toBe(
      JSON.stringify({ listingId: 7 }, null, 2),
    );
    const response = screen.getByTestId('api-response');
    expect(screen.getByTestId('api-status').textContent).toBe('401Unauthorized');
    expect(response.textContent).toContain(formatMs(18));
    expect(response.querySelector('code')!.textContent).toBe(
      JSON.stringify({ error: { code: 'unauthorized' } }, null, 2),
    );
    expect(within(response).getByRole('table').textContent).toContain('content-type');
  });

  it('keeps masked headers and fields masked, and says they are', async () => {
    const MASK = '••••••';
    serveRun(ITEMS, {
      'ev-a': httpExchangeContent({
        request: {
          method: 'POST',
          url: `${TARGET_URL}/api/login`,
          headers: { authorization: MASK, cookie: MASK },
          body: `{"email":"ayse@example.test","password":"${MASK}"}`,
        },
        response: {
          status: 200,
          statusText: 'OK',
          headers: { 'set-cookie': MASK },
          body: `{"token":"${MASK}"}`,
          sizeBytes: 20,
          truncated: false,
        },
      }),
    });
    mount({ runId: 'run-1', evidenceId: 'ev-a' });

    const request = await screen.findByTestId('api-request');
    const headers = within(request).getByRole('table');
    expect(within(headers).getByRole('row', { name: /authorization/ }).textContent).toBe(
      `authorization${MASK}`,
    );
    expect(request.querySelector('code')!.textContent).toContain(`"password": "${MASK}"`);
    expect(screen.getByTestId('api-response').querySelector('code')!.textContent).toContain(
      `"token": "${MASK}"`,
    );
    expect(screen.getByTestId('api-masked-note').textContent).toBe(t('apiInspector.masked'));
    // Nothing on the panel offers to reveal a masked value.
    expect(screen.queryByRole('button', { name: /göster|aç$/i })).toBeNull();
  });

  it('shows an exchange that got no answer with its reason, not as a response', async () => {
    serveRun(ITEMS, { 'ev-d': failedHttpExchangeContent('timeout') });
    mount({ runId: 'run-1', evidenceId: 'ev-d' });

    expect((await screen.findByTestId('api-status')).textContent).toBe(
      t('apiInspector.noResponse'),
    );
    const failure = screen.getByTestId('api-failure');
    expect(failure.textContent).toContain(t('apiInspector.failure.timeout'));
    expect(failure.textContent).toContain('Yanıt gelmedi');
    expect(within(screen.getByTestId('api-response')).queryByRole('table')).toBeNull();
  });

  it('says a body was cut, is not text, or is absent', async () => {
    serveRun(ITEMS, {
      'ev-a': httpExchangeContent({
        response: {
          status: 200,
          statusText: 'OK',
          headers: {},
          body: '{"items":[{"id":1',
          sizeBytes: 900_000,
          truncated: true,
        },
      }),
      'ev-c': httpExchangeContent({
        response: {
          status: 200,
          statusText: 'OK',
          headers: {},
          body: null,
          sizeBytes: 2048,
          truncated: false,
        },
      }),
    });
    const { user } = mount({ runId: 'run-1', evidenceId: 'ev-a' });

    expect((await screen.findByTestId('api-truncated')).textContent).toBe(
      t('apiInspector.truncated'),
    );
    // A cut body is not valid JSON: it is shown as it is.
    expect(screen.getByTestId('api-response').querySelector('code')!.textContent).toBe(
      '{"items":[{"id":1',
    );
    expect(within(screen.getByTestId('api-response')).getByText(t('apiInspector.noHeaders')));
    expect(within(screen.getByTestId('api-request')).getByText(t('apiInspector.noBody')));

    await user.click(within(screen.getByTestId('api-list')).getAllByRole('button')[2]!);
    expect(await screen.findByText(t('apiInspector.binaryBody'))).toBeTruthy();
  });

  it('shows the assertions the server made on that request', async () => {
    serveRun(ITEMS, { 'ev-c': httpExchangeContent() }, [
      assertion('as-1', {
        stepId: 'step-ev-c',
        type: 'api.status',
        description: 'Durum 404',
        expected: 404,
        actual: 200,
        status: 'failed',
      }),
      assertion('as-2', { stepId: 'step-ev-a', description: 'Başka isteğin doğrulaması' }),
    ]);
    mount({ runId: 'run-1', evidenceId: 'ev-c' });

    const list = await screen.findByTestId('api-assertions');
    expect(within(list).getAllByRole('listitem').length).toBe(1);
    expect(within(list).getByText('Durum 404')).toBeTruthy();
    expect(within(list).getByTestId('assertion-status').textContent).toBe(
      t('matrix.status.failed'),
    );
    expect(screen.queryByText('Başka isteğin doğrulaması')).toBeNull();
  });

  it('opens on the request of the step it points at, and goes to that step', async () => {
    serveRun(ITEMS, { 'ev-b': httpExchangeContent() });
    const { user, panels } = mount({ runId: 'run-1', stepId: 'step-ev-b' });

    const detail = await screen.findByTestId('api-exchange');
    expect(detail.getAttribute('data-evidence')).toBe('ev-b');
    expect(await screen.findByText(t('apiInspector.noAssertions'))).toBeTruthy();
    await user.click(within(detail).getByRole('button', { name: t('evidence.relatedStep') }));
    expect(panels()).toEqual([
      { kind: 'execution_timeline', target: { runId: 'run-1', stepId: 'step-ev-b' } },
    ]);
  });

  it('reads a sensitive exchange only when asked and forgets it when it is hidden or left', async () => {
    serveRun([exchange('ev-s', 'POST', '/api/login', 200, { sensitive: true }), ITEMS[0]!], {
      'ev-s': httpExchangeContent({
        response: {
          status: 200,
          statusText: 'OK',
          headers: {},
          body: '{"token":"Gizli-9f3a"}',
          sizeBytes: 22,
          truncated: false,
        },
      }),
      'ev-a': httpExchangeContent(),
    });
    const cached = () =>
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state),
      );
    const { user } = mount({ runId: 'run-1', evidenceId: 'ev-s' });

    await user.click(await screen.findByTestId('evidence-sensitive-show'));
    await screen.findByTestId('exchange-sensitive-hide');
    await waitFor(() => expect(cached()).toContain('Gizli-9f3a'));

    await user.click(screen.getByTestId('exchange-sensitive-hide'));
    expect(screen.getByTestId('evidence-sensitive-gate')).toBeTruthy();
    expect(cached()).not.toContain('Gizli-9f3a');
    expect(document.body.textContent).not.toContain('Gizli-9f3a');

    // Shown again, then another request is selected: nothing of it stays behind.
    await user.click(screen.getByTestId('evidence-sensitive-show'));
    await waitFor(() => expect(cached()).toContain('Gizli-9f3a'));
    expect(server.requested(content('ev-s')).length).toBe(2);
    await user.click(
      within(screen.getByTestId('api-list'))
        .getAllByRole('button')
        .find((button) => button.getAttribute('data-evidence') === 'ev-a')!,
    );
    await waitFor(() => expect(cached()).not.toContain('Gizli-9f3a'));
  });

  it('shows "the file is gone" for a 410, and a missing exchange of the run', async () => {
    serveRun(ITEMS);
    server.serve({ [content('ev-a')]: gone });
    const { retarget } = mount({ runId: 'run-1', evidenceId: 'ev-a' });

    expect(await screen.findByTestId('evidence-gone')).toBeTruthy();
    retarget({ runId: 'run-1', evidenceId: 'ev-yok' });
    expect((await screen.findByTestId('api-not-found')).textContent).toBe(
      t('apiInspector.notFound'),
    );
  });
});

describe('statusClass', () => {
  it('groups status codes, and keeps "no answer" apart', () => {
    expect(statusClass(200)).toBe('2xx');
    expect(statusClass(304)).toBe('3xx');
    expect(statusClass(404)).toBe('4xx');
    expect(statusClass(503)).toBe('5xx');
    expect(statusClass(null)).toBe('none');
    expect(statusClass(101)).toBeNull();
  });
});

describe('API step at a glance', () => {
  it('shows the request, status, duration and how its assertions ended in one place', async () => {
    serveRun(ITEMS, { 'ev-b': httpExchangeContent() }, [
      assertion('as-1', { stepId: 'step-ev-b', status: 'passed' }),
      assertion('as-2', { stepId: 'step-ev-b', status: 'failed', failureReason: 'x' }),
      assertion('as-3', { stepId: 'step-ev-a', status: 'failed' }),
    ]);
    mount({ runId: 'run-1', evidenceId: 'ev-b' });

    const summary = await screen.findByTestId('api-step-summary');
    expect(summary.textContent).toContain('POST');
    expect(summary.textContent).toContain('/api/favorites');
    expect(summary.textContent).toContain('401');
    expect(screen.getByTestId('api-step-duration').textContent).toBe(formatMs(42));
    // Only the assertions of the SAME step are counted.
    const verdict = screen.getByTestId('api-step-verdict');
    await vi.waitFor(() => expect(verdict.getAttribute('data-total')).toBe('2'));
    expect(verdict.getAttribute('data-failed')).toBe('1');
    expect(verdict.textContent).toContain(t('matrix.counts', { passed: 1, total: 2 }));
    expect(screen.getByTestId('api-step').contains(summary)).toBe(true);
    expect(await screen.findByTestId('api-request')).toBeTruthy();
  });

  it('draws a very long body 200 kB at a time', async () => {
    const body = `${'x'.repeat(99)}\n`.repeat(4000);
    serveRun(ITEMS, {
      'ev-a': httpExchangeContent({
        response: {
          status: 200,
          statusText: 'OK',
          headers: {},
          body,
          sizeBytes: body.length,
          truncated: false,
        },
      }),
    });
    const { user } = mount({ runId: 'run-1', evidenceId: 'ev-a' });
    const response = await screen.findByTestId('api-response');
    const view = within(response).getByTestId('large-text');
    expect(view.querySelector('pre')!.textContent!.length).toBe(200_000);
    expect(view.getAttribute('data-rest')).toBe('200000');
    await user.click(within(response).getByTestId('large-text-more'));
    expect(view.getAttribute('data-rest')).toBe('0');
  });
});
