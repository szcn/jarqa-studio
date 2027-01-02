/**
 * K-442: a sheet (xlsx) or a delimited file (csv, tsv) as a text table the agent can read. Bounded
 * in rows, columns and cell length; whatever was cut is said in the text and in `truncated`.
 */

export const TABLE_LIMITS = {
  sheets: 20,
  rows: 500,
  columns: 40,
  cell: 500,
  /** The whole rendered text of one file. */
  text: 400_000,
};

export interface SheetText {
  name: string;
  /** Rows as read, already cut to the limits. */
  rows: string[][];
  /** The sheet's real size, when it is known to be larger than what is shown. */
  totalRows: number;
  totalColumns: number;
  hidden?: boolean;
}

/** One cell on one line: pipes escaped, line breaks as `⏎`, bounded. */
export function cellText(value: string): { text: string; cut: boolean } {
  const flat = value
    .replace(/\r\n?|\n/g, ' ⏎ ')
    .replace(/[^\P{Cc}\t]/gu, '')
    .replace(/\|/g, '\\|')
    .trim();
  return flat.length > TABLE_LIMITS.cell
    ? { text: `${flat.slice(0, TABLE_LIMITS.cell - 1)}…`, cut: true }
    : { text: flat, cut: false };
}

/** The sheets as Markdown: a heading per sheet, then a pipe table whose first row is the header. */
export function renderSheets(
  title: string,
  sheets: readonly SheetText[],
  more: { sheets: number; strings?: number | undefined },
): { text: string; truncated: boolean } {
  let truncated = more.sheets > 0 || more.strings !== undefined;
  const out: string[] = [`# ${title}`, ''];
  if (more.strings !== undefined)
    out.push(
      `> Kesildi: çalışma kitabındaki metinlerin ilk ${more.strings} tanesi okundu; sonraki metin hücreleri boş görünür.`,
      '',
    );
  if (more.sheets > 0)
    out.push(`> İlk ${sheets.length} sayfa gösteriliyor; ${more.sheets} sayfa daha var.`, '');
  sheets.forEach((sheet, index) => {
    const shownRows = sheet.rows.length;
    const width = Math.min(
      TABLE_LIMITS.columns,
      sheet.rows.reduce((max, row) => Math.max(max, row.length), 0),
    );
    const cutRows = sheet.totalRows > shownRows;
    const cutColumns = sheet.totalColumns > width;
    truncated ||= cutRows || cutColumns;
    out.push(
      `## Sayfa ${index + 1}: ${cellText(sheet.name).text}${sheet.hidden ? ' (gizli sayfa)' : ''}`,
      `${sheet.totalRows} satır, ${sheet.totalColumns} sütun.` +
        (cutRows ? ` Kesildi: ilk ${shownRows} satır gösteriliyor.` : '') +
        (cutColumns ? ` Kesildi: ilk ${width} sütun gösteriliyor.` : ''),
      // Read all the same: whoever tests wants to know that it is there.
      ...(sheet.hidden
        ? [
            `> Gizli sayfa: ${cellText(sheet.name).text}. Excel bu sayfayı göstermez; içeriği aşağıdadır.`,
          ]
        : []),
      '',
    );
    if (shownRows === 0 || width === 0) {
      out.push('(boş sayfa)', '');
      return;
    }
    sheet.rows.forEach((row, at) => {
      const cells: string[] = [];
      for (let column = 0; column < width; column += 1) {
        const cell = cellText(row[column] ?? '');
        truncated ||= cell.cut;
        cells.push(cell.text);
      }
      out.push(`| ${cells.join(' | ')} |`);
      if (at === 0) out.push(`|${' --- |'.repeat(width)}`);
    });
    out.push('');
  });
  let text = out.join('\n');
  if (text.length > TABLE_LIMITS.text) {
    truncated = true;
    text = `${text.slice(0, TABLE_LIMITS.text)}\n\n> Kesildi: dosyanın metni sınırı aştı.\n`;
  }
  return { text, truncated };
}

/** Bytes of a text file as a string: UTF-8, UTF-16 with a byte order mark, else Windows-1254. */
export function decodeText(data: Buffer): string {
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe)
    return data.subarray(2).toString('utf16le');
  if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff)
    return new TextDecoder('utf-16be').decode(data.subarray(2));
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  } catch {
    // A Turkish Excel export that is not UTF-8.
    try {
      return new TextDecoder('windows-1254').decode(data);
    } catch {
      return data.toString('latin1');
    }
  }
}

/** The delimiter of a delimited text: the one the first line (the header) has most of, outside quotes. */
function delimiterOf(text: string, preferred: string | null): string {
  if (preferred !== null) return preferred;
  const counts = new Map<string, number>([
    [',', 0],
    [';', 0],
    ['\t', 0],
    ['|', 0],
  ]);
  let quoted = false;
  for (let at = 0; at < text.length && at < 20_000; at += 1) {
    const char = text[at]!;
    if (char === '"') quoted = !quoted;
    else if (!quoted && (char === '\n' || char === '\r')) break;
    else if (!quoted && counts.has(char)) counts.set(char, counts.get(char)! + 1);
  }
  let best = ',';
  for (const [candidate, count] of counts) if (count > counts.get(best)!) best = candidate;
  return best;
}

/** A csv / tsv file as one sheet. Quoted fields may hold the delimiter, quotes and line breaks. */
export function delimitedSheet(text: string, delimiter: string | null): SheetText {
  const by = delimiterOf(text, delimiter);
  const rows: string[][] = [];
  let totalRows = 0;
  let totalColumns = 0;
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const endRow = (): void => {
    row.push(field);
    field = '';
    if (row.length > 1 || row[0] !== '') {
      totalRows += 1;
      totalColumns = Math.max(totalColumns, row.length);
      if (rows.length < TABLE_LIMITS.rows) rows.push(row.slice(0, TABLE_LIMITS.columns));
    }
    row = [];
  };
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at]!;
    if (quoted) {
      if (char !== '"') field += char;
      else if (text[at + 1] === '"') {
        field += '"';
        at += 1;
      } else quoted = false;
    } else if (char === '"' && field === '') quoted = true;
    else if (char === by) {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[at + 1] === '\n') at += 1;
      endRow();
    } else field += char;
  }
  if (field !== '' || row.length > 0) endRow();
  return { name: 'Veri', rows, totalRows, totalColumns };
}
