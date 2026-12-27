/**
 * Jira rich text → Markdown (FAZ 7 güncel istem; `docs/JIRA.md` "Markdown"). Two source formats,
 * like `text.ts`: Atlassian Document Format (Cloud REST v3) and wiki markup (Data Center REST v2);
 * a Cloud plain string is escaped text.
 *
 * Safety rules:
 *  - Every text Jira wrote is ESCAPED: no Markdown-active character from Jira survives as markup
 *    (`\ ` * _ [ ] < > | ~ &` always, `# + = -` and `1.` at a line start). So there is no raw
 *    HTML, no image, no autolink-in-brackets that Jira chose; the only markup is what this module
 *    writes (headings, lists, emphasis, code, quotes, tables, links).
 *  - A link is written only for an `http(s)` address, as `[label](address)`; anything else stays
 *    text. The address itself goes through the sanitiser.
 *  - Sanitising (`sanitizeJiraText`, the same masker as the plain text: secrets, e-mail and the
 *    K-116 personal data of `pii.ts` — phone, plate, TCKN, IBAN — and, with the issue's
 *    `PersonMasker`, the names Jira gave as structured data) runs on the plain text of each block
 *    BEFORE its markup is written. A block in which anything was masked is written as escaped,
 *    masked plain text without inline markup: a secret split over two styled runs is masked as
 *    one string.
 *  - A mention is a person (K-116): with `people` it becomes that person's `Kişi-…` token, without
 *    it `[maskeli:kişi]`; the display name never reaches the Markdown. A wiki `[~user]` becomes
 *    `@kullanıcı`.
 *  - Bounded: at most `NODES_MAX` ADF nodes, `DEPTH_MAX` levels, `CONVERT_MAX` characters of
 *    input text, `JIRA_MARKDOWN_MAX` characters of output (cut on a line, an open code fence is
 *    closed). Wiki markup is parsed with a hand-written scanner whose look-ahead is bounded by a
 *    total work budget: no regular expression here can backtrack (every pattern is anchored or
 *    linear), so hostile input costs at most linear time.
 */
import { JIRA_MARKDOWN_MAX } from '@studio/contracts';
import { maskToken } from './pii.ts';
import type { PersonMasker } from './pii.ts';
import { CONVERT_MAX, sanitizeJiraText, stripHidden } from './text.ts';

const NODES_MAX = 20_000;
const DEPTH_MAX = 40;
/** Nested emphasis levels the wiki scanner follows. */
const INLINE_DEPTH_MAX = 6;
/** Total character look-ahead the wiki scanner may spend on finding closing delimiters. */
const WIKI_WORK_MAX = 2_000_000;
const URL_MAX = 2000;

type Mark = 'strong' | 'em' | 'strike' | 'code';
interface Run {
  text: string;
  marks: readonly Mark[];
  href: string | null;
}
interface Break {
  br: true;
}
type Inline = Run | Break;

export interface MarkdownResult {
  markdown: string;
  /** Values masked while writing the Markdown (blocks and link addresses). */
  redactions: number;
  /** Input or output was cut at a bound. */
  truncated: boolean;
}

interface State {
  /**
   * Knowledge ingest (K-187, K-196): no sanitising here (the knowledge engine detects and, per
   * source, masks), mentions keep their display name. Escaping and link rules stay.
   */
  verbatim?: boolean;
  redactions: number;
  truncated: boolean;
  /** Characters of Jira text taken so far (`CONVERT_MAX` at most, or `inputMax`). */
  chars: number;
  inputMax?: number;
  /** The issue's people (K-116): mentions and known names become `Kişi-…`. */
  people?: PersonMasker | undefined;
}

const isBreak = (item: Inline): item is Break => 'br' in item;

/* --------------------------------------------------------------- escaping */

const INLINE_ACTIVE = /[\\`*_[\]<>|~&]/g;
/** Escapes every Markdown-active character of a Jira text (not the line-start ones). */
export function escapeMarkdown(text: string): string {
  return text.replace(INLINE_ACTIVE, '\\$&');
}

/** A line start that would open a heading, list, setext underline or thematic break. */
const LINE_START = /^(?:[#+=-]|\d{1,9}[.)])/;
function escapeLineStart(line: string): string {
  const match = LINE_START.exec(line);
  if (!match) return line;
  const token = match[0];
  return `${token.slice(0, -1)}\\${token.slice(-1)}${line.slice(token.length)}`;
}

/** Lines of an inline block: leading blanks dropped (no indented code), line starts escaped. */
function blockLines(rendered: string): string {
  return rendered
    .split('\n')
    .map((line) => escapeLineStart(line.trimStart()))
    .join('\n');
}

/** Escaped plain text, newlines as hard breaks, blank lines as paragraph breaks. */
function escapedPlain(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((para) =>
      para
        .split('\n')
        .map((line) => escapeLineStart(escapeMarkdown(line.trim())))
        .filter((line) => line !== '')
        .join('\\\n'),
    )
    .filter((para) => para !== '')
    .join('\n\n');
}

/* ------------------------------------------------------------- inline runs */

/** An `http(s)` address, sanitised, or null. Counts what the sanitiser masked. */
function safeHref(raw: string, state: State): string | null {
  if (raw.length > URL_MAX || !/^https?:\/\//i.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const cleaned = state.verbatim
    ? { text: stripHidden(url.href), redactions: 0, truncated: false }
    : sanitizeJiraText(stripHidden(url.href), URL_MAX, { people: state.people });
  if (cleaned.truncated || cleaned.text === '') return null;
  state.redactions += cleaned.redactions;
  // A destination must not contain blanks, parentheses, angle brackets, backslashes or (inside a
  // table row) bars raw.
  return cleaned.text.replace(/[\s()<>\\`|]/g, (c) =>
    c.charCodeAt(0) < 0x80
      ? `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`
      : encodeURIComponent(c),
  );
}

function edges(text: string): { lead: string; core: string; trail: string } {
  const start = text.length - text.trimStart().length;
  const end = text.trimEnd().length;
  if (end <= start) return { lead: text === '' ? '' : ' ', core: '', trail: '' };
  return {
    lead: start > 0 ? ' ' : '',
    core: text.slice(start, end),
    trail: end < text.length ? ' ' : '',
  };
}

function renderMarked(run: Run): string {
  const flat = run.text.replace(/\n/g, ' ');
  const { lead, core, trail } = edges(flat);
  if (core === '') return lead;
  let body =
    run.marks.includes('code') && !/[`|]/.test(core) ? `\`${core}\`` : escapeMarkdown(core);
  if (run.marks.includes('strike')) body = `~~${body}~~`;
  if (run.marks.includes('em')) body = `*${body}*`;
  if (run.marks.includes('strong')) body = `**${body}**`;
  return `${lead}${body}${trail}`;
}

const sameMarks = (a: Run, b: Run): boolean =>
  a.href === b.href &&
  a.marks.length === b.marks.length &&
  a.marks.every((m) => b.marks.includes(m));

/** Adjacent runs with the same marks and link merged; leading, trailing and repeated breaks dropped. */
function normalizeRuns(items: readonly Inline[]): Inline[] {
  const out: Inline[] = [];
  for (const item of items) {
    const last = out.at(-1);
    if (isBreak(item)) {
      if (last && !isBreak(last)) out.push(item);
      continue;
    }
    if (item.text === '') continue;
    if (last && !isBreak(last) && sameMarks(last, item))
      out[out.length - 1] = { ...last, text: last.text + item.text };
    else out.push(item);
  }
  while (out.length > 0 && isBreak(out.at(-1)!)) out.pop();
  return out;
}

function renderRuns(items: readonly Inline[], state: State): string {
  let out = '';
  for (let i = 0; i < items.length;) {
    const item = items[i]!;
    if (isBreak(item)) {
      out += '\\\n';
      i += 1;
      continue;
    }
    const href = item.href === null ? null : safeHref(item.href, state);
    if (href === null) {
      out += renderMarked(item.href === null ? item : { ...item, href: null });
      i += 1;
      continue;
    }
    let j = i;
    let label = '';
    while (j < items.length) {
      const next = items[j]!;
      if (isBreak(next) || next.href !== item.href) break;
      label += renderMarked(next);
      j += 1;
    }
    const text = label.trim() === '' ? escapeMarkdown(href) : label.trim();
    out += `[${text}](${href})`;
    i = j;
  }
  return out;
}

/**
 * One inline block (paragraph, heading, list item text, table cell). Its plain text is sanitised
 * first; if anything was masked the block is written as escaped masked plain text.
 */
function inlineBlock(items: readonly Inline[], state: State): string {
  const runs = normalizeRuns(items);
  const plain = runs.map((item) => (isBreak(item) ? '\n' : item.text)).join('');
  if (plain.trim() === '') return '';
  const cleaned = state.verbatim
    ? { text: plain, redactions: 0, truncated: false }
    : sanitizeJiraText(plain, CONVERT_MAX, { people: state.people });
  if (cleaned.redactions > 0 || cleaned.truncated) {
    state.redactions += cleaned.redactions;
    state.truncated ||= cleaned.truncated;
    return blockLines(
      cleaned.text
        .split('\n')
        .map((line) => escapeMarkdown(line.trim()))
        .filter((line) => line !== '')
        .join('\\\n'),
    );
  }
  const stripped = runs.map((item) =>
    isBreak(item) ? item : { ...item, text: stripHidden(item.text) },
  );
  return blockLines(renderRuns(stripped, state));
}

/** Takes Jira text against the input budget. */
function take(text: string, state: State): string {
  const left = (state.inputMax ?? CONVERT_MAX) - state.chars;
  if (left <= 0) {
    state.truncated = true;
    return '';
  }
  if (text.length > left) state.truncated = true;
  const kept = text.length > left ? text.slice(0, left) : text;
  state.chars += kept.length;
  return kept;
}

/* -------------------------------------------------------------- block help */

function quote(text: string): string {
  return text
    .split('\n')
    .map((line) => (line === '' ? '>' : `> ${line}`))
    .join('\n');
}

function indentRest(text: string, width: number): string {
  const pad = ' '.repeat(width);
  return text
    .split('\n')
    .map((line, i) => (i === 0 || line === '' ? line : `${pad}${line}`))
    .join('\n');
}

function longestBacktickRun(text: string): number {
  let longest = 0;
  let current = 0;
  for (const c of text) {
    current = c === '`' ? current + 1 : 0;
    if (current > longest) longest = current;
  }
  return longest;
}

const LANGUAGE = /^[A-Za-z0-9_+#.-]{1,30}$/;

/** A fenced code block; its content is sanitised (masked), never escaped. */
function codeBlock(raw: string, language: string, state: State): string {
  const cleaned = state.verbatim
    ? { text: stripHidden(raw).replace(/\s+$/, ''), redactions: 0, truncated: false }
    : sanitizeJiraText(raw, CONVERT_MAX, { people: state.people });
  state.redactions += cleaned.redactions;
  state.truncated ||= cleaned.truncated;
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(cleaned.text) + 1));
  const info = LANGUAGE.test(language) ? language : '';
  return `${fence}${info}\n${cleaned.text}\n${fence}`;
}

function heading(level: number, items: readonly Inline[], state: State): string {
  const flat = items.map((item) => (isBreak(item) ? { text: ' ', marks: [], href: null } : item));
  let text = inlineBlock(flat, state).replace(/\\\n/g, ' ').replace(/\n/g, ' ');
  if (text === '') return '';
  // A trailing `#` would be read as the closing sequence.
  if (text.endsWith('#') && !text.endsWith('\\#')) text = `${text.slice(0, -1)}\\#`;
  return `${'#'.repeat(Math.min(6, Math.max(1, level)))} ${text.replace(/^\\(?=[#+=-])/, '')}`;
}

function table(rows: readonly (readonly Inline[])[][], state: State): string {
  const cells = rows.map((row) =>
    row.map((cell) => inlineBlock(cell, state).replace(/\\\n/g, ' ').replace(/\n/g, ' ').trim()),
  );
  const width = Math.max(0, ...cells.map((row) => row.length));
  if (width === 0) return '';
  const line = (row: string[]): string =>
    `| ${Array.from({ length: width }, (_, i) => row[i] ?? '').join(' | ')} |`;
  return [
    line(cells[0]!),
    line(Array.from({ length: width }, () => '---')),
    ...cells.slice(1).map(line),
  ].join('\n');
}

/* --------------------------------------------------------------------- ADF */

type AdfNode = {
  type?: unknown;
  text?: unknown;
  content?: unknown;
  attrs?: unknown;
  marks?: unknown;
};

function attr(node: AdfNode, name: string): string {
  const attrs = node.attrs as Record<string, unknown> | undefined;
  const value = attrs?.[name];
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

const children = (node: AdfNode): AdfNode[] =>
  Array.isArray(node.content)
    ? (node.content as unknown[]).filter((c): c is AdfNode => c !== null && typeof c === 'object')
    : [];

const PANEL_LABEL: Record<string, string> = {
  info: 'Bilgi',
  note: 'Not',
  tip: 'İpucu',
  success: 'Başarılı',
  warning: 'Uyarı',
  error: 'Hata',
};

const INLINE_TYPES = new Set([
  'text',
  'hardBreak',
  'mention',
  'emoji',
  'inlineCard',
  'status',
  'date',
  'mediaInline',
  'placeholder',
  'inlineExtension',
]);

export interface AdfMarkdownOptions {
  /** Knowledge ingest: no sanitising, mentions as display names (see `State.verbatim`). */
  verbatim?: boolean;
  /** Output bound (default `JIRA_MARKDOWN_MAX`). */
  maxChars?: number;
  /** Node budget (default 20 000, at most 200 000). */
  maxNodes?: number;
  /** Input text budget (default `CONVERT_MAX`, at most 1 000 000). */
  maxInputChars?: number;
}

/** ADF document (or node) → Markdown. Unknown nodes keep their text. */
export function adfToMarkdown(
  doc: unknown,
  people?: PersonMasker,
  options: AdfMarkdownOptions = {},
): MarkdownResult {
  const state: State = {
    redactions: 0,
    truncated: false,
    chars: 0,
    people,
    verbatim: options.verbatim === true,
    inputMax: Math.min(options.maxInputChars ?? CONVERT_MAX, 1_000_000),
  };
  let budget = Math.min(options.maxNodes ?? NODES_MAX, 200_000);
  const spend = (depth: number): boolean => {
    if (--budget < 0 || depth > DEPTH_MAX) {
      state.truncated = true;
      return false;
    }
    return true;
  };

  const inline = (node: AdfNode, depth: number): Inline[] => {
    if (!spend(depth)) return [];
    const run = (
      text: string,
      marks: readonly Mark[] = [],
      href: string | null = null,
    ): Inline[] => {
      const kept = take(text, state);
      return kept === '' ? [] : [{ text: kept, marks, href }];
    };
    switch (node.type) {
      case 'text': {
        const text = typeof node.text === 'string' ? node.text : '';
        const marks: Mark[] = [];
        let href: string | null = null;
        if (Array.isArray(node.marks))
          for (const mark of (node.marks as unknown[]).slice(0, 20)) {
            if (!mark || typeof mark !== 'object') continue;
            const m = mark as AdfNode;
            if (m.type === 'strong') marks.push('strong');
            else if (m.type === 'em') marks.push('em');
            else if (m.type === 'strike') marks.push('strike');
            else if (m.type === 'code') marks.push('code');
            else if (m.type === 'link') href = attr(m, 'href') || null;
          }
        return run(text, marks, href);
      }
      case 'hardBreak':
        return [{ br: true }];
      case 'mention': {
        const name = attr(node, 'text').replace(/^@+/, '').trim();
        if (name === '') return run('@kullanıcı');
        if (state.verbatim) return run(`@${name}`);
        return run(`@${people ? people.token(name) : maskToken('kişi')}`);
      }
      case 'emoji':
        return run(attr(node, 'text') || attr(node, 'shortName'));
      case 'inlineCard':
      case 'blockCard':
      case 'embedCard': {
        const url = attr(node, 'url');
        return run(url, [], url || null);
      }
      case 'status':
        return run(`[${attr(node, 'text')}]`);
      case 'date': {
        const ts = Number(attr(node, 'timestamp'));
        return Number.isFinite(ts) && ts > 0 && ts < 8.64e15
          ? run(new Date(ts).toISOString().slice(0, 10))
          : [];
      }
      case 'media':
      case 'mediaInline':
        return run('(ek)');
      case 'placeholder':
        return [];
      default:
        return children(node).flatMap((child) => inline(child, depth + 1));
    }
  };

  /** Every inline of a subtree, blocks separated by a blank (table cells, task items). */
  const flatInline = (node: AdfNode, depth: number): Inline[] => {
    if (typeof node.type === 'string' && INLINE_TYPES.has(node.type)) return inline(node, depth);
    if (!spend(depth)) return [];
    const out: Inline[] = [];
    for (const child of children(node)) {
      if (out.length > 0) out.push({ text: ' ', marks: [], href: null });
      out.push(...flatInline(child, depth + 1));
    }
    return out;
  };

  const blocks = (nodes: readonly AdfNode[], depth: number, tight = false): string =>
    nodes
      .map((child) => block(child, depth + 1))
      .filter((text) => text !== '')
      .join(tight ? '\n' : '\n\n');

  const list = (node: AdfNode, depth: number, ordered: boolean): string => {
    let index = Math.max(0, Math.floor(Number(attr(node, 'order')) || 1));
    const items: string[] = [];
    for (const item of children(node)) {
      if (!spend(depth + 1)) break;
      const marker = ordered ? `${Math.min(index, 999_999_999)}. ` : '- ';
      index += 1;
      const body = blocks(children(item), depth + 1, true);
      items.push(`${marker}${indentRest(body, marker.length)}`.trimEnd());
    }
    return items.join('\n');
  };

  const block = (node: AdfNode, depth: number): string => {
    if (!spend(depth)) return '';
    switch (node.type) {
      case 'doc':
      case 'layoutSection':
      case 'layoutColumn':
      case 'bodiedExtension':
        return blocks(children(node), depth);
      case 'paragraph':
        return inlineBlock(
          children(node).flatMap((c) => inline(c, depth + 1)),
          state,
        );
      case 'heading':
        return heading(
          Number(attr(node, 'level')) || 1,
          children(node).flatMap((c) => inline(c, depth + 1)),
          state,
        );
      case 'bulletList':
        return list(node, depth, false);
      case 'orderedList':
        return list(node, depth, true);
      case 'taskList':
      case 'decisionList':
        return children(node)
          .map((item) => {
            if (item.type === 'taskList' || item.type === 'decisionList')
              return indentRest(`  ${block(item, depth + 1)}`, 2);
            const box =
              node.type === 'taskList' ? (attr(item, 'state') === 'DONE' ? '[x] ' : '[ ] ') : '';
            const text = inlineBlock(flatInline(item, depth + 1), state);
            return `- ${box}${indentRest(text, 2)}`.trimEnd();
          })
          .filter((text) => text.trim() !== '' && text.trim() !== '-')
          .join('\n');
      case 'codeBlock': {
        const raw = take(
          children(node)
            .map((c) => (typeof c.text === 'string' ? c.text : ''))
            .join(''),
          state,
        );
        return raw.trim() === '' ? '' : codeBlock(raw, attr(node, 'language'), state);
      }
      case 'blockquote': {
        const inner = blocks(children(node), depth);
        return inner === '' ? '' : quote(inner);
      }
      case 'panel': {
        const label = PANEL_LABEL[attr(node, 'panelType')] ?? 'Not';
        const inner = blocks(children(node), depth);
        return quote(inner === '' ? `**${label}**` : `**${label}:**\n\n${inner}`);
      }
      case 'expand':
      case 'nestedExpand': {
        const title = inlineBlock(
          [{ text: take(attr(node, 'title'), state), marks: ['strong'], href: null }],
          state,
        );
        const inner = blocks(children(node), depth);
        return [title, inner].filter((text) => text !== '').join('\n\n');
      }
      case 'rule':
        return '---';
      case 'table': {
        // Merged cells are flattened: the content stays in the first cell of the span, the
        // cells it covers (to the right for colspan, below for rowspan) are empty.
        const rows: Inline[][][] = [];
        const carry: number[] = [];
        for (const row of children(node).slice(0, 1000)) {
          const out: Inline[][] = [];
          let col = 0;
          const skipCovered = (): void => {
            while ((carry[col] ?? 0) > 0) {
              out[col] = [];
              carry[col] = carry[col]! - 1;
              col += 1;
            }
          };
          for (const cell of children(row).slice(0, 100)) {
            skipCovered();
            const span = Math.min(100, Math.max(1, Math.floor(Number(attr(cell, 'colspan')) || 1)));
            const down = Math.min(
              1000,
              Math.max(1, Math.floor(Number(attr(cell, 'rowspan')) || 1)),
            );
            out[col] = flatInline(cell, depth + 2);
            for (let k = 0; k < span; k += 1) {
              if (k > 0) out[col + k] = [];
              if (down > 1) carry[col + k] = down - 1;
            }
            col += span;
          }
          for (; col < carry.length; col += 1)
            if ((carry[col] ?? 0) > 0) {
              out[col] = [];
              carry[col] = carry[col]! - 1;
            }
          rows.push(Array.from({ length: Math.min(out.length, 100) }, (_, i) => out[i] ?? []));
        }
        return table(rows, state);
      }
      case 'mediaSingle':
      case 'mediaGroup':
        return '(ek)';
      default: {
        const items =
          typeof node.type === 'string' && INLINE_TYPES.has(node.type)
            ? inline(node, depth)
            : flatInline(node, depth);
        return inlineBlock(items, state);
      }
    }
  };

  const root = doc && typeof doc === 'object' ? (doc as AdfNode) : null;
  return finish(root ? block(root, 0) : '', state, options.maxChars);
}

/* -------------------------------------------------------------------- wiki */

const WORD = /[\p{L}\p{N}]/u;
const isWord = (c: string | undefined): boolean => c !== undefined && WORD.test(c);
const isBlank = (c: string | undefined): boolean => c === undefined || c.trim() === '';

const WIKI_MARKS: Record<string, Mark | null> = {
  '*': 'strong',
  _: 'em',
  '-': 'strike',
  '+': null,
  '^': null,
  '~': null,
};

interface Scanner {
  work: number;
}

/** Index of `needle` in `s` from `from` within `max` characters on the same line, or -1. */
function findOnLine(s: string, needle: string, from: number, max: number, scan: Scanner): number {
  const end = Math.min(s.length, from + max);
  for (let j = from; j < end; j += 1) {
    if (++scan.work > WIKI_WORK_MAX) return -1;
    if (s[j] === '\n') return -1;
    if (s.startsWith(needle, j)) return j;
  }
  return -1;
}

/** A closing emphasis character for an opener at `open`, or -1. */
function closingMark(s: string, c: string, open: number, scan: Scanner): number {
  const end = Math.min(s.length, open + 302);
  for (let j = open + 2; j < end; j += 1) {
    if (++scan.work > WIKI_WORK_MAX) return -1;
    if (s[j] === '\n') return -1;
    if (s[j] === c && !isBlank(s[j - 1]) && !isWord(s[j + 1])) return j;
  }
  return -1;
}

function wikiLink(inner: string, marks: readonly Mark[]): Inline[] | null {
  if (inner.startsWith('~')) return [{ text: '@kullanıcı', marks, href: null }];
  if (inner.startsWith('^')) return [{ text: `(ek: ${inner.slice(1)})`, marks, href: null }];
  const bar = inner.indexOf('|');
  if (bar >= 0) {
    const label = inner.slice(0, bar).trim();
    const rest = inner.slice(bar + 1);
    const nextBar = rest.indexOf('|');
    const target = (nextBar >= 0 ? rest.slice(0, nextBar) : rest).trim();
    if (/^https?:\/\//i.test(target))
      return [{ text: label === '' ? target : label, marks, href: target }];
    return label === '' ? null : [{ text: label, marks, href: null }];
  }
  if (/^https?:\/\//i.test(inner.trim()))
    return [{ text: inner.trim(), marks, href: inner.trim() }];
  if (inner.startsWith('#')) return [{ text: inner.slice(1), marks, href: null }];
  return null;
}

const MACRO = /^\{(?:color|quote|panel|noformat|code)(?::[^}\n]{0,200})?\}/;
const ATTACHMENT = /^[^\s!|][^\n!|]{0,298}\.[A-Za-z0-9]{1,8}$/;

/** Wiki inline markup → runs. Linear: every look-ahead is bounded and counted. */
function wikiInline(
  s: string,
  marks: readonly Mark[],
  depth: number,
  scan: Scanner,
  out: Inline[],
): void {
  let buffer = '';
  const flush = (): void => {
    if (buffer !== '') out.push({ text: buffer, marks, href: null });
    buffer = '';
  };
  for (let i = 0; i < s.length;) {
    const c = s[i]!;
    if (c === '\n') {
      flush();
      out.push({ br: true });
      i += 1;
      continue;
    }
    if (c === '\\') {
      if (s[i + 1] === '\\') {
        flush();
        out.push({ br: true });
        i += 2;
        continue;
      }
      if (i + 1 < s.length && s[i + 1] !== '\n') {
        buffer += s[i + 1];
        i += 2;
        continue;
      }
    }
    if (c === '{') {
      if (s[i + 1] === '{') {
        const end = findOnLine(s, '}}', i + 2, 502, scan);
        if (end > i + 2) {
          flush();
          out.push({ text: s.slice(i + 2, end), marks: [...marks, 'code'], href: null });
          i = end + 2;
          continue;
        }
      }
      const macro = MACRO.exec(s.slice(i, i + 220));
      if (macro) {
        i += macro[0].length;
        continue;
      }
    }
    if (c === '[') {
      const end = findOnLine(s, ']', i + 1, 2100, scan);
      if (end > i + 1) {
        const linked = wikiLink(s.slice(i + 1, end), marks);
        if (linked) {
          flush();
          out.push(...linked);
          i = end + 1;
          continue;
        }
      }
    }
    if (c === '!' && !isBlank(s[i + 1])) {
      const end = findOnLine(s, '!', i + 1, 302, scan);
      if (end > i + 1) {
        const name = s.slice(i + 1, end).split('|')[0]!;
        if (ATTACHMENT.test(name) || /^https?:\/\/\S{1,290}$/i.test(name)) {
          flush();
          out.push({ text: `(ek: ${name})`, marks, href: null });
          i = end + 1;
          continue;
        }
      }
    }
    const cite = c === '?' && s[i + 1] === '?';
    if ((c in WIKI_MARKS || cite) && !isWord(s[i - 1]) && depth < INLINE_DEPTH_MAX) {
      const width = cite ? 2 : 1;
      if (!isBlank(s[i + width]) && s[i + width] !== c) {
        const end = cite ? findOnLine(s, '??', i + 3, 300, scan) : closingMark(s, c, i, scan);
        if (end > i + width) {
          flush();
          const mark = cite ? 'em' : WIKI_MARKS[c];
          wikiInline(
            s.slice(i + width, end),
            mark ? [...marks, mark] : marks,
            depth + 1,
            scan,
            out,
          );
          i = end + width;
          continue;
        }
      }
    }
    buffer += c;
    i += 1;
  }
  flush();
}

/** Splits a wiki table row on `|` / `||` outside `[...]` and `{{...}}`. */
function wikiCells(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let bracket = 0;
  let mono = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i]!;
    if (!mono && c === '{' && line[i + 1] === '{') {
      mono = true;
      current += '{{';
      i += 1;
      continue;
    }
    if (mono && c === '}' && line[i + 1] === '}') {
      mono = false;
      current += '}}';
      i += 1;
      continue;
    }
    if (!mono && c === '[') bracket = Math.min(bracket + 1, 10);
    if (!mono && c === ']') bracket = Math.max(bracket - 1, 0);
    if (c === '|' && bracket === 0 && !mono) {
      cells.push(current);
      current = '';
      if (line[i + 1] === '|') i += 1;
      continue;
    }
    current += c;
  }
  cells.push(current);
  // The row's own leading and trailing bars leave empty edge cells.
  if (cells.length > 0 && cells[0]!.trim() === '') cells.shift();
  if (cells.length > 0 && cells.at(-1)!.trim() === '') cells.pop();
  return cells.slice(0, 100);
}

const HEADING = /^h([1-6])\.[ \t]*(.*)$/;
const QUOTE_LINE = /^bq\.[ \t]*(.*)$/;
const RULE = /^[ \t]*-{4,}[ \t]*$/;
const LIST = /^[ \t]*([*#]{1,10}|-)[ \t]+(.*)$/;
const CODE_OPEN = /\{(code|noformat)((?::[^}\n]{0,200})?)\}/;

function languageOf(params: string): string {
  const parts = params.replace(/^:/, '').split('|');
  const bare = parts.find((part) => part !== '' && !part.includes('='));
  const named = parts.find((part) => part.startsWith('language='));
  return (bare ?? named?.slice('language='.length) ?? '').trim();
}

function titleOf(params: string): string {
  for (const part of params.replace(/^:/, '').split('|'))
    if (part.startsWith('title=')) return part.slice('title='.length).trim();
  return '';
}

/** Wiki markup → Markdown. */
export function wikiToMarkdown(markup: string, people?: PersonMasker): MarkdownResult {
  const state: State = {
    redactions: 0,
    truncated: markup.length > CONVERT_MAX,
    chars: 0,
    people,
  };
  const scan: Scanner = { work: 0 };
  const source = markup.slice(0, CONVERT_MAX).replace(/\r\n?/g, '\n');
  state.chars = source.length;
  const lines = source.split('\n');

  const out: string[] = [];
  let target = out;
  let box: { kind: 'quote' | 'panel'; title: string; blocks: string[] } | null = null;
  let para: string[] = [];
  let listLines: string[] = [];
  let listLevel = 0;
  let rows: Inline[][][] = [];

  const inlineOf = (text: string): Inline[] => {
    const items: Inline[] = [];
    wikiInline(text, [], 0, scan, items);
    return items;
  };
  const flushPara = (): void => {
    if (para.length > 0) {
      const text = inlineBlock(inlineOf(para.join('\n')), state);
      if (text !== '') target.push(text);
    }
    para = [];
  };
  const flushList = (): void => {
    if (listLines.length > 0) target.push(listLines.join('\n'));
    listLines = [];
    listLevel = 0;
  };
  const flushTable = (): void => {
    if (rows.length > 0) {
      const text = table(rows, state);
      if (text !== '') target.push(text);
    }
    rows = [];
  };
  const flushAll = (): void => {
    flushPara();
    flushList();
    flushTable();
  };
  const closeBox = (): void => {
    if (!box) return;
    flushAll();
    const head =
      box.kind === 'panel' && box.title !== ''
        ? [inlineBlock([{ text: box.title, marks: ['strong'], href: null }], state)]
        : [];
    const inner = [...head, ...box.blocks].filter((text) => text !== '').join('\n\n');
    if (inner !== '') out.push(quote(inner));
    box = null;
    target = out;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();

    const code = CODE_OPEN.exec(line);
    if (code) {
      const before = line.slice(0, code.index);
      if (before.trim() !== '') para.push(before);
      flushAll();
      const name = code[1]!;
      const close = `{${name}}`;
      let rest = line.slice(code.index + code[0].length);
      const content: string[] = [];
      let after = '';
      let closed = false;
      for (;;) {
        const at = rest.indexOf(close);
        if (at >= 0) {
          content.push(rest.slice(0, at));
          after = rest.slice(at + close.length);
          closed = true;
          break;
        }
        content.push(rest);
        if (i + 1 >= lines.length) break;
        i += 1;
        rest = lines[i]!;
      }
      const body = content.join('\n').replace(/^\n+|\n+$/g, '');
      if (body.trim() !== '')
        target.push(codeBlock(body, name === 'code' ? languageOf(code[2]!) : '', state));
      if (closed && after.trim() !== '') para.push(after);
      continue;
    }

    const boxMacro = /^\{(quote|panel)((?::[^}\n]{0,200})?)\}$/.exec(trimmed);
    if (boxMacro) {
      flushAll();
      if (box) closeBox();
      else {
        box = { kind: boxMacro[1] as 'quote' | 'panel', title: titleOf(boxMacro[2]!), blocks: [] };
        target = box.blocks;
      }
      continue;
    }

    if (trimmed === '') {
      flushAll();
      continue;
    }

    const head = HEADING.exec(trimmed);
    if (head) {
      flushAll();
      const text = heading(Number(head[1]), inlineOf(head[2]!), state);
      if (text !== '') target.push(text);
      continue;
    }

    const bq = QUOTE_LINE.exec(trimmed);
    if (bq) {
      flushAll();
      const text = inlineBlock(inlineOf(bq[1]!), state);
      if (text !== '') target.push(quote(text));
      continue;
    }

    if (RULE.test(line)) {
      flushAll();
      target.push('---');
      continue;
    }

    const item = LIST.exec(line);
    if (item) {
      flushPara();
      flushTable();
      const marks = item[1]!;
      const level = Math.min(marks.length, listLevel + 1);
      listLevel = level;
      const ordered = marks.endsWith('#');
      const marker = ordered ? '1. ' : '- ';
      const text = inlineBlock(inlineOf(item[2]!), state);
      listLines.push(
        `${'    '.repeat(level - 1)}${marker}${indentRest(text, 4 * (level - 1) + marker.length)}`.trimEnd(),
      );
      continue;
    }

    if (trimmed.startsWith('|')) {
      flushPara();
      flushList();
      rows.push(wikiCells(trimmed).map((cell) => inlineOf(cell.trim())));
      continue;
    }

    flushList();
    flushTable();
    para.push(line);
  }
  flushAll();
  closeBox();
  return finish(out.join('\n\n'), state);
}

/* ------------------------------------------------------------------ public */

/** A Cloud plain string (or any already plain text) → escaped Markdown. */
export function plainToMarkdown(text: string, people?: PersonMasker): MarkdownResult {
  const cleaned = sanitizeJiraText(text, CONVERT_MAX, { people });
  return finish(escapedPlain(cleaned.text), {
    redactions: cleaned.redactions,
    truncated: cleaned.truncated,
    chars: 0,
  });
}

/** The description in its source format → Markdown. */
export function descriptionToMarkdown(
  value: unknown,
  format: 'adf' | 'wiki' | 'plain' | 'none',
  people?: PersonMasker,
): MarkdownResult {
  if (format === 'adf') return adfToMarkdown(value, people);
  if (format === 'wiki' && typeof value === 'string') return wikiToMarkdown(value, people);
  if (format === 'plain' && typeof value === 'string') return plainToMarkdown(value, people);
  return { markdown: '', redactions: 0, truncated: false };
}

/**
 * Escaped plain text as Markdown (no markup), at most `JIRA_MARKDOWN_MAX`. For a text Studio
 * already holds sanitised.
 */
export function textToMarkdown(text: string): string {
  return cutMarkdown(escapedPlain(text.slice(0, CONVERT_MAX)), JIRA_MARKDOWN_MAX);
}

const FENCE_LINE = /^[ >]*(`{3,})/;

/** Collapses blank runs and cuts at `JIRA_MARKDOWN_MAX` on a line, closing an open fence. */
function finish(text: string, state: State, max = JIRA_MARKDOWN_MAX): MarkdownResult {
  let markdown = text.replace(/\n{3,}/g, '\n\n').trim();
  if (markdown.length > max) {
    state.truncated = true;
    markdown = cutMarkdown(markdown, max);
  }
  return { markdown, redactions: state.redactions, truncated: state.truncated };
}

/** Cuts Markdown to at most `max` characters on a line boundary; an open code fence is closed. */
export function cutMarkdown(markdown: string, max: number): string {
  if (markdown.length <= max) return markdown;
  const room = Math.max(0, max - 200);
  let cut = markdown.slice(0, room);
  const newline = cut.lastIndexOf('\n');
  if (newline > room / 2) cut = cut.slice(0, newline);
  let open: { fence: string; prefix: string } | null = null;
  for (const line of cut.split('\n')) {
    const match = FENCE_LINE.exec(line);
    if (!match) continue;
    const fence = match[1]!;
    const prefix = line.slice(0, line.indexOf(fence));
    if (open === null) open = { fence, prefix };
    else if (line.slice(prefix.length).trim() === open.fence) open = null;
  }
  const closing = open ? `\n${open.prefix}${open.fence}` : '';
  return `${cut.trimEnd()}${closing}\n\n…`;
}
