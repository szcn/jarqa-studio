import { DRAFT_MAX_LENGTH } from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { ArrowUp, Plus, Square, Ticket, Undo2, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react';
import { IconButton, Kbd, Menu, Spinner, Tooltip, useAutoGrow, type MenuEntry } from '../ds';
import { t, type MessageKey } from '../i18n';
import { cx } from '../lib/cx';
import { formatNumber } from '../lib/format';
import type { SyncStatus } from '../sync/syncedValue';
import { findPlaceholder, insertTemplate } from './quickActions';

/** The counter stays hidden until the draft is within this share of the limit. */
export const COUNTER_THRESHOLD = 0.9;
/** The text area grows with its content up to this height in px, then scrolls inside. */
export const COMPOSER_MAX_HEIGHT = 320;

export interface ComposerHandle {
  /** Inserts a quick-start template and selects its placeholder. False when it would not fit. */
  applyTemplate(template: string): boolean;
  focus(): void;
}

/** Why nothing can be sent right now. The text is shown; the reason is for tests and styling. */
export interface ComposerBlock {
  reason: 'provider' | 'busy' | 'sending' | 'token';
  message: string;
  /** Adds a link to the Connections page after the message. */
  connectionsLink?: boolean;
  /** FAZ 10: adds a link to Settings ("Claude hesabım") after the message. */
  settingsLink?: boolean;
}

export interface ComposerProps {
  value: string;
  onChange(value: string): void;
  draftStatus: SyncStatus;
  /** Sends the text (already checked: not empty, no template placeholder left, not blocked). */
  onSend(text: string): void;
  /** Set while sending is impossible; a send attempt then explains why instead of sending. */
  block?: ComposerBlock | null;
  /** A reply is being written: the send control becomes "stop", and Esc stops too. */
  streaming?: boolean;
  onStop?(): void;
  /** Stop was asked for and the server has not confirmed it yet: the control waits. */
  stopping?: boolean;
  /** Message from the owner (a refused send, a failed model change), shown under the field. */
  error?: string | null;
  /** Controls on the left of the toolbar (the agent and model pickers). */
  toolbar?: ReactNode;
  /** K-452: a row inside the card, under the toolbar (the new-chat screen's device and Jira). */
  footer?: ReactNode;
  /** Working entries of the "add" menu, listed before the inputs that do not exist yet. */
  actions?: readonly MenuEntry[];
  /** Two-line field for a conversation in progress; the landing page uses the taller one. */
  compact?: boolean;
  maxLength?: number;
  /**
   * Quick-start templates as inserted. While the text is exactly one of these the user has not
   * written anything yet, so the next template replaces it instead of being appended.
   */
  templates?: readonly string[];
  /** Focus on mount. The page decides (fine pointers only, so no keyboard pops up on touch). */
  autoFocus?: boolean;
  ref?: Ref<ComposerHandle>;
}

type Notice =
  | { kind: 'blocked'; block: ComposerBlock }
  | { kind: 'placeholder'; placeholder: string }
  | { kind: 'cleared'; previous: string }
  | { kind: 'too-long' }
  | null;

const NO_TEMPLATES: readonly string[] = [];
const NO_ACTIONS: readonly MenuEntry[] = [];

const draftStatusKey: Record<Exclude<SyncStatus, 'idle'>, MessageKey> = {
  pending: 'composer.draftSaving',
  synced: 'composer.draftSaved',
  local: 'composer.draftLocal',
};

/**
 * Inputs the composer has room for but that do not exist yet. They are listed disabled and
 * labelled "henüz yok": the place is designed, nothing pretends to work.
 */
const FUTURE_INPUTS: readonly MessageKey[] = [
  'composer.featureSkill',
  'composer.featureFile',
  'composer.featureEnvironment',
];

const linkClass = 'text-fg underline decoration-line-strong underline-offset-2 hover:decoration-fg';

/**
 * The message composer of Skill Mode and of every conversation. It owns the text field and
 * its keys (Enter sends, Shift+Enter breaks the line, Esc stops a reply or clears the text);
 * what "send" and "stop" do, and whether sending is possible, is the owner's business.
 */
export function Composer({
  value,
  onChange,
  draftStatus,
  onSend,
  block = null,
  streaming = false,
  onStop,
  stopping = false,
  error = null,
  toolbar,
  footer,
  actions = NO_ACTIONS,
  compact = false,
  maxLength = DRAFT_MAX_LENGTH,
  templates = NO_TEMPLATES,
  autoFocus = false,
  ref,
}: ComposerProps) {
  const textarea = useRef<HTMLTextAreaElement | null>(null);
  const pendingSelection = useRef<[number, number] | null>(null);
  const focusInputAfterMenu = useRef(false);
  const [notice, setNotice] = useState<Notice>(null);
  const setTextareaRef = useAutoGrow(value, COMPOSER_MAX_HEIGHT, textarea);
  const hintId = useId();
  const noticeId = useId();

  // Apply the placeholder selection after React has written the new value to the DOM.
  useLayoutEffect(() => {
    const range = pendingSelection.current;
    const element = textarea.current;
    if (!range || !element) return;
    pendingSelection.current = null;
    element.focus();
    element.setSelectionRange(range[0], range[1]);
  }, [value]);

  // The field has a different minimum height on the landing page and in a conversation; an
  // empty one is measured again when that changes (its text did not, so auto-grow would not).
  useLayoutEffect(() => {
    const element = textarea.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${Math.min(element.scrollHeight, COMPOSER_MAX_HEIGHT)}px`;
  }, [compact]);

  // The reason a send was refused went away (the reply ended, the provider connected).
  const blocked = block !== null;
  useEffect(() => {
    if (!blocked) setNotice((current) => (current?.kind === 'blocked' ? null : current));
  }, [blocked]);

  const applyTemplate = useCallback(
    (template: string) => {
      const result = insertTemplate(value, template, maxLength, templates);
      if (!result) {
        setNotice({ kind: 'too-long' });
        return false;
      }
      pendingSelection.current = [result.selectionStart, result.selectionEnd];
      setNotice(null);
      if (result.text === value) {
        // Same template twice: the value does not change, so select directly.
        pendingSelection.current = null;
        textarea.current?.focus();
        textarea.current?.setSelectionRange(result.selectionStart, result.selectionEnd);
      } else {
        onChange(result.text);
      }
      return true;
    },
    [value, maxLength, onChange, templates],
  );

  useEffect(() => {
    if (!autoFocus) return;
    const element = textarea.current;
    if (!element || document.activeElement === element) return;
    element.focus({ preventScroll: true });
    element.setSelectionRange(element.value.length, element.value.length);
  }, [autoFocus]);

  useImperativeHandle(ref, () => ({ applyTemplate, focus: () => textarea.current?.focus() }), [
    applyTemplate,
  ]);

  function clear() {
    if (value === '') return;
    setNotice({ kind: 'cleared', previous: value });
    onChange('');
    textarea.current?.focus();
  }

  function attemptSend() {
    if (value.trim() === '') return;
    if (block) {
      setNotice({ kind: 'blocked', block });
      return;
    }
    const placeholder = findPlaceholder(value);
    if (placeholder) {
      // A template token nobody filled in would reach the model as it is: select it instead.
      setNotice({ kind: 'placeholder', placeholder });
      const start = value.indexOf(placeholder);
      textarea.current?.focus();
      textarea.current?.setSelectionRange(start, start + placeholder.length);
      return;
    }
    setNotice(null);
    onSend(value);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      attemptSend();
    } else if (event.key === 'Escape' && streaming && onStop) {
      event.preventDefault();
      if (!stopping) onStop();
    } else if (event.key === 'Escape' && value !== '') {
      event.preventDefault();
      clear();
    }
  }

  const nearLimit = value.length >= maxLength * COUNTER_THRESHOLD;
  const atLimit = value.length >= maxLength;
  const isEmpty = value.trim() === '';
  const canSend = !isEmpty && block === null;

  const futureInputs: MenuEntry[] = FUTURE_INPUTS.map((key) => ({
    id: key,
    label: t('composer.soon', { feature: t(key) }),
    disabled: true,
    onSelect: () => undefined,
  }));
  // B71-03: a Jira issue is added the way the quick start does it: the template goes into the
  // text with its key placeholder selected; typing the key (or pasting the address) brings up
  // the read bar of the mention flow. Focus stays in the text field when the menu closes.
  const jiraInput: MenuEntry = {
    id: 'jira',
    label: t('composer.featureJira'),
    icon: <Ticket aria-hidden="true" />,
    onSelect: () => {
      focusInputAfterMenu.current = true;
      applyTemplate(t('quickActions.jira.template'));
    },
  };
  const inputs: MenuEntry[] = [jiraInput, ...futureInputs];

  return (
    <div className="flex flex-col">
      <div className="field composer-field flex flex-col rounded-lg" data-testid="composer">
        <label htmlFor="composer-input" className="sr-only">
          {t('composer.label')}
        </label>
        <textarea
          ref={setTextareaRef}
          id="composer-input"
          data-testid="composer-input"
          rows={compact ? 2 : 3}
          value={value}
          maxLength={maxLength}
          placeholder={compact ? t('composer.placeholderReply') : t('composer.placeholder')}
          aria-describedby={`${hintId} ${noticeId}`}
          onChange={(event) => {
            if (notice) setNotice(null);
            onChange(event.target.value.slice(0, maxLength));
          }}
          onKeyDown={onKeyDown}
          spellCheck={false}
          className={cx(
            'w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-md text-fg pointer-coarse:text-[1rem]',
            compact ? 'min-h-14' : 'min-h-22',
          )}
        />
        {/*
         * B71-06: ONE row at every width, so nothing moves when typing starts. The controls
         * keep their place and a long agent or model name is cut with an ellipsis; the key hints
         * only take the room the controls leave (no width of their own, so the controls never
         * shrink for them) and a hint that does not fit whole is not drawn (it wraps onto the
         * clipped second line of its own box), the newline hint before the send hint.
         */}
        {/*
         * #443: on a phone-wide column (< 400 px) one row leaves the agent and model pickers no
         * room at all (empty boxes in the review screenshot 03). There the controls take their
         * own full row and the send button the next one, both fixed, so typing moves nothing.
         */}
        <div
          className="flex min-h-12 items-center gap-x-3 p-2 @max-[400px]:flex-wrap @max-[400px]:gap-y-1"
          data-testid="composer-toolbar"
        >
          <div className="mr-auto flex min-w-0 items-center gap-x-2 @max-[400px]:mr-0 @max-[400px]:basis-full">
            <Menu
              align="start"
              trigger={
                <IconButton
                  size="sm"
                  label={t('composer.more')}
                  tooltip={false}
                  data-testid="composer-more"
                  className="pointer-coarse:size-10"
                >
                  <Plus aria-hidden="true" />
                </IconButton>
              }
              items={
                actions.length === 0
                  ? inputs
                  : [...actions, { separator: true, id: 'inputs' }, ...inputs]
              }
              finalFocus={() => {
                if (!focusInputAfterMenu.current) return null;
                focusInputAfterMenu.current = false;
                return textarea.current;
              }}
            />
            {toolbar}
            <span
              role="status"
              data-testid="draft-status"
              data-state={draftStatus}
              // B71-06: below @2xl the saved state is read out but takes no room (the row would
              // be crowded at the first key). "Only in this browser" stays visible: a warning.
              className={cx(
                'shrink-0 text-xs whitespace-nowrap text-fg-muted',
                draftStatus !== 'local' && 'sr-only @2xl:not-sr-only',
              )}
            >
              {draftStatus === 'idle' || (value === '' && draftStatus !== 'pending')
                ? ''
                : t(draftStatusKey[draftStatus])}
            </span>
          </div>
          {nearLimit ? (
            <span
              data-testid="composer-counter"
              aria-label={t('composer.counterLabel', { count: value.length, max: maxLength })}
              className={cx(
                'shrink-0 font-mono text-2xs whitespace-nowrap tabular-nums',
                atLimit ? 'text-warning' : 'text-fg-muted',
              )}
            >
              {t('composer.counter', {
                count: formatNumber(value.length),
                max: formatNumber(maxLength),
              })}
            </span>
          ) : (
            // B71-06: the hints make room for the draft state and the clear button once there is
            // text. They only fill the room the controls leave.
            <span
              id={hintId}
              data-testid="composer-hints"
              className={cx(
                'hidden h-5 min-w-0 flex-1 basis-0 flex-wrap content-start items-center justify-end gap-x-1.5 overflow-hidden text-2xs text-fg-muted',
                value === '' && '@2xl:flex',
              )}
            >
              {/* Holds the first line, so even the first hint moves off it whole when it does not fit. */}
              <span aria-hidden="true" className="h-5 w-0" />
              <span
                className="inline-flex h-5 items-center gap-1.5 whitespace-nowrap"
                data-hint="send"
              >
                <Kbd>Enter</Kbd> {t('composer.hintSend')}
              </span>
              <span
                className="inline-flex h-5 items-center gap-1.5 whitespace-nowrap"
                data-hint="newline"
              >
                <Kbd>Shift+Enter</Kbd> {t('composer.hintNewline')}
              </span>
            </span>
          )}
          <div className="flex shrink-0 items-center gap-1.5 @max-[400px]:ml-auto">
            {value !== '' ? (
              <IconButton
                size="sm"
                label={t('composer.clear')}
                shortcut={streaming ? undefined : 'Esc'}
                tooltipSide="top"
                onClick={clear}
                data-testid="composer-clear"
                className="pointer-coarse:size-10"
              >
                <X aria-hidden="true" />
              </IconButton>
            ) : (
              // Holds the clear button's place, so the send button does not move when it comes.
              <span aria-hidden="true" className="size-8 shrink-0 pointer-coarse:size-10" />
            )}
            {streaming && onStop && stopping ? (
              // The server may take minutes to end the reply (a bridged mobile run waits for an
              // app installation to finish); the wait is said in words, not only by the spinner.
              <span
                role="status"
                data-testid="composer-stopping"
                className="text-xs whitespace-nowrap text-fg-muted @max-[400px]:sr-only"
              >
                {t('composer.stopping')}
              </span>
            ) : null}
            {streaming && onStop ? (
              <Tooltip
                content={stopping ? t('composer.stopping') : t('composer.stop')}
                shortcut={stopping ? undefined : 'Esc'}
                side="top"
              >
                <button
                  type="button"
                  aria-label={stopping ? t('composer.stopping') : t('composer.stop')}
                  aria-disabled={stopping ? 'true' : undefined}
                  aria-busy={stopping || undefined}
                  data-testid="composer-stop"
                  data-state={stopping ? 'stopping' : 'idle'}
                  onClick={stopping ? undefined : onStop}
                  className={cx(
                    'inline-flex size-8 shrink-0 items-center justify-center rounded-sm border transition-colors motion-fast pointer-coarse:size-10',
                    stopping
                      ? 'cursor-not-allowed border-line-subtle bg-hover text-fg-muted'
                      : 'border-line-strong bg-raised text-fg hover:bg-hover',
                  )}
                >
                  {stopping ? (
                    <Spinner />
                  ) : (
                    <Square className="size-3 fill-current" aria-hidden="true" />
                  )}
                </button>
              </Tooltip>
            ) : (
              <Tooltip content={block?.message ?? t('composer.send')} side="top">
                <button
                  type="button"
                  aria-label={t('composer.send')}
                  aria-disabled={canSend ? undefined : 'true'}
                  aria-describedby={noticeId}
                  data-testid="composer-send"
                  data-reason={block?.reason ?? (isEmpty ? 'empty' : undefined)}
                  onClick={attemptSend}
                  className={cx(
                    'inline-flex size-8 shrink-0 items-center justify-center rounded-sm border transition-colors motion-fast pointer-coarse:size-10',
                    canSend
                      ? 'border-transparent bg-brand-fill text-on-brand hover:bg-brand-fill-hover active:bg-brand-fill-active'
                      : 'cursor-not-allowed border-line-subtle bg-hover text-fg-muted',
                  )}
                >
                  <ArrowUp className="size-4" aria-hidden="true" />
                </button>
              </Tooltip>
            )}
          </div>
        </div>
        {footer ? (
          <div
            className="flex min-w-0 flex-wrap items-start gap-2 border-t border-line-subtle p-2"
            data-testid="composer-footer"
          >
            {footer}
          </div>
        ) : null}
      </div>

      {/* Always in the DOM (it is a live region); takes no room while it has nothing to say. */}
      <div
        id={noticeId}
        role="status"
        aria-live="polite"
        className="px-1 text-xs [&:not(:empty)]:mt-2"
        data-testid="composer-notice"
        data-kind={notice?.kind ?? (error ? 'error' : 'none')}
        data-reason={notice?.kind === 'blocked' ? notice.block.reason : undefined}
      >
        {notice?.kind === 'blocked' ? (
          <p className="text-fg-secondary">
            <span className="font-medium text-fg">{notice.block.message}</span>{' '}
            {t('composer.blockedBody')}{' '}
            {notice.block.connectionsLink ? (
              <Link to="/connections" className={linkClass}>
                {t('common.openConnections')}
              </Link>
            ) : notice.block.settingsLink ? (
              <Link to="/settings" className={linkClass}>
                {t('common.openSettings')}
              </Link>
            ) : null}
          </p>
        ) : notice?.kind === 'placeholder' ? (
          <p className="text-fg-secondary">
            {t('composer.blockedPlaceholder', { token: notice.placeholder })}
          </p>
        ) : notice?.kind === 'cleared' ? (
          <p className="flex items-center gap-2 text-fg-secondary">
            {t('composer.clearedTitle')}
            <button
              type="button"
              data-testid="composer-undo"
              onClick={() => {
                onChange(notice.previous);
                setNotice(null);
                textarea.current?.focus();
              }}
              className={cx('inline-flex items-center gap-1 rounded-xs', linkClass)}
            >
              <Undo2 className="size-3" aria-hidden="true" />
              {t('composer.undo')}
            </button>
          </p>
        ) : notice?.kind === 'too-long' ? (
          <p className="text-warning">{t('composer.templateTooLong')}</p>
        ) : error ? (
          <p className="text-failure">{error}</p>
        ) : atLimit ? (
          <p className="text-warning">{t('composer.limitReached')}</p>
        ) : null}
      </div>
    </div>
  );
}
