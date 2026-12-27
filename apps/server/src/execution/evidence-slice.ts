/**
 * Byte slices of textual evidence for `GET /api/evidence/:id/content?offset=&limit=`.
 *
 * Evidence is masked BEFORE it is written (`docs/EXECUTION.md`, "Sırlar ve maskeleme"), so a
 * slice of the stored bytes is a slice of masked text and can never contain a secret. What a
 * careless cut could still do is split a multi-byte character or tear a mask token
 * (`{{secret:AD}}`, `{{var:ad}}`, `••••••`) in two, leaving text that no longer reads as
 * masked. The boundaries are therefore moved outward to whole characters and whole tokens.
 */

/** Bytes read on each side of the requested range to see a token that crosses its edge. */
export const SLICE_GUARD_BYTES = 512;

export interface SliceWindow {
  /** Inclusive byte positions to read from the file (the end may lie past the file's end). */
  start: number;
  end: number;
}

export interface TextSlice {
  offset: number;
  length: number;
  nextOffset: number | null;
  hasMore: boolean;
  text: string;
}

/** The file window that has to be read to cut `[offset, offset + limit)` safely. */
export function sliceWindow(offset: number, limit: number): SliceWindow {
  return {
    start: Math.max(0, offset - SLICE_GUARD_BYTES),
    end: offset + limit + SLICE_GUARD_BYTES - 1,
  };
}

// Byte-indexed patterns over the window read as latin1 (one char per byte).
const REFERENCE_BYTES = /\{\{\s*(?:secret|var):[^{}\s]+\s*\}\}/g;
/** A run of `•` (E2 80 A2). */
const MASK_RUN_BYTES = /(?:\xE2\x80\xA2)+/g;

const isContinuation = (byte: number | undefined): boolean =>
  byte !== undefined && (byte & 0xc0) === 0x80;

/**
 * Cuts the slice out of `window`, the bytes read at `windowStart` for `sliceWindow(offset,
 * limit)`. The start moves back and the end forward until neither falls inside a UTF-8
 * character, a reference or a mask run.
 */
export function cutTextSlice(
  window: Buffer,
  windowStart: number,
  totalBytes: number,
  offset: number,
  limit: number,
): TextSlice {
  let start = Math.min(offset, totalBytes) - windowStart;
  let end = Math.min(offset + limit, totalBytes) - windowStart;
  const windowEnd = Math.min(window.length, totalBytes - windowStart);

  const snap = (): void => {
    while (start > 0 && isContinuation(window[start])) start -= 1;
    while (end < windowEnd && isContinuation(window[end])) end += 1;
  };
  snap();
  const bytes = window.toString('latin1', 0, windowEnd);
  for (const pattern of [REFERENCE_BYTES, MASK_RUN_BYTES]) {
    pattern.lastIndex = 0;
    for (const match of bytes.matchAll(pattern)) {
      const from = match.index;
      const to = from + match[0].length;
      if (from < start && start < to) start = from;
      if (from < end && end < to) end = to;
    }
  }
  snap();

  const absoluteEnd = windowStart + end;
  const hasMore = absoluteEnd < totalBytes;
  return {
    offset: windowStart + start,
    length: end - start,
    nextOffset: hasMore ? absoluteEnd : null,
    hasMore,
    text: window.toString('utf8', start, end),
  };
}
