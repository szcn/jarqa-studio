import {
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react';
import { Button, ErrorState, Input } from '../../ds';
import { t } from '../../i18n';
import type { JiraFailureText } from './model';

/** Inline, non-modal confirmation. Esc cancels; focus starts on the safe choice. */
export function InlineConfirm({
  title,
  body,
  confirmLabel,
  danger,
  onConfirm,
  onCancel,
  testId,
}: {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm(): void;
  onCancel(): void;
  testId: string;
}) {
  const titleId = useId();
  const bodyId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => cancelRef.current?.focus(), []);
  return (
    <div
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      data-testid={testId}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onCancel();
        }
      }}
      className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-sm border border-line bg-warning-soft px-3 py-2.5"
    >
      <div className="min-w-0 flex-1 basis-64">
        <h5 id={titleId} className="text-sm font-medium text-fg">
          {title}
        </h5>
        <p id={bodyId} className="text-sm text-pretty text-fg-body">
          {body}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Button ref={cancelRef} size="sm" onClick={onCancel} data-testid={`${testId}-cancel`}>
          {t('common.cancel')}
        </Button>
        <Button
          size="sm"
          variant={danger ? 'danger' : 'primary'}
          onClick={onConfirm}
          data-testid={`${testId}-accept`}
        >
          {confirmLabel}
        </Button>
      </div>
    </div>
  );
}

/** A confirm region unmounts with focus inside it; hand focus back once its opener is enabled. */
export function restoreFocus(ref: RefObject<HTMLElement | null>) {
  setTimeout(() => ref.current?.focus(), 0);
}

export interface SecretFieldHandle {
  /** Returns what was typed and empties the field in the same step. */
  take(): string;
  focus(): void;
}

/**
 * Token entry. The input is UNCONTROLLED: the value exists only in the DOM node while it is
 * typed. React state holds one boolean ("something was typed"), never the text. `take()` reads
 * the value once and clears the node before any request is made, so the token is never in
 * component state, a store, the query cache, browser storage or a log, and is gone from the
 * page whatever the request answers.
 */
export function SecretField({
  handle,
  label,
  hint,
  error,
  disabled,
  onFilledChange,
  testId,
}: {
  handle: Ref<SecretFieldHandle>;
  label: string;
  hint?: string;
  error?: string;
  disabled?: boolean;
  onFilledChange(filled: boolean): void;
  testId: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  useImperativeHandle(
    handle,
    () => ({
      take() {
        const node = inputRef.current;
        if (node === null) return '';
        const value = node.value;
        node.value = '';
        onFilledChange(false);
        return value;
      },
      focus: () => inputRef.current?.focus(),
    }),
    [onFilledChange],
  );
  // Leaving the form (cancel, unmount) must not leave a token in a detached node either.
  useEffect(() => {
    const node = inputRef.current;
    return () => {
      if (node !== null) node.value = '';
    };
  }, []);
  return (
    <Input
      ref={inputRef}
      type="password"
      autoComplete="off"
      autoCapitalize="off"
      autoCorrect="off"
      spellCheck={false}
      label={label}
      hint={hint}
      error={error}
      disabled={disabled}
      onInput={(event) => onFilledChange(event.currentTarget.value !== '')}
      data-testid={testId}
    />
  );
}

/** Whether a `SecretField` has text, without ever holding the text. */
export function useSecretFilled(): [boolean, (filled: boolean) => void] {
  return useState(false);
}

/** A failed request: one sentence, the technical text below it, always plain text. */
export function FailureNote({
  title,
  failure,
  actions,
  testId,
}: {
  title: string;
  failure: JiraFailureText;
  actions?: ReactNode;
  testId: string;
}) {
  return (
    <div data-testid={testId}>
      <ErrorState
        compact
        title={title}
        description={failure.summary}
        detail={failure.detail}
        actions={actions}
      />
    </div>
  );
}

/** A short "it worked" line, announced politely. */
export function Notice({ text, testId }: { text: string | null; testId: string }) {
  return text === null ? null : (
    <p role="status" className="text-sm text-fg-secondary" data-testid={testId}>
      {text}
    </p>
  );
}
