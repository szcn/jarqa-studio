import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  conflictError,
  mockAgentReads,
  mountAgents,
  online,
  resetAgentTests,
} from '../../agents/testing';
import { agentsApi } from '../../api/agents';
import { definitionKeys } from '../../api/definitionQueries';
import { queryClient } from '../../api/queries';
import { t } from '../../i18n';
import { agentDetail, agentRun } from '../../test/definitions';

const builtin = agentDetail('yerlesik-ajan', {
  definition: { name: 'Yerleşik ajan', role: 'Yönlendirici', skills: ['form-kurallari'] },
  agent: { source: 'builtin' },
});
const mine = agentDetail('benim-ajan', { definition: { name: 'Benim ajan', role: 'Uzman' } });
const archived = agentDetail('eski-ajan', {
  definition: { name: 'Eski ajan', status: 'archived' },
});

const row = (id: string) => screen.findByTestId(`agent-row-${id}`);

async function openMenu(user: Awaited<ReturnType<typeof mountAgents>>['user'], id: string) {
  await user.click(within(await row(id)).getByTestId('agent-actions'));
  return screen.findByRole('menu');
}

beforeEach(online);
afterEach(resetAgentTests);

describe('/agents', () => {
  it('lists what the server returns: name, role, status, built-in badge, skills and last run', async () => {
    mockAgentReads({
      details: [builtin, mine],
      defaultAgentId: 'yerlesik-ajan',
      runs: [agentRun('r1', { status: 'completed', finishedAt: '2026-12-19T08:01:00.000Z' })],
    });
    await mountAgents();

    const first = await row('yerlesik-ajan');
    expect(within(first).getByTestId('agent-link').textContent).toBe('Yerleşik ajan');
    expect(first.textContent).toContain('Yönlendirici');
    expect(first.textContent).toContain(t('agents.builtin'));
    expect(within(first).getByTestId('agent-status').textContent).toBe(t('agents.status.enabled'));
    expect(within(first).getByTestId('agent-skill-count').textContent).toBe(
      t('agents.list.skillCount', { count: 1 }),
    );
    await waitFor(() =>
      expect(within(first).getByTestId('run-status').textContent).toBe(
        t('agents.run.status.completed'),
      ),
    );
    // The agent a new conversation gets is marked, from the server's answer.
    expect(within(first).getByTestId('agent-default').textContent).toBe(t('agents.list.default'));
    const second = await row('benim-ajan');
    expect(second.textContent).not.toContain(t('agents.builtin'));
    expect(within(second).queryByTestId('agent-default')).toBeNull();
    expect(screen.getAllByTestId(/^agent-row-/)).toHaveLength(2);
  });

  it('says so when an agent has never run and when there are no agents', async () => {
    const reads = mockAgentReads({ details: [mine] });
    await mountAgents();
    const only = await row('benim-ajan');
    await waitFor(() => expect(only.textContent).toContain(t('agents.list.neverRun')));

    reads.list.mockResolvedValue({ items: [], tools: [], defaultAgentId: null });
    cleanup();
    resetAgentTests();
    online();
    await mountAgents();
    expect(await screen.findAllByText(t('agents.list.emptyTitle'))).not.toHaveLength(0);
  });

  it('filters by status through the server', async () => {
    const reads = mockAgentReads({ details: [mine, archived] });
    const { user } = await mountAgents();
    await row('benim-ajan');
    expect(screen.queryByTestId('agent-row-eski-ajan')).toBeNull();
    expect(reads.list).toHaveBeenLastCalledWith({});

    await user.click(screen.getByTestId('agents-filter'));
    await user.click(await screen.findByRole('option', { name: t('agents.filter.archived') }));

    expect((await row('eski-ajan')).getAttribute('data-status')).toBe('archived');
    expect(reads.list).toHaveBeenLastCalledWith({ status: 'archived' });
    expect(screen.queryByTestId('agent-row-benim-ajan')).toBeNull();
  });

  it('creates an agent from a structured definition and opens it', async () => {
    const reads = mockAgentReads({ details: [mine] });
    const created = agentDetail('odeme-uzmani', { definition: { name: 'Ödeme Uzmanı' } });
    const create = vi.spyOn(agentsApi, 'create').mockImplementation(async () => {
      reads.details.set('odeme-uzmani', created);
      return created;
    });
    const { user, router } = await mountAgents();

    await user.click(await screen.findByTestId('agent-create-open'));
    const submit = screen.getByTestId('agent-create-submit') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await user.type(screen.getByTestId('agent-create-name'), 'Ödeme Uzmanı');
    // The id follows the name until the user types one.
    expect((screen.getByTestId('agent-create-id') as HTMLInputElement).value).toBe('odeme-uzmani');
    await user.type(screen.getByTestId('agent-create-role'), 'Ödeme test uzmanı');
    await user.type(screen.getByTestId('agent-create-description'), 'Ödeme akışlarını sınar.');
    expect(submit.disabled).toBe(true);
    await user.type(screen.getByTestId('agent-create-instructions'), 'Adımları çıkar.');
    await user.click(submit);

    await waitFor(() => expect(router.state.location.pathname).toBe('/agents/odeme-uzmani'));
    expect(create).toHaveBeenCalledTimes(1);
    const body = create.mock.calls[0]![0];
    expect(body.markdown).toBeUndefined();
    expect(body.definition).toMatchObject({
      id: 'odeme-uzmani',
      name: 'Ödeme Uzmanı',
      role: 'Ödeme test uzmanı',
      description: 'Ödeme akışlarını sınar.',
      instructions: 'Adımları çıkar.',
      status: 'enabled',
    });
  });

  it('shows a name conflict on create and keeps the form', async () => {
    mockAgentReads({ details: [mine] });
    vi.spyOn(agentsApi, 'create').mockRejectedValue(conflictError('name_conflict'));
    const { user } = await mountAgents();
    await user.click(await screen.findByTestId('agent-create-open'));
    await user.type(screen.getByTestId('agent-create-name'), 'Benim ajan');
    await user.type(screen.getByTestId('agent-create-role'), 'Rol');
    await user.type(screen.getByTestId('agent-create-description'), 'Açıklama');
    await user.type(screen.getByTestId('agent-create-instructions'), 'Yönerge');
    await user.click(screen.getByTestId('agent-create-submit'));

    const error = await screen.findByTestId('agent-create-error');
    expect(error.getAttribute('data-conflict')).toBe('name_conflict');
    expect(error.textContent).toContain(t('agents.errors.nameConflict'));
    expect((screen.getByTestId('agent-create-name') as HTMLInputElement).value).toBe('Benim ajan');
  });

  it('refuses an id that is not a definition name', async () => {
    mockAgentReads({ details: [mine] });
    const { user } = await mountAgents();
    await user.click(await screen.findByTestId('agent-create-open'));
    await user.type(screen.getByTestId('agent-create-id'), 'Büyük Harf');
    expect(screen.getByRole('alert').textContent).toBe(t('agents.form.idInvalid'));
  });

  it('duplicates an agent (also a built-in one) under a new id and opens the copy', async () => {
    const reads = mockAgentReads({ details: [builtin] });
    const copy = agentDetail('kopya-ajan');
    const duplicate = vi.spyOn(agentsApi, 'duplicate').mockImplementation(async () => {
      reads.details.set('kopya-ajan', copy);
      return copy;
    });
    const { user, router } = await mountAgents();

    const menu = await openMenu(user, 'yerlesik-ajan');
    // A built-in agent is read-only: no status change, no delete.
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual([t('agents.actions.open'), t('agents.actions.duplicate')]);
    await user.click(within(menu).getByRole('menuitem', { name: t('agents.actions.duplicate') }));
    const input = (await screen.findByTestId('agent-duplicate-id')) as HTMLInputElement;
    expect(input.value).toBe('yerlesik-ajan-kopya');
    await user.clear(input);
    await user.type(input, 'kopya-ajan');
    await user.click(screen.getByTestId('agent-duplicate-submit'));

    await waitFor(() => expect(router.state.location.pathname).toBe('/agents/kopya-ajan'));
    expect(duplicate).toHaveBeenCalledExactlyOnceWith('yerlesik-ajan', 'kopya-ajan');
  });

  it('turns an agent off, archives it and takes it out of the archive', async () => {
    mockAgentReads({ details: [mine, archived] });
    const setStatus = vi
      .spyOn(agentsApi, 'setStatus')
      .mockImplementation(async (id, status) => agentDetail(id, { definition: { status } }));
    const { user } = await mountAgents();

    let menu = await openMenu(user, 'benim-ajan');
    await user.click(within(menu).getByRole('menuitem', { name: t('agents.actions.disable') }));
    await waitFor(() => expect(setStatus).toHaveBeenLastCalledWith('benim-ajan', 'disabled'));

    menu = await openMenu(user, 'benim-ajan');
    await user.click(within(menu).getByRole('menuitem', { name: t('agents.actions.archive') }));
    await waitFor(() => expect(setStatus).toHaveBeenLastCalledWith('benim-ajan', 'archived'));

    await user.click(screen.getByTestId('agents-filter'));
    await user.click(await screen.findByRole('option', { name: t('agents.filter.archived') }));
    menu = await openMenu(user, 'eski-ajan');
    await user.click(within(menu).getByRole('menuitem', { name: t('agents.actions.unarchive') }));
    await waitFor(() => expect(setStatus).toHaveBeenLastCalledWith('eski-ajan', 'enabled'));
  });

  it('deletes only after an in-page confirmation, and explains a refusal', async () => {
    const reads = mockAgentReads({ details: [mine] });
    const remove = vi
      .spyOn(agentsApi, 'remove')
      .mockRejectedValueOnce(conflictError('builtin_read_only'))
      .mockImplementation(async (id) => {
        reads.details.delete(id);
      });
    const { user } = await mountAgents();

    let menu = await openMenu(user, 'benim-ajan');
    await user.click(within(menu).getByRole('menuitem', { name: t('agents.actions.delete') }));
    const confirm = await screen.findByTestId('agent-delete-confirm');
    expect(remove).not.toHaveBeenCalled();
    expect(confirm.textContent).toContain(t('agents.delete.title', { name: 'Benim ajan' }));
    // Cancel is the focused, safe choice.
    expect(document.activeElement).toBe(screen.getByTestId('agent-delete-confirm-cancel'));
    await user.click(screen.getByTestId('agent-delete-confirm-cancel'));
    expect(screen.queryByTestId('agent-delete-confirm')).toBeNull();

    menu = await openMenu(user, 'benim-ajan');
    await user.click(within(menu).getByRole('menuitem', { name: t('agents.actions.delete') }));
    await user.click(await screen.findByTestId('agent-delete-confirm-accept'));
    expect((await screen.findByTestId('agent-row-error')).textContent).toContain(
      t('agents.errors.builtinReadOnly'),
    );

    await user.click(screen.getByTestId('agent-delete-confirm-accept'));
    await waitFor(() => expect(screen.queryByTestId('agent-row-benim-ajan')).toBeNull());
    expect(remove).toHaveBeenCalledTimes(2);
  });

  it('follows the cache when an agent changes elsewhere, and says when the server is away', async () => {
    const reads = mockAgentReads({ details: [mine] });
    await mountAgents();
    await row('benim-ajan');

    // What `agent.changed` does: the lists are invalidated and read again.
    reads.details.set('yeni-ajan', agentDetail('yeni-ajan', { definition: { name: 'Yeni ajan' } }));
    await queryClient.invalidateQueries({ queryKey: definitionKeys.agentLists });
    expect((await row('yeni-ajan')).textContent).toContain('Yeni ajan');

    cleanup();
    resetAgentTests();
    await mountAgents();
    expect((await screen.findByTestId('agents-offline')).textContent).toContain(
      t('agents.offline'),
    );
  });
});
