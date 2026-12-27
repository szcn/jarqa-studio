import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, useState } from 'react';
import { describe, expect, it } from 'vitest';
import { InlineConfirm } from './parts';

/** The pattern of the question cards: the trigger stays, disabled while the confirmation is open. */
function DisabledTrigger() {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" disabled={open} onClick={() => setOpen(true)} data-testid="trigger">
        Durdur
      </button>
      {open ? (
        <InlineConfirm
          title="Durdurulsun mu?"
          body="Koşu durur."
          confirmLabel="Durdur"
          onConfirm={() => setOpen(false)}
          onCancel={() => setOpen(false)}
          testId="confirm"
        />
      ) : null}
    </div>
  );
}

/** The pattern of the editors: the confirmation takes the trigger's place. */
function ReplacedTrigger() {
  const [open, setOpen] = useState(false);
  return open ? (
    <InlineConfirm
      title="Silinsin mi?"
      body="Geri alınamaz."
      confirmLabel="Sil"
      danger
      onConfirm={() => setOpen(false)}
      onCancel={() => setOpen(false)}
      testId="confirm"
    />
  ) : (
    <button type="button" onClick={() => setOpen(true)} data-testid="trigger">
      Sil
    </button>
  );
}

/** A flow that puts focus somewhere on purpose after confirming. */
function MovesFocus() {
  const [open, setOpen] = useState(false);
  const next = useRef<HTMLInputElement>(null);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)} data-testid="trigger">
        Değiştir
      </button>
      <input ref={next} aria-label="sonraki" data-testid="next" />
      {open ? (
        <InlineConfirm
          title="Değiştirilsin mi?"
          body="…"
          confirmLabel="Değiştir"
          onConfirm={() => {
            setOpen(false);
            next.current?.focus();
          }}
          onCancel={() => setOpen(false)}
          testId="confirm"
        />
      ) : null}
    </div>
  );
}

describe('InlineConfirm focus (B71-05)', () => {
  it('Esc gives focus back to a trigger that was disabled while the confirmation was open', async () => {
    const user = userEvent.setup();
    render(<DisabledTrigger />);
    await user.click(screen.getByTestId('trigger'));
    expect(document.activeElement).toBe(screen.getByTestId('confirm-cancel'));
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('confirm')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('trigger')));
  });

  it('cancel and confirm give focus back to the trigger that the confirmation replaced', async () => {
    const user = userEvent.setup();
    render(<ReplacedTrigger />);
    await user.click(screen.getByTestId('trigger'));
    await user.click(screen.getByTestId('confirm-cancel'));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('trigger')));

    await user.click(screen.getByTestId('trigger'));
    await user.click(screen.getByTestId('confirm-accept'));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('trigger')));
  });

  it('leaves focus where the flow put it on purpose', async () => {
    const user = userEvent.setup();
    render(<MovesFocus />);
    await user.click(screen.getByTestId('trigger'));
    await user.click(screen.getByTestId('confirm-accept'));
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(document.activeElement).toBe(screen.getByTestId('next'));
  });
});
