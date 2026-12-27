/**
 * K-222: the single guard on `local_only` (code bank) text before it reaches an external model
 * (Claude). Fenced (``` / ~~~, any indent; an unclosed fence runs to the end) and indented (4+
 * columns after a blank line, outside a list) code blocks are replaced by one placeholder line.
 * Inline code spans stay. The owner may switch it off with one setting
 * (`STUDIO_KNOWLEDGE_STRIP_LOCAL_CODE_BLOCKS=0`) once the raw-code question (#320) is answered.
 *
 * Pure: no I/O, no logging. Heuristic by nature (#321): when in doubt it removes.
 */

export const CODE_BLOCK_PLACEHOLDER = '[kod bloğu çıkarıldı]';

export interface GuardResult {
  text: string;
  /** Blocks removed. */
  removed: number;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;

function indentOf(line: string): number {
  let n = 0;
  for (const ch of line) {
    if (ch === ' ') n += 1;
    else if (ch === '\t') n += 4 - (n % 4);
    else break;
  }
  return n;
}

export function stripCodeBlocks(text: string): GuardResult {
  const lines = text.split('\n');
  const out: string[] = [];
  let removed = 0;
  let inList = false;
  let previousBlank = true;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    // A fence may itself be indented (inside a list item): look at the line without its indent.
    const fence = FENCE.exec(line.trimStart());
    if (fence) {
      const marker = fence[1]!;
      let j = i + 1;
      while (j < lines.length) {
        const close = lines[j]!.trimStart();
        if (close.startsWith(marker) && close.replace(/[`~]/g, '').trim() === '') break;
        j += 1;
      }
      out.push(CODE_BLOCK_PLACEHOLDER);
      removed += 1;
      i = j; // the closing fence (or the end) is consumed too
      previousBlank = false;
      continue;
    }
    const blank = line.trim() === '';
    if (!blank && LIST_ITEM.test(line)) inList = true;
    else if (!blank && indentOf(line) === 0) inList = false;
    if (!blank && previousBlank && !inList && indentOf(line) >= 4) {
      let j = i;
      while (j + 1 < lines.length) {
        const next = lines[j + 1]!;
        if (next.trim() === '' || indentOf(next) >= 4) j += 1;
        else break;
      }
      // Trailing blank lines are not part of the block.
      while (j > i && lines[j]!.trim() === '') j -= 1;
      out.push(CODE_BLOCK_PLACEHOLDER);
      removed += 1;
      i = j;
      previousBlank = false;
      continue;
    }
    out.push(line);
    previousBlank = blank;
  }
  return { text: out.join('\n'), removed };
}

/** True when nothing but placeholders and white space is left. */
export function onlyPlaceholders(text: string): boolean {
  return text.split(CODE_BLOCK_PLACEHOLDER).join('').trim() === '';
}
