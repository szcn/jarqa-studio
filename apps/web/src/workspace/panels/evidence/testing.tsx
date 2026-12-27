import type { WorkspacePanel, WorkspacePanelKind } from '@studio/contracts';
import { render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentType } from 'react';
import { afterEach, beforeEach, vi } from 'vitest';
import { queryClient } from '../../../api/queries';
import { initialConnectionState } from '../../../connection/machine';
import { useConnection } from '../../../connection/monitor';
import { TooltipProvider } from '../../../ds';
import { apiError, fakeFetch } from '../../../test/fetch';
import type { PanelDefinition, WorkspacePanelProps } from '../../registry';
import { createWorkspaceStore, WorkspaceStoreContext } from '../../store';

/** Test helpers only: a fake server and a mount for the matrix, evidence and API panels. */

type Route = (url: URL) => Response;

export interface FakeServer {
  /** Answers `GET <path>` (path without query) from now on. */
  serve(table: Record<string, Route>): void;
  /** Every request so far as `path?query`. */
  requests(): string[];
  /** Requests whose path is exactly `path`. */
  requested(path: string): string[];
}

/** Installs a fake `fetch` for each test of the calling file; unknown paths answer 404. */
export function installFakeServer(): FakeServer {
  let routes: Record<string, Route> = {};
  let seen: string[] = [];
  beforeEach(() => {
    routes = {};
    seen = [];
    vi.stubGlobal(
      'fetch',
      fakeFetch((url) => {
        const parsed = new URL(url, 'http://studio.test');
        seen.push(`${parsed.pathname}${parsed.search}`);
        const answer = routes[parsed.pathname]?.(parsed) ?? apiError(404, 'not_found');
        return sliced(answer, parsed);
      }),
    );
    queryClient.clear();
    useConnection.setState({ ...initialConnectionState, health: 'ok', socket: 'open' });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
    useConnection.setState(initialConnectionState);
  });
  return {
    serve: (table) => {
      routes = { ...routes, ...table };
    },
    requests: () => [...seen],
    requested: (path) => seen.filter((entry) => entry.split('?', 1)[0] === path),
  };
}

const FILES = new WeakMap<Response, { body: string; mediaType: string; sensitive: boolean }>();

/**
 * A file answer of the evidence content route. Asked for with `offset` or `limit` it answers
 * as the server does: a text file as an `EvidenceContentSlice` (byte offsets, never cutting a
 * character), a `sensitive` file or one that is not text with 415.
 */
export const file = (body: string, mediaType: string, options: { sensitive?: boolean } = {}) => {
  const response = new Response(body, { status: 200, headers: { 'content-type': mediaType } });
  FILES.set(response, { body, mediaType, sensitive: options.sensitive === true });
  return response;
};

function sliced(answer: Response, url: URL): Response {
  const stored = FILES.get(answer);
  if (stored === undefined) return answer;
  if (!url.searchParams.has('offset') && !url.searchParams.has('limit')) return answer;
  const type = stored.mediaType.split(';', 1)[0]!.trim();
  if (stored.sensitive || !(type === 'application/json' || type.startsWith('text/'))) {
    return apiError(415, 'unsupported_media_type');
  }
  const bytes = new TextEncoder().encode(stored.body);
  const offset = Number(url.searchParams.get('offset') ?? 0);
  let end = Math.min(bytes.length, offset + Number(url.searchParams.get('limit') ?? 65_536));
  // Forward to the end of the character the border falls in.
  while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end += 1;
  return new Response(
    JSON.stringify({
      evidenceId: url.pathname.split('/')[3],
      mediaType: type,
      offset,
      length: end - offset,
      totalBytes: bytes.length,
      nextOffset: end < bytes.length ? end : null,
      hasMore: end < bytes.length,
      text: new TextDecoder().decode(bytes.slice(offset, end)),
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

/** 410: the file was removed by retention. */
export const gone = () => apiError(410, 'not_found');

export function mountPanel(
  Panel: ComponentType<WorkspacePanelProps>,
  kind: WorkspacePanelKind,
  target: WorkspacePanel['target'],
) {
  const store = createWorkspaceStore();
  const panel: WorkspacePanel = { id: 'p1', kind, pinned: false, target };
  // The panels do not read their definition; the registry (every panel) stays out of the test.
  const definition = { kind } as PanelDefinition;
  const view = render(
    <TooltipProvider>
      <WorkspaceStoreContext value={store}>
        <Panel panel={panel} definition={definition} />
      </WorkspaceStoreContext>
    </TooltipProvider>,
  );
  const retarget = (next: WorkspacePanel['target']) =>
    view.rerender(
      <TooltipProvider>
        <WorkspaceStoreContext value={store}>
          <Panel panel={{ ...panel, target: next }} definition={definition} />
        </WorkspaceStoreContext>
      </TooltipProvider>,
    );
  const panels = () =>
    store.getState().layout.panels.map((item) => ({ kind: item.kind, target: item.target }));
  return { user: userEvent.setup(), store, retarget, panels, unmount: view.unmount };
}
