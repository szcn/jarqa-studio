/**
 * K-442: a Word document (`.docx`, Office Open XML) as plain text that keeps its headings, lists
 * and tables. Reads `word/document.xml` only: no header, footer, comment, embedded object or
 * external relationship is opened, and deleted or moved-away (tracked) text is left out. A
 * picture is a mark in the text (`[görsel 1]`) and its part's name in `pictures`.
 */
import { cellText } from './table.ts';
import { SourceError } from './types.ts';
import { xmlEvents } from './xml.ts';
import type { ZipArchive } from './zip.ts';

export const DOCX_TEXT_MAX = 400_000;

/** `Heading2`, `Balk2` (Turkish Word), `berschrift2`, `Title`: the heading level, or 0. */
function headingLevel(style: string): number {
  if (/^(title|konubal|ba[sş]l[iı]k$)/i.test(style)) return 1;
  const level = /^(?:heading|balk|ba[sş]l[iı]k|berschrift|titre)\s*([1-6])$/i.exec(style)?.[1];
  return level === undefined ? 0 : Number(level);
}

interface Paragraph {
  text: string;
  heading: number;
  list: number | null;
}

/**
 * `text` without the spaces and tabs before its line breaks. A loop: the pattern `[ \t]+\n`
 * takes quadratic time on a long run of spaces that no line break follows.
 */
function withoutLineEndSpaces(text: string): string {
  if (!text.includes('\n')) return text;
  return text
    .split('\n')
    .map((line, at, lines) => {
      if (at === lines.length - 1) return line;
      let end = line.length;
      while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) end -= 1;
      return end === line.length ? line : line.slice(0, end);
    })
    .join('\n');
}

/** Elements that repeat what stands elsewhere: the copy for old readers, text moved away. */
const REPEATS = new Set(['Fallback', 'moveFrom']);

/** Relationship id → the part inside the archive; an external target is not one. */
function parts(zip: ZipArchive): Map<string, string> {
  const out = new Map<string, string>();
  for (const event of xmlEvents(zip.text('word/_rels/document.xml.rels') ?? '')) {
    if (event.type !== 'open' || event.name !== 'Relationship') continue;
    const { Id: id, Target: target = '', TargetMode: mode } = event.attrs;
    if (id === undefined || mode === 'External' || target.includes('..')) continue;
    out.set(id, target.startsWith('/') ? target.slice(1) : `word/${target}`);
  }
  return out;
}

/** The document as Markdown-like text. Throws `SourceError`. */
export function docxText(
  zip: ZipArchive,
  title: string,
): { text: string; truncated: boolean; pictures: string[] } {
  const xml = zip.text('word/document.xml');
  if (xml === null) throw new SourceError('damaged');
  const targets = parts(zip);
  const pictures: string[] = [];
  /** Part → its number in `pictures` (one based). */
  const pictureNumbers = new Map<string, number>();
  const out: string[] = [`# ${title}`, ''];
  let length = 0;
  let truncated = false;
  const push = (line: string): void => {
    if (truncated) return;
    length += line.length + 1;
    if (length > DOCX_TEXT_MAX) {
      truncated = true;
      out.push('', '> Kesildi: belgenin metni sınırı aştı.');
    } else out.push(line);
  };

  let paragraph: Paragraph | null = null;
  /** Paragraphs around the open one: a text box stands inside the paragraph it is anchored to. */
  const around: (Paragraph | null)[] = [];
  let repeats = 0;
  let inText = false;
  /** Open tables, innermost last: its rows, the open row, the open cell's lines. */
  const tables: { rows: string[][]; row: string[] | null; cell: string[] | null }[] = [];
  const endParagraph = (): void => {
    if (paragraph === null) return;
    const text = withoutLineEndSpaces(paragraph.text).trim();
    const table = tables[tables.length - 1];
    const line =
      text === ''
        ? ''
        : paragraph.heading > 0
          ? `${'#'.repeat(Math.min(6, paragraph.heading + 1))} ${text}`
          : paragraph.list !== null
            ? `${'  '.repeat(Math.max(0, Math.min(6, Math.floor(paragraph.list))))}- ${text}`
            : text;
    if (table?.cell) {
      if (line !== '') table.cell.push(line);
    } else if (line !== '') {
      push(line);
      if (paragraph.list === null) push('');
    }
    paragraph = around.pop() ?? null;
  };

  for (const event of xmlEvents(xml)) {
    if (truncated) break;
    if (event.type !== 'text' && REPEATS.has(event.name)) {
      if (event.type === 'close') repeats = Math.max(0, repeats - 1);
      else repeats += 1;
      continue;
    }
    if (repeats > 0) continue;
    if (event.type === 'open') {
      switch (event.name) {
        case 'p':
          around.push(paragraph);
          paragraph = { text: '', heading: 0, list: null };
          break;
        case 'blip':
        case 'imagedata': {
          // `r:embed` of a drawing, `r:id` of an old one.
          const part = targets.get(event.attrs.embed ?? event.attrs.id ?? '');
          if (part === undefined || !paragraph) break;
          let number = pictureNumbers.get(part);
          if (number === undefined) {
            number = pictures.push(part);
            pictureNumbers.set(part, number);
          }
          paragraph.text += `[görsel ${number}]`;
          break;
        }
        case 'pStyle':
          if (paragraph) paragraph.heading = headingLevel(event.attrs.val ?? '');
          break;
        case 'numPr':
          if (paragraph) paragraph.list ??= 0;
          break;
        case 'ilvl':
          // A level below zero is a broken file's; it is the first level.
          if (paragraph) paragraph.list = Math.max(0, Number(event.attrs.val ?? '0') || 0);
          break;
        case 't':
          inText = true;
          break;
        case 'tab':
          if (paragraph) paragraph.text += '\t';
          break;
        case 'br':
        case 'cr':
          if (paragraph) paragraph.text += '\n';
          break;
        case 'tbl':
          tables.push({ rows: [], row: null, cell: null });
          break;
        case 'tr':
          if (tables.length > 0) tables[tables.length - 1]!.row = [];
          break;
        case 'tc':
          if (tables.length > 0) tables[tables.length - 1]!.cell = [];
          break;
        default:
      }
    } else if (event.type === 'text') {
      if (inText && paragraph) paragraph.text += event.text;
    } else {
      switch (event.name) {
        case 't':
          inText = false;
          break;
        case 'p':
          endParagraph();
          break;
        case 'tc': {
          const table = tables[tables.length - 1];
          if (table?.row && table.cell) table.row.push(table.cell.join(' ⏎ '));
          if (table) table.cell = null;
          break;
        }
        case 'tr': {
          const table = tables[tables.length - 1];
          if (table?.row) table.rows.push(table.row);
          if (table) table.row = null;
          break;
        }
        case 'tbl': {
          const table = tables.pop();
          if (!table) break;
          const outer = tables[tables.length - 1];
          const lines = table.rows.flatMap((row, at) => {
            const line = `| ${row.map((cell) => cellText(cell).text).join(' | ')} |`;
            return at === 0 ? [line, `|${' --- |'.repeat(row.length)}`] : [line];
          });
          // A table inside a cell is kept as that cell's text.
          if (outer?.cell) outer.cell.push(table.rows.map((row) => row.join(' / ')).join(' ⏎ '));
          else {
            for (const line of lines) push(line);
            push('');
          }
          break;
        }
        default:
      }
    }
  }
  return { text: `${out.join('\n').trimEnd()}\n`, truncated, pictures };
}
