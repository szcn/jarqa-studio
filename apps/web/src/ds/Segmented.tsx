import { useRef, type KeyboardEvent } from 'react';
import { cx } from '../lib/cx';

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  testId?: string;
}

/**
 * Two or three choices of which exactly one holds, side by side (K-467; first drawn for the
 * "Benim | Herkes" switch of `/chats`, K-450). A radio group: the arrow keys move the choice.
 */
export function Segmented<T extends string>({
  value,
  options,
  onValueChange,
  label,
  className,
  ...rest
}: {
  value: T;
  /** The choice is typed by `value` alone; the options and the setter must fit it. */
  options: readonly SegmentedOption<NoInfer<T>>[];
  onValueChange(value: NoInfer<T>): void;
  /** The accessible name of the group. */
  label: string;
  className?: string;
  'data-testid'?: string;
}) {
  const buttons = useRef<Record<string, HTMLButtonElement | null>>({});
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const step =
      event.key === 'ArrowRight' || event.key === 'ArrowDown'
        ? 1
        : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
          ? -1
          : 0;
    if (step === 0) return;
    event.preventDefault();
    const at = options.findIndex((option) => option.value === value);
    const next = options[(at + step + options.length) % options.length]!;
    onValueChange(next.value);
    buttons.current[next.value]?.focus();
  }
  return (
    <div
      role="radiogroup"
      aria-label={label}
      onKeyDown={onKeyDown}
      className={cx('flex shrink-0 rounded-sm border border-line bg-sunken p-0.5', className)}
      {...rest}
    >
      {options.map((option) => (
        <button
          key={option.value}
          ref={(element) => {
            buttons.current[option.value] = element;
          }}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          tabIndex={value === option.value ? 0 : -1}
          onClick={() => onValueChange(option.value)}
          data-testid={option.testId}
          className={cx(
            'h-8 min-w-18 rounded-xs px-3 text-xs font-semibold transition-colors motion-fast pointer-coarse:h-9',
            value === option.value ? 'bg-raised text-fg' : 'text-fg-secondary hover:text-fg',
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
