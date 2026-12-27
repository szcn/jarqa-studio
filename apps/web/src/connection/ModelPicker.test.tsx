import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { providerStatus } from '../test/providers';
import { ModelPicker, modelPickerAvailability } from './ModelPicker';

function setup(props: Partial<Parameters<typeof ModelPicker>[0]> = {}) {
  const onChange = vi.fn();
  render(<ModelPicker provider={providerStatus()} value={null} onChange={onChange} {...props} />);
  return { onChange, user: userEvent.setup(), trigger: screen.getByTestId('model-picker') };
}

const options = () => screen.findAllByRole('option');
const highlighted = () => document.querySelector('[role="option"][data-highlighted]')?.textContent;

describe('ModelPicker', () => {
  it('shows the provider default when no model is chosen, and the chosen one otherwise', () => {
    const first = setup();
    expect(first.trigger).toHaveProperty('textContent', 'Alpha');
    expect(first.trigger.getAttribute('aria-label')).toBe('Model');
    expect(screen.queryByTestId('model-picker-reason')).toBeNull();
    const second = setup({ value: 'beta', 'data-testid': 'second' });
    expect(screen.getByTestId('second').textContent).toBe('Beta');
    expect(second.onChange).not.toHaveBeenCalled();
  });

  it('offers exactly the models the server reported', async () => {
    const provider = providerStatus({
      models: [
        { id: 'only-one', displayName: 'Tek Model' },
        { id: 'second', displayName: 'İkinci' },
      ],
      defaultModel: 'second',
    });
    const { user, trigger } = setup({ provider });
    await user.click(trigger);
    const list = await options();
    expect(list.map((option) => option.textContent)).toEqual([
      'Tek Modelonly-one',
      'İkincivarsayılansecond',
    ]);
  });

  it('opens with the keyboard, moves with the arrows and picks with Enter', async () => {
    const { user, trigger, onChange } = setup();
    trigger.focus();
    await user.keyboard('{Enter}');
    const listbox = await screen.findByRole('listbox');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    // Focus moves into the list a frame after it opens; keys typed before that go nowhere.
    await waitFor(() => expect(listbox.contains(document.activeElement)).toBe(true));
    // The list highlights the current model first; wait for each step like a person would.
    await waitFor(() => expect(highlighted()).toContain('Alpha'));
    await user.keyboard('{ArrowDown}');
    await waitFor(() => expect(highlighted()).toContain('Beta'));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange.mock.calls[0]?.[0]).toBe('beta');
    expect(onChange.mock.calls[0]?.[1]).toMatchObject({ id: 'beta', displayName: 'Beta' });
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
  });

  it('closes on Esc without choosing and returns focus to the trigger', async () => {
    const { user, trigger, onChange } = setup({ value: 'beta' });
    trigger.focus();
    await user.keyboard('{ArrowDown}');
    await screen.findByRole('listbox');
    await user.keyboard('{ArrowDown}{Escape}');
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(onChange).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it('does not fire when the current model is picked again', async () => {
    const { user, trigger, onChange } = setup({ value: 'alpha' });
    await user.click(trigger);
    const list = await options();
    await user.click(list[0]!);
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each([
    ['authentication_required', 'Sağlayıcı: Kimlik doğrulama gerekli'],
    ['not_installed', 'Sağlayıcı: Kurulu değil'],
    ['disconnected', 'Sağlayıcı: Bağlı değil'],
    ['error', 'Sağlayıcı: Hata'],
  ] as const)('is closed with a visible reason when the provider is %s', async (state, reason) => {
    const { user, trigger, onChange } = setup({ provider: providerStatus({ state }) });
    expect(trigger).toHaveProperty('disabled', true);
    const text = screen.getByTestId('model-picker-reason');
    expect(text.textContent).toBe(reason);
    expect(trigger.getAttribute('aria-describedby')).toBe(text.id);
    await user.click(trigger);
    trigger.focus();
    await user.keyboard('{Enter}{ArrowDown}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('is closed while the provider is unknown, has no models, or cannot select models', () => {
    expect(modelPickerAvailability(undefined)).toEqual({
      available: false,
      reason: 'Sağlayıcı durumu bilinmiyor',
    });
    expect(modelPickerAvailability(providerStatus({ models: [], defaultModel: null }))).toEqual({
      available: false,
      reason: 'Model yok',
    });
    const fixed = providerStatus();
    fixed.capabilities.modelSelection = false;
    expect(modelPickerAvailability(fixed).reason).toBe('Bu sağlayıcıda model seçilemiyor');
    expect(modelPickerAvailability(providerStatus({ state: 'rate_limited' })).available).toBe(true);

    const { trigger } = setup({ provider: providerStatus({ models: [], defaultModel: null }) });
    expect(trigger).toHaveProperty('disabled', true);
    expect(trigger.textContent).toBe('Model seç');
    expect(screen.getByTestId('model-picker-reason').textContent).toBe('Model yok');
  });

  it('shows the caller reason when the caller disables it', () => {
    const { trigger } = setup({ disabled: true, disabledReason: 'Yanıt sürüyor' });
    expect(trigger).toHaveProperty('disabled', true);
    expect(screen.getByTestId('model-picker-reason').textContent).toBe('Yanıt sürüyor');
  });

  it('keeps showing a model the provider no longer lists, by its id', () => {
    const { trigger } = setup({ value: 'retired-model' });
    expect(trigger.textContent).toBe('retired-model');
    expect(trigger.getAttribute('data-model')).toBe('retired-model');
  });
});
