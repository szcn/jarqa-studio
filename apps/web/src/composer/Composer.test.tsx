import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '../ds';
import { t } from '../i18n';
import { Composer, type ComposerBlock, type ComposerHandle } from './Composer';

const TEMPLATES = [t('quickActions.jira.template'), t('quickActions.app.template')];

const PROVIDER_BLOCK: ComposerBlock = {
  reason: 'provider',
  message: t('composer.blockedProvider', { state: 'Kurulu değil' }),
  connectionsLink: true,
};
const BUSY_BLOCK: ComposerBlock = { reason: 'busy', message: t('chat.errors.busy') };

interface HarnessProps {
  initial?: string;
  maxLength?: number;
  block?: ComposerBlock | null;
  streaming?: boolean;
  stopping?: boolean;
  onSend?: (text: string) => void;
  onStop?: () => void;
}

function Harness({
  initial = '',
  maxLength,
  block,
  streaming,
  stopping,
  onSend,
  onStop,
}: HarnessProps) {
  const [value, setValue] = useState(initial);
  const handle = useRef<ComposerHandle>(null);
  return (
    <TooltipProvider>
      <Composer
        ref={handle}
        value={value}
        onChange={setValue}
        draftStatus="idle"
        onSend={onSend ?? (() => undefined)}
        block={block}
        streaming={streaming}
        stopping={stopping}
        onStop={onStop}
        maxLength={maxLength}
        templates={TEMPLATES}
      />
      <button
        type="button"
        onClick={() => handle.current?.applyTemplate(t('quickActions.jira.template'))}
      >
        apply-jira
      </button>
      <button
        type="button"
        onClick={() => handle.current?.applyTemplate(t('quickActions.app.template'))}
      >
        apply-app
      </button>
      <output data-testid="value">{value}</output>
    </TooltipProvider>
  );
}

async function mount(props: HarnessProps = {}) {
  const router = createRouter({
    routeTree: createRootRoute({ component: () => <Harness {...props} /> }),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  await act(async () => {
    render(<RouterProvider router={router} />);
    await router.load();
  });
  const input = (await screen.findByTestId('composer-input')) as HTMLTextAreaElement;
  return { input, user: userEvent.setup() };
}

const noticeKind = () => screen.getByTestId('composer-notice').getAttribute('data-kind');

describe('Composer', () => {
  it('Shift+Enter inserts a newline and does not attempt to send', async () => {
    const { input, user } = await mount();
    await user.click(input);
    await user.keyboard('ilk satır{Shift>}{Enter}{/Shift}ikinci satır');
    expect(input.value).toBe('ilk satır\nikinci satır');
    expect(noticeKind()).toBe('none');
  });

  it('Enter sends the text once; the owner decides what happens to it', async () => {
    const onSend = vi.fn();
    const { input, user } = await mount({ onSend });
    await user.click(input);
    await user.keyboard('MOB-1245 kaydını test et{Enter}');
    expect(onSend).toHaveBeenCalledExactlyOnceWith('MOB-1245 kaydını test et');
    expect(noticeKind()).toBe('none');
    expect(screen.getByTestId('composer-send').getAttribute('aria-disabled')).toBeNull();
  });

  it('with no usable provider a send attempt explains why, keeps the text and links to Connections', async () => {
    const onSend = vi.fn();
    const { input, user } = await mount({ onSend, block: PROVIDER_BLOCK });
    await user.click(input);
    await user.keyboard('MOB-1245 kaydını test et{Enter}');

    expect(onSend).not.toHaveBeenCalled();
    expect(input.value).toBe('MOB-1245 kaydını test et');
    expect(noticeKind()).toBe('blocked');
    expect(screen.getByTestId('composer-notice').textContent).toContain(PROVIDER_BLOCK.message);
    expect(
      screen.getByRole('link', { name: t('common.openConnections') }).getAttribute('href'),
    ).toBe('/connections');
  });

  it('a token block (pod, no personal token) explains why and links to Settings', async () => {
    const onSend = vi.fn();
    const block: ComposerBlock = {
      reason: 'token',
      message: t('composer.blockedToken'),
      settingsLink: true,
    };
    const { input, user } = await mount({ onSend, block });
    await user.click(input);
    await user.keyboard('bir şey{Enter}');

    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByTestId('composer-notice').getAttribute('data-reason')).toBe('token');
    expect(screen.getByTestId('composer-notice').textContent).toContain(t('composer.blockedToken'));
    expect(screen.getByRole('link', { name: t('common.openSettings') }).getAttribute('href')).toBe(
      '/settings',
    );
  });

  it('while a reply is running the control is "stop", Esc stops, and Enter says why it cannot send', async () => {
    const onSend = vi.fn();
    const onStop = vi.fn();
    const { input, user } = await mount({ onSend, onStop, streaming: true, block: BUSY_BLOCK });
    expect(screen.queryByTestId('composer-send')).toBeNull();

    await user.click(screen.getByTestId('composer-stop'));
    expect(onStop).toHaveBeenCalledTimes(1);

    await user.click(input);
    await user.keyboard('sıradaki{Enter}');
    expect(onSend).not.toHaveBeenCalled();
    expect(noticeKind()).toBe('blocked');
    expect(screen.getByTestId('composer-notice').getAttribute('data-reason')).toBe('busy');
    expect(screen.getByTestId('composer-notice').textContent).toContain(t('chat.errors.busy'));

    // Esc stops the reply and leaves the text alone.
    await user.keyboard('{Escape}');
    expect(onStop).toHaveBeenCalledTimes(2);
    expect(input.value).toBe('sıradaki');
  });

  it('while stopping, the control waits: disabled, busy, and neither click nor Esc asks again', async () => {
    const onStop = vi.fn();
    const { input, user } = await mount({ onStop, streaming: true, stopping: true });
    const stop = screen.getByTestId('composer-stop');
    expect(stop.getAttribute('aria-label')).toBe(t('composer.stopping'));
    expect(stop.getAttribute('aria-disabled')).toBe('true');
    expect(stop.getAttribute('data-state')).toBe('stopping');
    // The wait may be long (a bridged mobile run): it is said in words next to the control.
    expect(stop.getAttribute('aria-label')).toBe('İptal ediliyor…');
    const line = screen.getByTestId('composer-stopping');
    expect(line.textContent).toBe('İptal ediliyor…');
    expect(line.getAttribute('role')).toBe('status');
    await user.click(stop);
    await user.click(input);
    await user.keyboard('{Escape}');
    expect(onStop).not.toHaveBeenCalled();
  });

  it('lists inputs that do not exist yet as disabled and says so', async () => {
    const { user } = await mount();
    await user.click(screen.getByTestId('composer-more'));
    const items = await screen.findAllByRole('menuitem');
    // Picking an agent exists now (the agent picker), so it is no longer listed here; adding a
    // Jira issue works (B71-03) and is the first item.
    expect(items).toHaveLength(4);
    expect(items[0]!.textContent).toBe(t('composer.featureJira'));
    expect(items[0]!.getAttribute('aria-disabled')).toBeNull();
    for (const item of items.slice(1)) {
      expect(item.getAttribute('aria-disabled')).toBe('true');
      expect(item.textContent).toContain('henüz yok');
    }
    expect(items.map((item) => item.textContent).join()).not.toContain(t('composer.featureAgent'));
  });

  it('B71-03: "Jira kaydı ekle" puts the Jira template in with its key placeholder selected', async () => {
    const { input, user } = await mount();
    await user.click(screen.getByTestId('composer-more'));
    await user.click(await screen.findByRole('menuitem', { name: t('composer.featureJira') }));
    const template = t('quickActions.jira.template');
    await waitFor(() => expect(input.value).toBe(template));
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(input.value.slice(input.selectionStart, input.selectionEnd)).toBe('<JIRA-KAYDI>');
    // Typing the key replaces the placeholder: the mention flow reads it from the text.
    await user.keyboard('DEMO-1');
    expect(input.value.startsWith('DEMO-1 kaydını test et.')).toBe(true);
  });

  it('lists working actions first and runs the one that is picked', async () => {
    const onSelect = vi.fn();
    render(
      <TooltipProvider>
        <Composer
          value=""
          onChange={() => undefined}
          draftStatus="idle"
          onSend={() => undefined}
          actions={[
            { id: 'select', label: 'Seçim yap', onSelect },
            { id: 'off', label: 'Kapalı eylem', disabled: true, onSelect },
          ]}
        />
      </TooltipProvider>,
    );
    const user = userEvent.setup();
    await user.click(screen.getByTestId('composer-more'));
    const items = await screen.findAllByRole('menuitem');
    expect(items).toHaveLength(6);
    expect(items[0]!.textContent).toBe('Seçim yap');
    expect(items[0]!.getAttribute('aria-disabled')).not.toBe('true');
    expect(items[1]!.getAttribute('aria-disabled')).toBe('true');
    await user.click(items[0]!);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('does nothing on Enter when the composer is empty', async () => {
    const { input, user } = await mount();
    await user.click(input);
    await user.keyboard('{Enter}');
    expect(input.value).toBe('');
    expect(noticeKind()).toBe('none');
  });

  it('exposes a blocked send as disabled-with-reason, never as an enabled action', async () => {
    const onSend = vi.fn();
    const { user } = await mount({ initial: 'metin', onSend, block: PROVIDER_BLOCK });
    const send = screen.getByTestId('composer-send');
    expect(send.getAttribute('aria-disabled')).toBe('true');
    expect(send.getAttribute('data-reason')).toBe('provider');
    await user.click(send);
    expect(onSend).not.toHaveBeenCalled();
    expect(noticeKind()).toBe('blocked');
  });

  it('Esc clears the text and offers undo', async () => {
    const { input, user } = await mount({ initial: 'silinecek metin' });
    await user.click(input);
    await user.keyboard('{Escape}');
    expect(input.value).toBe('');
    expect(noticeKind()).toBe('cleared');

    await user.click(screen.getByTestId('composer-undo'));
    expect(input.value).toBe('silinecek metin');
    expect(noticeKind()).toBe('none');
  });

  it('shows the clear button only when there is text', async () => {
    const { input, user } = await mount();
    expect(screen.queryByTestId('composer-clear')).toBeNull();
    await user.type(input, 'a');
    await user.click(screen.getByTestId('composer-clear'));
    expect(input.value).toBe('');
  });

  it('inserts a template and selects its placeholder token so typing replaces it', async () => {
    const { input, user } = await mount();
    await user.click(screen.getByText('apply-jira'));

    await waitFor(() => expect(input.value.startsWith('<JIRA-KAYDI> kaydını test et.')).toBe(true));
    expect(document.activeElement).toBe(input);
    expect(input.value.slice(input.selectionStart, input.selectionEnd)).toBe('<JIRA-KAYDI>');

    await user.keyboard('MOB-1245');
    expect(input.value.startsWith('MOB-1245 kaydını test et.')).toBe(true);
  });

  it('replaces an untouched template, but appends once the user has typed', async () => {
    const { input, user } = await mount();
    await user.click(screen.getByText('apply-jira'));
    await waitFor(() => expect(input.value).toBe(t('quickActions.jira.template')));

    // Browsing the starters: the second one replaces the first.
    await user.click(screen.getByText('apply-app'));
    await waitFor(() => expect(input.value).toBe(t('quickActions.app.template')));
    expect(input.value.slice(input.selectionStart, input.selectionEnd)).toBe('<uygulama adresi>');

    // The user fills the placeholder in: from now on nothing they wrote is replaced.
    await user.keyboard('https://ornek.test');
    const own = input.value;
    await user.click(screen.getByText('apply-jira'));
    await waitFor(() => expect(input.value).toBe(`${own}\n\n${t('quickActions.jira.template')}`));
    expect(input.value.slice(input.selectionStart, input.selectionEnd)).toBe('<JIRA-KAYDI>');
  });

  it('does not send a template whose placeholder is still unfilled: it selects the token', async () => {
    const onSend = vi.fn();
    const { input, user } = await mount({ onSend });
    await user.click(screen.getByText('apply-jira'));
    await waitFor(() => expect(input.value).not.toBe(''));
    input.setSelectionRange(input.value.length, input.value.length);
    await user.keyboard('{Enter}');

    const notice = screen.getByTestId('composer-notice');
    expect(onSend).not.toHaveBeenCalled();
    expect(noticeKind()).toBe('placeholder');
    expect(notice.textContent).toContain('<JIRA-KAYDI>');
    expect(notice.textContent).not.toMatch(/FAZ/);
    expect(input.value.slice(input.selectionStart, input.selectionEnd)).toBe('<JIRA-KAYDI>');

    await user.keyboard('MOB-1245{Enter}');
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]?.[0]).toMatch(/^MOB-1245 kaydını test et\./);
  });

  it('takes no room for the notice while there is nothing to say', async () => {
    await mount();
    expect(screen.getByTestId('composer-notice').childNodes).toHaveLength(0);
  });

  it('shows the counter only near the limit and never exceeds it', async () => {
    const { input } = await mount({ maxLength: 20 });
    expect(screen.queryByTestId('composer-counter')).toBeNull();

    fireEvent.change(input, { target: { value: 'a'.repeat(17) } });
    expect(screen.queryByTestId('composer-counter')).toBeNull();

    fireEvent.change(input, { target: { value: 'a'.repeat(18) } });
    expect(screen.getByTestId('composer-counter').textContent).toBe('18 / 20');

    fireEvent.change(input, { target: { value: 'ş'.repeat(30) } });
    expect(input.value).toHaveLength(20);
    expect(screen.getByTestId('composer-notice').textContent).toBe(t('composer.limitReached'));
  });

  it('refuses a template that would not fit and says so', async () => {
    const { input, user } = await mount({ initial: 'x'.repeat(15), maxLength: 20 });
    await user.click(screen.getByText('apply-jira'));
    expect(input.value).toBe('x'.repeat(15));
    expect(noticeKind()).toBe('too-long');
  });
});
