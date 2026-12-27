/**
 * The ONE place a Markdown backslash escape of Jira text is undone.
 *
 * The server hands the description over as Markdown in which every Markdown-active character
 * Jira wrote is escaped (`\[maskeli:telefon\]`, `\<script\>`, `1\.`), because that text is also
 * meant for a Markdown reader. Studio never lays Jira text out as Markdown: it draws it as a
 * plain text node (`JiraText`), where an escape would show as a stray backslash. So before the
 * text is drawn, a backslash followed by a CommonMark punctuation character becomes that
 * character, and a backslash at a line end (a hard break) becomes the line break it stands for.
 *
 * Nothing else is touched: a backslash before a letter, a digit or a blank stays, and the inside
 * of a code fence or a code span stays as written (the server does not escape there). The result
 * is still only text: this removes characters, it never builds markup, a link or an element.
 */

/** CommonMark "ASCII punctuation": the only characters a backslash can escape. */
const PUNCTUATION = new Set('!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~');
/** The opening or closing line of a fenced code block. */
const FENCE = /^ {0,3}(`{3,})/;

function backtickRun(text: string, from: number): number {
  let end = from;
  while (text[end] === '`') end += 1;
  return end - from;
}

/** Where the code span opened by `width` backticks at `from` closes; -1 when it never does. */
function codeSpanEnd(text: string, from: number, width: number): number {
  for (let i = from; i < text.length; i += 1) {
    if (text[i] !== '`') continue;
    const run = backtickRun(text, i);
    if (run === width) return i + run;
    i += run - 1;
  }
  return -1;
}

/** Undoes the escapes of a piece of Markdown that holds no code fence. */
function unescapeInline(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (char === '\\') {
      const next = text[i + 1];
      if (next !== undefined && PUNCTUATION.has(next)) {
        out += next;
        i += 1;
        continue;
      }
      // A hard line break: the backslash is the marker, the line break is the content.
      if (next === '\n') continue;
      out += char;
      continue;
    }
    if (char === '`') {
      const width = backtickRun(text, i);
      const end = codeSpanEnd(text, i + width, width);
      const stop = end === -1 ? i + width : end;
      out += text.slice(i, stop);
      i = stop - 1;
      continue;
    }
    out += char;
  }
  return out;
}

export function unescapeJiraMarkdown(markdown: string): string {
  const out: string[] = [];
  let pending: string[] = [];
  let fence: string | null = null;
  const flush = () => {
    if (pending.length > 0) out.push(unescapeInline(pending.join('\n')));
    pending = [];
  };
  for (const line of markdown.split('\n')) {
    const mark = FENCE.exec(line)?.[1];
    if (fence === null) {
      if (mark === undefined) {
        pending.push(line);
        continue;
      }
      // The line before a fence may end in a hard break; it is flushed with its own lines.
      flush();
      fence = mark;
      out.push(line);
      continue;
    }
    out.push(line);
    if (mark !== undefined && mark.length >= fence.length && line.trim() === mark) fence = null;
  }
  flush();
  return out.join('\n');
}
