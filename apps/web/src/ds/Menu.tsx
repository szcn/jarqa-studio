import { Menu as Base } from '@base-ui/react/menu';
import type { ReactElement, ReactNode } from 'react';
import { cx } from '../lib/cx';
import { Kbd } from './Kbd';
import { popupClass } from './popup';

export type MenuEntry =
  | {
      id: string;
      label: string;
      icon?: ReactNode;
      shortcut?: string;
      danger?: boolean;
      disabled?: boolean;
      onSelect(): void;
    }
  | { separator: true; id: string };

export interface MenuProps {
  /** The element that opens the menu (a button). */
  trigger: ReactElement<Record<string, unknown>>;
  items: readonly MenuEntry[];
  align?: 'start' | 'center' | 'end';
  /**
   * Where focus goes when the menu closes; by default back to the trigger. An item that puts
   * focus somewhere itself (a text field) returns that element here.
   */
  finalFocus?: () => HTMLElement | null | undefined;
}

/** Dropdown menu: arrow keys, typeahead, Esc and focus return come from the primitive. */
export function Menu({ trigger, items, align = 'end', finalFocus }: MenuProps) {
  return (
    <Base.Root>
      <Base.Trigger render={trigger} />
      <Base.Portal>
        <Base.Positioner className="z-popup" sideOffset={4} align={align}>
          <Base.Popup
            className={cx(popupClass, 'min-w-44')}
            finalFocus={finalFocus === undefined ? undefined : () => finalFocus() ?? true}
          >
            {items.map((item) =>
              'separator' in item ? (
                <Base.Separator key={item.id} className="mx-1 my-1 h-px bg-line" />
              ) : (
                <Base.Item
                  key={item.id}
                  disabled={item.disabled}
                  onClick={item.onSelect}
                  className={cx(
                    'flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-none select-none',
                    'data-highlighted:bg-hover data-disabled:cursor-not-allowed data-disabled:text-fg-muted',
                    item.danger ? 'text-failure' : 'text-fg-body data-highlighted:text-fg',
                  )}
                >
                  {item.icon ? (
                    <span className="flex shrink-0 [&_svg]:size-3.5">{item.icon}</span>
                  ) : null}
                  <span className="flex-1">{item.label}</span>
                  {item.shortcut ? <Kbd>{item.shortcut}</Kbd> : null}
                </Base.Item>
              ),
            )}
          </Base.Popup>
        </Base.Positioner>
      </Base.Portal>
    </Base.Root>
  );
}
