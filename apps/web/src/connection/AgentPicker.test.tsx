import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { t } from '../i18n';
import { agentSummary } from '../test/definitions';
import { AgentPicker, defaultAgentId, selectableAgents } from './AgentPicker';

const AGENTS = [
  agentSummary('ui-test-expert', { name: 'UI Test Expert', role: 'Arayüz test uzmanı' }),
  agentSummary('qa-orchestrator', { name: 'QA Orchestrator', role: 'Yönlendirici' }),
  agentSummary('kapali-ajan', { name: 'Kapalı ajan', status: 'disabled' }),
  agentSummary('arsiv-ajan', { name: 'Arşiv ajan', status: 'archived' }),
];

function setup(props: Partial<Parameters<typeof AgentPicker>[0]> = {}) {
  const onChange = vi.fn();
  render(
    <AgentPicker
      agents={AGENTS}
      defaultAgentId="qa-orchestrator"
      value="qa-orchestrator"
      onChange={onChange}
      {...props}
    />,
  );
  return { onChange, user: userEvent.setup(), trigger: screen.getByTestId('agent-picker') };
}

describe('AgentPicker', () => {
  it('offers only enabled agents, the default router first, then plain chat', async () => {
    expect(selectableAgents(AGENTS, 'qa-orchestrator').map((agent) => agent.id)).toEqual([
      'qa-orchestrator',
      'ui-test-expert',
    ]);
    const { user, trigger } = setup();
    expect(trigger.textContent).toBe('QA Orchestrator');
    expect(trigger.getAttribute('aria-label')).toBe(t('chat.agent.label'));
    await user.click(trigger);
    const options = await screen.findAllByRole('option');
    // Name and short role of each agent.
    expect(options.map((option) => option.textContent)).toEqual([
      `QA Orchestrator${t('chat.agent.defaultMark')}Yönlendirici`,
      'UI Test ExpertArayüz test uzmanı',
      `${t('chat.agent.none')}${t('chat.agent.noneBody')}`,
    ]);
    expect(options[0]!.getAttribute('aria-selected')).toBe('true');
  });

  it('reports the picked agent, and null for plain chat', async () => {
    const { user, trigger, onChange } = setup();
    await user.click(trigger);
    await user.click(await screen.findByRole('option', { name: /UI Test Expert/ }));
    expect(onChange).toHaveBeenLastCalledWith('ui-test-expert');
    await user.click(trigger);
    await user.click(await screen.findByRole('option', { name: new RegExp(t('chat.agent.none')) }));
    expect(onChange).toHaveBeenLastCalledWith(null);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('can be used with the keyboard alone', async () => {
    const { user, trigger, onChange } = setup();
    trigger.focus();
    await user.keyboard('{Enter}');
    await screen.findByRole('listbox');
    await new Promise((resolve) => setTimeout(resolve, 50));
    await user.keyboard('{ArrowDown}{Enter}');
    expect(onChange).toHaveBeenCalledWith('ui-test-expert');
  });

  it('takes the default of new conversations from the server, never from a fixed name', async () => {
    const list = (id: string | null) => ({ defaultAgentId: id });
    expect(defaultAgentId(list('qa-orchestrator'))).toBe('qa-orchestrator');
    // No router agent, or a provider without tool use: a plain chat, shown as such.
    expect(defaultAgentId(list(null))).toBeNull();
    // The list is not read yet: the server decides, and the control says so.
    expect(defaultAgentId(undefined)).toBeUndefined();
    expect(setup({ value: undefined }).trigger.textContent).toBe(t('chat.agent.serverDefault'));

    // Another agent is the default: it is the one marked and listed first.
    const other = setup({
      defaultAgentId: 'ui-test-expert',
      value: 'ui-test-expert',
      'data-testid': 'other',
    });
    await other.user.click(screen.getByTestId('other'));
    const options = await screen.findAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual([
      `UI Test Expert${t('chat.agent.defaultMark')}Arayüz test uzmanı`,
      'QA OrchestratorYönlendirici',
      `${t('chat.agent.none')}${t('chat.agent.noneBody')}`,
    ]);
  });

  it('marks no agent as the default when the server names none', async () => {
    const { user, trigger } = setup({ defaultAgentId: null, value: null });
    expect(trigger.textContent).toBe(t('chat.agent.none'));
    await user.click(trigger);
    const options = await screen.findAllByRole('option');
    expect(options.map((option) => option.textContent).join(' ')).not.toContain(
      t('chat.agent.defaultMark'),
    );
    expect(options.at(-1)!.getAttribute('aria-selected')).toBe('true');
  });

  it('shows plain chat, and an agent that can no longer be picked, as what they are', () => {
    expect(setup({ value: null }).trigger.textContent).toBe(t('chat.agent.none'));
    const stale = setup({ value: 'kapali-ajan', 'data-testid': 'stale' });
    expect(screen.getByTestId('stale').textContent).toBe(
      `Kapalı ajan· ${t('chat.agent.notEnabled')}`,
    );
    expect(stale.onChange).not.toHaveBeenCalled();
    setup({ value: 'silinmis', 'data-testid': 'unknown' });
    expect(screen.getByTestId('unknown').textContent).toContain('silinmis');
  });

  it('is locked, with the reason, while the list is unknown or the caller disables it', () => {
    const loading = setup({ agents: undefined });
    expect(loading.trigger.hasAttribute('data-disabled')).toBe(true);
    expect(screen.getByTestId('agent-picker-reason').textContent).toBe(t('chat.agent.loading'));

    setup({ agents: undefined, loadFailed: true, 'data-testid': 'failed' });
    expect(screen.getByTestId('failed-reason').textContent).toBe(t('chat.agent.loadError'));

    setup({ disabled: true, disabledReason: t('chat.agent.busy'), 'data-testid': 'busy' });
    const busy = screen.getByTestId('busy');
    expect(busy.hasAttribute('data-disabled')).toBe(true);
    expect(busy.getAttribute('aria-describedby')).toBe(screen.getByTestId('busy-reason').id);
    expect(screen.getByTestId('busy-reason').textContent).toBe(t('chat.agent.busy'));
  });
});
