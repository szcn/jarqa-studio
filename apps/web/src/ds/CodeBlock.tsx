import { Check, Copy } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { brandCase } from '../lib/brandCase';
import { cx } from '../lib/cx';

export interface CodeBlockProps {
  code: string;
  /** Short caption in the header, for example a file name or "json". */
  label?: string;
  copyLabel: string;
  copiedLabel: string;
  /**
   * Shown when the browser refuses the clipboard. The text is then left selected, so the
   * person's own copy shortcut works. Without it a refusal changes nothing (the text stays
   * selectable).
   */
  copyFailedLabel?: string;
  className?: string;
  /** Max height utility; the block scrolls beyond it. */
  maxHeightClass?: string;
  /**
   * Rendered inside the well instead of the plain `code` text, for example syntax-highlighted
   * spans. `code` stays the text that the copy action writes to the clipboard.
   */
  children?: ReactNode;
}

/** A file name or a language ("json", "AGENT.md"), which is upper-cased as English; a caption is Turkish. */
const MACHINE_LABEL = /^[\w.+#-]+$/;

/** Machine text in a sunken well, with a real copy-to-clipboard action. */
export function CodeBlock({
  code,
  label,
  copyLabel,
  copiedLabel,
  copyFailedLabel,
  className,
  maxHeightClass = 'max-h-80',
  children,
}: CodeBlockProps) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const codeRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setFailed(false);
      setCopied(true);
    } catch {
      // Clipboard permission denied: leave the text selectable instead of pretending it worked.
      setCopied(false);
      if (copyFailedLabel === undefined || codeRef.current === null) return;
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(codeRef.current);
      selection?.removeAllRanges();
      selection?.addRange(range);
      setFailed(true);
    }
  }

  return (
    <div
      className={cx('min-w-0 overflow-hidden rounded-md border border-line bg-sunken', className)}
    >
      <div className="flex h-8 items-center justify-between border-b border-line-subtle pr-1 pl-3">
        <span
          className="kicker min-w-0 truncate"
          lang={label !== undefined && MACHINE_LABEL.test(label) ? 'en' : undefined}
        >
          {brandCase(label)}
        </span>
        <button
          type="button"
          onClick={() => void copy()}
          className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-xs px-1.5 text-xs text-fg-secondary transition-colors motion-fast hover:bg-hover hover:text-fg"
        >
          {copied ? (
            <Check className="size-3 text-success" aria-hidden="true" />
          ) : (
            <Copy className="size-3" aria-hidden="true" />
          )}
          <span aria-live="polite">{copied ? copiedLabel : copyLabel}</span>
        </button>
      </div>
      <pre
        tabIndex={0}
        className={cx(
          'overflow-auto p-3 font-mono text-xs leading-5 text-fg-body focus-visible:-outline-offset-2',
          maxHeightClass,
        )}
      >
        <code ref={codeRef}>{children ?? code}</code>
      </pre>
      {failed && copyFailedLabel !== undefined ? (
        <p
          role="status"
          data-code-copy-failed=""
          className="border-t border-line-subtle px-3 py-2 text-xs text-pretty text-warning"
        >
          {copyFailedLabel}
        </p>
      ) : null}
    </div>
  );
}
