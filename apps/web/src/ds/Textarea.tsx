import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  type Ref,
  type TextareaHTMLAttributes,
} from 'react';
import { cx } from '../lib/cx';
import { describedBy, FieldFrame, type FieldChrome } from './Input';

/**
 * Grows a textarea with its content up to `maxHeight` pixels, then scrolls.
 * Returns a ref callback to attach to the element.
 */
export function useAutoGrow(value: string, maxHeight: number, external?: Ref<HTMLTextAreaElement>) {
  const node = useRef<HTMLTextAreaElement | null>(null);

  const resize = useCallback(() => {
    const element = node.current;
    if (!element) return;
    element.style.height = 'auto';
    const next = Math.min(element.scrollHeight, maxHeight);
    element.style.height = `${next}px`;
    element.style.overflowY = element.scrollHeight > maxHeight ? 'auto' : 'hidden';
  }, [maxHeight]);

  useLayoutEffect(resize, [value, resize]);

  useLayoutEffect(() => {
    // Width changes re-wrap the text, which changes the height it needs.
    const element = node.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    let width = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth !== width) {
        width = element.clientWidth;
        resize();
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [resize]);

  return useCallback(
    (element: HTMLTextAreaElement | null) => {
      node.current = element;
      if (typeof external === 'function') external(element);
      else if (external) external.current = element;
    },
    [external],
  );
}

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement>, FieldChrome {
  value: string;
  /** Height cap in pixels before the field scrolls. */
  maxHeight?: number;
  ref?: Ref<HTMLTextAreaElement>;
}

export function Textarea({
  label,
  hint,
  error,
  className,
  id,
  disabled,
  value,
  maxHeight = 240,
  rows = 3,
  ref,
  ...rest
}: TextareaProps) {
  const autoId = useId();
  const fieldId = id ?? autoId;
  const setRef = useAutoGrow(value, maxHeight, ref);
  return (
    <FieldFrame id={fieldId} label={label} hint={hint} error={error}>
      <div
        className={cx('field flex rounded-sm', className)}
        data-invalid={error ? '' : undefined}
        data-disabled={disabled ? '' : undefined}
      >
        <textarea
          ref={setRef}
          id={fieldId}
          rows={rows}
          value={value}
          disabled={disabled}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy(fieldId, { hint, error })}
          className="min-w-0 flex-1 resize-none bg-transparent px-2.5 py-1.5 text-sm text-fg disabled:cursor-not-allowed disabled:text-fg-muted"
          {...rest}
        />
      </div>
    </FieldFrame>
  );
}
