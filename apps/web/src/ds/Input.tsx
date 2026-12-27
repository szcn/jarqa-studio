import { useId, type InputHTMLAttributes, type ReactNode, type Ref } from 'react';
import { cx } from '../lib/cx';

export interface FieldChrome {
  label?: string;
  hint?: string;
  /** Error text. Sets aria-invalid and replaces the hint. */
  error?: string;
}

export function FieldFrame({
  id,
  label,
  hint,
  error,
  children,
}: FieldChrome & { id: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {label ? (
        <label htmlFor={id} className="text-xs font-medium text-fg-secondary">
          {label}
        </label>
      ) : null}
      {children}
      {error ? (
        <p id={`${id}-error`} role="alert" className="text-xs text-failure">
          {error}
        </p>
      ) : hint ? (
        <p id={`${id}-hint`} className="text-xs text-fg-muted">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export function describedBy(id: string, chrome: FieldChrome): string | undefined {
  if (chrome.error) return `${id}-error`;
  if (chrome.hint) return `${id}-hint`;
  return undefined;
}

export interface InputProps extends InputHTMLAttributes<HTMLInputElement>, FieldChrome {
  leading?: ReactNode;
  trailing?: ReactNode;
  ref?: Ref<HTMLInputElement>;
}

export function Input({
  label,
  hint,
  error,
  leading,
  trailing,
  className,
  id,
  disabled,
  ref,
  ...rest
}: InputProps) {
  const autoId = useId();
  const fieldId = id ?? autoId;
  return (
    <FieldFrame id={fieldId} label={label} hint={hint} error={error}>
      <div
        className={cx('field flex h-8 items-center gap-2 rounded-sm px-2.5', className)}
        data-invalid={error ? '' : undefined}
        data-disabled={disabled ? '' : undefined}
      >
        {leading ? (
          <span className="flex shrink-0 text-fg-muted [&_svg]:size-3.5">{leading}</span>
        ) : null}
        <input
          ref={ref}
          id={fieldId}
          disabled={disabled}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy(fieldId, { hint, error })}
          className="h-full min-w-0 flex-1 bg-transparent text-sm text-fg disabled:cursor-not-allowed disabled:text-fg-muted"
          {...rest}
        />
        {trailing ? (
          <span className="flex shrink-0 items-center text-fg-muted">{trailing}</span>
        ) : null}
      </div>
    </FieldFrame>
  );
}
