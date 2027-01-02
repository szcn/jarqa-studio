/**
 * K-442: a small XML tokenizer for the parts of an Office file. It reads untrusted files, so it
 * does less than a parser: a document type declaration (and with it every entity definition) is
 * refused, only the five predefined entities and numeric references are decoded, and nothing is
 * ever fetched. Names are given without their namespace prefix (`w:p` → `p`).
 */
import { SourceError } from './types.ts';

export type XmlEvent =
  | { type: 'open'; name: string; attrs: Record<string, string>; empty: boolean }
  | { type: 'close'; name: string }
  | { type: 'text'; text: string };

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** `&amp;` and `&#x41;`; an unknown entity stays as written (it is never looked up). */
export function decodeXml(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-z]{2,4});/g, (whole, body: string) => {
    if (body[0] !== '#') return NAMED[body] ?? whole;
    const code = body[1] === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    // A reference to a control character or outside Unicode is dropped.
    if (code > 0x10ffff || (code < 0x20 && code !== 9 && code !== 10 && code !== 13)) return '';
    return String.fromCodePoint(code);
  });
}

const local = (name: string): string => {
  const at = name.indexOf(':');
  return at < 0 ? name : name.slice(at + 1);
};

/** A tag longer than this is not an Office part's: the document is refused as damaged. */
export const XML_TAG_MAX = 64 * 1024;

const isSpace = (code: number): boolean =>
  code === 0x20 || (code >= 0x09 && code <= 0x0d) || code === 0xa0 || code === 0xfeff;
/** A character that cannot be part of an attribute's name: white space, `=`, `/`. */
const endsName = (code: number): boolean => isSpace(code) || code === 0x3d || code === 0x2f;

/**
 * The quoted attributes of a tag's body from `from` on (`name = "value"`, either quote). One
 * pass over the body: every character is looked at a bounded number of times, whatever the body
 * holds. A name without a quoted value is skipped.
 */
function attributesOf(body: string, from: number): Record<string, string> {
  const attrs: Record<string, string> = {};
  const length = body.length;
  let at = from;
  while (at < length) {
    while (at < length && endsName(body.charCodeAt(at))) at += 1;
    const start = at;
    while (at < length && !endsName(body.charCodeAt(at))) at += 1;
    if (at === start) break;
    let next = at;
    while (next < length && isSpace(body.charCodeAt(next))) next += 1;
    if (body.charCodeAt(next) !== 0x3d) {
      at = next;
      continue;
    }
    next += 1;
    while (next < length && isSpace(body.charCodeAt(next))) next += 1;
    const quote = body[next];
    if (quote !== '"' && quote !== "'") {
      at = next;
      continue;
    }
    const end = body.indexOf(quote, next + 1);
    // An open quote: nothing after it is an attribute.
    if (end < 0) break;
    attrs[local(body.slice(start, at))] = decodeXml(body.slice(next + 1, end));
    at = end + 1;
  }
  return attrs;
}

/**
 * The document's events, in order. Throws `SourceError('damaged')` on a document type and on a
 * tag longer than `XML_TAG_MAX`.
 */
export function* xmlEvents(xml: string): Generator<XmlEvent> {
  let at = 0;
  while (at < xml.length) {
    const open = xml.indexOf('<', at);
    if (open < 0) break;
    if (open > at) yield { type: 'text', text: decodeXml(xml.slice(at, open)) };
    if (xml.startsWith('<!--', open)) {
      const end = xml.indexOf('-->', open + 4);
      if (end < 0) return;
      at = end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', open)) {
      const end = xml.indexOf(']]>', open + 9);
      if (end < 0) return;
      yield { type: 'text', text: xml.slice(open + 9, end) };
      at = end + 3;
      continue;
    }
    // No Office part has one; with it come entity definitions, which are never expanded here.
    if (xml.startsWith('<!', open)) throw new SourceError('damaged');
    const close = xml.indexOf('>', open + 1);
    if (close < 0) return;
    if (close - open > XML_TAG_MAX) throw new SourceError('damaged');
    at = close + 1;
    if (xml[open + 1] === '?') continue;
    if (xml[open + 1] === '/') {
      yield { type: 'close', name: local(xml.slice(open + 2, close).trim()) };
      continue;
    }
    const empty = xml[close - 1] === '/';
    const body = xml.slice(open + 1, empty ? close - 1 : close);
    const space = body.search(/\s/);
    const name = local(space < 0 ? body : body.slice(0, space));
    const attrs = space >= 0 ? attributesOf(body, space) : {};
    yield { type: 'open', name, attrs, empty };
    if (empty) yield { type: 'close', name };
  }
}
