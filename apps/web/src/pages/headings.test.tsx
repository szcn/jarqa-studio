import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryClient } from '../api/queries';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { ToastProvider, TooltipProvider } from '../ds';
import { t } from '../i18n';
import { router as appRouter } from '../router';
import { resetChat } from '../test/chat';
import { apiError } from '../test/fetch';

/**
 * K-451: the top bar that named the page is gone, so every page names itself: exactly one
 * `h1`, and a drawn one (not a screen-reader-only heading). This walks the application's own
 * route list, so a new route is checked without being added here.
 */
const PARAMS: Record<string, string> = {
  $conversationId: 'c-1',
  $agentId: 'ajan-1',
  $name: 'skill-1',
  $runId: 'run-1',
  $otherId: 'run-2',
};
const paths = Object.keys(appRouter.routesByPath)
  .map((path) =>
    path
      .split('/')
      .map((part) => PARAMS[part] ?? part)
      .join('/'),
  )
  .sort();

function atWidth(width: number) {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query) =>
      ({
        matches:
          query === '(min-width: 48rem)'
            ? width >= 768
            : query === '(min-width: 64rem)'
              ? width >= 1024
              : false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
}

async function open(path: string) {
  const router = createRouter({
    routeTree: appRouter.routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    defaultPreload: false,
  });
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(
      <TooltipProvider>
        <ToastProvider closeLabel={t('common.close')}>
          <RouterProvider router={router} />
        </ToastProvider>
      </TooltipProvider>,
    );
    await router.load();
  });
  return view;
}

/** Drawn: neither the heading nor anything around it is the screen-reader-only utility. */
const drawn = (heading: Element) =>
  heading.closest('[class~="sr-only"], [class*=":sr-only"], [hidden], [aria-hidden="true"]') ===
  null;

async function oneVisibleHeading(path: string) {
  const { container, unmount } = await open(path);
  await waitFor(() => expect(container.querySelectorAll('h1'), `h1 of ${path}`).toHaveLength(1), {
    timeout: 4000,
  });
  const heading = container.querySelector('h1')!;
  expect(heading.textContent?.trim(), `text of the h1 of ${path}`).not.toBe('');
  expect(drawn(heading), `the h1 of ${path} is drawn`).toBe(true);
  // It is in the page, not in the shell.
  expect(heading.closest('main'), `the h1 of ${path} is in the page`).not.toBeNull();
  unmount();
}

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  resetChat();
});
afterEach(() => {
  resetChat();
  queryClient.clear();
  useConnection.setState(initialConnectionState);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('K-451: every page has one visible h1', () => {
  it('the walk covers the product pages, the detail pages and the development pages', () => {
    expect(paths).toEqual(
      expect.arrayContaining([
        '/',
        '/agents',
        '/agents/ajan-1',
        '/c/c-1',
        '/chats',
        '/connections',
        '/environments',
        '/knowledge',
        '/reports',
        '/runs',
        '/runs/run-1',
        '/runs/run-1/compare/run-2',
        '/runs/run-1/report',
        '/settings',
        '/skills',
        '/skills/skill-1',
      ]),
    );
    expect(paths.every((path) => !path.includes('$'))).toBe(true);
  });

  for (const width of [1440, 390]) {
    it.each([...paths, '/boyle-bir-sayfa-yok'])(
      `${width} px, server unreachable: %s`,
      async (path) => {
        atWidth(width);
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => {
            throw new TypeError('Failed to fetch');
          }),
        );
        await oneVisibleHeading(path);
      },
    );
  }

  it.each(paths)('1440 px, the server knows nothing by that name (404): %s', async (path) => {
    atWidth(1440);
    useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-h1' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => apiError(404, 'not_found')),
    );
    await oneVisibleHeading(path);
  });
});
