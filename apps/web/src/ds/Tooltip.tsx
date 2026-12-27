import { Tooltip as Base } from '@base-ui/react/tooltip';
import type { ReactElement, ReactNode } from 'react';
import { Kbd } from './Kbd';

export const TooltipProvider = Base.Provider;

export interface TooltipProps {
  content: ReactNode;
  /** Optional shortcut hint rendered after the text. */
  shortcut?: string;
  side?: 'top' | 'right' | 'bottom' | 'left';
  /** The trigger. Must be a single focusable element. */
  children: ReactElement<Record<string, unknown>>;
  disabled?: boolean;
}

/** Supplementary hint on hover and keyboard focus. Never the only carrier of information. */
export function Tooltip({ content, shortcut, side = 'bottom', children, disabled }: TooltipProps) {
  if (disabled) return children;
  return (
    <Base.Root>
      <Base.Trigger render={children} />
      <Base.Portal>
        <Base.Positioner side={side} sideOffset={6} className="z-popup">
          <Base.Popup
            className={
              'flex max-w-64 items-center gap-2 rounded-sm border border-line-strong bg-raised px-2 py-1 text-xs text-fg shadow-popup ' +
              'origin-(--transform-origin) transition-opacity motion-fast data-ending-style:opacity-0 data-starting-style:opacity-0'
            }
          >
            <span>{content}</span>
            {shortcut ? <Kbd>{shortcut}</Kbd> : null}
          </Base.Popup>
        </Base.Positioner>
      </Base.Portal>
    </Base.Root>
  );
}
