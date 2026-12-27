import { Check, Copy } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { cx } from '../lib/cx';

export interface CodeBlockProps {
  code: string;
  /** Short caption in the header, for example a file name or "json". */
  label?: string;
  copyLabel: string;
  copiedLabel: string;
  className?: string;
  /** Max height utility; the block scrolls beyond it. */
  maxHeightClass?: string;
  /**
   * Rendered inside the well instead of the plain `code` text, for example syntax-highlighted
   * spans. `code` stays the text that the copy action writes to the clipboard.
   */
  children?: ReactNode;
}

/** Machine text in a sunken well, with a real copy-to-clipboard action. */
export function CodeBlock({
  code,
  label,
  copyLabel,
  copiedLabel,
  className,
  maxHeightClass = 'max-h-80',
  children,
}: CodeBlockProps) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
      // Clipboard permission denied: leave the text selectable instead of pretending it worked.
      setCopied(false);
    }
  }

  return (
    <div
      className={cx('min-w-0 overflow-hidden rounded-md border border-line bg-sunken', className)}
    >
      <div className="flex h-8 items-center justify-between border-b border-line-subtle pr-1 pl-3">
        <span className="kicker min-w-0 truncate" lang="en">
          {label}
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
        <code>{children ?? code}</code>
      </pre>
    </div>
  );
}
