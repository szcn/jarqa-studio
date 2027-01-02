import { Search, X } from 'lucide-react';
import type { Ref } from 'react';
import { cx } from '../lib/cx';
import { IconButton } from './IconButton';
import { Input, type InputProps } from './Input';

export interface SearchFieldProps extends Omit<
  InputProps,
  'type' | 'leading' | 'trailing' | 'value' | 'onChange'
> {
  value: string;
  onValueChange(value: string): void;
  /** The accessible name of the button that empties the field. */
  clearLabel: string;
  clearTestId?: string;
  /** The button was used (default: `onValueChange('')`, as when the text is deleted by hand). */
  onClear?(): void;
  ref?: Ref<HTMLInputElement>;
}

/**
 * The search box of every list (K-467; first drawn for `/chats`, K-450): a magnifier in front,
 * and a button that empties the field while it holds text. The browser's own cancel mark is
 * hidden, so there is one way to clear and it looks the same everywhere. What the search looks
 * in is said by the placeholder; the page gives the accessible name (`aria-label` or `label`).
 */
export function SearchField({
  value,
  onValueChange,
  clearLabel,
  clearTestId,
  onClear,
  className,
  ...rest
}: SearchFieldProps) {
  return (
    <Input
      type="search"
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
      leading={<Search aria-hidden="true" />}
      trailing={
        value !== '' ? (
          <IconButton
            size="sm"
            label={clearLabel}
            tooltip={false}
            onClick={() => (onClear ? onClear() : onValueChange(''))}
            data-testid={clearTestId}
            className="-mr-1.5 size-6"
          >
            <X aria-hidden="true" />
          </IconButton>
        ) : null
      }
      className={cx(
        'h-9 w-full pointer-coarse:h-10 [&_input::-webkit-search-cancel-button]:hidden',
        className,
      )}
      {...rest}
    />
  );
}
