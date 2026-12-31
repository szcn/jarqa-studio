import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import { knowledgeApi } from '../../api/knowledge';
import { knowledgeGatewayApi, knowledgeGatewayKeys } from '../../api/knowledgeGateway';
import { knowledgeKeys } from '../../api/knowledgeQueries';
import { queryClient } from '../../api/queries';
import { initialConnectionState } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { ToastProvider, TooltipProvider } from '../../ds';
import { t } from '../../i18n';
import {
  knowledgeDocument,
  knowledgeHealth,
  knowledgeList,
  knowledgePlan,
  knowledgeRun,
  knowledgeSource,
  SOURCE_ID,
} from '../../test/knowledge';
import {
  attachedBank,
  bankList,
  bankStates,
  exploreResponse,
  gatewayDocument,
  gatewayStatus,
  knowledgeSettings,
  permittedBank,
  reflectResponse,
  skillSetting,
} from '../../test/knowledgeGateway';
import KnowledgePage from './KnowledgePage';

const OFF = {
  ...knowledgeHealth(),
  enabled: false,
  status: 'unknown' as const,
  reachable: false,
  version: null,
  profile: null,
};
const refusal = (message: string) =>
  new ApiClientError('api', message, {
    status: 409,
    code: 'knowledge_profile_refused',
    serverCode: 'knowledge_profile_refused',
  });

/**
 * The page in a memory router at `path` (the sources section unless said otherwise: most of
 * these tests act on a source card).
 */
async function mount(
  over: {
    health?: typeof OFF | ReturnType<typeof knowledgeHealth>;
    path?: string;
    sources?: ReturnType<typeof knowledgeList>;
    gatewayStatus?: ReturnType<typeof gatewayStatus>;
  } = {},
) {
  const spies = {
    health: vi.spyOn(knowledgeApi, 'health').mockResolvedValue(over.health ?? knowledgeHealth()),
    sources: vi
      .spyOn(knowledgeApi.sources, 'list')
      .mockResolvedValue(over.sources ?? knowledgeList()),
    runs: vi.spyOn(knowledgeApi.runs, 'list').mockResolvedValue({ items: [] }),
    documents: vi
      .spyOn(knowledgeApi.documents, 'list')
      .mockResolvedValue({ items: [knowledgeDocument()], next: null }),
    content: vi.spyOn(knowledgeApi.documents, 'content').mockResolvedValue({
      documentId: 'markdown/favoriler/kurallar.md',
      bank: 'jqs-kb-favoriler',
      text: 'parola: hunter2',
      truncated: false,
    }),
    preview: vi.spyOn(knowledgeApi.sources, 'preview').mockResolvedValue(knowledgePlan()),
    sync: vi.spyOn(knowledgeApi.sources, 'sync').mockResolvedValue(knowledgeRun()),
    update: vi.spyOn(knowledgeApi.sources, 'update'),
    // FAZ 7.4 gateway (no server yet: every route is a spy).
    gatewayStatus: vi
      .spyOn(knowledgeGatewayApi, 'status')
      .mockResolvedValue(over.gatewayStatus ?? gatewayStatus()),
    // The keyed check and the attached banks' counts: their own read.
    bankStates: vi.spyOn(knowledgeGatewayApi, 'bankStates').mockResolvedValue(bankStates()),
    banks: vi.spyOn(knowledgeGatewayApi, 'banks').mockResolvedValue(bankList()),
    settings: vi.spyOn(knowledgeGatewayApi.settings, 'get').mockResolvedValue(knowledgeSettings()),
    saveSettings: vi.spyOn(knowledgeGatewayApi.settings, 'update'),
    skills: vi
      .spyOn(knowledgeGatewayApi.skills, 'list')
      .mockResolvedValue({ items: [skillSetting()] }),
    explore: vi.spyOn(knowledgeGatewayApi, 'explore').mockResolvedValue(exploreResponse()),
    reflect: vi.spyOn(knowledgeGatewayApi, 'reflect').mockResolvedValue(reflectResponse()),
    gatewayDocument: vi.spyOn(knowledgeGatewayApi, 'document').mockResolvedValue(gatewayDocument()),
  };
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
    history: createMemoryHistory({ initialEntries: [over.path ?? '/knowledge?tab=sources'] }),
  });
  await act(async () => {
    render(<RouterProvider router={router} />);
    await router.load();
  });
  return { ...spies, router, user: userEvent.setup() };
}

const tabOf = (router: { state: { location: { search: Record<string, unknown> } } }) =>
  router.state.location.search.tab;

beforeEach(() => {
  useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' });
});
afterEach(() => {
  vi.restoreAllMocks();
  queryClient.clear();
  useConnection.setState(initialConnectionState);
});

describe('/knowledge page', () => {
  it('says the module is off and asks for nothing else', async () => {
    const { sources, runs, gatewayStatus: status, settings } = await mount({ health: OFF });
    expect(await screen.findByTestId('knowledge-disabled')).toBeTruthy();
    expect(screen.queryByTestId('knowledge-error')).toBeNull();
    expect(screen.queryByTestId('knowledge-empty')).toBeNull();
    expect(screen.queryByTestId('knowledge-health')).toBeNull();
    expect(sources).not.toHaveBeenCalled();
    expect(runs).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
    expect(settings).not.toHaveBeenCalled();
  });

  it('treats a read refused with knowledge_disabled as "module off", not as an error', async () => {
    const { sources } = await mount();
    sources.mockRejectedValue(
      new ApiClientError('api', 'Şirket bilgisi kapalı', {
        status: 409,
        serverCode: 'knowledge_disabled',
      }),
    );
    expect(await screen.findByTestId('knowledge-disabled')).toBeTruthy();
    expect(screen.queryByTestId('knowledge-error')).toBeNull();
  });

  it('previews, then imports only on "Aktar" and shows the run', async () => {
    const { user, preview, sync, runs } = await mount();
    await user.click(await screen.findByTestId('knowledge-source-preview'));
    expect(preview).toHaveBeenCalledWith(SOURCE_ID);
    const panel = await screen.findByTestId('knowledge-preview');
    expect(within(panel).getByTestId('knowledge-preview-new').textContent).toBe('12');
    // A Markdown source: the inspected files come with the preview.
    expect(screen.getByTestId('knowledge-markdown')).toBeTruthy();
    expect(sync).not.toHaveBeenCalled();
    // From here on the server lists the run it started.
    runs.mockResolvedValue({ items: [knowledgeRun()] });
    await user.click(screen.getByTestId('knowledge-preview-confirm'));
    expect(sync).toHaveBeenCalledWith(SOURCE_ID, { maxDocs: 50 });
    await waitFor(() => expect(screen.queryByTestId('knowledge-preview')).toBeNull());
    expect((await screen.findByTestId('knowledge-sync-progress')).dataset.total).toBe('16');
    expect(screen.getByTestId('knowledge-sync-cancel')).toBeTruthy();
  });

  it("shows the server's reason when the profile refuses the import (409)", async () => {
    const { user, sync, health } = await mount();
    const reason =
      'Bu kaynak yalnız yerel modelle işlenebilir; Hindsight profili doğrulanmış local değil.';
    sync.mockRejectedValue(refusal(reason));
    await user.click(await screen.findByTestId('knowledge-source-preview'));
    await user.click(await screen.findByTestId('knowledge-preview-confirm'));
    const error = await screen.findByTestId('knowledge-preview-start-error');
    expect(error.textContent).toContain(t('knowledge.preview.refusedTitle'));
    expect(error.textContent).toContain(reason);
    // The preview stays; the profile it was made under is read again.
    expect(screen.getByTestId('knowledge-preview')).toBeTruthy();
    await waitFor(() => expect(health.mock.calls.length).toBeGreaterThan(1));
  });

  it('saves a masking switch from the edit dialog with the whole options object and drops a stale preview', async () => {
    const { user, update, sources } = await mount();
    const options = { ...knowledgeSource().options, maskSecrets: true };
    update.mockImplementation(async () => {
      sources.mockResolvedValue(knowledgeList([knowledgeSource({ options })]));
      return knowledgeSource({ options });
    });
    await user.click(await screen.findByTestId('knowledge-source-preview'));
    await screen.findByTestId('knowledge-preview');
    // The card only says the state; the switches are in the edit dialog.
    expect(screen.getByTestId('knowledge-source-mask').textContent).toBe(
      t('knowledge.sources.mask.state.off'),
    );
    expect(screen.queryByTestId('knowledge-edit-mask-secrets')).toBeNull();
    await user.click(screen.getByTestId('knowledge-source-edit'));
    await user.click(await screen.findByTestId('knowledge-edit-mask-secrets'));
    await user.click(screen.getByTestId('knowledge-edit-save'));
    expect(update).toHaveBeenCalledWith(SOURCE_ID, { options });
    await waitFor(() =>
      expect(screen.getByTestId('knowledge-source-mask').textContent).toBe(
        t('knowledge.sources.mask.state.secrets'),
      ),
    );
    expect(screen.queryByTestId('knowledge-edit-form')).toBeNull();
    expect(screen.queryByTestId('knowledge-preview')).toBeNull();
  });

  it('reads a document text only on the click, and forgets it on close', async () => {
    const { user, content, router } = await mount();
    await user.click(await screen.findByTestId('knowledge-source-documents'));
    await screen.findByTestId('knowledge-document-row');
    // "Belgeler" on the card opens that source's documents in their own section.
    expect(tabOf(router)).toBe('documents');
    expect(screen.getByTestId('knowledge-tab-documents').getAttribute('aria-selected')).toBe(
      'true',
    );
    // The table is on screen; no text was asked for.
    expect(content).not.toHaveBeenCalled();
    expect(screen.queryByTestId('knowledge-document-preview')).toBeNull();

    await user.click(screen.getByTestId('knowledge-document-preview-button'));
    expect((await screen.findByTestId('knowledge-document-text')).textContent).toBe(
      'parola: hunter2',
    );
    expect(content).toHaveBeenCalledTimes(1);
    expect(content.mock.calls[0]![0]).toEqual({
      sourceId: SOURCE_ID,
      documentId: 'markdown/favoriler/kurallar.md',
    });

    await user.click(screen.getByTestId('knowledge-preview-close'));
    expect(screen.queryByTestId('knowledge-document-preview')).toBeNull();
    await waitFor(() =>
      expect(queryClient.getQueryCache().findAll({ queryKey: knowledgeKeys.content })).toEqual([]),
    );
    // Opening again asks again: nothing was kept.
    await user.click(screen.getByTestId('knowledge-document-preview-button'));
    await screen.findByTestId('knowledge-document-text');
    expect(content).toHaveBeenCalledTimes(2);
  });

  it('declares the profile in the settings section and folds the answer into the card', async () => {
    const { user, health } = await mount({
      path: '/knowledge?tab=settings',
      health: knowledgeHealth({
        status: 'degraded',
        profile: {
          ...knowledgeHealth().profile!,
          declared: null,
          verified: false,
          active: 'local',
        },
      }),
    });
    const setProfile = vi.spyOn(knowledgeApi, 'setProfile').mockImplementation(async () => {
      health.mockResolvedValue(knowledgeHealth());
      return knowledgeHealth().profile!;
    });
    expect((await screen.findByTestId('knowledge-profile-declared')).dataset.value).toBe('none');
    await user.click(screen.getByTestId('knowledge-profile-declare'));
    expect(setProfile).toHaveBeenCalledWith('local');
    await waitFor(() =>
      expect(screen.getByTestId('knowledge-profile-declared').dataset.value).toBe('local'),
    );
  });

  it('turns a source off with PATCH {enabled}, drops a stale preview, and tells a refusal the shared way', async () => {
    const { user, update, sources } = await mount();
    const off = knowledgeSource({ enabled: false, status: 'access_revoked' });
    update.mockImplementationOnce(async () => {
      sources.mockResolvedValue(knowledgeList([off]));
      return off;
    });
    await user.click(await screen.findByTestId('knowledge-source-preview'));
    await screen.findByTestId('knowledge-preview');
    await user.click(screen.getByTestId('knowledge-source-enabled'));
    expect(update).toHaveBeenCalledWith(SOURCE_ID, { enabled: false });
    await waitFor(() =>
      expect(screen.getByTestId<HTMLInputElement>('knowledge-source-enabled').checked).toBe(false),
    );
    expect(screen.queryByTestId('knowledge-preview')).toBeNull();

    const busy = new ApiClientError('api', 'Bu kaynağın eşitlemesi sürüyor.', {
      status: 409,
      code: 'knowledge_run_active',
      serverCode: 'knowledge_run_active',
    });
    update.mockRejectedValueOnce(busy);
    await user.click(screen.getByTestId('knowledge-source-enabled'));
    const error = await screen.findByTestId('knowledge-action-error');
    expect(error.textContent).toContain(t('knowledge.sources.enabledFailed'));
    expect(error.textContent).toContain('Bu kaynağın eşitlemesi sürüyor.');
    expect(error.textContent).toContain('knowledge_run_active');
  });

  it('edits a source in the dialog and folds the answer into the list', async () => {
    const { user, update, sources } = await mount();
    const renamed = knowledgeSource({ name: 'Favoriler kuralları' });
    update.mockImplementationOnce(async () => {
      sources.mockResolvedValue(knowledgeList([renamed]));
      return renamed;
    });
    await user.click(await screen.findByTestId('knowledge-source-edit'));
    const name = await screen.findByTestId('knowledge-edit-name');
    await user.clear(name);
    await user.type(name, 'Favoriler kuralları');
    await user.click(screen.getByTestId('knowledge-edit-save'));
    expect(update).toHaveBeenCalledWith(SOURCE_ID, { name: 'Favoriler kuralları' });
    await waitFor(() => expect(screen.queryByTestId('knowledge-edit-form')).toBeNull());
    expect(
      screen.getByTestId(`knowledge-source-${SOURCE_ID}`).getAttribute('data-source-name'),
    ).toBe('Favoriler kuralları');
  });
});

describe('/knowledge sections in the address (FAZ 7.4 first step)', () => {
  it('opens on the overview with totals from the source list; a tab names its section in the address', async () => {
    const { user, router, documents, content } = await mount({ path: '/knowledge' });
    const overview = await screen.findByTestId('knowledge-panel-overview');
    expect(screen.getByTestId('knowledge-tab-overview').getAttribute('aria-selected')).toBe('true');
    // The health card (read-only here: the declaration is in the settings) and the totals.
    expect(within(overview).getByTestId('knowledge-health')).toBeTruthy();
    expect(within(overview).queryByTestId('knowledge-profile-declare')).toBeNull();
    expect(within(overview).getByTestId('knowledge-overview-sources').textContent).toBe(
      '1 kaynak · 1 etkin',
    );
    expect(within(overview).getByTestId('knowledge-overview-documents').textContent).toBe('12');
    expect((await within(overview).findByTestId('knowledge-overview-run')).dataset.state).toBe(
      'none',
    );
    expect(screen.queryByTestId('knowledge-source-list')).toBeNull();
    expect(tabOf(router)).toBeUndefined();

    // Keyboard: arrows move along the tabs, Enter opens; the address follows.
    screen.getByTestId('knowledge-tab-overview').focus();
    await user.keyboard('{ArrowRight}{ArrowRight}{ArrowRight}{Enter}');
    await waitFor(() => expect(tabOf(router)).toBe('history'));
    expect(await screen.findByTestId('knowledge-sync-history-empty')).toBeTruthy();
    expect(screen.getByTestId('knowledge-run-errors-empty')).toBeTruthy();

    await user.click(screen.getByTestId('knowledge-tab-sources'));
    await waitFor(() => expect(tabOf(router)).toBe('sources'));
    expect(await screen.findByTestId('knowledge-source-list')).toBeTruthy();
    expect(screen.getByTestId('knowledge-sync-none')).toBeTruthy();

    await user.click(screen.getByTestId('knowledge-tab-explorer'));
    await waitFor(() => expect(tabOf(router)).toBe('explorer'));
    expect(await screen.findByTestId('knowledge-explorer-form')).toBeTruthy();
    expect(screen.queryByTestId('knowledge-explorer-pending')).toBeNull();

    await user.click(screen.getByTestId('knowledge-tab-overview'));
    await waitFor(() => expect(tabOf(router)).toBeUndefined());
    // No section asked for a document list or a document text on its own.
    expect(documents).not.toHaveBeenCalled();
    expect(content).not.toHaveBeenCalled();
  });

  it('opens the section the address names; an unknown one is the overview', async () => {
    await mount({ path: '/knowledge?tab=recall' });
    expect(await screen.findByTestId('knowledge-panel-overview')).toBeTruthy();
  });

  it('lists the first source in the documents section, offers the others, and drops an open text when the section is left', async () => {
    const other = knowledgeSource({
      id: '55555555-5555-4555-8555-555555555555',
      name: 'Favoriler ek notlar',
      bank: 'jqs-kb-ek',
    });
    const { user, sources, documents, content, router } = await mount({
      path: '/knowledge?tab=documents',
    });
    sources.mockResolvedValue(knowledgeList([knowledgeSource(), other]));
    queryClient.setQueryData(knowledgeKeys.sources, knowledgeList([knowledgeSource(), other]));
    await screen.findByTestId('knowledge-document-row');
    expect(documents.mock.calls[0]![0]).toMatchObject({ sourceId: SOURCE_ID });
    expect(screen.getByTestId('knowledge-documents-source').textContent).toContain(
      knowledgeSource().name,
    );

    // The other source, picked: its list; the first source's preview would have closed.
    await user.click(screen.getByTestId('knowledge-documents-source'));
    await user.click(await screen.findByRole('option', { name: other.name }));
    await waitFor(() =>
      expect(documents.mock.calls.at(-1)![0]).toMatchObject({ sourceId: other.id }),
    );
    await user.click(screen.getByTestId('knowledge-documents-source'));
    await user.click(await screen.findByRole('option', { name: knowledgeSource().name }));
    await screen.findByTestId('knowledge-document-row');

    await user.click(screen.getByTestId('knowledge-document-preview-button'));
    await screen.findByTestId('knowledge-document-text');
    expect(content).toHaveBeenCalledTimes(1);

    // Another section: the preview closes and its text leaves the cache.
    await user.click(screen.getByTestId('knowledge-tab-overview'));
    await waitFor(() => expect(tabOf(router)).toBeUndefined());
    await waitFor(() =>
      expect(queryClient.getQueryCache().findAll({ queryKey: knowledgeKeys.content })).toEqual([]),
    );
    // Back: the table again, no preview, nothing read again.
    await user.click(screen.getByTestId('knowledge-tab-documents'));
    await screen.findByTestId('knowledge-document-row');
    expect(screen.queryByTestId('knowledge-document-preview')).toBeNull();
    expect(content).toHaveBeenCalledTimes(1);
  });

  it('goes to the sources section once a source is added from the overview', async () => {
    const { user, sources, router } = await mount({ path: '/knowledge' });
    sources.mockResolvedValue(knowledgeList([]));
    queryClient.setQueryData(knowledgeKeys.sources, knowledgeList([]));
    const empty = await screen.findByTestId('knowledge-empty');
    const create = vi.spyOn(knowledgeApi.sources, 'create').mockImplementation(async () => {
      sources.mockResolvedValue(knowledgeList([knowledgeSource()]));
      return knowledgeSource();
    });
    await user.click(within(empty).getByTestId('knowledge-add-source'));
    await user.type(await screen.findByTestId('knowledge-add-name'), 'Favoriler bilgi bankası');
    await user.type(screen.getByTestId('knowledge-add-collection'), 'favoriler');
    await user.type(screen.getByTestId('knowledge-add-scope'), 'kb-favoriler');
    await user.click(screen.getByTestId('knowledge-add-policy-external_model_allowed'));
    await user.click(screen.getByTestId('knowledge-add-save'));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(tabOf(router)).toBe('sources'));
    expect(await screen.findByTestId(`knowledge-source-${SOURCE_ID}`)).toBeTruthy();
  });
});

describe('/knowledge overview on a shared installation (attached banks)', () => {
  const NAMES = ['ext-confluence', 'ext-jira', 'ext-kod-local'];
  const shared = gatewayStatus({
    health: 'degraded',
    profile: 'unknown',
    profileVerifiedLocal: false,
    profileReadable: false,
    banks: NAMES.map((name) => attachedBank(name)),
    sync: {
      sources: 0,
      enabledSources: 0,
      documents: 0,
      activeRuns: 0,
      failedSources: 0,
      lastSyncAt: null,
    },
  });
  const unreadable = knowledgeHealth({
    status: 'degraded',
    profileReadable: false,
    profile: {
      active: 'unknown',
      declared: null,
      observed: 'unknown',
      verified: false,
      mismatch: false,
      checkedAt: '2026-12-20T08:00:00.000Z',
    },
  });
  const open = () =>
    mount({
      path: '/knowledge',
      health: unreadable,
      sources: knowledgeList([]),
      gatewayStatus: shared,
    });

  it('draws the status without waiting for the banks; the counts arrive on their own', async () => {
    const answer = bankStates({
      items: [
        { bank: 'ext-confluence', state: 'filled', documents: 1200 },
        { bank: 'ext-jira', state: 'filled', documents: 34 },
        { bank: 'ext-kod-local', state: 'empty', documents: 0 },
      ],
    });
    // The bank read is held back: the page must already be drawn without it.
    let release!: (value: typeof answer) => void;
    const spy = vi.spyOn(knowledgeGatewayApi, 'bankStates');
    const view = await open();
    view.bankStates.mockReturnValue(new Promise((resolve) => (release = resolve)));
    queryClient.removeQueries({ queryKey: knowledgeGatewayKeys.bankStates });
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: knowledgeGatewayKeys.status });
    });
    const card = await screen.findByTestId('knowledge-gateway');
    await waitFor(() => expect(card.dataset.state).toBe('checking'));
    expect(screen.getByTestId('knowledge-gateway-availability').textContent).toBe(
      'Anahtar denetleniyor',
    );
    expect(screen.getByTestId('knowledge-gateway-attached').textContent).toBe(
      '3 banka bağlı · belge sayısı okunuyor',
    );
    expect(screen.getByTestId('knowledge-attached').dataset.state).toBe('loading');
    expect(screen.queryByText('Kullanılabilir')).toBeNull();
    expect(spy).toHaveBeenCalled();

    await act(async () => release(answer));
    await waitFor(() => expect(card.dataset.state).toBe('available'));
    expect(screen.getByTestId('knowledge-gateway-availability').textContent).toBe('Kullanılabilir');
    expect(screen.getByTestId('knowledge-gateway-attached').textContent).toBe(
      '3 banka bağlı · 1.234 belge',
    );
    expect(screen.getByTestId('knowledge-attached-summary').textContent).toBe(
      '3 banka bağlı · 1.234 belge',
    );
    expect(
      screen.getAllByTestId('knowledge-attached-bank').map((row) => row.dataset.state),
    ).toEqual(['filled', 'filled', 'empty']);
    expect(screen.getByTestId('knowledge-panel-overview').textContent).not.toContain('0 kaynak');
  });

  it('says the profile is not read here, and where the knowledge comes from', async () => {
    await open();
    const overview = await screen.findByTestId('knowledge-panel-overview');
    expect(within(overview).getByTestId('knowledge-health-state').textContent).toBe('Çalışıyor');
    expect(within(overview).getByTestId('knowledge-profile-unreadable').textContent).toBe(
      'Dil modeli bilgisi bu kurulumda okunmaz; aramayı etkilemez',
    );
    expect(screen.getByTestId('knowledge-hindsight-health').textContent).toBe(
      'Hindsight: Çalışıyor',
    );
    await waitFor(() =>
      expect(screen.getByTestId('knowledge-empty').textContent).toContain(
        'Bilgi hazır bankalardan geliyor. İstersen buradan ayrıca kaynak ekleyebilirsin.',
      ),
    );
    expect(overview.textContent).not.toContain('doğrulanmadı');
  });

  it("a refused key and empty banks are said in the owner's words", async () => {
    const view = await open();
    view.bankStates.mockResolvedValue(
      bankStates({
        key: 'rejected',
        items: NAMES.map((bank) => ({ bank, state: 'auth' as const, documents: null })),
      }),
    );
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: knowledgeGatewayKeys.bankStates });
    });
    await waitFor(() =>
      expect(screen.getByTestId('knowledge-gateway-availability').textContent).toBe(
        'Anahtar kabul edilmedi',
      ),
    );
    view.bankStates.mockResolvedValue(
      bankStates({
        items: NAMES.map((bank) => ({ bank, state: 'empty' as const, documents: 0 })),
      }),
    );
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: knowledgeGatewayKeys.bankStates });
    });
    expect((await screen.findByTestId('knowledge-attached-empty')).textContent).toBe(
      'Bankalar boş: bilgi yedeği yüklenmemiş.',
    );
  });

  it('opened straight on the sources section, the empty list says the same', async () => {
    const view = await mount({
      path: '/knowledge?tab=sources',
      health: unreadable,
      sources: knowledgeList([]),
      gatewayStatus: shared,
    });
    await waitFor(() =>
      expect(screen.getByTestId('knowledge-empty').textContent).toContain(
        'Bilgi hazır bankalardan geliyor. İstersen buradan ayrıca kaynak ekleyebilirsin.',
      ),
    );
    // The banks' counts belong to the overview: not asked for here.
    expect(view.bankStates).not.toHaveBeenCalled();
  });

  it('with the service unreachable the keyed check is not asked', async () => {
    const view = await mount({
      path: '/knowledge',
      gatewayStatus: gatewayStatus({ available: false, health: 'down' }),
    });
    const card = await screen.findByTestId('knowledge-gateway');
    await waitFor(() => expect(card.dataset.state).toBe('unavailable'));
    expect(view.bankStates).not.toHaveBeenCalled();
  });
});

describe('/knowledge gateway sections (FAZ 7.4)', () => {
  it('shows the gateway status in the overview', async () => {
    const { gatewayStatus: status } = await mount({ path: '/knowledge' });
    const card = await screen.findByTestId('knowledge-gateway');
    await waitFor(() => expect(card.dataset.state).toBe('available'));
    expect(status).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('knowledge-gateway-mode').textContent).toBe(
      t('knowledge.settings.privacyMode.company_and_code_derived'),
    );
  });

  it('searches, opens a document only on the click and forgets it on close; reflects only after a yes', async () => {
    const {
      user,
      explore,
      reflect,
      gatewayDocument: read,
    } = await mount({
      path: '/knowledge?tab=explorer',
    });
    await user.type(
      await screen.findByTestId('knowledge-explorer-question'),
      'Favoriler modülünün iş kuralları nelerdir?',
    );
    await user.click(screen.getByTestId('knowledge-explorer-search'));
    // K-241: each ask carries its own query id (its stages are published under it).
    expect(explore.mock.calls[0]![0]).toEqual({
      question: 'Favoriler modülünün iş kuralları nelerdir?',
      queryId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(await screen.findAllByTestId('knowledge-explorer-document')).toHaveLength(2);
    expect(read).not.toHaveBeenCalled();

    await user.click(screen.getAllByTestId('knowledge-explorer-open')[0]!);
    expect((await screen.findByTestId('knowledge-document-text')).textContent).toContain('hunter2');
    expect(read.mock.calls[0]![0]).toEqual({
      bank: 'jqs-kb-favoriler',
      documentId: 'markdown/favoriler/kurallar.md',
    });
    await user.click(screen.getByTestId('knowledge-preview-close'));
    await waitFor(() =>
      expect(queryClient.getQueryCache().findAll({ queryKey: knowledgeKeys.content })).toEqual([]),
    );

    await user.click(screen.getByTestId('knowledge-explorer-synth'));
    expect(reflect).not.toHaveBeenCalled();
    await user.click(
      within(screen.getByTestId('knowledge-explorer-synth-confirm')).getByRole('button', {
        name: t('knowledge.explorer.synthConfirm'),
      }),
    );
    await waitFor(() =>
      expect(reflect.mock.calls[0]![0]).toEqual({
        query: 'Favoriler modülünün iş kuralları nelerdir?',
        bank: 'jqs-code-fav-local',
        authorize: true,
      }),
    );
    expect(await screen.findByTestId('knowledge-explorer-synth-text')).toBeTruthy();
  });

  it('drops the open document and the answers when the explorer is left', async () => {
    const { user, router } = await mount({ path: '/knowledge?tab=explorer' });
    await user.type(await screen.findByTestId('knowledge-explorer-question'), 'favori');
    await user.click(screen.getByTestId('knowledge-explorer-search'));
    await user.click((await screen.findAllByTestId('knowledge-explorer-open'))[0]!);
    await screen.findByTestId('knowledge-document-text');
    await user.click(screen.getByTestId('knowledge-tab-overview'));
    await waitFor(() => expect(tabOf(router)).toBeUndefined());
    await waitFor(() =>
      expect(queryClient.getQueryCache().findAll({ queryKey: knowledgeKeys.content })).toEqual([]),
    );
    await waitFor(() => expect(queryClient.getMutationCache().getAll()).toEqual([]));
    await user.click(screen.getByTestId('knowledge-tab-explorer'));
    expect(await screen.findByTestId('knowledge-explorer-idle')).toBeTruthy();
  });

  it('says Company Knowledge is off in the explorer, and leads to the settings', async () => {
    const {
      user,
      gatewayStatus: status,
      router,
      explore,
    } = await mount({
      path: '/knowledge?tab=explorer',
    });
    await screen.findByTestId('knowledge-explorer-form');
    status.mockResolvedValue(gatewayStatus({ defaults: knowledgeSettings({ enabled: false }) }));
    await act(() => queryClient.invalidateQueries({ queryKey: knowledgeGatewayKeys.status }));
    expect(screen.queryByTestId('knowledge-explorer-form')).toBeNull();
    await user.click(await screen.findByTestId('knowledge-explorer-open-settings'));
    await waitFor(() => expect(tabOf(router)).toBe('settings'));
    expect(explore).not.toHaveBeenCalled();
  });

  it('saves the privacy mode as a partial update and shows a server refusal the shared way', async () => {
    const { user, saveSettings, banks } = await mount({ path: '/knowledge?tab=settings' });
    const form = await screen.findByTestId('knowledge-settings-defaults');
    expect(form.dataset.mode).toBe('company_and_code_derived');
    // The bank table is the server's, for the saved mode; a mode chosen and not saved is
    // previewed (K-242: `?privacyMode=`, nothing stored) and said to be a preview.
    await screen.findAllByTestId('knowledge-settings-bank');
    expect(
      banks.mock.calls.every(([params]) => params === undefined || !('conversationId' in params)),
    ).toBe(true);
    expect(screen.queryByTestId('knowledge-settings-banks-preview')).toBeNull();
    banks.mockImplementation(async (params) =>
      bankList([permittedBank({ agentAccess: 'denied' })], {
        privacyMode: params?.privacyMode ?? 'company_and_code_derived',
      }),
    );
    await user.click(screen.getByTestId('knowledge-settings-mode-full_local'));
    expect(screen.getByTestId('knowledge-settings-banks-preview')).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByTestId('knowledge-settings-bank-access').dataset.mode).toBe('full_local'),
    );
    expect(banks).toHaveBeenLastCalledWith({ privacyMode: 'full_local' }, expect.anything());
    expect(screen.getByTestId('knowledge-settings-bank').dataset.access).toBe('denied');
    // Nothing was saved by the preview.
    expect(saveSettings).not.toHaveBeenCalled();

    saveSettings.mockRejectedValueOnce(
      new ApiClientError('api', 'privacyMode: geçersiz', {
        status: 400,
        code: 'bad_request',
        serverCode: 'bad_request',
      }),
    );
    await user.click(screen.getByTestId('knowledge-settings-save'));
    const error = await screen.findByTestId('knowledge-settings-save-error');
    expect(error.textContent).toContain(t('knowledge.settings.saveFailed'));
    expect(error.textContent).toContain('privacyMode: geçersiz');
    expect(saveSettings).toHaveBeenCalledWith({ privacyMode: 'full_local' });

    saveSettings.mockResolvedValueOnce(knowledgeSettings({ privacyMode: 'full_local' }));
    await user.click(screen.getByTestId('knowledge-settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('knowledge-settings-defaults').dataset.mode).toBe('full_local'),
    );
    expect(screen.getByTestId('knowledge-settings-defaults').dataset.dirty).toBe('false');
    // The profile card and the install panel stay in the settings section.
    expect(screen.getByTestId('knowledge-health')).toBeTruthy();
    expect(screen.getByTestId('knowledge-settings-install')).toBeTruthy();
    expect(screen.getByTestId('knowledge-settings-skill')).toBeTruthy();
  });

  it('lists the skills the server names, one that chose none kept after a reset to none (K-243)', async () => {
    const { user, skills } = await mount({ path: '/knowledge?tab=settings' });
    skills.mockResolvedValue({
      items: [
        skillSetting({ skill: 'api-contract', privacyMode: 'full_local' }),
        skillSetting({ skill: 'form-validation', privacyMode: null, updatedAt: null }),
      ],
    });
    await act(() => queryClient.invalidateQueries({ queryKey: knowledgeGatewayKeys.skills }));
    const row = (skill: string) =>
      screen
        .getAllByTestId('knowledge-settings-skill')
        .find((item) => item.dataset.skill === skill)!;
    await waitFor(() => expect(row('api-contract').dataset.mode).toBe('full_local'));
    expect(row('form-validation').dataset.mode).toBe('none');
    const set = vi.spyOn(knowledgeGatewayApi.skills, 'set').mockResolvedValue(
      skillSetting({
        skill: 'api-contract',
        privacyMode: null,
        updatedAt: '2026-12-20T09:00:00.000Z',
      }),
    );
    // The later read of the list says what the server keeps: no row, still listed.
    skills.mockImplementation(() => new Promise(() => {}));
    await user.click(within(row('api-contract')).getByRole('combobox'));
    await user.click(
      await screen.findByRole('option', { name: t('knowledge.settings.skillNone') }),
    );
    expect(set).toHaveBeenCalledWith('api-contract', null);
    await waitFor(() => expect(row('api-contract').dataset.mode).toBe('none'));
    expect(
      screen.getAllByTestId('knowledge-settings-skill').map((item) => item.dataset.skill),
    ).toEqual(['api-contract', 'form-validation']);
  });
});
