import { screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockAgentReads, mountAgents } from '../../agents/testing';
import { t } from '../../i18n';
import { agentDetail } from '../../test/definitions';
import { asRole, resetRole, ROLE_KINDS, WRITER_KINDS } from '../../test/roles';

const builtin = agentDetail('yerlesik-ajan', {
  definition: { name: 'Yerleşik ajan', role: 'Yönlendirici', skills: ['form-kurallari'] },
  agent: { source: 'builtin' },
});
const mine = agentDetail('benim-ajan', {
  definition: { name: 'Benim ajan', role: 'Uzman', skills: ['form-kurallari'] },
});

const row = (id: string) => screen.findByTestId(`agent-row-${id}`);
const menuIds = async (
  user: Awaited<ReturnType<typeof mountAgents>>['user'],
  trigger: HTMLElement,
) => {
  await user.click(trigger);
  const menu = await screen.findByRole('menu');
  return within(menu)
    .getAllByRole('menuitem')
    .map((item) => item.textContent);
};

afterEach(() => {
  vi.restoreAllMocks();
  resetRole();
});

describe('K-429: /agents by role', () => {
  it('the page sentence does not tell a Test mühendisi to duplicate', async () => {
    asRole('tester');
    mockAgentReads({ details: [builtin, mine] });
    await mountAgents();
    await row('benim-ajan');
    expect(screen.getByText(t('roles.agentsDescription'))).toBeTruthy();
    expect(screen.queryByText(t('agents.list.description'))).toBeNull();
    expect(t('roles.agentsDescription')).not.toContain('çoğalt');
    // K-433: the sentence itself, word for word. K-451: who makes the change is said once on the
    // page, by the note under it, not a second time at the end of this sentence.
    expect(t('roles.agentsDescription')).toBe(
      "Ajanlar görevleri kendi yönergesi, atanmış skill'leri ve izinli araçlarıyla yürütür.",
    );
    expect(document.body.textContent?.split(t('roles.sharedNote'))).toHaveLength(2);
  });

  it.each(WRITER_KINDS)('%s: the page sentence is the one of before', async (kind) => {
    asRole(kind);
    mockAgentReads({ details: [builtin, mine] });
    await mountAgents();
    await row('benim-ajan');
    expect(screen.getByText(t('agents.list.description'))).toBeTruthy();
    expect(screen.queryByText(t('roles.agentsDescription'))).toBeNull();
  });

  it('a Test mühendisi reads the list: no create, the menu only opens, one note', async () => {
    asRole('tester');
    mockAgentReads({ details: [builtin, mine] });
    const { user } = await mountAgents();
    const own = await row('benim-ajan');
    expect(screen.queryByTestId('agent-create-open')).toBeNull();
    expect(screen.getAllByTestId('shared-read-only')).toHaveLength(1);
    expect(screen.getByTestId('shared-read-only').textContent).toBe('Değişikliği yönetici yapar.');
    expect(await menuIds(user, within(own).getByTestId('agent-actions'))).toEqual([
      t('agents.actions.open'),
    ]);
  });

  it.each(WRITER_KINDS)('%s: create and the whole menu, no note, as before', async (kind) => {
    asRole(kind);
    mockAgentReads({ details: [builtin, mine] });
    const { user } = await mountAgents();
    const own = await row('benim-ajan');
    expect(screen.getByTestId('agent-create-open')).toBeTruthy();
    expect(screen.queryByTestId('shared-read-only')).toBeNull();
    expect(await menuIds(user, within(own).getByTestId('agent-actions'))).toEqual([
      t('agents.actions.open'),
      t('agents.actions.duplicate'),
      t('agents.actions.disable'),
      t('agents.actions.archive'),
      t('agents.actions.delete'),
    ]);
  });
});

describe('K-429: /agents/$agentId by role', () => {
  it('a Test mühendisi reads the definition and may check and try it; nothing saves', async () => {
    asRole('tester');
    mockAgentReads({ details: [mine] });
    const { user } = await mountAgents('/agents/benim-ajan');
    const editor = await screen.findByTestId('agent-editor');
    expect(within(editor).getByTestId('agent-name').textContent).toBe('Benim ajan');
    expect(within(editor).getAllByTestId('shared-read-only')).toHaveLength(1);
    for (const id of ['agent-save', 'agent-discard', 'agent-duplicate-edit', 'agent-actions'])
      expect(screen.queryByTestId(id)).toBeNull();
    // Not the built-in agent's note: "duplicate it" is not theirs to do.
    expect(screen.queryByTestId('agent-readonly')).toBeNull();
    expect(screen.getByTestId('agent-validate')).toBeTruthy();
    expect(screen.getByTestId('agent-dirty-state').textContent).toBe(
      t('agents.editor.stateReadOnly'),
    );
    // The tab on screen (the definition's fields); the trial tab is mounted too and stays usable.
    const shown = editor.querySelector('[role="tabpanel"]:not([hidden])')!;
    expect(shown.querySelectorAll('input, textarea').length).toBeGreaterThan(0);
    const open = [...shown.querySelectorAll<HTMLInputElement>('input, textarea')]
      .filter((field) => !field.disabled && !field.readOnly)
      .map((field) => field.outerHTML.slice(0, 200));
    expect(open).toEqual([]);

    await user.click(screen.getByTestId('agent-tab-skills-trigger'));
    await screen.findByTestId('agent-skill-list');
    expect(screen.queryByTestId('agent-skills-save')).toBeNull();
    expect(screen.queryByTestId('agent-skills-readonly')).toBeNull();
    // The trial run stays: a Test mühendisi may try an agent.
    expect(screen.getByTestId('agent-tab-trial-trigger')).toBeTruthy();
  });

  it('a Test mühendisi on a built-in agent sees the same one note, not "duplicate and edit"', async () => {
    asRole('tester');
    mockAgentReads({ details: [builtin] });
    await mountAgents('/agents/yerlesik-ajan');
    await screen.findByTestId('agent-editor');
    expect(screen.getAllByTestId('shared-read-only')).toHaveLength(1);
    expect(screen.queryByTestId('agent-duplicate-edit')).toBeNull();
    expect(screen.queryByTestId('agent-readonly')).toBeNull();
    expect(screen.getByText(t('agents.builtin'))).toBeTruthy();
  });

  it.each(WRITER_KINDS)(
    '%s: an own agent is edited and a built-in one copied, as before',
    async (kind) => {
      asRole(kind);
      mockAgentReads({ details: [mine, builtin] });
      const { router, user } = await mountAgents('/agents/benim-ajan');
      await screen.findByTestId('agent-editor');
      for (const id of ['agent-save', 'agent-discard', 'agent-actions', 'agent-validate'])
        expect(screen.getByTestId(id)).toBeTruthy();
      expect(screen.queryByTestId('shared-read-only')).toBeNull();
      expect(screen.getByTestId('agent-dirty-state').textContent).toBe(
        t('agents.editor.stateSaved'),
      );
      await user.click(screen.getByTestId('agent-tab-skills-trigger'));
      expect(await screen.findByTestId('agent-skills-save')).toBeTruthy();

      await router.navigate({ to: '/agents/$agentId', params: { agentId: 'yerlesik-ajan' } });
      expect(await screen.findByTestId('agent-duplicate-edit')).toBeTruthy();
      expect(screen.getByTestId('agent-readonly').textContent).toBe(t('agents.editor.readOnly'));
      expect(screen.getByTestId('agent-actions')).toBeTruthy();
      expect(screen.queryByTestId('shared-read-only')).toBeNull();
    },
  );
});

describe('K-433: the hint under an agent’s id by role', () => {
  const hint = () => {
    const field = screen.getByTestId('agent-field-id');
    return document.getElementById(field.getAttribute('aria-describedby') ?? '')?.textContent;
  };

  it.each(ROLE_KINDS)('%s: only a writer is told to duplicate the agent', async (kind) => {
    asRole(kind);
    mockAgentReads({ details: [mine] });
    await mountAgents('/agents/benim-ajan');
    await screen.findByTestId('agent-editor');
    if (kind === 'tester') {
      expect(hint()).toBe('Kimlik değişmez.');
      expect(hint()).toBe(t('roles.agentIdFixed'));
    } else {
      expect(hint()).toBe('Kimlik değişmez. Başka kimlik için ajanı çoğalt.');
      expect(hint()).toBe(t('agents.editor.idFixed'));
    }
  });
});
