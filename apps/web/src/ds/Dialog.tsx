import { Dialog as Base } from '@base-ui/react/dialog';
import { X } from 'lucide-react';
import type { ReactNode } from 'react';
import { cx } from '../lib/cx';

const backdropClass =
  'fixed inset-0 z-overlay bg-scrim transition-opacity motion-base data-starting-style:opacity-0 data-ending-style:opacity-0';

const closeClass =
  'inline-flex size-7 shrink-0 items-center justify-center rounded-sm text-fg-secondary transition-colors motion-fast hover:bg-hover hover:text-fg';

export interface DialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  /** Action row, right aligned. */
  footer?: ReactNode;
  closeLabel: string;
  /** `wide`: as large as its content, up to the window (a picture). */
  size?: 'md' | 'wide';
}

/**
 * Modal dialog: focus is trapped, Esc and backdrop click close, focus returns to the opener.
 *
 * It never grows past the window (K-467): the title and the action row stay in view and what is
 * between them scrolls, so a long form can be finished on a phone and in a low window.
 */
export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  closeLabel,
  size = 'md',
}: DialogProps) {
  return (
    <Base.Root open={open} onOpenChange={onOpenChange}>
      <Base.Portal>
        <Base.Backdrop className={backdropClass} />
        <Base.Popup
          className={cx(
            'fixed top-1/2 left-1/2 z-overlay -translate-x-1/2 -translate-y-1/2',
            'flex max-h-[calc(100dvh-2rem)] flex-col',
            size === 'wide' ? 'w-max max-w-[calc(100vw-2rem)]' : 'w-[calc(100vw-2rem)] max-w-md',
            'rounded-lg border border-line-strong bg-panel shadow-popup outline-none',
            'transition-[opacity,scale] motion-base data-starting-style:scale-[0.98] data-starting-style:opacity-0 data-ending-style:scale-[0.98] data-ending-style:opacity-0',
          )}
        >
          <div className="flex shrink-0 items-start gap-3 px-5 pt-4">
            <div className="min-w-0 flex-1">
              <Base.Title className="text-base font-semibold text-fg">{title}</Base.Title>
              {description ? (
                <Base.Description className="mt-1 text-sm text-fg-secondary">
                  {description}
                </Base.Description>
              ) : null}
            </div>
            <Base.Close aria-label={closeLabel} className={cx(closeClass, '-mr-2')}>
              <X className="size-4" aria-hidden="true" />
            </Base.Close>
          </div>
          {children ? (
            // The bottom padding keeps the focus ring of the last field inside the scrolling box.
            <div className="min-h-0 overflow-y-auto px-5 pt-3 pb-1 text-sm text-fg-body">
              {children}
            </div>
          ) : null}
          <div
            className={cx('flex shrink-0 justify-end gap-2 px-5 pb-4', children ? 'pt-4' : 'pt-5')}
          >
            {footer}
          </div>
        </Base.Popup>
      </Base.Portal>
    </Base.Root>
  );
}

export interface DrawerProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  /** Accessible name; rendered visually hidden unless `showTitle`. */
  title: string;
  side?: 'left' | 'right';
  closeLabel: string;
  children: ReactNode;
  className?: string;
  /** Extra content on the header row, before the close button. */
  header?: ReactNode;
  /** The sheet's id, for the `aria-controls` of the button that opens it. */
  id?: string;
}

/** Edge-anchored modal sheet. Same focus trap and dismissal as Dialog. */
export function Drawer({
  open,
  onOpenChange,
  title,
  side = 'left',
  closeLabel,
  children,
  className,
  header,
  id,
}: DrawerProps) {
  return (
    <Base.Root open={open} onOpenChange={onOpenChange}>
      <Base.Portal>
        <Base.Backdrop className={backdropClass} />
        <Base.Popup
          id={id}
          className={cx(
            'fixed inset-y-0 z-overlay flex w-[min(18rem,calc(100vw-3rem))] flex-col bg-panel outline-none',
            'transition-transform motion-slow',
            side === 'left'
              ? 'left-0 border-r border-line data-starting-style:-translate-x-full data-ending-style:-translate-x-full'
              : 'right-0 border-l border-line data-starting-style:translate-x-full data-ending-style:translate-x-full',
            className,
          )}
        >
          <div className="flex h-(--layout-topbar-h) shrink-0 items-center justify-between gap-2 border-b border-line pr-2 pl-3">
            <Base.Title className={header ? 'sr-only' : 'text-sm font-semibold text-fg'}>
              {title}
            </Base.Title>
            {header}
            <Base.Close aria-label={closeLabel} className={closeClass}>
              <X className="size-4" aria-hidden="true" />
            </Base.Close>
          </div>
          <div className="flex min-h-0 flex-1 flex-col">{children}</div>
        </Base.Popup>
      </Base.Portal>
    </Base.Root>
  );
}
