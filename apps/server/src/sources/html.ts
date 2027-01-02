/**
 * K-442: an HTML attachment as readable text. Nothing is executed and nothing is fetched: this is
 * a tokenizer over the text. Scripts, styles, templates, embedded objects and comments are
 * dropped with their content; headings, lists, table rows and links keep a plain-text shape.
 * Text a browser would not show (`hidden`, `display:none`, `visibility:hidden`) is read and
 * marked: whoever tests the page wants to know that it is there.
 */

export const HTML_TEXT_MAX = 400_000;

/** Elements dropped with everything inside them. */
const DROPPED = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'math',
  'iframe',
  'object',
  'embed',
  'head',
  'select',
  'canvas',
  'audio',
  'video',
]);
const BLOCKS = new Set([
  'p',
  'div',
  'section',
  'article',
  'header',
  'footer',
  'main',
  'aside',
  'nav',
  'ul',
  'ol',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'blockquote',
  'pre',
  'form',
  'fieldset',
  'figure',
  'figcaption',
  'dl',
  'dt',
  'dd',
  'hr',
  'address',
  'details',
  'summary',
]);

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  copy: '©',
  reg: '®',
  trade: '™',
  euro: '€',
  bull: '•',
  middot: '·',
  times: '×',
  deg: '°',
  ccedil: 'ç',
  Ccedil: 'Ç',
  ouml: 'ö',
  Ouml: 'Ö',
  uuml: 'ü',
  Uuml: 'Ü',
};

function decode(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[A-Za-z]{2,8});/g, (whole, body: string) => {
    if (body[0] !== '#') return ENTITIES[body] ?? whole;
    const code = body[1] === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    if (code > 0x10ffff || (code < 0x20 && code !== 9 && code !== 10 && code !== 13)) return '';
    return String.fromCodePoint(code);
  });
}

/** Elements without content: an attribute on one says nothing about any text. */
const VOID = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'source',
  'track',
  'wbr',
]);

/** What stands before and after text that the page hides. */
export const HIDDEN_TEXT = '[görünmeyen metin]';
export const HIDDEN_TEXT_END = '[görünmeyen metin sonu]';

const isSpace = (char: string | undefined): boolean =>
  char === ' ' || char === '\n' || char === '\t' || char === '\r' || char === '\f';

/**
 * The attributes of a start tag (`<a href="…" hidden>`), names in lower case; of a repeated name
 * the first one counts, as in a browser. One pass over the tag, whatever it holds: a pattern per
 * attribute takes quadratic time on a tag made of spaces.
 */
function attributesOf(tag: string, nameLength: number): Map<string, string> {
  const out = new Map<string, string>();
  const end = tag.endsWith('>') ? tag.length - 1 : tag.length;
  let at = 1 + nameLength;
  while (at < end) {
    while (at < end && (isSpace(tag[at]) || tag[at] === '/')) at += 1;
    const start = at;
    while (at < end && !isSpace(tag[at]) && tag[at] !== '=' && tag[at] !== '/') at += 1;
    if (at === start) {
      // A stray "=".
      at += 1;
      continue;
    }
    const name = tag.slice(start, at).toLowerCase();
    let next = at;
    while (next < end && isSpace(tag[next])) next += 1;
    let value = '';
    if (tag[next] === '=') {
      next += 1;
      while (next < end && isSpace(tag[next])) next += 1;
      const quote = tag[next];
      if (quote === '"' || quote === "'") {
        const close = tag.indexOf(quote, next + 1);
        value = tag.slice(next + 1, close < 0 || close > end ? end : close);
        at = close < 0 || close > end ? end : close + 1;
      } else {
        const from = next;
        while (next < end && !isSpace(tag[next])) next += 1;
        value = tag.slice(from, next);
        at = next;
      }
    } else at = next;
    if (!out.has(name)) out.set(name, value);
  }
  return out;
}

/** Whether a browser would leave this element out of what it shows. */
function hides(attrs: ReadonlyMap<string, string>): boolean {
  if (attrs.has('hidden')) return true;
  const style = attrs.get('style');
  if (style === undefined) return false;
  const compact = style.toLowerCase().replace(/\s+/g, '');
  return compact.includes('display:none') || compact.includes('visibility:hidden');
}

/**
 * The page's own title, from its first 100 000 characters. A search by position: the pattern
 * `<title[^>]*>…` takes quadratic time on a page made of `<title`.
 */
function pageTitleOf(html: string): string | undefined {
  const head = html.slice(0, 100_000);
  const opening = /<title/gi;
  let tagEnd = -1;
  // Kept between the openings, like `tagEnd`: many of them may share one tag end, and the text
  // after it is then searched once, not once for each.
  let textEnd = -1;
  for (let found = opening.exec(head); found !== null; found = opening.exec(head)) {
    if (tagEnd < found.index) tagEnd = head.indexOf('>', found.index);
    // No tag ends after this one: none of the later ones does either.
    if (tagEnd < 0) return undefined;
    if (textEnd <= tagEnd) textEnd = head.indexOf('<', tagEnd + 1);
    if (textEnd < 0) return undefined;
    const length = textEnd - tagEnd - 1;
    if (length >= 1 && length <= 300 && /^<\/title>/i.test(head.slice(textEnd, textEnd + 8)))
      return head.slice(tagEnd + 1, textEnd);
  }
  return undefined;
}

/** The page as text. `title` heads it; the page's own `<title>` follows when it has one. */
export function htmlText(html: string, title: string): { text: string; truncated: boolean } {
  const pageTitle = pageTitleOf(html);
  let out = '';
  /** Whether `out` ends a line. Looking at a text being built copies all of it each time. */
  let lineEnded = false;
  let truncated = false;
  let at = 0;
  let pre = 0;
  /** The address of the open link, written after its text. */
  let href: string | null = null;
  /** The open element that hides its content, and how many of its name are open inside it. */
  let hidden: { name: string; depth: number } | null = null;
  const add = (text: string): void => {
    if (text === '') return;
    if (out.length + text.length > HTML_TEXT_MAX) truncated = true;
    else {
      out += text;
      lineEnded = text.endsWith('\n');
    }
  };
  const lineBreak = (): void => {
    if (!lineEnded) add('\n');
  };
  while (at < html.length && !truncated) {
    const open = html.indexOf('<', at);
    const raw = html.slice(at, open < 0 ? html.length : open);
    if (raw !== '') add(pre > 0 ? decode(raw) : decode(raw).replace(/\s+/g, ' '));
    if (open < 0) break;
    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      at = end < 0 ? html.length : end + 3;
      continue;
    }
    // K-469: a "<" that begins no tag ("Tutar < 1000 TL") is text, as a browser shows it. It used
    // to take everything up to the next ">" with it, and the page was not said to be cut.
    if (!/[A-Za-z/!?]/.test(html[open + 1] ?? '')) {
      add('<');
      at = open + 1;
      continue;
    }
    const close = html.indexOf('>', open + 1);
    if (close < 0) break;
    at = close + 1;
    const tag = html.slice(open, close + 1);
    const name = /^<\/?\s*([A-Za-z][A-Za-z0-9]*)/.exec(tag)?.[1]?.toLowerCase();
    // `<!doctype>`, `<?xml?>` or a stray `<`.
    if (name === undefined) continue;
    const closing = tag[1] === '/';
    const attrs =
      closing || tag.endsWith('/>') || VOID.has(name) ? null : attributesOf(tag, name.length);
    if (!closing && DROPPED.has(name) && !tag.endsWith('/>')) {
      // To this element's own end tag; without one, to the end of the file.
      // A search from here on; lower-casing the text would move positions (`İ` grows).
      const endTag = new RegExp(`</${name}`, 'gi');
      endTag.lastIndex = at;
      const end = endTag.exec(html)?.index ?? -1;
      const after = end < 0 ? -1 : html.indexOf('>', end);
      at = after < 0 ? html.length : after + 1;
      continue;
    }
    if (hidden !== null && name === hidden.name) {
      if (closing) {
        hidden.depth -= 1;
        if (hidden.depth === 0) {
          add(` ${HIDDEN_TEXT_END}`);
          hidden = null;
        }
      } else if (attrs !== null) hidden.depth += 1;
    }
    const startsHidden = hidden === null && attrs !== null && hides(attrs);
    if (name === 'br') add('\n');
    else if (/^h[1-6]$/.test(name)) {
      lineBreak();
      add(closing ? '\n' : `\n${'#'.repeat(Number(name[1]) + 1)} `);
    } else if (name === 'li') {
      if (!closing) {
        lineBreak();
        add('- ');
      }
    } else if (name === 'tr') lineBreak();
    else if (name === 'td' || name === 'th') {
      if (closing) add(' | ');
    } else if (name === 'pre') {
      pre = Math.max(0, pre + (closing ? -1 : 1));
      lineBreak();
    } else if (name === 'a') {
      if (!closing) {
        const address = attrs?.has('href') ? decode(attrs.get('href')!) : null;
        href = address !== null && /^https?:\/\//i.test(address) ? address.slice(0, 500) : null;
      } else if (href !== null) {
        add(` (${href})`);
        href = null;
      }
    } else if (name === 'img') {
      const alt = decode(attributesOf(tag, name.length).get('alt') ?? '');
      if (alt) add(`[görsel: ${alt.slice(0, 200)}]`);
    } else if (BLOCKS.has(name)) {
      lineBreak();
      if (closing && name === 'p') add('\n');
    }
    if (startsHidden) {
      add(`${HIDDEN_TEXT} `);
      hidden = { name, depth: 1 };
    }
  }
  if (hidden !== null) add(` ${HIDDEN_TEXT_END}`);
  const body = out
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const head = [`# ${title}`, ...(pageTitle ? [`Sayfa başlığı: ${decode(pageTitle).trim()}`] : [])];
  return {
    text: `${head.join('\n')}\n\n${body}\n${truncated ? '\n> Kesildi: sayfanın metni sınırı aştı.\n' : ''}`,
    truncated,
  };
}
