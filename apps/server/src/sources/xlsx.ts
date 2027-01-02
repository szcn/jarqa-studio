/**
 * K-442: an Excel workbook (`.xlsx`, Office Open XML) as text tables, one per sheet. Reads the
 * cached values the file holds; no formula is evaluated, no external link followed, no macro part
 * opened. Dates are recognised by their number format and written as ISO dates.
 */
import { SourceError } from './types.ts';
import { renderSheets, TABLE_LIMITS } from './table.ts';
import type { SheetText } from './table.ts';
import { xmlEvents } from './xml.ts';
import type { ZipArchive } from './zip.ts';

/** Shared strings kept; a workbook with more is cut there and its later cells read as empty. */
export const STRINGS_MAX = 200_000;

/** `xl/worksheets/sheet1.xml` from a relationship target (`worksheets/sheet1.xml`, `/xl/…`). */
function partPath(target: string): string | null {
  const path = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
  return path.includes('..') || path.length > 300 ? null : path;
}

function sharedStrings(zip: ZipArchive): { strings: string[]; cut: boolean } {
  const xml = zip.text('xl/sharedStrings.xml');
  if (xml === null) return { strings: [], cut: false };
  let cut = false;
  const out: string[] = [];
  let current: string | null = null;
  let inText = false;
  let phonetic = 0;
  for (const event of xmlEvents(xml)) {
    if (event.type === 'open') {
      if (event.name === 'si') current = '';
      // Phonetic guides (Japanese) repeat the text.
      else if (event.name === 'rPh') phonetic += 1;
      else if (event.name === 't') inText = true;
    } else if (event.type === 'close') {
      if (event.name === 'si' && current !== null) {
        if (out.length >= STRINGS_MAX) {
          cut = true;
          break;
        }
        out.push(current);
        current = null;
      } else if (event.name === 'rPh') phonetic -= 1;
      else if (event.name === 't') inText = false;
    } else if (inText && current !== null && phonetic === 0) current += event.text;
  }
  return { strings: out, cut };
}

/**
 * A number format without its quoted texts, its bracketed parts and its escaped characters. A
 * loop: the pattern `\[[^\]]*\]` takes quadratic time on a code made of open brackets.
 */
function withoutLiterals(code: string): string {
  let out = '';
  let at = 0;
  /** Nothing closes a quote (a bracket) from here on: not looked for again. */
  let openQuote = false;
  let openBracket = false;
  while (at < code.length) {
    const char = code[at]!;
    if (char === '\\' && at + 1 < code.length) {
      at += 2;
      continue;
    }
    if ((char === '"' && !openQuote) || (char === '[' && !openBracket)) {
      const end = code.indexOf(char === '"' ? '"' : ']', at + 1);
      if (end >= 0) {
        at = end + 1;
        continue;
      }
      if (char === '"') openQuote = true;
      else openBracket = true;
    }
    out += char;
    at += 1;
  }
  return out;
}

/** Built-in number formats that are dates or times (ECMA-376 §18.8.30). */
const DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 30, 36, 45, 46, 47, 50, 57]);

/** For each cell style: is its number format a date? */
function dateStyles(zip: ZipArchive): boolean[] {
  const xml = zip.text('xl/styles.xml');
  if (xml === null) return [];
  const custom = new Map<number, boolean>();
  const styles: boolean[] = [];
  let inCellXfs = false;
  for (const event of xmlEvents(xml)) {
    if (event.type === 'open' && event.name === 'numFmt') {
      // Letters inside quotes or brackets are literals, not date parts.
      const code = withoutLiterals(event.attrs.formatCode ?? '');
      custom.set(Number(event.attrs.numFmtId), /[dmyhs]/i.test(code));
    } else if (event.type === 'open' && event.name === 'cellXfs') inCellXfs = true;
    else if (event.type === 'close' && event.name === 'cellXfs') inCellXfs = false;
    else if (event.type === 'open' && event.name === 'xf' && inCellXfs) {
      const id = Number(event.attrs.numFmtId ?? '0');
      styles.push(custom.get(id) ?? DATE_FORMATS.has(id));
    }
  }
  return styles;
}

/** An Excel serial day (1900 system; the file's `date1904` flag shifts it) as an ISO date. */
function serialDate(serial: number, date1904: boolean): string | null {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2_958_465) return null;
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const at = new Date(epoch + Math.round(serial * 86_400_000));
  if (Number.isNaN(at.getTime())) return null;
  const iso = at.toISOString();
  if (serial < 1) return iso.slice(11, 19);
  return Number.isInteger(serial) ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
}

/** `B12` → column 1 (zero based); null when the reference is not one. */
function columnOf(reference: string | undefined): number | null {
  const letters = /^([A-Z]{1,3})\d+$/.exec(reference ?? '')?.[1];
  if (letters === undefined) return null;
  let column = 0;
  for (const letter of letters) column = column * 26 + (letter.charCodeAt(0) - 64);
  return column - 1;
}

function sheetOf(
  xml: string,
  name: string,
  strings: readonly string[],
  styles: readonly boolean[],
  date1904: boolean,
): SheetText {
  const rows: string[][] = [];
  let totalRows = 0;
  let totalColumns = 0;
  let row: string[] | null = null;
  let rowIndex = 0;
  let cell: { column: number; type: string; style: number; value: string } | null = null;
  let capture: 'v' | 't' | null = null;
  let nextColumn = 0;
  for (const event of xmlEvents(xml)) {
    if (event.type === 'open') {
      if (event.name === 'row') {
        const declared = Number(event.attrs.r);
        rowIndex = Number.isInteger(declared) && declared > rowIndex ? declared : rowIndex + 1;
        row = [];
        nextColumn = 0;
      } else if (event.name === 'c' && row !== null) {
        const column = columnOf(event.attrs.r) ?? nextColumn;
        nextColumn = column + 1;
        cell = {
          column,
          type: event.attrs.t ?? 'n',
          style: Number(event.attrs.s ?? '-1'),
          value: '',
        };
      } else if (cell !== null && event.name === 'v') capture = 'v';
      else if (cell !== null && event.name === 't') capture = 't';
    } else if (event.type === 'text') {
      if (cell !== null && capture !== null) cell.value += event.text;
    } else if (event.name === 'v' || event.name === 't') capture = null;
    else if (event.name === 'c' && cell !== null && row !== null) {
      let text = cell.value;
      if (cell.type === 's') text = strings[Number(cell.value)] ?? '';
      else if (cell.type === 'b') text = cell.value === '1' ? 'DOĞRU' : 'YANLIŞ';
      else if (cell.type === 'n' && text !== '' && styles[cell.style] === true)
        text = serialDate(Number(text), date1904) ?? text;
      if (text !== '') {
        totalColumns = Math.max(totalColumns, cell.column + 1);
        if (cell.column < TABLE_LIMITS.columns) {
          while (row.length < cell.column) row.push('');
          row[cell.column] = text;
        }
      }
      cell = null;
    } else if (event.name === 'row' && row !== null) {
      if (row.some((value) => value !== '')) {
        totalRows += 1;
        if (rows.length < TABLE_LIMITS.rows) rows.push(row);
      }
      row = null;
    }
  }
  return { name, rows, totalRows, totalColumns };
}

/** The workbook as Markdown tables. Throws `SourceError` (damaged, encrypted, expands too much). */
export function xlsxText(zip: ZipArchive, title: string): { text: string; truncated: boolean } {
  const workbook = zip.text('xl/workbook.xml');
  if (workbook === null) throw new SourceError('damaged');
  const targets = new Map<string, string>();
  for (const event of xmlEvents(zip.text('xl/_rels/workbook.xml.rels') ?? ''))
    if (event.type === 'open' && event.name === 'Relationship' && event.attrs.Id !== undefined)
      targets.set(event.attrs.Id, event.attrs.Target ?? '');
  const listed: { name: string; path: string | null; hidden: boolean }[] = [];
  let date1904 = false;
  for (const event of xmlEvents(workbook)) {
    if (event.type !== 'open') continue;
    if (event.name === 'workbookPr') date1904 = /^(1|true)$/.test(event.attrs.date1904 ?? '');
    if (event.name === 'sheet')
      listed.push({
        name: (event.attrs.name ?? '').slice(0, 100) || 'Sayfa',
        path: partPath(targets.get(event.attrs.id ?? '') ?? ''),
        hidden: (event.attrs.state ?? 'visible') !== 'visible',
      });
  }
  if (listed.length === 0) throw new SourceError('damaged');
  const { strings, cut: stringsCut } = sharedStrings(zip);
  const styles = dateStyles(zip);
  const sheets: SheetText[] = [];
  for (const sheet of listed.slice(0, TABLE_LIMITS.sheets)) {
    // A chart sheet or a macro sheet is not a worksheet part.
    const xml =
      sheet.path !== null && /worksheets\//.test(sheet.path) ? zip.text(sheet.path) : null;
    sheets.push({
      ...(xml === null
        ? { name: sheet.name, rows: [], totalRows: 0, totalColumns: 0 }
        : sheetOf(xml, sheet.name, strings, styles, date1904)),
      hidden: sheet.hidden,
    });
  }
  return renderSheets(title, sheets, {
    sheets: Math.max(0, listed.length - TABLE_LIMITS.sheets),
    // Cells that point past the kept strings read as empty: the text says so.
    ...(stringsCut ? { strings: STRINGS_MAX } : {}),
  });
}
