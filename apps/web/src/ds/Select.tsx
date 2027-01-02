import { Select as Base } from '@base-ui/react/select';
import { Check, ChevronsUpDown } from 'lucide-react';
import { cx } from '../lib/cx';
import { popupClass } from './popup';

export interface SelectOption<V extends string> {
  value: V;
  label: string;
}

export interface SelectProps<V extends string> {
  value: V;
  onValueChange(value: V): void;
  options: readonly SelectOption<NoInfer<V>>[];
  /** Accessible name when there is no visible label wired with `aria-labelledby`. */
  'aria-label'?: string;
  'aria-labelledby'?: string;
  /**
   * What is chosen, said in front of the value ("Kaynak  Tümü"): for a select in a toolbar,
   * which has no label above it. Not the accessible name; that stays with `aria-label`.
   */
  prefix?: string;
  disabled?: boolean;
  className?: string;
  'data-testid'?: string;
}

export function Select<V extends string>({
  value,
  onValueChange,
  options,
  prefix,
  disabled,
  className,
  ...aria
}: SelectProps<V>) {
  return (
    <Base.Root
      value={value}
      onValueChange={(next) => {
        if (next !== null) onValueChange(next as V);
      }}
      items={options as SelectOption<V>[]}
      disabled={disabled}
    >
      <Base.Trigger
        {...aria}
        className={cx(
          'inline-flex h-8 min-w-36 items-center justify-between gap-2 rounded-sm border border-line bg-panel pr-2 pl-2.5 text-sm text-fg',
          'transition-colors motion-fast hover:border-line-strong hover:bg-hover data-popup-open:bg-raised',
          'data-disabled:cursor-not-allowed data-disabled:border-line-subtle data-disabled:bg-canvas data-disabled:text-fg-muted',
          className,
        )}
      >
        {prefix !== undefined ? (
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span aria-hidden="true" className="shrink-0 text-xs text-fg-muted">
              {prefix}
            </span>
            <Base.Value />
          </span>
        ) : (
          <Base.Value />
        )}
        <Base.Icon className="flex text-fg-muted">
          <ChevronsUpDown className="size-3.5" aria-hidden="true" />
        </Base.Icon>
      </Base.Trigger>
      <Base.Portal>
        <Base.Positioner className="z-popup" sideOffset={4} alignItemWithTrigger={false}>
          <Base.Popup className={cx(popupClass, 'min-w-(--anchor-width)')}>
            {options.map((option) => (
              <Base.Item
                key={option.value}
                value={option.value}
                className="grid cursor-pointer grid-cols-[1fr_auto] items-center gap-3 rounded-sm px-2 py-1.5 text-sm text-fg-body outline-none select-none data-highlighted:bg-hover data-highlighted:text-fg"
              >
                <Base.ItemText>{option.label}</Base.ItemText>
                <Base.ItemIndicator className="flex text-fg">
                  <Check className="size-3.5" aria-hidden="true" />
                </Base.ItemIndicator>
              </Base.Item>
            ))}
          </Base.Popup>
        </Base.Positioner>
      </Base.Portal>
    </Base.Root>
  );
}
