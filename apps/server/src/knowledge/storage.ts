/**
 * Confluence storage format (XHTML with `ac:` / `ri:` elements) → safe Markdown (FAZ 7.3 §4,
 * K-198). No new dependency: a small tolerant XHTML tokenizer builds a tree, the tree is mapped
 * onto Atlassian Document Format nodes, and the FAZ 7 ADF converter (`adfToMarkdown`, verbatim
 * mode) writes the Markdown. So Confluence and Jira text share one escaping and link policy:
 * every character the page wrote is escaped, the only markup is what the converter writes.
 *
 * Kept: headings, paragraphs, line breaks, emphasis, inline code, links (`http(s)` only), lists
 * (nested, ordered with their start), tables as GFM tables (the first row is the header row;
 * merged cells are flattened: the text stays in the first cell of the span, covered cells are
 * empty), block quotes, rules, `pre` and the `code` / `noformat` macros as fenced code blocks
 * (with the language), `info` / `note` / `tip` / `warning` / `panel` macros as quoted panels,
 * `expand` with its title, task lists, `status` lozenges, `jira` macros as the issue key, page
 * links as the page title, layouts (flattened), emoticons (their fallback text).
 *
 * Dropped: `script`, `style`, comments, processing instructions, macro parameters, `toc` and other
 * navigation macros; an unknown macro keeps the text of its body. Images and attached files
 * become `(görsel)` / `(ek)`. A user link carries only an account id in storage: it becomes
 * `@kullanıcı` (the id is never written).
 *
 * Bounded: at most `INPUT_MAX` characters of input, `ELEMENTS_MAX` elements, `DEPTH_MAX` levels
 * (deeper content is attached flat); the tokenizer is a single linear pass (no backtracking).
 */
import { adfToMarkdown } from '../jira/markdown.ts';

export const STORAGE_INPUT_MAX = 2_000_000;
const ELEMENTS_MAX = 300_000;
const DEPTH_MAX = 200;

/* ------------------------------------------------------------- tokenizer */

export interface XElement {
  name: string;
  attrs: Record<string, string>;
  children: XNode[];
}
export type XNode = XElement | { text: string; raw: boolean };

const isElement = (node: XNode): node is XElement => 'name' in node;

const VOID = new Set([
  'br',
  'hr',
  'img',
  'col',
  'meta',
  'link',
  'input',
  'wbr',
  'area',
  'base',
  'source',
  'embed',
  'param',
  'track',
]);
const DROPPED = new Set(['script', 'style', 'noscript', 'template', 'iframe', 'object']);

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  bull: '•',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
  euro: '€',
  times: '×',
  divide: '÷',
  deg: '°',
  plusmn: '±',
  rarr: '→',
  larr: '←',
  harr: '↔',
  uarr: '↑',
  darr: '↓',
  rArr: '⇒',
  lArr: '⇐',
  le: '≤',
  ge: '≥',
  ne: '≠',
  ccedil: 'ç',
  Ccedil: 'Ç',
  ouml: 'ö',
  Ouml: 'Ö',
  uuml: 'ü',
  Uuml: 'Ü',
  auml: 'ä',
  Auml: 'Ä',
  szlig: 'ß',
  iacute: 'í',
  eacute: 'é',
  Eacute: 'É',
  egrave: 'è',
  aacute: 'á',
  agrave: 'à',
  acirc: 'â',
  icirc: 'î',
  ucirc: 'û',
  ocirc: 'ô',
  zwj: '',
  zwnj: '',
  shy: '',
  ensp: '\u2002',
  emsp: '\u2003',
  thinsp: '\u2009',
};

/** `&amp;` `&#39;` `&#x1F600;` `&nbsp;` …; an unknown or malformed entity stays as written. */
export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(
    /&(#[xX][0-9a-fA-F]{1,6}|#\d{1,7}|[A-Za-z][A-Za-z0-9]{1,31});/g,
    (whole, body: string) => {
      if (body.startsWith('#')) {
        const code =
          body[1] === 'x' || body[1] === 'X'
            ? parseInt(body.slice(2), 16)
            : parseInt(body.slice(1), 10);
        return Number.isInteger(code) &&
          code > 0 &&
          code <= 0x10ffff &&
          !(code >= 0xd800 && code <= 0xdfff)
          ? String.fromCodePoint(code)
          : whole;
      }
      return NAMED[body] ?? whole;
    },
  );
}

function parseAttributes(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/g;
  let count = 0;
  for (let m = re.exec(source); m !== null && count < 100; m = re.exec(source)) {
    count += 1;
    const name = m[1]!.toLowerCase();
    if (!(name in attrs)) attrs[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

export interface ParsedStorage {
  root: XElement;
  truncated: boolean;
}

/** Tolerant XHTML → tree. Unclosed elements close at their parent's end; stray end tags are ignored. */
export function parseStorage(input: string): ParsedStorage {
  let truncated = input.length > STORAGE_INPUT_MAX;
  const s = truncated ? input.slice(0, STORAGE_INPUT_MAX) : input;
  const root: XElement = { name: '#root', attrs: {}, children: [] };
  const stack: XElement[] = [root];
  let elements = 0;
  let lower: string | null = null;
  const top = (): XElement => stack[stack.length - 1]!;
  const addText = (text: string, raw: boolean): void => {
    if (text !== '') top().children.push({ text, raw });
  };

  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt < 0) {
      addText(decodeEntities(s.slice(i)), false);
      break;
    }
    if (lt > i) addText(decodeEntities(s.slice(i, lt)), false);
    if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt + 4);
      i = end < 0 ? s.length : end + 3;
      continue;
    }
    if (s.startsWith('<![CDATA[', lt)) {
      const end = s.indexOf(']]>', lt + 9);
      addText(s.slice(lt + 9, end < 0 ? s.length : end), true);
      i = end < 0 ? s.length : end + 3;
      continue;
    }
    if (s[lt + 1] === '?' || s[lt + 1] === '!') {
      const end = s.indexOf('>', lt + 2);
      i = end < 0 ? s.length : end + 1;
      continue;
    }
    const close = s[lt + 1] === '/';
    const nameMatch = /^[A-Za-z][A-Za-z0-9:._-]{0,80}/.exec(s.slice(lt + (close ? 2 : 1), lt + 84));
    if (!nameMatch) {
      // A lone `<` in text.
      addText('<', false);
      i = lt + 1;
      continue;
    }
    const name = nameMatch[0].toLowerCase();
    // The tag ends at the first `>` outside a quoted attribute value.
    let j = lt + (close ? 2 : 1) + nameMatch[0].length;
    let quote: string | null = null;
    for (; j < s.length; j += 1) {
      const c = s[j]!;
      if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '>') break;
    }
    if (j >= s.length) {
      truncated = true;
      break;
    }
    const inner = s.slice(lt + (close ? 2 : 1) + nameMatch[0].length, j);
    i = j + 1;
    if (close) {
      const at = stack.map((el) => el.name).lastIndexOf(name);
      if (at > 0) stack.length = at;
      continue;
    }
    const selfClosing = inner.trimEnd().endsWith('/');
    if (DROPPED.has(name)) {
      if (!selfClosing) {
        lower ??= s.toLowerCase();
        const end = lower.indexOf(`</${name}`, i);
        const gt = end < 0 ? -1 : s.indexOf('>', end);
        i = gt < 0 ? s.length : gt + 1;
      }
      continue;
    }
    if (++elements > ELEMENTS_MAX) {
      truncated = true;
      break;
    }
    const element: XElement = {
      name,
      attrs: parseAttributes(selfClosing ? inner.trimEnd().slice(0, -1) : inner),
      children: [],
    };
    top().children.push(element);
    if (!selfClosing && !VOID.has(name) && stack.length < DEPTH_MAX) stack.push(element);
  }
  return { root, truncated };
}

/* ------------------------------------------------------------- tree → ADF */

type Adf = {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: Adf[];
  content?: Adf[];
};
type Mark = 'strong' | 'em' | 'strike' | 'code';
interface Style {
  marks: readonly Mark[];
  href: string | null;
}

const PLAIN: Style = { marks: [], href: null };

const BLOCK = new Set([
  'p',
  'div',
  'section',
  'article',
  'header',
  'footer',
  'main',
  'aside',
  'nav',
  'figure',
  'figcaption',
  'center',
  'details',
  'summary',
  'address',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'li',
  'dl',
  'dt',
  'dd',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'blockquote',
  'pre',
  'hr',
  'ac:layout',
  'ac:layout-section',
  'ac:layout-cell',
  'ac:rich-text-body',
  'ac:task-list',
  'ac:adf-extension',
  'ac:adf-node',
  'ac:adf-content',
  'ac:adf-fallback',
]);
const MARK_OF: Record<string, Mark> = {
  strong: 'strong',
  b: 'strong',
  em: 'em',
  i: 'em',
  cite: 'em',
  del: 'strike',
  s: 'strike',
  strike: 'strike',
  code: 'code',
  tt: 'code',
  kbd: 'code',
  samp: 'code',
};
const INLINE_MACROS = new Set(['status', 'jira', 'anchor']);
/** Navigation and listing macros: generated by Confluence, no page text of their own. */
const SILENT_MACROS = new Set([
  'toc',
  'toc-zone',
  'children',
  'pagetree',
  'pagetreesearch',
  'recently-updated',
  'contentbylabel',
  'content-report-table',
  'attachments',
  'anchor',
  'livesearch',
  'profile',
  'include',
  'excerpt-include',
  'blog-posts',
  'space-details',
  'create-from-template',
  'tasks-report-macro',
]);
const FILE_MACROS = new Set([
  'view-file',
  'viewpdf',
  'viewxls',
  'viewppt',
  'viewdoc',
  'gallery',
  'multimedia',
  'widget',
  'drawio',
  'gliffy',
]);
const CODE_MACROS = new Set(['code', 'noformat', 'code-block']);
const PANEL_MACROS: Record<string, string> = {
  info: 'info',
  note: 'note',
  tip: 'tip',
  warning: 'warning',
  panel: 'note',
  success: 'success',
  error: 'error',
};

const childElements = (el: XElement): XElement[] => el.children.filter(isElement);
const child = (el: XElement, name: string): XElement | undefined =>
  childElements(el).find((c) => c.name === name);

/** Text of a subtree; `raw` keeps the whitespace (code). */
function textOf(node: XNode, raw = false): string {
  if (!isElement(node)) return node.text;
  if (node.name === 'br') return '\n';
  if (node.name === 'ac:parameter') return '';
  return node.children.map((c) => textOf(c, raw)).join('');
}

function macroName(el: XElement): string {
  return (el.attrs['ac:name'] ?? '').trim().toLowerCase();
}

function macroParams(el: XElement): Record<string, string> {
  const params: Record<string, string> = {};
  for (const c of childElements(el))
    if (c.name === 'ac:parameter') {
      const name = (c.attrs['ac:name'] ?? '').toLowerCase();
      if (name !== '' && !(name in params))
        params[name] = c.children
          .map((n) => textOf(n))
          .join('')
          .trim()
          .slice(0, 300);
    }
  return params;
}

const textNode = (text: string, style: Style): Adf[] => {
  if (text === '') return [];
  const marks: Adf[] = style.marks.map((m) => ({ type: m }));
  if (style.href) marks.push({ type: 'link', attrs: { href: style.href } });
  return [{ type: 'text', text, ...(marks.length ? { marks } : {}) }];
};

const collapse = (text: string): string => text.replace(/\s+/g, ' ');

/** Does a subtree hold block content (so an unknown wrapper is a block container)? */
function hasBlock(el: XElement, depth = 0): boolean {
  if (depth > 50) return false;
  return childElements(el).some(
    (c) =>
      BLOCK.has(c.name) ||
      (c.name === 'ac:structured-macro' && !INLINE_MACROS.has(macroName(c))) ||
      hasBlock(c, depth + 1),
  );
}

function inlineMacro(el: XElement, style: Style): Adf[] {
  const name = macroName(el);
  const params = macroParams(el);
  if (name === 'status') {
    const title = params.title ?? params.colour ?? '';
    return title ? [{ type: 'status', attrs: { text: title } }] : [];
  }
  if (name === 'jira') {
    const key = params.key ?? '';
    return /^[A-Z][A-Z0-9_]{0,19}-\d{1,9}$/.test(key) ? textNode(key, style) : [];
  }
  if (SILENT_MACROS.has(name)) return [];
  if (FILE_MACROS.has(name)) return textNode('(ek)', style);
  // Any other macro in running text: the text of its body.
  const body = child(el, 'ac:rich-text-body') ?? child(el, 'ac:plain-text-body');
  return body ? textNode(collapse(textOf(body)), style) : [];
}

function linkText(el: XElement, style: Style): Adf[] {
  const body = child(el, 'ac:link-body');
  if (body) return inlines(body.children, style);
  const plain = child(el, 'ac:plain-text-link-body');
  if (plain) return textNode(collapse(textOf(plain)), style);
  const page = child(el, 'ri:page') ?? child(el, 'ri:blog-post');
  if (page) return textNode(page.attrs['ri:content-title'] ?? '(sayfa)', style);
  if (child(el, 'ri:user')) return textNode('@kullanıcı', style);
  const attachment = child(el, 'ri:attachment');
  if (attachment) return textNode(attachment.attrs['ri:filename'] ?? '(ek)', style);
  const url = child(el, 'ri:url');
  if (url?.attrs['ri:value'])
    return textNode(url.attrs['ri:value'], { ...style, href: url.attrs['ri:value'] });
  const space = child(el, 'ri:space');
  if (space?.attrs['ri:space-key']) return textNode(space.attrs['ri:space-key'], style);
  return [];
}

function inlineOne(node: XNode, style: Style): Adf[] {
  if (!isElement(node)) return textNode(node.raw ? node.text : collapse(node.text), style);
  const name = node.name;
  if (name === 'br') return [{ type: 'hardBreak' }];
  const mark = MARK_OF[name];
  if (mark) return inlines(node.children, { ...style, marks: [...style.marks, mark] });
  switch (name) {
    case 'a': {
      const href = node.attrs.href ?? '';
      return inlines(node.children, /^https?:\/\//i.test(href) ? { ...style, href } : style);
    }
    case 'ac:link':
      return linkText(node, style);
    case 'ri:user':
      return textNode('@kullanıcı', style);
    case 'ac:image':
    case 'img':
      return textNode('(görsel)', style);
    case 'ac:emoticon':
      return textNode(
        node.attrs['ac:emoji-fallback'] ??
          (node.attrs['ac:name'] ? `:${node.attrs['ac:name']}:` : ''),
        style,
      );
    case 'time':
      return textNode(node.attrs.datetime ?? textOf(node), style);
    case 'ac:structured-macro':
      return inlineMacro(node, style);
    case 'ac:parameter':
    case 'ac:placeholder':
    case 'ac:caption':
    case 'colgroup':
    case 'col':
      return [];
    default:
      return inlines(node.children, style);
  }
}

function inlines(nodes: readonly XNode[], style: Style): Adf[] {
  return nodes.flatMap((node) => inlineOne(node, style));
}

const blank = (items: readonly Adf[]): boolean =>
  items.every(
    (item) =>
      item.type === 'hardBreak' || (item.type === 'text' && (item.text ?? '').trim() === ''),
  );

/** Children in block context: runs of inline content become paragraphs. */
function blocks(nodes: readonly XNode[]): Adf[] {
  const out: Adf[] = [];
  let run: Adf[] = [];
  const flush = (): void => {
    if (!blank(run)) out.push({ type: 'paragraph', content: run });
    run = [];
  };
  for (const node of nodes) {
    if (isElement(node) && isBlockElement(node)) {
      flush();
      out.push(...block(node));
    } else run.push(...inlineOne(node, PLAIN));
  }
  flush();
  return out;
}

function isBlockElement(el: XElement): boolean {
  if (BLOCK.has(el.name)) return true;
  if (el.name === 'ac:structured-macro') return !INLINE_MACROS.has(macroName(el));
  if (el.name in MARK_OF || el.name === 'a' || el.name === 'ac:link' || el.name === 'span')
    return false;
  return !el.name.startsWith('ri:') && hasBlock(el);
}

function listItems(el: XElement): Adf[] {
  const items: Adf[] = [];
  let stray: XNode[] = [];
  const flushStray = (): void => {
    const content = blocks(stray);
    if (content.length) items.push({ type: 'listItem', content });
    stray = [];
  };
  for (const node of el.children) {
    if (isElement(node) && node.name === 'li') {
      flushStray();
      const content = blocks(node.children);
      items.push({
        type: 'listItem',
        content: content.length ? content : [{ type: 'paragraph', content: [] }],
      });
    } else if (isElement(node) && (node.name === 'ul' || node.name === 'ol')) {
      // A list nested directly in a list (no `li`): attached to the previous item.
      const nested = block(node);
      const last = items.at(-1);
      if (last) last.content = [...(last.content ?? []), ...nested];
      else items.push({ type: 'listItem', content: nested });
    } else if (isElement(node) || node.text.trim() !== '') stray.push(node);
  }
  flushStray();
  return items;
}

function tableRows(table: XElement): Adf[] {
  const rows: Adf[] = [];
  const visit = (el: XElement): void => {
    for (const c of childElements(el)) {
      if (c.name === 'tr') {
        const cells = childElements(c)
          .filter((cell) => cell.name === 'td' || cell.name === 'th')
          .map((cell) => {
            const attrs: Record<string, unknown> = {};
            const colspan = Number(cell.attrs.colspan);
            const rowspan = Number(cell.attrs.rowspan);
            if (Number.isInteger(colspan) && colspan > 1) attrs.colspan = colspan;
            if (Number.isInteger(rowspan) && rowspan > 1) attrs.rowspan = rowspan;
            return {
              type: cell.name === 'th' ? 'tableHeader' : 'tableCell',
              attrs,
              content: blocks(cell.children),
            };
          });
        if (cells.length) rows.push({ type: 'tableRow', content: cells });
      } else if (c.name === 'thead' || c.name === 'tbody' || c.name === 'tfoot') visit(c);
    }
  };
  visit(table);
  return rows;
}

function macroBlock(el: XElement): Adf[] {
  const name = macroName(el);
  const params = macroParams(el);
  const rich = child(el, 'ac:rich-text-body');
  const plain = child(el, 'ac:plain-text-body');
  const titled = (content: Adf[]): Adf[] =>
    params.title
      ? [
          { type: 'paragraph', content: textNode(params.title, { marks: ['strong'], href: null }) },
          ...content,
        ]
      : content;
  if (CODE_MACROS.has(name)) {
    const text = plain ? textOf(plain, true) : rich ? textOf(rich, true) : '';
    if (text.trim() === '') return [];
    return titled([
      {
        type: 'codeBlock',
        attrs: { language: params.language ?? '' },
        content: [{ type: 'text', text: text.replace(/^\n+/, '') }],
      },
    ]);
  }
  if (name in PANEL_MACROS) {
    const content = titled(rich ? blocks(rich.children) : []);
    return content.length
      ? [{ type: 'panel', attrs: { panelType: PANEL_MACROS[name] }, content }]
      : [];
  }
  if (name === 'expand') {
    return [
      {
        type: 'expand',
        attrs: { title: params.title ?? '' },
        content: rich ? blocks(rich.children) : [],
      },
    ];
  }
  if (SILENT_MACROS.has(name)) return [];
  if (FILE_MACROS.has(name)) return [{ type: 'paragraph', content: textNode('(ek)', PLAIN) }];
  if (INLINE_MACROS.has(name)) {
    const content = inlineMacro(el, PLAIN);
    return content.length ? [{ type: 'paragraph', content }] : [];
  }
  // Unknown macro: its body's text (rich body as blocks), never its parameters.
  if (rich) return blocks(rich.children);
  if (plain) {
    const text = textOf(plain, true).trim();
    return text ? [{ type: 'paragraph', content: textNode(collapse(text), PLAIN) }] : [];
  }
  return [];
}

function block(el: XElement): Adf[] {
  const name = el.name;
  const heading = /^h([1-6])$/.exec(name);
  if (heading)
    return [
      {
        type: 'heading',
        attrs: { level: Number(heading[1]) },
        content: inlines(el.children, PLAIN),
      },
    ];
  switch (name) {
    case 'ul':
      return [{ type: 'bulletList', content: listItems(el) }];
    case 'ol': {
      const start = Number(el.attrs.start);
      return [
        {
          type: 'orderedList',
          attrs: { order: Number.isInteger(start) && start > 0 ? start : 1 },
          content: listItems(el),
        },
      ];
    }
    case 'table': {
      const caption = child(el, 'caption');
      const rows = tableRows(el);
      const out: Adf[] = [];
      if (caption) out.push(...blocks(caption.children));
      if (rows.length) out.push({ type: 'table', content: rows });
      return out;
    }
    case 'blockquote':
      return [{ type: 'blockquote', content: blocks(el.children) }];
    case 'pre': {
      const text = textOf(el, true);
      return text.trim() === ''
        ? []
        : [{ type: 'codeBlock', attrs: { language: '' }, content: [{ type: 'text', text }] }];
    }
    case 'hr':
      return [{ type: 'rule' }];
    case 'ac:structured-macro':
      return macroBlock(el);
    case 'ac:task-list':
      return [
        {
          type: 'taskList',
          content: childElements(el)
            .filter((task) => task.name === 'ac:task')
            .map((task) => {
              const status = textOf(
                child(task, 'ac:task-status') ?? { text: '', raw: false },
              ).trim();
              const body = child(task, 'ac:task-body');
              return {
                type: 'taskItem',
                attrs: { state: status === 'complete' ? 'DONE' : 'TODO' },
                content: body ? inlines(body.children, PLAIN) : [],
              };
            }),
        },
      ];
    case 'ac:adf-extension':
    case 'ac:adf-node': {
      // An editor extension: its fallback rendering if there is one, else its content.
      const fallback = findFirst(el, 'ac:adf-fallback');
      if (fallback) return blocks(fallback.children);
      const content = findFirst(el, 'ac:adf-content');
      return content ? blocks(content.children) : [];
    }
    case 'ac:adf-attribute':
    case 'ac:parameter':
    case 'colgroup':
    case 'caption':
      return [];
    default:
      return blocks(el.children);
  }
}

function findFirst(el: XElement, name: string, depth = 0): XElement | undefined {
  if (depth > 20) return undefined;
  for (const c of childElements(el)) {
    if (c.name === name) return c;
    const found = findFirst(c, name, depth + 1);
    if (found) return found;
  }
  return undefined;
}

export interface StorageMarkdown {
  markdown: string;
  truncated: boolean;
}

/** Storage-format XHTML → Markdown, bounded by `maxChars` (cut on a line, code fence closed). */
export function storageToMarkdown(storage: string, maxChars: number): StorageMarkdown {
  const parsed = parseStorage(storage);
  const doc = { type: 'doc', content: blocks(parsed.root.children) };
  const result = adfToMarkdown(doc, undefined, {
    verbatim: true,
    maxChars,
    maxNodes: 200_000,
    maxInputChars: 1_000_000,
  });
  return { markdown: result.markdown, truncated: parsed.truncated || result.truncated };
}
