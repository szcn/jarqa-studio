import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { t } from '../i18n';
import { result, summary } from '../test/chats';
import { ChatStatus, ChatTime } from './ChatStatus';

const status = () => screen.getByTestId('chat-status');

describe('K-450: the state of a conversation in a list', () => {
  it('a question that waits for the person comes before the result', () => {
    render(
      <ChatStatus
        summary={summary({ openQuestion: true, result: result('failed', 'Başarısız') })}
      />,
    );
    expect(status().getAttribute('data-status')).toBe('waiting');
    expect(status().textContent).toBe(t('chats.waiting'));
  });

  it('otherwise the last request’s result, in the server’s own words and toned by the verdict', () => {
    const { rerender } = render(
      <ChatStatus summary={summary({ result: result('passed', 'Kısmen geçti') })} />,
    );
    // The label is not looked up again: whatever the server calls the result is shown.
    expect(status().textContent).toBe('Kısmen geçti');
    expect(status().getAttribute('data-status')).toBe('passed');
    expect(status().firstElementChild!.className).toContain('text-success');

    rerender(<ChatStatus summary={summary({ result: result('failed', 'Başarısız') })} />);
    expect(status().firstElementChild!.className).toContain('text-failure');
    rerender(<ChatStatus summary={summary({ result: result('in_progress', 'Sürüyor') })} />);
    expect(status().getAttribute('data-status')).toBe('running');
    expect(status().firstElementChild!.className).toContain('text-running');
    rerender(<ChatStatus summary={summary({ result: result('blocked', 'Engelli') })} />);
    expect(status().firstElementChild!.className).toContain('text-warning');
  });

  it('K-458: a result made of several runs says how many, quietly and only where asked', () => {
    const two = summary({ result: result('failed', 'Başarısız', 2) });
    const { rerender } = render(<ChatStatus summary={two} runCount />);
    const count = screen.getByTestId('chat-run-count');
    expect(count.textContent).toBe(t('chats.runCount', { count: '2' }));
    expect(count.textContent).toBe('2 koşu');
    expect(count.className).toContain('text-fg-muted');
    // Beside the pill, not in it: the status element's text stays the verdict's name.
    expect(status().textContent).toBe('Başarısız');
    expect(status().contains(count)).toBe(false);

    // The sidebar does not ask for it.
    rerender(<ChatStatus summary={two} />);
    expect(screen.queryByTestId('chat-run-count')).toBeNull();
    expect(status().textContent).toBe('Başarısız');
    // One run is the usual case and needs no number; a waiting question shows no result at all.
    rerender(<ChatStatus summary={summary({ result: result('passed', 'Geçti') })} runCount />);
    expect(screen.queryByTestId('chat-run-count')).toBeNull();
    rerender(<ChatStatus summary={{ ...two, openQuestion: true }} runCount />);
    expect(screen.queryByTestId('chat-run-count')).toBeNull();
  });

  it('K-388: why it reads so is the hover text, as in the run list', () => {
    const why = '2 testte ölçülmüş doğrulama yok; sonucu ajan verdi.';
    const passed = { ...result('passed', 'Geçti'), verdictReason: why };
    const { rerender } = render(<ChatStatus summary={summary({ result: passed })} />);
    expect(status().getAttribute('title')).toBe(why);
    rerender(<ChatStatus summary={summary({ result: { ...passed, verdictReason: null } })} />);
    expect(status().hasAttribute('title')).toBe(false);
  });

  it('no run is a quiet text, not a pill that looks like a result', () => {
    render(<ChatStatus summary={summary()} />);
    expect(status().textContent).toBe(t('chats.noRun'));
    expect(status().getAttribute('data-status')).toBe('no_run');
    expect(status().querySelector('[data-dot]')).toBeNull();
    expect(status().className).toContain('text-fg-muted');
  });

  it('draws nothing until the summary has been read', () => {
    render(<ChatStatus summary={undefined} />);
    expect(screen.queryByTestId('chat-status')).toBeNull();
  });
});

describe('K-469: the time of a conversation on a page that is left open', () => {
  afterEach(() => vi.useRealTimers());

  it('goes on with the clock: "4 dk" is not still "4 dk" an hour later', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T09:00:00Z'));
    const { unmount } = render(
      <>
        <ChatTime value="2027-01-01T08:56:00Z" />
        <ChatTime value="2027-01-01T08:59:50Z" />
      </>,
    );
    const shown = () => [...document.querySelectorAll('time')].map((time) => time.textContent);
    expect(shown()).toEqual(['4 dk', 'Şimdi']);

    // Nothing arrives from the server; only time passes.
    act(() => void vi.advanceTimersByTime(60_000));
    expect(shown()).toEqual(['5 dk', '1 dk']);
    act(() => void vi.advanceTimersByTime(60 * 60_000));
    expect(shown()).toEqual(['1 sa', '1 sa']);
    // The exact time does not move.
    expect(document.querySelector('time')!.getAttribute('dateTime')).toBe('2027-01-01T08:56:00Z');

    // One clock for all of them, and none when nothing shows a time.
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is read again at once when the page is looked at again', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T09:00:00Z'));
    render(<ChatTime value="2027-01-01T08:56:00Z" />);
    // A hidden tab's timers are held back by the browser: the clock jumps, no tick came.
    vi.setSystemTime(new Date('2027-01-01T11:00:00Z'));
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(document.querySelector('time')!.textContent).toBe('2 sa');
  });
});
