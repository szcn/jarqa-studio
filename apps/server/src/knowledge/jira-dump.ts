/**
 * Jira dump adapter (FAZ 7.3 §3, K-196, K-197): `jira.jsonl` of a read-only dump directory
 * (`dump.ts`), one issue per line, as the dump script writes it.
 *
 * - Document id `jira/<site>/<issue id>`: `<site>` from the ORIGIN of the record's `self` URL
 *   (`knowledgeSiteId`, K-127: never the host name), the numeric issue id (stable across a key
 *   change). `sourceHash` = the record's `content_hash`, `updatedAt` = `updated`.
 * - Text: a header (key, project, type, status, resolution, priority, components, labels, fix
 *   versions, epic, parent, sub-tasks, linked issues, dates) and the description, the acceptance
 *   criteria field(s), remote links and the comments, converted from ADF with the FAZ 7 converter
 *   in its verbatim mode (`adfToMarkdown`, no masking here: K-187; mentions as display names).
 *   Headings, lists, tables (merged cells flattened), code blocks and links are kept; every
 *   Jira-written character is escaped.
 * - Logical area (K-197): Bug / Defect (any issue type naming a bug, defect, "hata" or a
 *   regression), resolved or not → `historical_defects`; a story, task, sub-task, technical task,
 *   improvement or feature WITH acceptance criteria (a filled AC field or an "Acceptance
 *   criteria / Kabul kriterleri" section in the description) → `business_rules`, without →
 *   `domain_knowledge`; an epic → `domain_knowledge`; any other type → the source's area.
 * - Not ingested (and removed if it was): an issue with a security level, `restricted: true`, or
 *   a restricted label (`RESTRICTED_LABELS`) → `restricted`. Comments the dump marks with a
 *   visibility are dropped (the dump already leaves them out).
 */
import type { KnowledgeLogicalArea } from '@studio/contracts';
import { adfToMarkdown, escapeMarkdown, textToMarkdown } from '../jira/markdown.ts';
import { knowledgeSiteId, SourceError } from './adapter.ts';
import type {
  AdapterSource,
  Enumeration,
  FetchResult,
  SourceAdapter,
  SourceEntry,
} from './adapter.ts';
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
import { filterClauses, jiraRecordMatches } from './dump-filter.ts';
import { KNOWLEDGE_TEXT_MAX } from './mask.ts';

export const JIRA_DUMP_FILE = 'jira.jsonl';
const ID = /^[A-Za-z0-9._-]{1,64}$/;
const KEY = /^[A-Z][A-Z0-9_]{0,19}-\d{1,9}$/;
/** One ADF field's Markdown bound (the document as a whole is bounded by the engine). */
const FIELD_MAX = KNOWLEDGE_TEXT_MAX;
const ADF_OPTIONS = { verbatim: true, maxChars: FIELD_MAX, maxNodes: 60_000 } as const;
const COMMENTS_MAX = 500;

/* ------------------------------------------------------------ area (K-197) */

const DEFECT_TYPE = /bug|defect|hata|regres/i;
const WORK_TYPE =
  /^(?:story|user story|hikaye|hikâye|task|görev|sub-task|subtask|alt görev|alt-görev|technical task|teknik görev|improvement|iyileştirme|new feature|feature|özellik|yeni özellik)$/i;
const EPIC_TYPE = /^(?:epic|epik)$/i;
const AC_SECTION =
  /^(?:#{1,6}[ \t]*)?(?:\*\*)?[ \t]*(?:acceptance criteri(?:a|on)|kabul kriter(?:leri|i)|kabul ölçüt(?:leri|ü))\b/im;

/** K-197: the logical area of an issue; null = the source's own area. */
export function jiraArea(
  issueType: string | null,
  hasCriteria: boolean,
): KnowledgeLogicalArea | null {
  // Not the Turkish locale: `Improvement` must not become `ımprovement`.
  const type = (issueType ?? '').trim().toLowerCase();
  if (type === '') return null;
  if (DEFECT_TYPE.test(type)) return 'historical_defects';
  if (EPIC_TYPE.test(type)) return 'domain_knowledge';
  if (WORK_TYPE.test(type)) return hasCriteria ? 'business_rules' : 'domain_knowledge';
  return null;
}

/** An "Acceptance criteria / Kabul kriterleri" heading or bold line in converted Markdown. */
export const hasCriteriaSection = (markdown: string): boolean => AC_SECTION.test(markdown);

/* --------------------------------------------------------------- records */

/** The issue's site: origin of `self` (the REST URL), else of `browse_url`. */
function siteOf(record: Json): string | null {
  const url = httpUrl(record.self) ?? httpUrl(record.browse_url);
  return url ? knowledgeSiteId(url.origin) : null;
}

export function isRestrictedIssue(record: Json): boolean {
  return (
    record.restricted === true ||
    (record.security !== undefined && record.security !== null) ||
    hasRestrictedLabel(strings(record.labels))
  );
}

/** The enumeration entry of one dump line; null when the record has no usable id or site. */
export function jiraEntry(record: Json, locator: string, lineHash: string): SourceEntry | null {
  const id = str(record.id, 64);
  const site = siteOf(record);
  if (id === null || !ID.test(id) || site === null) return null;
  const key = str(record.key, 40);
  const summary = str(record.summary, 280);
  const title = [key, summary].filter((part) => part !== null).join(' ') || null;
  return {
    documentId: `jira/${site}/${id}`,
    locator,
    updatedAt: isoTime(record.updated),
    sourceHash: isSha256(record.content_hash) ? record.content_hash : lineHash,
    title: title?.slice(0, 300) ?? null,
    ...(isRestrictedIssue(record) ? { skip: 'restricted' as const } : {}),
  };
}

/** An ADF value, a plain string, or a list of options → Markdown. */
function richText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (isObject(value) && value.type === 'doc')
    return adfToMarkdown(value, undefined, ADF_OPTIONS).markdown;
  if (typeof value === 'string') return textToMarkdown(value);
  if (typeof value === 'number' || typeof value === 'boolean') return textToMarkdown(String(value));
  if (Array.isArray(value))
    return value
      .map((item) =>
        isObject(item) ? (str(item.value) ?? str(item.name) ?? '') : (str(item) ?? ''),
      )
      .filter((text) => text !== '')
      .map((text) => `- ${escapeMarkdown(text)}`)
      .join('\n');
  if (isObject(value)) {
    const text = str(value.value, 2000) ?? str(value.name, 2000);
    return text ? textToMarkdown(text) : '';
  }
  return '';
}

const esc = (text: string): string => escapeMarkdown(text.replace(/\s+/g, ' ').trim());
const list = (values: readonly string[]): string => values.map(esc).join(', ');
const day = (value: unknown): string | null => isoTime(value)?.slice(0, 10) ?? null;

interface IssueLink {
  type: string;
  direction: string;
  relation: string;
  key: string;
}

function linksOf(record: Json): IssueLink[] {
  if (!Array.isArray(record.issuelinks)) return [];
  const out: IssueLink[] = [];
  for (const link of record.issuelinks.slice(0, 500)) {
    if (!isObject(link)) continue;
    const key = str(link.key, 40);
    if (key === null || !KEY.test(key)) continue;
    out.push({
      type: str(link.type, 80) ?? '',
      direction: link.direction === 'inward' ? 'inward' : 'outward',
      relation: str(link.relation, 80) ?? str(link.type, 80) ?? '',
      key,
    });
  }
  return out;
}

const keysOf = (value: unknown): string[] => strings(value, 500).filter((key) => KEY.test(key));

export interface JiraDocument {
  markdown: string;
  title: string;
  project: string | null;
  area: KnowledgeLogicalArea | null;
  hasCriteria: boolean;
  extra: Record<string, string>;
  sourceUrl: string | null;
}

/** One issue record → the knowledge document (K-197). Pure: tests call it directly. */
export function jiraDocument(record: Json): JiraDocument {
  const key = str(record.key, 40);
  const summary = str(record.summary, 1000);
  const project = isObject(record.project) ? record.project : {};
  const projectKey = str(project.key, 40);
  const projectName = str(project.name, 120);
  const type = str(record.issuetype, 80);
  const status = str(record.status, 80);
  const resolution = str(record.resolution, 80);
  const priority = str(record.priority, 80);
  const components = strings(record.components);
  const labels = strings(record.labels);
  const fixVersions = strings(record.fixVersions);
  const epic = str(record.epic_key, 40);
  const parent = str(record.parent_key, 40);
  const subtasks = keysOf(record.subtasks);
  const links = linksOf(record);

  const header: string[] = [];
  const field = (label: string, value: string | null): void => {
    if (value !== null && value !== '') header.push(`- **${label}:** ${value}`);
  };
  field('Kayıt', key ? esc(key) : null);
  field(
    'Proje',
    [projectKey, projectName]
      .filter((p): p is string => p !== null)
      .map(esc)
      .join(' · ') || null,
  );
  field('Tür', type ? `${esc(type)}${record.is_subtask === true ? ' (alt görev)' : ''}` : null);
  field('Durum', status ? esc(status) : null);
  field('Çözüm', resolution ? esc(resolution) : 'Çözülmedi');
  field('Öncelik', priority ? esc(priority) : null);
  field('Bileşenler', components.length ? list(components) : null);
  field('Etiketler', labels.length ? list(labels) : null);
  field('Düzeltme sürümleri', fixVersions.length ? list(fixVersions) : null);
  field('Epik', epic ? esc(epic) : null);
  if (parent !== epic) field('Üst kayıt', parent ? esc(parent) : null);
  field('Alt görevler', subtasks.length ? list(subtasks) : null);
  field(
    'Bağlı kayıtlar',
    links.length ? links.map((l) => `${esc(l.relation)} ${esc(l.key)}`).join('; ') : null,
  );
  field('Oluşturuldu', day(record.created));
  field('Güncellendi', day(record.updated));
  field('Çözüldü', day(record.resolutiondate));

  const sections: string[] = [];
  const description = richText(record.description);
  if (description !== '') sections.push(`## Açıklama\n\n${description}`);

  let criteriaField = false;
  if (isObject(record.acceptance_criteria))
    for (const [fieldId, value] of Object.entries(record.acceptance_criteria).slice(0, 10)) {
      const entry = isObject(value) ? value : { value };
      const text = richText(entry.value);
      if (text === '') continue;
      criteriaField = true;
      const name = str(entry.name, 80) ?? fieldId;
      sections.push(`## Kabul kriterleri (${esc(name)})\n\n${text}`);
    }

  const remote: string[] = [];
  if (Array.isArray(record.remote_links))
    for (const link of record.remote_links.slice(0, 100)) {
      if (!isObject(link) || !isObject(link.object)) continue;
      const title = str(link.object.title, 300);
      const url = httpUrl(link.object.url);
      if (title === null && url === null) continue;
      const label = esc(title ?? url!.href);
      remote.push(url ? `- [${label}](${encodeTarget(url.href)})` : `- ${label}`);
    }
  if (remote.length > 0) sections.push(`## Bağlantılar\n\n${remote.join('\n')}`);

  const comments: string[] = [];
  if (Array.isArray(record.comments))
    for (const comment of record.comments.slice(0, COMMENTS_MAX)) {
      // The dump leaves out visibility-restricted comments; one that still carries a visibility
      // is not ingested either.
      if (!isObject(comment) || (comment.visibility !== undefined && comment.visibility !== null))
        continue;
      const body = richText(comment.body);
      if (body === '') continue;
      const author = str(comment.author, 120);
      const when = day(comment.created);
      const head = [author ? esc(author) : 'Yorum', when].filter(Boolean).join(' · ');
      comments.push(`### ${head}\n\n${body}`);
    }
  if (comments.length > 0) sections.push(`## Yorumlar\n\n${comments.join('\n\n')}`);

  const title =
    [key, summary]
      .filter((part) => part !== null)
      .join(' ')
      .slice(0, 300) || 'Jira';
  const heading = `# ${esc(title)}`;
  const markdown = [heading, header.join('\n'), ...sections].filter((s) => s !== '').join('\n\n');
  const hasCriteria = criteriaField || hasCriteriaSection(description);
  const browse = httpUrl(record.browse_url);

  const extra: Record<string, string> = {};
  const put = (name: string, value: string | null | undefined): void => {
    if (value) extra[name] = value;
  };
  put('issue_key', key);
  put('issue_type', type);
  put('status', status);
  put('status_category', str(record.status_category, 40));
  put('resolution', resolution);
  put('priority', priority);
  put('components', components.join(', '));
  put('labels', labels.join(', '));
  put('fix_versions', fixVersions.join(', '));
  put('epic', epic);
  put('parent', parent);
  put('subtasks', subtasks.join(', '));
  put('links', links.map((l) => `${l.type}:${l.direction}:${l.key}`).join(', '));
  put('has_acceptance_criteria', hasCriteria ? 'true' : 'false');
  put('created_at', isoTime(record.created));
  put('resolved_at', isoTime(record.resolutiondate));

  return {
    markdown,
    title,
    project: projectKey,
    area: jiraArea(type, hasCriteria),
    hasCriteria,
    extra,
    sourceUrl: browse && browse.href.length <= 2000 ? browse.href : null,
  };
}

/** A link destination without blanks, brackets or bars raw (same rule as the ADF converter). */
const encodeTarget = (href: string): string =>
  href.replace(
    /[\s()<>\\`|]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
  );

/* --------------------------------------------------------------- adapter */

export interface DumpEnumeration extends Enumeration {
  /** Why the enumeration is incomplete (codes); empty when complete. */
  gaps: DumpGap[];
  /** Lines whose record had no usable id or site. */
  invalidRecords: number;
}

/** The writer's own selection limits (`counts.truncated_by_max_issues`): an incomplete dump. */
function jiraSelectionGaps(manifest: DumpManifest | null): DumpGap[] {
  const counts = manifest && isObject(manifest.raw.counts) ? manifest.raw.counts : null;
  return counts &&
    typeof counts.truncated_by_max_issues === 'number' &&
    counts.truncated_by_max_issues > 0
    ? ['selection_truncated']
    : [];
}

export interface JiraScan {
  /** Document id → entry, whether the source's filter takes it, and the issue key. */
  byId: Map<string, { entry: SourceEntry; inside: boolean; key: string | null }>;
  /** A filter is set (K-205). */
  filtered: boolean;
  gaps: DumpGap[];
  invalidRecords: number;
}

/**
 * One pass over `jira.jsonl` with the source's filter (K-205). Shared with the Confluence adapter,
 * which takes the pages linked from the records inside the filter.
 */
export async function scanJiraDump(
  dir: string,
  file: string,
  source: AdapterSource,
  signal: AbortSignal,
): Promise<JiraScan> {
  const manifest = await readManifest(dir);
  const clauses = filterClauses(source.options.filter);
  const areaOf = (record: Json): KnowledgeLogicalArea => jiraDocument(record).area ?? source.area;
  const byId: JiraScan['byId'] = new Map();
  let invalidRecords = 0;
  let partial = false;
  const scan = await scanDump(file, signal, (line) => {
    const entry = jiraEntry(line.record, `${line.offset}:${line.length}`, line.hash);
    if (entry === null) {
      invalidRecords += 1;
      return;
    }
    if (line.record.partial !== undefined && line.record.partial !== null) partial = true;
    const inside = clauses === null || jiraRecordMatches(line.record, clauses, areaOf);
    // A key written twice (an appended re-export): the last line wins.
    byId.delete(entry.documentId);
    byId.set(entry.documentId, { entry, inside, key: str(line.record.key, 40) });
  });
  const gaps = new Set<DumpGap>([
    ...scan.gaps,
    ...manifestGaps(manifest, JIRA_DUMP_FILE, scan),
    ...jiraSelectionGaps(manifest),
  ]);
  if (invalidRecords > 0) gaps.add('record_invalid');
  if (partial) gaps.add('record_partial');
  return { byId, filtered: clauses !== null, gaps: [...gaps].sort(), invalidRecords };
}

export class JiraDumpAdapter implements SourceAdapter {
  readonly kind = 'jira' as const;
  readonly locations = ['dump'] as const;
  /** Fetching is a local read of one line: the preview may inspect every document. */
  readonly fetchCost = 'local' as const;
  readonly #roots: readonly string[];

  constructor(options: { roots: readonly string[] }) {
    this.#roots = options.roots;
  }

  async #file(source: AdapterSource): Promise<{ dir: string; file: string }> {
    const dir = await dumpDirectory(source, this.#roots);
    return { dir, file: await dumpFile(dir, JIRA_DUMP_FILE) };
  }

  async validate(source: AdapterSource): Promise<void> {
    await this.#file(source);
  }

  async enumerate(source: AdapterSource, signal: AbortSignal): Promise<DumpEnumeration> {
    const { dir, file } = await this.#file(source);
    const listed = await scanJiraDump(dir, file, source, signal);
    const entries: SourceEntry[] = [];
    const outside: SourceEntry[] = [];
    for (const { entry, inside } of listed.byId.values()) (inside ? entries : outside).push(entry);
    return {
      entries,
      ...(listed.filtered ? { outside } : {}),
      complete: listed.gaps.length === 0,
      gaps: listed.gaps,
      invalidRecords: listed.invalidRecords,
    };
  }

  async fetch(
    source: AdapterSource,
    entry: SourceEntry,
    signal: AbortSignal,
  ): Promise<FetchResult> {
    const { file } = await this.#file(source);
    const id = entry.documentId.split('/').at(-1);
    const matches = (record: Json): boolean => str(record.id, 64) === id;
    let record = await readRecord(file, entry.locator);
    // The dump was replaced since the plan: find the issue again by id.
    if (record === null || !matches(record)) record = await findRecord(file, matches, signal);
    if (record === null) throw new SourceError('item_unreadable');
    if (isRestrictedIssue(record)) return { ok: false, skip: 'restricted' };
    const doc = jiraDocument(record);
    return {
      ok: true,
      markdown: doc.markdown,
      meta: {
        title: doc.title,
        sourceUrl: doc.sourceUrl,
        project: doc.project,
        domain: null,
        version: null,
        commit: null,
        updatedAt: isoTime(record.updated) ?? entry.updatedAt,
        area: doc.area,
        extra: doc.extra,
      },
    };
  }
}
