import { Fragment, memo, useMemo, type ReactNode } from 'react';
import ReactMarkdown, { type Components, type ExtraProps } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { CodeBlock } from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { highlight, type HighlightNode } from './highlight';
import './Markdown.css';

/**
 * Markdown for chat messages. The text is untrusted (model output, tool results), so:
 *  - raw HTML is never parsed into elements: without rehype-raw it stays visible as text;
 *  - only absolute http(s) and mailto links survive (`safeUrl`); everything else is drawn as
 *    plain text. Links open in a new tab without opener or referrer;
 *  - images are not loaded (remote images would leak the reader's address and the CSP
 *    `img-src` blocks them anyway): an image becomes a link to its address;
 *  - no element carries a style attribute: table alignment and syntax colours are classes.
 * Half-written Markdown from a stream (open code fence, partial table) renders as far as it
 * parses; the parser never throws on incomplete input.
 */

const SAFE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

/** The URL when it is absolute and uses an allowed scheme, otherwise undefined. */
export function safeUrl(url: string): string | undefined {
  let protocol: string;
  try {
    // The WHATWG parser trims and strips the same characters a browser would, so obfuscated
    // schemes ("java\nscript:", leading spaces) are judged the way they would be followed.
    protocol = new URL(url).protocol;
  } catch {
    return undefined; // relative or malformed: nothing in the app to point at
  }
  return SAFE_PROTOCOLS.has(protocol) ? url : undefined;
}

type HastElement = NonNullable<ExtraProps['node']>;
type HastChild = HastElement['children'][number];

function textOf(node: HastChild): string {
  if (node.type === 'text') return node.value;
  return 'children' in node ? node.children.map(textOf).join('') : '';
}

function classNames(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
}

function renderHighlighted(nodes: HighlightNode[]): ReactNode {
  return nodes.map((node, index) =>
    node.type === 'text' ? (
      <Fragment key={index}>{node.value}</Fragment>
    ) : (
      <span key={index} className={classNames(node.properties?.className).join(' ') || undefined}>
        {renderHighlighted(node.children ?? [])}
      </span>
    ),
  );
}

function FencedCode({ code, language }: { code: string; language: string | undefined }) {
  const nodes = useMemo(() => highlight(code, language), [code, language]);
  return (
    <CodeBlock
      code={code}
      label={language}
      copyLabel={t('common.copy')}
      copiedLabel={t('common.copied')}
      maxHeightClass="max-h-[28rem]"
    >
      {nodes ? renderHighlighted(nodes) : undefined}
    </CodeBlock>
  );
}

const ALIGN_CLASS: Record<string, string> = {
  left: 'text-left',
  center: 'text-center',
  right: 'text-right',
};

/** react-markdown hands column alignment over as a style object; it becomes a class here. */
function alignClass(style: { textAlign?: string } | undefined): string {
  return (style?.textAlign && ALIGN_CLASS[style.textAlign]) || 'text-left';
}

const LINK_CLASS =
  'rounded-xs text-running underline decoration-line-strong underline-offset-2 transition-colors motion-fast hover:decoration-current';

function ExternalLink({
  href,
  title,
  children,
}: {
  href: string | undefined;
  title?: string;
  children: ReactNode;
}) {
  if (!href) return <span>{children}</span>;
  return (
    <a href={href} title={title} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>
      {children}
    </a>
  );
}

const HEADING = 'font-semibold text-fg [&:not(:first-child)]:mt-2';

/*
 * B71-09 (K-176): the text is always inside a page that has its own h1 (the conversation, the
 * skill), so its headings are one level lower in the outline: `#` is an h2, `######` stays h6.
 * They look as before; only the level read by assistive technology changes.
 */
/**
 * K-463: a table cell. Text wraps at spaces; what has none (an address, a test name with
 * underscores, code) breaks wherever its column ends (`overflow-wrap: anywhere`, which also
 * keeps such content from setting the column's least width), so it cannot push the table out
 * of a phone. The 6 rem floor keeps a column readable: a word is cut only in a column that
 * cannot hold it, and a table of many columns scrolls instead of being squeezed.
 */
const TABLE_CELL = 'min-w-24 px-3 py-1.5 [overflow-wrap:anywhere]';

const components: Components = {
  h1: ({ children }) => <h2 className={cx(HEADING, 'text-lg tracking-tight')}>{children}</h2>,
  h2: ({ children }) => <h3 className={cx(HEADING, 'text-md')}>{children}</h3>,
  h3: ({ children }) => <h4 className={cx(HEADING, 'text-base')}>{children}</h4>,
  h4: ({ children }) => <h5 className={cx(HEADING, 'text-sm')}>{children}</h5>,
  h5: ({ children }) => <h6 className={cx(HEADING, 'text-sm')}>{children}</h6>,
  h6: ({ children }) => <h6 className={cx(HEADING, 'text-sm text-fg-secondary')}>{children}</h6>,
  p: ({ children }) => <p>{children}</p>,
  strong: ({ children }) => <strong className="font-semibold text-fg">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  del: ({ children }) => <del className="text-fg-muted line-through">{children}</del>,
  hr: () => <hr className="border-0 border-t border-line" />,
  blockquote: ({ children }) => (
    <blockquote className="flex flex-col gap-2 border-l-2 border-line-strong pl-3 text-fg-secondary">
      {children}
    </blockquote>
  ),
  ul: ({ children, className }) => (
    <ul
      className={cx(
        'flex flex-col gap-1 marker:text-fg-muted',
        className?.includes('contains-task-list') ? 'list-none' : 'list-disc pl-5',
      )}
    >
      {children}
    </ul>
  ),
  ol: ({ children, start }) => (
    <ol start={start} className="flex list-decimal flex-col gap-1 pl-5 marker:text-fg-muted">
      {children}
    </ol>
  ),
  li: ({ children }) => (
    <li className="[&>ol]:mt-1 [&>p+p]:mt-2 [&>p+pre]:mt-2 [&>ul]:mt-1">{children}</li>
  ),
  input: ({ type, checked }) =>
    type === 'checkbox' ? (
      <input
        type="checkbox"
        checked={checked === true}
        disabled
        aria-label={t(checked ? 'markdown.taskDone' : 'markdown.taskOpen')}
        className="mr-2 size-3.5 align-middle"
      />
    ) : null,
  a: ({ href, title, children, ...rest }) =>
    // Footnote back-references point into the page; without an in-page target they are dropped.
    'data-footnote-backref' in rest ? null : (
      <ExternalLink href={href} title={title}>
        {children}
      </ExternalLink>
    ),
  img: ({ src, alt }) => {
    const href = typeof src === 'string' ? src : undefined;
    return <ExternalLink href={href}>{alt || href || ''}</ExternalLink>;
  },
  table: ({ children }) => (
    <div
      role="region"
      aria-label={t('markdown.tableRegion')}
      tabIndex={0}
      className="max-w-full overflow-x-auto rounded-md border border-line focus-visible:-outline-offset-2"
    >
      {/*
        K-463: as wide as its box, and the cells wrap, so a table of two or three columns fits a
        phone. A column is never narrower than 6 rem (`TABLE_CELL`): a table with more columns
        than fit at that width is wider than the box and scrolls inside it.
      */}
      <table className="w-full border-collapse text-sm">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-panel text-fg">{children}</thead>,
  tr: ({ children }) => <tr className="border-b border-line-subtle last:border-b-0">{children}</tr>,
  th: ({ children, style }) => (
    <th scope="col" className={cx(TABLE_CELL, 'font-medium', alignClass(style))}>
      {children}
    </th>
  ),
  td: ({ children, style }) => (
    <td className={cx(TABLE_CELL, 'align-top', alignClass(style))}>{children}</td>
  ),
  code: ({ children }) => (
    <code className="rounded-xs border border-line-subtle bg-sunken px-1 py-0.5 font-mono text-xs text-fg">
      {children}
    </code>
  ),
  pre: ({ node }) => {
    const code = node?.children.find(
      (child): child is HastElement => child.type === 'element' && child.tagName === 'code',
    );
    const language = classNames(code?.properties.className)
      .find((name) => name.startsWith('language-'))
      ?.slice('language-'.length);
    const text = (code ? textOf(code) : node ? textOf(node) : '').replace(/\n$/, '');
    return <FencedCode code={text} language={language} />;
  },
  section: ({ children }) => <section className="flex flex-col gap-2">{children}</section>,
  sup: ({ children }) => <sup className="text-2xs text-fg-muted">{children}</sup>,
};

const remarkPlugins = [remarkGfm];

export interface MarkdownProps {
  /** Markdown source; may be incomplete while a message is still streaming. */
  text: string;
  className?: string;
}

export const Markdown = memo(function Markdown({ text, className }: MarkdownProps) {
  return (
    <div
      className={cx(
        'markdown flex min-w-0 flex-col gap-3 text-base break-words text-fg-body',
        className,
      )}
    >
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        remarkRehypeOptions={{ footnoteLabel: t('markdown.footnotes') }}
        urlTransform={safeUrl}
        components={components}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
