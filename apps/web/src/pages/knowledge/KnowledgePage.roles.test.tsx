import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { knowledgeApi } from '../../api/knowledge';
import { knowledgeGatewayApi } from '../../api/knowledgeGateway';
import { ToastProvider, TooltipProvider } from '../../ds';
import { knowledgeDocument, knowledgeHealth, knowledgeList } from '../../test/knowledge';
import {
  bankList,
  bankStates,
  gatewayStatus,
  knowledgeSettings,
  skillSetting,
} from '../../test/knowledgeGateway';
import { asRole, resetRole, WRITER_KINDS, type RoleKind } from '../../test/roles';
import KnowledgePage from './KnowledgePage';

async function mount(kind: RoleKind, tab: string, sources = knowledgeList()) {
  asRole(kind);
  vi.spyOn(knowledgeApi, 'health').mockResolvedValue(knowledgeHealth());
  vi.spyOn(knowledgeApi.sources, 'list').mockResolvedValue(sources);
  vi.spyOn(knowledgeApi.runs, 'list').mockResolvedValue({ items: [] });
  vi.spyOn(knowledgeApi.documents, 'list').mockResolvedValue({
    items: [knowledgeDocument()],
    next: null,
  });
  vi.spyOn(knowledgeGatewayApi, 'status').mockResolvedValue(gatewayStatus());
  vi.spyOn(knowledgeGatewayApi, 'bankStates').mockResolvedValue(bankStates());
  vi.spyOn(knowledgeGatewayApi, 'banks').mockResolvedValue(bankList());
  vi.spyOn(knowledgeGatewayApi.settings, 'get').mockResolvedValue(knowledgeSettings());
  vi.spyOn(knowledgeGatewayApi.skills, 'list').mockResolvedValue({ items: [skillSetting()] });
  const root = createRootRoute({
    component: () => (
      <TooltipProvider>
        <ToastProvider closeLabel="Kapat">
          <Outlet />
        </ToastProvider>
      </TooltipProvider>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/knowledge', component: KnowledgePage }),
      createRoute({ getParentRoute: () => root, path: '/' }),
    ]),
    history: createMemoryHistory({ initialEntries: [`/knowledge?tab=${tab}`] }),
  });
  await act(async () => {
    render(<RouterProvider router={router} />);
    await router.load();
  });
}

const SOURCE_CONTROLS = [
  'knowledge-source-edit',
  'knowledge-source-remove',
  'knowledge-source-preview',
  'knowledge-source-enabled',
];

afterEach(() => {
  vi.restoreAllMocks();
  resetRole();
});

describe('K-429: /knowledge by role', () => {
  it('a Test mühendisi reads the sources: nothing adds, edits, removes or syncs; one note', async () => {
    await mount('tester', 'sources');
    const list = await screen.findByTestId('knowledge-source-list');
    expect(within(list).getByTestId('knowledge-source-status')).toBeTruthy();
    for (const id of [...SOURCE_CONTROLS, 'knowledge-add-source'])
      expect(screen.queryByTestId(id)).toBeNull();
    expect(screen.getAllByTestId('shared-read-only')).toHaveLength(1);
    expect(screen.getByTestId('shared-read-only').textContent).toBe('Değişikliği yönetici yapar.');
  });

  it('a Test mühendisi with no source yet is not offered to add one', async () => {
    await mount('tester', 'sources', knowledgeList([]));
    expect(await screen.findByTestId('knowledge-empty')).toBeTruthy();
    expect(screen.queryByTestId('knowledge-add-source')).toBeNull();
    expect(screen.getAllByTestId('shared-read-only')).toHaveLength(1);
  });

  it('a Test mühendisi reads the settings: every field is locked and nothing saves', async () => {
    await mount('tester', 'settings');
    const defaults = await screen.findByTestId('knowledge-settings-defaults');
    expect(screen.queryByTestId('knowledge-settings-save')).toBeNull();
    expect(screen.queryByTestId('knowledge-settings-reset')).toBeNull();
    const fields = [...defaults.querySelectorAll<HTMLInputElement>('input, textarea, select')];
    expect(fields.length).toBeGreaterThan(0);
    expect(
      fields.filter((field) => !field.matches(':disabled')).map((f) => f.dataset.testid),
    ).toEqual([]);
    // A skill's mode is read as text, not chosen.
    expect(await screen.findByTestId('knowledge-settings-skill-mode-text')).toBeTruthy();
    expect(screen.queryByTestId('knowledge-settings-skill-mode')).toBeNull();
    expect(screen.queryByTestId('knowledge-profile-declare')).toBeNull();
    expect(screen.getAllByTestId('shared-read-only')).toHaveLength(1);
  });

  it.each(WRITER_KINDS)('%s: the sources with every control, no note, as before', async (kind) => {
    await mount(kind, 'sources');
    await screen.findByTestId('knowledge-source-list');
    for (const id of SOURCE_CONTROLS) expect(screen.getByTestId(id)).toBeTruthy();
    expect(screen.queryByTestId('shared-read-only')).toBeNull();
  });

  it.each(WRITER_KINDS)('%s: an empty list offers to add a source, as before', async (kind) => {
    await mount(kind, 'sources', knowledgeList([]));
    expect((await screen.findAllByTestId('knowledge-add-source')).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('shared-read-only')).toBeNull();
  });

  it.each(WRITER_KINDS)('%s: the settings are edited and saved, as before', async (kind) => {
    await mount(kind, 'settings');
    const defaults = await screen.findByTestId('knowledge-settings-defaults');
    expect(screen.getByTestId('knowledge-settings-save')).toBeTruthy();
    expect(
      [...defaults.querySelectorAll<HTMLInputElement>('input, textarea')].some(
        (field) => !field.matches(':disabled'),
      ),
    ).toBe(true);
    expect(await screen.findByTestId('knowledge-settings-skill-mode')).toBeTruthy();
    expect(screen.queryByTestId('knowledge-settings-skill-mode-text')).toBeNull();
    expect(screen.queryByTestId('shared-read-only')).toBeNull();
  });
});
