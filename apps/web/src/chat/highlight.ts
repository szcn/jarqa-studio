import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import python from 'highlight.js/lib/languages/python';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import { createLowlight } from 'lowlight';

/**
 * Class-name based syntax highlighting. lowlight returns a tree of `<span class="hljs-…">`
 * nodes and never a style attribute or a `<style>` element, so the output is CSP-safe; the
 * colours live in Markdown.css. Only the grammars below are bundled (each also registers its
 * own aliases: js, jsx, ts, tsx, sh, zsh, py, html, yml, patch, …).
 */
const lowlight = createLowlight({
  bash,
  css,
  diff,
  javascript,
  json,
  python,
  sql,
  typescript,
  xml,
  yaml,
});
lowlight.registerAlias({ bash: ['shell'], json: ['jsonc'] });

/** Beyond this the text is drawn plain: re-highlighting on every streamed chunk gets slow. */
const MAX_HIGHLIGHT_CHARS = 50_000;

/** The subset of a hast node that lowlight emits: text, or a span carrying class names. */
export interface HighlightNode {
  type: string;
  value?: string;
  properties?: { className?: unknown };
  children?: HighlightNode[];
}

/** Highlighted nodes for `code`, or null when the language is unknown (draw plain text). */
export function highlight(code: string, language: string | undefined): HighlightNode[] | null {
  if (!language || code.length > MAX_HIGHLIGHT_CHARS) return null;
  const name = language.toLowerCase();
  if (!lowlight.registered(name)) return null;
  try {
    return lowlight.highlight(name, code).children;
  } catch {
    return null; // a grammar failure must never take the message down with it
  }
}
