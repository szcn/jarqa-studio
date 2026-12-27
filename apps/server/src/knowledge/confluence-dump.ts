/**
 * Confluence dump adapter (FAZ 7.3 §4, K-196, K-198): `confluence.jsonl` of a read-only dump
 * directory (`dump.ts`), one page per line, as `dokum.py` writes it.
 *
 * - Document id `confluence/<site>/<page id>`: `<site>` from the ORIGIN of the page's `webui_url`
 *   (`knowledgeSiteId`; Confluence Cloud lives under the Jira origin, so both share the site).
 *   `sourceHash` = sha256 of `content_hash` + `linked_from` (the dump's hash leaves the linking
 *   issues out, the header shows them), `updatedAt` = `version.createdAt`, `version` = the number.
 * - Text: a header (space, breadcrumb, version, labels, the Jira issues that link to the page)
 *   and the body converted from storage XHTML (`storage.ts`).
 * - Breadcrumb: the dump gives ancestors as ids; their titles come from the other pages in the
 *   same dump (an ancestor that is not in it is shown as `sayfa <id>`).
 * - Logical area (K-198): `architecture` when the title or a label speaks of architecture or a
 *   technical specification; `business_rules` when they speak of business rules or requirements;
 *   otherwise `domain_knowledge`.
 * - Not ingested (and removed if it was): `restricted: true`, page restrictions, a restricted
 *   label (`RESTRICTED_LABELS`) → `restricted`; a page whose status is not `current` or
 *   `archived` (draft, trashed) → `excluded`; an empty body → `invalid`.
 */
import { stat } from 'node:fs/promises';
import type { KnowledgeLogicalArea, KnowledgeSkipReason } from '@studio/contracts';
import { escapeMarkdown } from '../jira/markdown.ts';
import { knowledgeSiteId, sha256, SourceError } from './adapter.ts';
import type { AdapterSource, FetchResult, SourceAdapter, SourceEntry } from './adapter.ts';
import {
  dumpDirectory,
  dumpFile,
  findRecord,
  hasRestrictedLabel,
  httpUrl,
  isObject,
  isoTime,
  isSha256,
  manifestGaps,
  readManifest,
  readRecord,
  scanDump,
  str,
  strings,
} from './dump.ts';
import type { DumpGap, DumpManifest, Json } from './dump.ts';
import { JIRA_DUMP_FILE, scanJiraDump } from './jira-dump.ts';
import type { DumpEnumeration } from './jira-dump.ts';
import { KNOWLEDGE_TEXT_MAX } from './mask.ts';
import { storageToMarkdown } from './storage.ts';

export const CONFLUENCE_DUMP_FILE = 'confluence.jsonl';
const ID = /^\d{1,30}$/;
const KEY = /^[A-Z][A-Z0-9_]{0,19}-\d{1,9}$/;

/* ------------------------------------------------------------ area (K-198) */

const ARCHITECTURE =
  /architect|mimari|technical spec|tech spec|teknik (?:şartname|spesifikasyon|tasarım|doküman|döküman|belge|analiz|detay)|technical design|system design|sistem tasarım|design doc|\bhld\b|\blld\b|\bapi\b|entegrasyon|integration|altyapı|infrastructure|sequence|diagram|diyagram|veri modeli|data model/i;
const BUSINESS =
  /iş kural|business rule|kural|rule|gereksinim|requirement|\bprd\b|\bbrd\b|iş analiz|business analysis|analiz|kabul kriter|acceptance|süreç|process|politika|policy/i;

/** K-198: architecture → business rules → domain knowledge, by title and labels. */
export function confluenceArea(title: string, labels: readonly string[]): KnowledgeLogicalArea {
  // Both lower-casings: `API` → `api` (root locale) and `İŞ KURALI` → `iş kuralı` (Turkish).
  const joined = [title, ...labels].join(' \n ');
  const haystack = `${joined.toLowerCase()}\n${joined.toLocaleLowerCase('tr')}`;
  if (ARCHITECTURE.test(haystack)) return 'architecture';
  if (BUSINESS.test(haystack)) return 'business_rules';
  return 'domain_knowledge';
}

/* --------------------------------------------------------------- records */

function siteOf(record: Json): string | null {
  const urls = [record.webui_url, ...(Array.isArray(record.source_urls) ? record.source_urls : [])];
  for (const value of urls) {
    const url = httpUrl(value);
    if (url) return knowledgeSiteId(url.origin);
  }
  return null;
}

export function pageSkip(record: Json): KnowledgeSkipReason | null {
  const labels = strings(record.labels);
  const restrictions = record.restrictions;
  if (
    record.restricted === true ||
    (Array.isArray(restrictions) && restrictions.length > 0) ||
    (isObject(restrictions) && Object.keys(restrictions).length > 0) ||
    hasRestrictedLabel(labels)
  )
    return 'restricted';
  const status = str(record.status, 40)?.toLowerCase() ?? 'current';
  if (status !== 'current' && status !== 'archived') return 'excluded';
  return null;
}

export function confluenceEntry(
  record: Json,
  locator: string,
  lineHash: string,
): SourceEntry | null {
  const id = str(record.id, 30);
  const site = siteOf(record);
  if (id === null || !ID.test(id) || site === null) return null;
  const version = isObject(record.version) ? record.version : {};
  const skip = pageSkip(record);
  return {
    documentId: `confluence/${site}/${id}`,
    locator,
    updatedAt: isoTime(version.createdAt),
    // The dump's `content_hash` leaves `linked_from` out; the document's header shows it.
    sourceHash: isSha256(record.content_hash)
      ? sha256(`${record.content_hash}\n${strings(record.linked_from, 500).join(',')}`)
      : lineHash,
    title: str(record.title, 300),
    ...(skip ? { skip } : {}),
  };
}

const esc = (text: string): string => escapeMarkdown(text.replace(/\s+/g, ' ').trim());

export interface ConfluenceDocument {
  markdown: string;
  /** The body converted to nothing (empty page). */
  empty: boolean;
  truncated: boolean;
  title: string;
  space: string | null;
  version: string | null;
  area: KnowledgeLogicalArea;
  breadcrumb: string[];
  extra: Record<string, string>;
  sourceUrl: string | null;
}

/** One page record → the knowledge document (K-198). `titles`: page id → title (breadcrumb). */
export function confluenceDocument(
  record: Json,
  titles: ReadonlyMap<string, string> = new Map(),
): ConfluenceDocument {
  const title = str(record.title, 300) ?? `sayfa ${str(record.id, 30) ?? ''}`.trim();
  const space = str(record.space_key, 80);
  const labels = strings(record.labels);
  const versionInfo = isObject(record.version) ? record.version : {};
  const versionNumber =
    typeof versionInfo.number === 'number' && Number.isInteger(versionInfo.number)
      ? String(versionInfo.number)
      : null;
  const ancestors: string[] = [];
  if (Array.isArray(record.ancestors))
    for (const ancestor of record.ancestors.slice(0, 50)) {
      if (!isObject(ancestor)) continue;
      const id = str(ancestor.id, 30);
      const name = str(ancestor.title, 300) ?? (id ? titles.get(id) : undefined);
      if (name) ancestors.push(name);
      else if (id) ancestors.push(`sayfa ${id}`);
    }
  const breadcrumb = [...(space ? [space] : []), ...ancestors, title];
  const linkedFrom = strings(record.linked_from, 500).filter((key) => KEY.test(key));

  const header: string[] = [];
  const field = (label: string, value: string | null): void => {
    if (value) header.push(`- **${label}:** ${value}`);
  };
  field('Alan', space ? esc(space) : null);
  field('Konum', breadcrumb.map(esc).join(' › '));
  field(
    'Sürüm',
    versionNumber
      ? `${versionNumber}${isoTime(versionInfo.createdAt) ? ` (${isoTime(versionInfo.createdAt)!.slice(0, 10)})` : ''}`
      : null,
  );
  field('Etiketler', labels.length ? labels.map(esc).join(', ') : null);
  field('Bağlayan Jira kayıtları', linkedFrom.length ? linkedFrom.map(esc).join(', ') : null);

  const body = typeof record.body_storage === 'string' ? record.body_storage : '';
  const converted = storageToMarkdown(body, KNOWLEDGE_TEXT_MAX);
  const markdown = [`# ${esc(title)}`, header.join('\n'), converted.markdown]
    .filter((part) => part !== '')
    .join('\n\n');
  const url = httpUrl(record.webui_url);

  const extra: Record<string, string> = {};
  const put = (name: string, value: string | null): void => {
    if (value) extra[name] = value;
  };
  put('space_key', space);
  put('labels', labels.join(', '));
  put('breadcrumb', breadcrumb.join(' > '));
  put('parent_page', str(record.parent_id, 30));
  put('linked_from', linkedFrom.join(', '));
  put('page_status', str(record.status, 40));

  return {
    markdown,
    empty: converted.markdown.trim() === '',
    truncated: converted.truncated,
    title,
    space,
    version: versionNumber,
    area: confluenceArea(title, labels),
    breadcrumb,
    extra,
    sourceUrl: url && url.href.length <= 2000 ? url.href : null,
  };
}

/* --------------------------------------------------------------- adapter */

function confluenceSelectionGaps(manifest: DumpManifest | null): DumpGap[] {
  const conf = manifest && isObject(manifest.raw.confluence) ? manifest.raw.confluence : null;
  if (!conf) return manifest ? ['manifest_mismatch'] : [];
  const truncated =
    typeof conf.truncated_by_max_pages === 'number' && conf.truncated_by_max_pages > 0;
  const stopped = conf.stopped_with !== undefined && conf.stopped_with !== null;
  return truncated || stopped ? ['selection_truncated'] : [];
}

export class ConfluenceDumpAdapter implements SourceAdapter {
  readonly kind = 'confluence' as const;
  readonly locations = ['dump'] as const;
  readonly fetchCost = 'local' as const;
  readonly #roots: readonly string[];
  /** Page titles of one dump file (breadcrumbs), keyed by path + size + mtime. */
  #titles: { key: string; titles: Map<string, string> } | null = null;

  constructor(options: { roots: readonly string[] }) {
    this.#roots = options.roots;
  }

  async #file(source: AdapterSource): Promise<{ dir: string; file: string }> {
    const dir = await dumpDirectory(source, this.#roots);
    return { dir, file: await dumpFile(dir, CONFLUENCE_DUMP_FILE) };
  }

  async validate(source: AdapterSource): Promise<void> {
    await this.#file(source);
  }

  async enumerate(source: AdapterSource, signal: AbortSignal): Promise<DumpEnumeration> {
    const { dir, file } = await this.#file(source);
    const manifest = await readManifest(dir);
    // K-205: with a filter, only pages linked from the Jira records inside it (restricted ones
    // excluded) are taken. The Jira file must be readable then: an unreadable one throws.
    let linked: Set<string> | null = null;
    let linkedGaps: DumpGap[] = [];
    if (source.options.filter !== undefined) {
      const jira = await scanJiraDump(dir, await dumpFile(dir, JIRA_DUMP_FILE), source, signal);
      linked = new Set();
      for (const { entry, inside, key } of jira.byId.values())
        if (inside && !entry.skip && key !== null) linked.add(key);
      linkedGaps = jira.gaps.length > 0 ? ['linked_set_incomplete'] : [];
    }
    const byId = new Map<string, { entry: SourceEntry; inside: boolean }>();
    const titles = new Map<string, string>();
    let invalidRecords = 0;
    let partial = false;
    const scan = await scanDump(file, signal, (line) => {
      const entry = confluenceEntry(line.record, `${line.offset}:${line.length}`, line.hash);
      if (entry === null) {
        invalidRecords += 1;
        return;
      }
      if (line.record.partial !== undefined && line.record.partial !== null) partial = true;
      const id = str(line.record.id, 30);
      const title = str(line.record.title, 300);
      if (id && title) titles.set(id, title);
      const inside =
        linked === null || strings(line.record.linked_from, 500).some((key) => linked.has(key));
      byId.delete(entry.documentId);
      byId.set(entry.documentId, { entry, inside });
    });
    this.#titles = { key: await this.#key(file), titles };
    const gaps = new Set<DumpGap>([
      ...scan.gaps,
      ...manifestGaps(manifest, CONFLUENCE_DUMP_FILE, scan),
      ...confluenceSelectionGaps(manifest),
      ...linkedGaps,
    ]);
    if (invalidRecords > 0) gaps.add('record_invalid');
    if (partial) gaps.add('record_partial');
    const entries: SourceEntry[] = [];
    const outside: SourceEntry[] = [];
    for (const { entry, inside } of byId.values()) (inside ? entries : outside).push(entry);
    return {
      entries,
      ...(linked !== null ? { outside } : {}),
      complete: gaps.size === 0,
      gaps: [...gaps].sort(),
      invalidRecords,
    };
  }

  async #key(file: string): Promise<string> {
    const info = await stat(file).catch(() => null);
    return `${file}:${info?.size ?? 0}:${info?.mtimeMs ?? 0}`;
  }

  /** Titles for breadcrumbs: from the last enumeration of this same file, else a fresh scan. */
  async #titlesOf(file: string, signal: AbortSignal): Promise<Map<string, string>> {
    const key = await this.#key(file);
    if (this.#titles?.key === key) return this.#titles.titles;
    const titles = new Map<string, string>();
    await scanDump(file, signal, (line) => {
      const id = str(line.record.id, 30);
      const title = str(line.record.title, 300);
      if (id && title) titles.set(id, title);
    });
    this.#titles = { key, titles };
    return titles;
  }

  async fetch(
    source: AdapterSource,
    entry: SourceEntry,
    signal: AbortSignal,
  ): Promise<FetchResult> {
    const { file } = await this.#file(source);
    const id = entry.documentId.split('/').at(-1);
    const matches = (record: Json): boolean => str(record.id, 30) === id;
    let record = await readRecord(file, entry.locator);
    if (record === null || !matches(record)) record = await findRecord(file, matches, signal);
    if (record === null) throw new SourceError('item_unreadable');
    const skip = pageSkip(record);
    if (skip) return { ok: false, skip };
    const doc = confluenceDocument(record, await this.#titlesOf(file, signal));
    if (doc.empty) return { ok: false, skip: 'invalid' };
    const version = isObject(record.version) ? record.version : {};
    return {
      ok: true,
      markdown: doc.markdown,
      meta: {
        title: doc.title,
        sourceUrl: doc.sourceUrl,
        project: doc.space,
        domain: null,
        version: doc.version,
        commit: null,
        updatedAt: isoTime(version.createdAt) ?? entry.updatedAt,
        area: doc.area,
        extra: doc.extra,
      },
    };
  }
}
