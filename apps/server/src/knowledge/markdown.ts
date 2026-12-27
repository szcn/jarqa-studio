/**
 * Markdown source adapter (7.3 §6, the reference adapter). A directory under an authorised root,
 * walked recursively (`files.ts` exclusions); every `.md` / `.markdown` file is one document
 * `markdown/<collection>/<relative path>`.
 *
 * Front matter (YAML, aliases off) gives the metadata: `title`, `domain`, `project`/`product`,
 * `version`, `commit` (or `sources[0].commit`, the company KB's form), `updated_at`/`updated`/
 * `verification.at`, `knowledge_area`. `access: restricted|private|confidential`,
 * `confidential: true` or `knowledge: false` mark the file restricted: it is not ingested and an
 * earlier copy is removed. Broken front matter or an empty body is `invalid`.
 *
 * `options.stripCodeBlocks` (K-216): code blocks leave the text (placeholder with language and
 * line count) — for documentation derived from code that may go to an external model.
 */
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { KnowledgeLogicalArea } from '@studio/contracts';
import type { KnowledgeFilePreview } from '@studio/contracts';
import { SourceError } from './adapter.ts';
import type {
  AdapterSource,
  Enumeration,
  FetchResult,
  SourceAdapter,
  SourceEntry,
} from './adapter.ts';
import { authorizedDirectory, readCandidate, walkDirectory } from './files.ts';
import { maskShort } from './mask.ts';

export const MARKDOWN_EXTENSIONS = ['.md', '.markdown'];
const RELATIVE_MAX = 500;

export interface FrontMatter {
  /** Parsed mapping; null when there is none. */
  data: Record<string, unknown> | null;
  body: string;
  /** The block is there but is not a YAML mapping. */
  invalid: boolean;
}

/** Splits `---\n…\n---` off the start of a Markdown text. */
export function splitFrontMatter(text: string): FrontMatter {
  const source = text.replace(/^\uFEFF/, '');
  const open = /^---[ \t]*\r?\n/.exec(source);
  if (!open) return { data: null, body: source, invalid: false };
  const rest = source.slice(open[0].length);
  const close = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!close) return { data: null, body: source, invalid: true };
  const block = rest.slice(0, close.index);
  const body = rest.slice(close.index + close[0].length);
  try {
    const data: unknown = parseYaml(block, { maxAliasCount: 0, prettyErrors: false });
    if (data === null || data === undefined) return { data: {}, body, invalid: false };
    if (typeof data !== 'object' || Array.isArray(data)) return { data: null, body, invalid: true };
    return { data: data as Record<string, unknown>, body, invalid: false };
  } catch {
    return { data: null, body, invalid: true };
  }
}

const text = (value: unknown, max = 120): string | null => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed.slice(0, max);
};

function isoDate(value: unknown): string | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  const raw = text(value, 40);
  if (raw === null) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

const RESTRICTED_ACCESS = new Set(['restricted', 'private', 'confidential', 'secret', 'gizli']);

export function isRestricted(data: Record<string, unknown> | null): boolean {
  if (!data) return false;
  const access = text(data.access)?.toLowerCase();
  return (
    (access !== undefined && access !== null && RESTRICTED_ACCESS.has(access)) ||
    data.confidential === true ||
    data.knowledge === false
  );
}

function firstHeading(body: string): string | null {
  const match = /^#[ \t]+(.+?)[ \t#]*$/m.exec(body);
  return match ? match[1]!.trim().slice(0, 300) : null;
}

function commitOf(data: Record<string, unknown>): string | null {
  const direct = text(data.commit, 80);
  if (direct) return direct;
  const sources = data.sources;
  if (Array.isArray(sources) && sources.length > 0) {
    const first = sources[0] as Record<string, unknown> | null;
    if (first && typeof first === 'object') return text(first.commit, 80);
  }
  return null;
}

/* ------------------------------------------------------- knowledge cards (K-350) */

const CARD_ID = /^[a-z][a-z0-9]*(?:\.[A-Za-z0-9][A-Za-z0-9_-]*)+$/;

const list = (value: unknown, max: number): string | undefined => {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .map((item) => text(item, 400))
    .filter((item): item is string => item !== null);
  return items.length === 0 ? undefined : items.join(' | ').slice(0, max);
};

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/**
 * The metadata of a knowledge card (`options.cards`), or null when the file is not a card (no
 * `id` of the card form, or no `type`). A card is generated from code elsewhere: it is code
 * knowledge of the `kb` source (`code_source: kb`). Its trust travels as it is written: anything
 * but `trust: verified` reads as unverified; `gaps` and `unverified_claims` are kept, so a reader
 * (and the model) sees what the card itself says it does not cover. No URL goes into the metadata
 * (K-127): the `sources[].refs` links stay in the card's own text.
 */
export function cardMetadata(
  data: Record<string, unknown> | null,
): Record<string, string | undefined> | null {
  if (!data) return null;
  const id = text(data.id, 200);
  const type = text(data.type, 40);
  if (id === null || type === null || !CARD_ID.test(id)) return null;
  const verification = record(data.verification);
  const changed = record(data.changed);
  const relations = record(data.relations);
  const trust = text(data.trust, 40)?.toLowerCase() ?? 'unverified';
  return {
    code_source: 'kb',
    card_id: id,
    card_type: type.toLowerCase(),
    card_kind: text(data.kind, 40) ?? undefined,
    process: text(data.process, 120) ?? undefined,
    trust,
    ...(trust === 'verified' ? {} : { verification_status: 'unverified' }),
    verified_by: text(verification.by, 80) ?? undefined,
    gaps: list(verification.gaps, 1000) ?? list(changed.gaps, 1000),
    unverified_claims: list(verification.unverified_claims, 1000),
    card_generator: text(data.generator, 80) ?? undefined,
    part_of: list(relations.part_of, 600),
    governed_by: list(relations.governed_by, 600),
  };
}

/** Front matter as preview pairs: masked, scalar or short JSON, at most 40. */
export function frontMatterPairs(
  data: Record<string, unknown> | null,
): KnowledgeFilePreview['frontmatter'] {
  if (!data) return [];
  return Object.entries(data)
    .slice(0, 40)
    .map(([key, value]) => {
      let shown: string;
      if (value instanceof Date) shown = value.toISOString();
      else if (value === null || typeof value !== 'object') shown = String(value);
      else shown = JSON.stringify(value) ?? '';
      return { key: key.slice(0, 80), value: maskShort(shown, 200) };
    });
}

/* ------------------------------------------------------- code blocks (K-216) */

const FENCE_OPEN = /^(\s*)(`{3,}|~{3,})\s*([^\s`]*)/;
const LIST_ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])\s/;
const indentOf = (line: string): number => {
  let width = 0;
  for (const ch of line) {
    if (ch === ' ') width += 1;
    else if (ch === '\t') width += 4 - (width % 4);
    else break;
  }
  return width;
};

/** The one line a removed block leaves: language and line count, no code. */
export const codePlaceholder = (language: string, lines: number): string =>
  `*[kod bloğu çıkarıldı · dil: ${language === '' ? 'belirtilmemiş' : language} · ${lines} satır]*`;

/**
 * `stripCodeBlocks` (K-216): every fenced block (``` or ~~~, at any indentation, so also inside
 * list items; an unclosed fence runs to the end, as CommonMark has it) and every indented block
 * (4+ columns after a blank line; 8+ inside a list, where 4 is the item's continuation) becomes one placeholder line
 * with its language and line count. Inline code stays (identifiers are not code bodies).
 * Errs on the side of removing: a 4-space indented paragraph after a blank line counts as code.
 */
export function stripCodeBlocks(text: string): { text: string; count: number } {
  const lines = text.split('\n');
  const out: string[] = [];
  let count = 0;
  /** Inside a list (since the last list item, until an unindented non-list line). */
  let inList = false;
  let previousBlank = true;
  for (let i = 0; i < lines.length;) {
    const line = lines[i]!;
    const open = FENCE_OPEN.exec(line);
    if (open) {
      const marker = open[2]!;
      const language = (open[3] ?? '').replace(/[{}]/g, '').slice(0, 30);
      const close = new RegExp(`^\\s*${marker[0] === '`' ? '`' : '~'}{${marker.length},}\\s*$`);
      let end = i + 1;
      while (end < lines.length && !close.test(lines[end]!)) end += 1;
      let stop = Math.min(end, lines.length);
      // An unclosed fence runs to the end; trailing blank lines are not its code.
      if (end >= lines.length) while (stop > i + 1 && lines[stop - 1]!.trim() === '') stop -= 1;
      const body = Math.max(0, stop - i - 1);
      out.push(`${open[1]}${codePlaceholder(language, body)}`);
      count += 1;
      i = end + 1;
      previousBlank = false;
      continue;
    }
    const blank = line.trim() === '';
    const indent = indentOf(line);
    // In a list, 4 columns are the item's continuation; code needs 4 more.
    if (!blank && previousBlank && indent >= (inList ? 8 : 4)) {
      let end = i;
      let last = i;
      while (end < lines.length) {
        const l = lines[end]!;
        if (l.trim() === '') {
          end += 1;
          continue;
        }
        if (indentOf(l) < (inList ? 8 : 4)) break;
        last = end;
        end += 1;
      }
      out.push(codePlaceholder('', last - i + 1));
      // The blank lines after the block stay.
      for (let b = last + 1; b < end; b += 1) out.push('');
      count += 1;
      i = end;
      previousBlank = end > last + 1;
      continue;
    }
    out.push(line);
    if (!blank) {
      if (LIST_ITEM.test(line)) inList = true;
      else if (indent === 0) inList = false;
    }
    previousBlank = blank;
    i += 1;
  }
  return { text: out.join('\n'), count };
}

/** Path segments that would leave the source directory are refused. */
function safeRelative(locator: string): string {
  const parts = locator.split('/');
  if (
    locator === '' ||
    locator.length > RELATIVE_MAX ||
    parts.some((part) => part === '' || part === '.' || part === '..') ||
    path.isAbsolute(locator)
  )
    throw new SourceError('item_unreadable');
  return locator;
}

export class MarkdownAdapter implements SourceAdapter {
  readonly kind = 'markdown' as const;
  readonly locations = ['directory'] as const;
  readonly fetchCost = 'local' as const;
  readonly #roots: readonly string[];

  constructor(options: { roots: readonly string[] }) {
    this.#roots = options.roots;
  }

  #directory(source: AdapterSource): Promise<string> {
    if (source.location.type !== 'directory') throw new SourceError('source_invalid');
    return authorizedDirectory(source.location.path, this.#roots);
  }

  #collection(source: AdapterSource): string {
    if (!source.collection) throw new SourceError('source_invalid');
    return source.collection;
  }

  async validate(source: AdapterSource): Promise<void> {
    this.#collection(source);
    await this.#directory(source);
  }

  async enumerate(source: AdapterSource, signal: AbortSignal): Promise<Enumeration> {
    const collection = this.#collection(source);
    const root = await this.#directory(source);
    const walked = await walkDirectory(root, {
      extensions: MARKDOWN_EXTENSIONS,
      include: source.options.include,
      exclude: source.options.exclude,
      maxFileBytes: source.options.maxFileBytes,
      signal,
    });
    const entries: SourceEntry[] = walked.files.map((file) => {
      const tooLong = file.relative.length > RELATIVE_MAX;
      return {
        documentId: `markdown/${collection}/${tooLong ? file.relative.slice(0, RELATIVE_MAX) : file.relative}`,
        locator: file.relative,
        updatedAt: file.mtime,
        // K-216: turning the switch on or off changes what is sent, so the document is re-read.
        sourceHash: `${file.hash ?? ''}${source.options.stripCodeBlocks ? ':nocode1' : ''}${source.options.cards ? ':cards1' : ''}`,
        title: null,
        ...(tooLong ? { skip: 'invalid' as const } : file.skip ? { skip: file.skip } : {}),
      };
    });
    return { entries, complete: walked.complete, excluded: walked.excluded };
  }

  async fetch(source: AdapterSource, entry: SourceEntry): Promise<FetchResult> {
    const root = await this.#directory(source);
    const relative = safeRelative(entry.locator);
    let file;
    try {
      // A directory on the way that became a symbolic link since the walk (or a locator from an
      // older run) must not lead outside the source: the file's REAL path is checked and read.
      const absolute = path.join(root, ...relative.split('/'));
      if ((await lstat(absolute)).isSymbolicLink()) throw new SourceError('item_unreadable');
      const real = await realpath(absolute);
      if (!real.startsWith(`${root}${path.sep}`)) throw new SourceError('item_unreadable');
      file = await readCandidate(real, relative, source.options.maxFileBytes);
    } catch (err) {
      if (err instanceof SourceError) throw err;
      throw new SourceError('item_unreadable');
    }
    if (file.skip || file.text === null) {
      const skip = file.skip ?? 'binary';
      return { ok: false, skip, preview: { path: relative, frontmatter: [], errors: [skip] } };
    }
    const fm = splitFrontMatter(file.text);
    const errors: string[] = [];
    if (fm.invalid) errors.push('invalid_frontmatter');
    const body = fm.body.trim();
    if (body === '') errors.push('empty');
    const preview: KnowledgeFilePreview = {
      path: relative,
      frontmatter: frontMatterPairs(fm.data),
      errors,
    };
    if (errors.length > 0) return { ok: false, skip: 'invalid', preview };
    const data = fm.data ?? {};
    if (isRestricted(fm.data)) return { ok: false, skip: 'restricted', preview };
    // K-350: a card store takes cards only; anything else in the directory is left out.
    const card = source.options.cards ? cardMetadata(fm.data) : null;
    if (source.options.cards && card === null)
      return { ok: false, skip: 'invalid', preview: { ...preview, errors: ['not_a_card'] } };
    const area = KnowledgeLogicalArea.safeParse(data.knowledge_area);
    const stem = path.basename(relative).replace(/\.(?:md|markdown)$/i, '');
    const stripped = source.options.stripCodeBlocks ? stripCodeBlocks(body) : null;
    return {
      ok: true,
      markdown: stripped ? stripped.text : body,
      ...(stripped ? { codeBlocksStripped: stripped.count } : {}),
      meta: {
        title: (
          text(data.title, 300) ??
          firstHeading(stripped ? stripped.text : body) ??
          stem
        ).slice(0, 300),
        sourceUrl: null,
        project: text(data.project) ?? text(data.product) ?? source.collection,
        domain: text(data.domain),
        version: text(data.version, 80),
        commit: commitOf(data),
        updatedAt:
          isoDate(data.updated_at) ??
          isoDate(data.updated) ??
          isoDate((data.verification as Record<string, unknown> | undefined)?.at) ??
          file.mtime,
        area: area.success ? area.data : null,
        ...(card ? { extra: card } : {}),
      },
      preview,
    };
  }
}
