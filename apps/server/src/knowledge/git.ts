/**
 * Git source adapter (7.3 §5, K-200 – K-204). A local working copy under
 * `STUDIO_KNOWLEDGE_GIT_ROOTS`, read at its HEAD commit, read-only (`gitread.ts`).
 *
 * Documents (`git/<repository>/<path>`, K-181):
 *
 * - **Direct** (`verification status: source`): README and every Markdown file, OpenAPI/Swagger
 *   descriptions rendered to Markdown (`openapi.ts`), Gherkin test specifications (`.feature`).
 *   Markdown front matter is honoured as in the Markdown adapter (title, domain, area,
 *   `access: restricted` …).
 * - **Code-derived** (`verification status: unverified`, `codegen.ts`): per service,
 *   `company-knowledge/services/<service>/<kind>.md`, written from bounded excerpts by the local
 *   model or (K-317) by Claude through Studio's subscription provider. When: `options.codeDocs`
 *   (`auto` = the service has no documentation of its own besides README; `always`; `off`).
 *   Never in a preview; with `STUDIO_KNOWLEDGE_CODE_EXTERNAL=deny` generation is refused unless
 *   the Hindsight profile is verified `local` (K-183), checked right before each model call.
 * - **Change documents** (K-215, `changes.ts`, `verification status: source`): one per Jira key
 *   found in the read commit's history, `changes/<KEY>.md`: commits, files touched by service,
 *   diffstat. No model, no code. `options.jiraKeys` restricts the keys (`[]`: none).
 * - Raw source code is never a document (7.3 §5: "ham source code'un tamamını gelişigüzel
 *   hafızaya aktarma").
 *
 * Never read: `.git`, `.env*`, credential and key files, `node_modules`, dot directories, build
 * output (`dist`, `build`, `target` …), symbolic links, submodules, binaries, files over the size
 * limit (by the size git records: not even read), untracked and uncommitted content.
 *
 * Every document starts with its provenance block (repository, commit, source file(s), source
 * references, domain, generated time, verification status); the same goes to Hindsight as
 * metadata. A git source is always `local_only` (the service refuses anything else); under K-317
 * that keeps its own `-local` bank but no longer means "local model only".
 */
import path from 'node:path';
import { KnowledgeLogicalArea } from '@studio/contracts';
import type { KnowledgeExcludedFile, KnowledgeFilePreview } from '@studio/contracts';
import { SourceError, sha256 } from './adapter.ts';
import type {
  AdapterSource,
  Enumeration,
  FetchResult,
  SourceAdapter,
  SourceEntry,
} from './adapter.ts';
import {
  CODE_DOC_AREAS,
  CODE_DOC_KINDS,
  CODE_DOC_TITLES,
  CODEGEN_SYSTEM,
  cachedLabel,
  cacheModelId,
  CodegenError,
  codegenKey,
  coverageNote,
  EXCERPT_BUDGET,
  codegenPrompt,
  detectServices,
  domainOf,
  EMPTY_BODIES,
  GENERATED_NOTE,
  maskCodeSecrets,
  postProcess,
  provenanceBlock,
  provenanceMetadata,
  selectExcerpts,
} from './codegen.ts';
import {
  DETAIL_EXTENSIONS,
  DETAIL_FILE_BYTES_MAX,
  DETAIL_PART_BUDGET,
  DETAIL_SUMMARY_INPUT,
  DETAIL_SYSTEM,
  SUMMARY_SYSTEM,
  compactFiles,
  detailDocumentName,
  citationsOf,
  detailEmptyKey,
  detailMergeKey,
  detailPartKey,
  detailSourceHash,
  detailPrompt,
  detailTitle,
  mergeBatches,
  partCoverage,
  qualifyCitations,
  settleCitations,
  partLabel,
  planDetail,
  renderDetailPages,
  summaryCoverage,
  summaryPrompt,
} from './codegen-detail.ts';
import type { DetailPage, DetailPlan, MergeItem, PartCitations } from './codegen-detail.ts';
import type {
  CachedDoc,
  CodeDocKind,
  CodegenCache,
  CodeModel,
  ExcerptRef,
  Provenance,
  Service,
  ServiceFile,
  ServiceTexts,
  SourceText,
} from './codegen.ts';
import {
  CHANGE_COMMITS_MAX,
  changeDocumentPath,
  changeHash,
  changeMetadata,
  groupByKey,
  ISSUE_KEY,
  keyPattern,
  renderChange,
} from './changes.ts';
import type { ChangeSet } from './changes.ts';
import { authorizedDirectory, excludedDirectory, excludedName, matchesAny } from './files.ts';
import { GitReader, systemGitRunner } from './gitread.ts';
import type { RepoHead, TreeEntry } from './gitread.ts';
import { frontMatterPairs, isRestricted, splitFrontMatter } from './markdown.ts';
import { OPENAPI_FILE, OPENAPI_RENDER_VERSION, renderOpenApi } from './openapi.ts';

const RELATIVE_MAX = 500;
/** Most tree entries considered; past it the enumeration is incomplete (nothing deleted). */
export const TREE_MAX = 50_000;
/** Most files (and bytes) of one service read to write its documents. */
export const SERVICE_FILES_MAX = 1000;
export const SERVICE_BYTES_MAX = 16 * 1024 * 1024;
/** Directories of build output and vendored code: never read. */
export const BUILD_DIRECTORIES = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  'vendor',
  'bin',
  'obj',
  'generated',
  '__generated__',
  'bower_components',
  'Pods',
  'DerivedData',
]);
export const CODE_DOCS_PREFIX = 'company-knowledge/services';

export type GitFileKind = 'markdown' | 'openapi' | 'spec' | 'other';

export type Classified =
  { kind: GitFileKind } | { excluded: KnowledgeExcludedFile['reason']; at: string };

/**
 * Why a tracked path is never read (and the path to report: the excluded directory or the
 * file), or what kind of document it is.
 */
export function classifyPath(
  file: string,
  mode: string,
  options: { include: readonly string[]; exclude: readonly string[] },
): Classified {
  const segments = file.split('/');
  for (let i = 0; i < segments.length - 1; i += 1) {
    const name = segments[i]!;
    const at = segments.slice(0, i + 1).join('/');
    const reason = excludedDirectory(name);
    if (reason) return { excluded: reason, at };
    if (BUILD_DIRECTORIES.has(name)) return { excluded: 'other', at };
  }
  if (mode === '120000') return { excluded: 'outside_allowed', at: file };
  if (mode === '160000') return { excluded: 'other', at: file };
  const base = segments[segments.length - 1]!;
  const reason = excludedName(base);
  if (reason) return { excluded: reason, at: file };
  if (matchesAny(file, options.exclude)) return { excluded: 'other', at: file };
  if (options.include.length > 0 && !matchesAny(file, options.include)) return { kind: 'other' };
  if (/\.(?:md|markdown)$/i.test(base)) return { kind: 'markdown' };
  if (OPENAPI_FILE.test(file)) return { kind: 'openapi' };
  if (/\.feature$/i.test(base)) return { kind: 'spec' };
  return { kind: 'other' };
}

/* --------------------------------------------------------------- locators */

/**
 * A direct document's locator is its repository path (what the preview shows); a code-derived
 * one is `/gen/<kind>/<service dir>`, a change document `/chg/<KEY>` (a git path never starts
 * with `/`).
 */
type Locator =
  | { t: 'doc'; path: string }
  | { t: 'gen'; kind: CodeDocKind; dir: string }
  | { t: 'det'; kind: CodeDocKind; unit: number; page: number; dir: string }
  | { t: 'chg'; key: string };

const genLocator = (kind: CodeDocKind, dir: string): string => `/gen/${kind}/${dir}`;
/** Detailed mode: `/gend/<kind>/<unit>/<page>/<service dir>` (unit 0 = the kind's top document). */
const detailLocator = (kind: CodeDocKind, unit: number, page: number, dir: string): string =>
  `/gend/${kind}/${unit}/${page}/${dir}`;

function parseLocator(raw: string): Locator {
  const unsafe = (p: string): boolean => p.split('/').some((part) => part === '..' || part === '.');
  if (raw.startsWith('/chg/')) {
    const key = raw.slice('/chg/'.length);
    if (!ISSUE_KEY.test(key)) throw new SourceError('item_unreadable');
    return { t: 'chg', key };
  }
  if (raw.startsWith('/gend/')) {
    const [kind = '', unit = '', page = '', ...rest] = raw.slice('/gend/'.length).split('/');
    const dir = rest.join('/');
    if (
      !(CODE_DOC_KINDS as readonly string[]).includes(kind) ||
      !/^\d{1,4}$/.test(unit) ||
      !/^[1-9]\d{0,3}$/.test(page) ||
      unsafe(dir)
    )
      throw new SourceError('item_unreadable');
    return { t: 'det', kind: kind as CodeDocKind, unit: Number(unit), page: Number(page), dir };
  }
  if (raw.startsWith('/gen/')) {
    const rest = raw.slice('/gen/'.length);
    const slash = rest.indexOf('/');
    const kind = slash < 0 ? rest : rest.slice(0, slash);
    const dir = slash < 0 ? '' : rest.slice(slash + 1);
    if (!(CODE_DOC_KINDS as readonly string[]).includes(kind) || unsafe(dir))
      throw new SourceError('item_unreadable');
    return { t: 'gen', kind: kind as CodeDocKind, dir };
  }
  if (
    raw === '' ||
    raw.length > RELATIVE_MAX ||
    raw.startsWith('/') ||
    unsafe(raw) ||
    raw.split('/').includes('')
  )
    throw new SourceError('item_unreadable');
  return { t: 'doc', path: raw };
}

/* ---------------------------------------------------------------- adapter */

export interface GitAdapterOptions {
  /** `STUDIO_KNOWLEDGE_GIT_ROOTS` (default empty: every git source refused). */
  roots: readonly string[];
  model: CodeModel;
  cache: CodegenCache;
  /**
   * May a code-derived document be generated now? K-183 (`deny`): profile verified `local`;
   * K-317 (`allow`): always.
   */
  allowGenerate: () => Promise<boolean>;
  /**
   * K-317: cache model ids (`cacheModelId`) whose already generated documents are reused before
   * `model` writes a new one: the local model's, when Claude writes. Keeps them `unchanged`.
   */
  fallbackModels?: readonly string[];
  /**
   * Detailed mode: most characters of excerpts per part (`STUDIO_KNOWLEDGE_CODEGEN_PART_CHARS`,
   * default `DETAIL_PART_BUDGET`); never more than the model's own excerpt budget.
   */
  detailPartChars?: number;
  /** Detailed mode: told the error code of a failed model call (for the log; never content). */
  onModelError?: (code: string) => void;
  reader?: GitReader;
  now?: () => Date;
}

/** What the detailed mode knows of one service at one commit (kept between calls of a run). */
interface DetailContext {
  memo: string;
  service: Service;
  budget: number;
  /** Files of the service that were not read (too large, over the count / byte limit, binary). */
  unread: number;
  objects: Map<string, string>;
  plans: Map<CodeDocKind, DetailPlan>;
}

/** One unit of a kind in the detailed mode: its cache key and what it is written from. */
interface DetailUnit {
  kind: CodeDocKind;
  unit: number;
  parts: number;
  key: string;
}

interface Snapshot {
  repo: RepoHead;
  /** Tracked blobs that may be read (exclusions applied). */
  files: ServiceFile[];
  docs: { entry: TreeEntry; kind: Exclude<GitFileKind, 'other'> }[];
  /** Direct documents over the size limit (listed as skipped). */
  excluded: KnowledgeExcludedFile[];
  complete: boolean;
}

const text = (value: unknown, max = 120): string | null => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed.slice(0, max);
};

const decoder = new TextDecoder('utf-8', { fatal: true });
function decode(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

/**
 * The detailed mode also reads the source files that are not UTF-8: old C# files saved in the Turkish Windows code
 * page (their comments and messages hold ş, ğ, ı, İ). Without this such a file is left out of every document.
 */
const legacyDecoder = new TextDecoder('windows-1254');
function decodeLegacy(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  return decode(bytes) ?? legacyDecoder.decode(bytes);
}

export class GitAdapter implements SourceAdapter {
  readonly kind = 'git' as const;
  readonly locations = ['directory'] as const;
  readonly fetchCost = 'local' as const;
  readonly #o: GitAdapterOptions;
  readonly #reader: GitReader;
  readonly #now: () => Date;
  /** The last history scan (per repository, commit and key list): fetches reuse it. */
  #changeMemo: { key: string; value: Promise<{ sets: ChangeSet[]; complete: boolean }> } | null =
    null;
  /** Detailed mode: the last services read and planned (a run asks for the same one repeatedly). */
  #detailMemo: { memo: string; value: Promise<DetailContext> }[] = [];

  constructor(options: GitAdapterOptions) {
    this.#o = options;
    this.#reader = options.reader ?? new GitReader(systemGitRunner());
    this.#now = options.now ?? (() => new Date());
  }

  #collection(source: AdapterSource): string {
    if (!source.collection) throw new SourceError('source_invalid');
    return source.collection;
  }

  async #inRoots(real: string): Promise<boolean> {
    try {
      await authorizedDirectory(real, this.#o.roots);
      return true;
    } catch {
      return false;
    }
  }

  async #head(source: AdapterSource, signal?: AbortSignal): Promise<RepoHead> {
    if (source.location.type !== 'directory') throw new SourceError('source_invalid');
    if (source.contentPolicy !== 'local_only') throw new SourceError('source_forbidden');
    const dir = await authorizedDirectory(source.location.path, this.#o.roots);
    return this.#reader.head(dir, (real) => this.#inRoots(real), signal);
  }

  async validate(source: AdapterSource): Promise<void> {
    this.#collection(source);
    await this.#head(source);
  }

  async #snapshot(source: AdapterSource, signal?: AbortSignal): Promise<Snapshot> {
    const repo = await this.#head(source, signal);
    const tree = await this.#reader.tree(repo, signal);
    const complete = tree.length <= TREE_MAX;
    const files: ServiceFile[] = [];
    const docs: Snapshot['docs'] = [];
    const excluded: KnowledgeExcludedFile[] = [];
    const reported = new Set<string>();
    for (const entry of tree.slice(0, TREE_MAX)) {
      const c = classifyPath(entry.path, entry.mode, source.options);
      if ('excluded' in c) {
        if (!reported.has(c.at) && excluded.length < 500) {
          reported.add(c.at);
          excluded.push({ path: c.at.slice(0, RELATIVE_MAX), reason: c.excluded });
        }
        continue;
      }
      if (entry.type !== 'blob' || entry.size === null) continue;
      files.push({ path: entry.path, object: entry.object, size: entry.size });
      if (c.kind !== 'other') docs.push({ entry, kind: c.kind });
    }
    return { repo, files, docs, excluded, complete };
  }

  #services(source: AdapterSource, snap: Snapshot): Service[] {
    const only = source.options.codeInclude ?? [];
    return detectServices(
      only.length === 0 ? snap.files : snap.files.filter((f) => matchesAny(f.path, only)),
      snap.docs.map((d) => d.entry.path),
      this.#collection(source),
      source.options.codeDetail ? DETAIL_EXTENSIONS : undefined,
    );
  }

  /**
   * The cache key of a code document: the current model's, unless a fallback model (K-317: the
   * local model, before Claude took over) already wrote this exact one.
   */
  #resolve(
    kind: CodeDocKind,
    service: Service,
  ): { key: string; cached: CachedDoc | null; fallback: boolean } {
    const current = codegenKey({
      model: cacheModelId(this.#o.model),
      kind,
      service,
      budget: this.#o.model.excerptBudget ?? EXCERPT_BUDGET,
    });
    const hit = this.#o.cache.get(current);
    if (hit) return { key: current, cached: hit, fallback: false };
    for (const model of this.#o.fallbackModels ?? []) {
      if (model === cacheModelId(this.#o.model)) continue;
      const key = codegenKey({ model, kind, service });
      const old = this.#o.cache.get(key);
      if (old) return { key, cached: old, fallback: true };
    }
    return { key: current, cached: null, fallback: false };
  }

  /**
   * K-215: the Jira keys of the read commit's history and their commits. Unreadable history (too
   * long, a git failure) is `complete: false`: no change document is deleted on it.
   */
  #changes(
    source: AdapterSource,
    repo: RepoHead,
    signal?: AbortSignal,
  ): Promise<{ sets: ChangeSet[]; complete: boolean }> {
    const projects = source.options.jiraKeys;
    const memo = JSON.stringify([repo.dir, repo.commit, projects ?? null]);
    if (this.#changeMemo?.key === memo) return this.#changeMemo.value;
    const pattern = keyPattern(projects);
    const value = this.#reader
      .changeLog(repo, pattern.grep, CHANGE_COMMITS_MAX, signal)
      .then(({ commits, complete }) => ({ sets: groupByKey(commits, pattern.match), complete }))
      .catch(() => {
        // A failed scan is not kept: the next call tries again.
        if (this.#changeMemo?.key === memo) this.#changeMemo = null;
        return { sets: [] as ChangeSet[], complete: false };
      });
    this.#changeMemo = { key: memo, value };
    return value;
  }

  async enumerate(source: AdapterSource, signal: AbortSignal): Promise<Enumeration> {
    const collection = this.#collection(source);
    const snap = await this.#snapshot(source, signal);
    const max = source.options.maxFileBytes;
    const entries: SourceEntry[] = [];
    const derived: SourceEntry[] = [];
    const changeEntries: SourceEntry[] = [];
    const ids = new Set<string>();
    for (const { entry, kind } of snap.docs) {
      const relative = entry.path.normalize('NFC');
      const tooLong = relative.length > RELATIVE_MAX;
      const documentId = `git/${collection}/${tooLong ? relative.slice(0, RELATIVE_MAX) : relative}`;
      ids.add(documentId);
      entries.push({
        documentId,
        locator: entry.path,
        updatedAt: null,
        // The blob id changes with the content; the renderer version re-renders API summaries.
        sourceHash:
          kind === 'openapi' ? `${entry.object}:api${OPENAPI_RENDER_VERSION}` : entry.object,
        title: null,
        ...(tooLong
          ? { skip: 'invalid' as const }
          : (entry.size ?? 0) > max
            ? { skip: 'too_large' as const }
            : {}),
      });
    }
    const mode = source.options.codeDocs;
    if (mode !== 'off')
      for (const service of this.#services(source, snap)) {
        if (mode === 'auto' && service.docCount > 0) continue;
        if (service.code.length === 0 && service.tests.length === 0) continue;
        if (source.options.codeDetail) {
          const base = `git/${collection}/${CODE_DOCS_PREFIX}/${service.name}`;
          const ctx = await this.#detail(snap, service, signal);
          for (const kind of CODE_DOC_KINDS)
            for (const unit of this.#detailUnits(ctx, kind)) {
              // Pages are known once the unit is written; until then it is one document.
              const cached = this.#o.cache.get(unit.key);
              const pages = cached ? this.#detailPages(collection, ctx, unit, cached) : null;
              for (let page = 1; page <= (pages?.length ?? 1); page += 1) {
                const documentId = `${base}/${detailDocumentName(kind, unit.unit, unit.parts, page)}`;
                if (ids.has(documentId)) continue;
                ids.add(documentId);
                derived.push({
                  documentId,
                  locator: detailLocator(kind, unit.unit, page, service.dir),
                  updatedAt: null,
                  // Page 1 keeps its hash when the unit turns out to have more pages.
                  sourceHash: detailSourceHash({
                    key: unit.key,
                    page,
                    written: cached?.detail?.coverage ?? null,
                    coverage: this.#detailCoverage(ctx, unit),
                  }),
                  title:
                    pages?.[page - 1]?.title ??
                    detailTitle({ service: service.name, ...unit, label: '' }),
                  derived: true,
                });
              }
            }
          continue;
        }
        for (const kind of CODE_DOC_KINDS) {
          const documentId = `git/${collection}/${CODE_DOCS_PREFIX}/${service.name}/${kind}.md`;
          // A file of that name in the repository itself wins.
          if (ids.has(documentId)) continue;
          ids.add(documentId);
          derived.push({
            documentId,
            locator: genLocator(kind, service.dir),
            updatedAt: null,
            sourceHash: `gen:${this.#resolve(kind, service).key}`,
            title: `${service.name} · ${CODE_DOC_TITLES[kind]}`,
            derived: true,
          });
        }
      }
    let complete = snap.complete;
    const projects = source.options.jiraKeys;
    if (!projects || projects.length > 0) {
      const scan = await this.#changes(source, snap.repo, signal);
      complete &&= scan.complete;
      for (const set of scan.sets) {
        const documentId = `git/${collection}/${changeDocumentPath(set.key)}`;
        // A file of that name in the repository itself wins.
        if (ids.has(documentId)) continue;
        ids.add(documentId);
        changeEntries.push({
          documentId,
          locator: `/chg/${set.key}`,
          updatedAt: set.commits[0]?.at ?? null,
          // Only a key whose commit set changed is fetched (and maybe sent) again.
          sourceHash: `chg:${changeHash(set)}`,
          title: null,
        });
      }
    }
    // Order = retain order in a run (and what `maxDocs` takes first): change documents, then
    // code-derived ones, then direct documents. Ids are claimed direct-first above, so a real
    // file still wins over a generated one of the same name.
    return {
      entries: [...changeEntries, ...derived, ...entries],
      complete,
      excluded: snap.excluded,
    };
  }

  async fetch(
    source: AdapterSource,
    entry: SourceEntry,
    signal: AbortSignal,
  ): Promise<FetchResult> {
    const locator = parseLocator(entry.locator);
    if (locator.t === 'chg') return this.#change(source, locator, signal);
    if (locator.t === 'det') return this.#generatedDetail(source, locator, signal);
    return locator.t === 'doc'
      ? this.#direct(source, locator, signal)
      : this.#generated(source, locator, signal);
  }

  /* ------------------------------------------------------------- change */

  async #change(
    source: AdapterSource,
    l: Extract<Locator, { t: 'chg' }>,
    signal: AbortSignal,
  ): Promise<FetchResult> {
    const collection = this.#collection(source);
    const snap = await this.#snapshot(source, signal);
    const changes = await this.#changes(source, snap.repo, signal);
    const set = changes.sets.find((s) => s.key === l.key);
    if (!set) {
      if (!changes.complete) throw new SourceError('item_unreadable');
      return { ok: false, skip: 'invalid' };
    }
    const rendered = renderChange({
      set,
      repository: collection,
      services: this.#services(source, snap),
      excluded: (file) =>
        'excluded' in
        classifyPath(file, '100644', { include: [], exclude: source.options.exclude }),
    });
    return {
      ok: true,
      markdown: rendered.markdown,
      meta: {
        title: rendered.title,
        sourceUrl: null,
        project: collection,
        domain: rendered.provenance.domain,
        version: null,
        commit: rendered.commitRange,
        updatedAt: rendered.updatedAt,
        area: null,
        extra: changeMetadata(rendered, set.key),
      },
    };
  }

  /* ------------------------------------------------------------- direct */

  async #direct(
    source: AdapterSource,
    l: Extract<Locator, { t: 'doc' }>,
    signal: AbortSignal,
  ): Promise<FetchResult> {
    const collection = this.#collection(source);
    const repo = await this.#head(source, signal);
    const max = source.options.maxFileBytes;
    const preview: KnowledgeFilePreview = { path: l.path, frontmatter: [], errors: [] };
    const c = classifyPath(l.path, '100644', source.options);
    if ('excluded' in c || c.kind === 'other') return { ok: false, skip: 'excluded', preview };
    const kind = c.kind;
    const found = await this.#reader.entry(repo, l.path, signal);
    if (!found || found.type !== 'blob' || found.mode === '120000')
      throw new SourceError('item_unreadable');
    if ((found.size ?? 0) > max)
      return { ok: false, skip: 'too_large', preview: { ...preview, errors: ['too_large'] } };
    const bytes = await this.#reader.blob(repo, found.object, max, signal);
    if (bytes.length > max)
      return { ok: false, skip: 'too_large', preview: { ...preview, errors: ['too_large'] } };
    const raw = decode(bytes);
    if (raw === null)
      return { ok: false, skip: 'binary', preview: { ...preview, errors: ['binary'] } };
    const last = await this.#reader.lastCommit(repo, l.path, signal);
    const lines = raw.replace(/\n$/, '').split('\n').length;
    let title: string;
    let body: string;
    let domain: string | null = domainOf(collection);
    let area: KnowledgeLogicalArea | null;
    let version: string | null = null;
    if (kind === 'markdown') {
      const fm = splitFrontMatter(raw);
      preview.frontmatter = frontMatterPairs(fm.data);
      if (fm.invalid) preview.errors.push('invalid_frontmatter');
      body = fm.body.trim();
      if (body === '') preview.errors.push('empty');
      if (preview.errors.length > 0) return { ok: false, skip: 'invalid', preview };
      if (isRestricted(fm.data)) return { ok: false, skip: 'restricted', preview };
      const data = fm.data ?? {};
      const heading = /^#[ \t]+(.+?)[ \t#]*$/m.exec(body)?.[1]?.trim() ?? null;
      title = text(data.title, 300) ?? heading ?? path.posix.basename(l.path);
      domain = text(data.domain) ?? domain;
      version = text(data.version, 80);
      const parsed = KnowledgeLogicalArea.safeParse(data.knowledge_area);
      area = parsed.success ? parsed.data : null;
    } else if (kind === 'openapi') {
      const rendered = renderOpenApi(raw, l.path);
      if (!rendered)
        return { ok: false, skip: 'invalid', preview: { ...preview, errors: ['invalid_openapi'] } };
      title = rendered.title;
      body = rendered.markdown;
      version = rendered.version;
      area = 'architecture';
    } else {
      const feature = /^\s*(?:Feature|Özellik):\s*(.+)$/m.exec(raw)?.[1]?.trim();
      title = `Test tanımı: ${feature ?? path.posix.basename(l.path)}`;
      body = `# ${title}\n\n\`\`\`gherkin\n${raw.trim()}\n\`\`\``;
      area = 'qa_standards';
      if (raw.trim() === '')
        return { ok: false, skip: 'invalid', preview: { ...preview, errors: ['empty'] } };
    }
    const provenance: Provenance = {
      repository: collection,
      commit: last?.commit ?? repo.commit,
      sourceFiles: [l.path],
      sourceRefs: [`${l.path}:1-${lines}`],
      domain,
      // A direct document is not generated: its time is the commit it was read from.
      generatedAt: last?.at ?? this.#now().toISOString(),
      generator: null,
      verification: 'source',
    };
    return {
      ok: true,
      markdown: `${provenanceBlock(provenance)}\n\n${body}`,
      meta: {
        title: title.slice(0, 300),
        sourceUrl: null,
        project: collection,
        domain,
        version,
        commit: provenance.commit,
        updatedAt: last?.at ?? null,
        area,
        extra: provenanceMetadata(provenance),
      },
      preview,
    };
  }

  /* ---------------------------------------------------------- generated */

  async #readService(
    repo: RepoHead,
    service: Service,
    max: number,
    signal: AbortSignal | undefined,
    /** Counts the files that are skipped (the detailed mode reports them). */
    skipped?: { count: number },
  ) {
    let bytes = 0;
    const read = async (files: ServiceFile[]): Promise<SourceText[]> => {
      const out: SourceText[] = [];
      for (const [index, file] of files.entries()) {
        if (out.length >= SERVICE_FILES_MAX || bytes + file.size > SERVICE_BYTES_MAX) {
          if (skipped) skipped.count += files.length - index;
          break;
        }
        const blob =
          file.size > max ? null : await this.#reader.blob(repo, file.object, max, signal);
        const raw = blob === null ? null : skipped ? decodeLegacy(blob) : decode(blob);
        if (raw === null) {
          if (skipped) skipped.count += 1;
          continue;
        }
        bytes += file.size;
        out.push({ path: file.path, text: maskCodeSecrets(raw) });
      }
      return out;
    };
    const manifests = await read(service.manifests);
    const readme = service.readme ? ((await read([service.readme]))[0] ?? null) : null;
    const code = await read([...service.code].sort((a, b) => a.path.localeCompare(b.path)));
    const tests = await read([...service.tests].sort((a, b) => a.path.localeCompare(b.path)));
    const paths = [...service.manifests, ...service.code, ...service.tests]
      .map((f) => f.path)
      .sort();
    return { manifests, readme, code, tests, paths };
  }

  async #generated(
    source: AdapterSource,
    l: Extract<Locator, { t: 'gen' }>,
    signal: AbortSignal,
  ): Promise<FetchResult> {
    const collection = this.#collection(source);
    const snap = await this.#snapshot(source, signal);
    const service = this.#services(source, snap).find((s) => s.dir === l.dir);
    if (!service) return { ok: false, skip: 'invalid' };
    const model = this.#o.model;
    const resolved = this.#resolve(l.kind, service);
    const key = resolved.key;
    let cached = resolved.cached;
    if (!cached) {
      // K-183 (`deny`): checked right before the model sees company code. K-317 (`allow`): open.
      if (!(await this.#o.allowGenerate())) throw new SourceError('profile_not_local');
      const texts = await this.#readService(
        snap.repo,
        service,
        source.options.maxFileBytes,
        signal,
      );
      const budget = model.excerptBudget ?? EXCERPT_BUDGET;
      const excerpts = selectExcerpts(l.kind, texts, budget);
      const started = Date.now();
      let body: string;
      let checked = 0;
      let invalid = 0;
      if (excerpts.refs.length === 0) body = EMPTY_BODIES[l.kind];
      else {
        let answer: string;
        try {
          answer = await model.generate(
            {
              system: CODEGEN_SYSTEM,
              prompt: codegenPrompt({
                kind: l.kind,
                service: service.name,
                repository: collection,
                excerpts: excerpts.text,
              }),
            },
            signal,
          );
        } catch {
          throw new SourceError('item_unreadable', 'code model failed');
        }
        const processed = postProcess(answer, excerpts.refs);
        if (processed.body.replace(/\s+/g, '').length < 40)
          throw new SourceError('item_unreadable', 'code model answer empty');
        ({ body, checked, invalid } = processed);
        const coverage = coverageNote(excerpts, budget);
        if (coverage) body = `${body}\n\n${coverage}`;
      }
      cached = {
        v: 1,
        key,
        kind: l.kind,
        service: service.name,
        model: model.model,
        // Only a non-Ollama writer is recorded: older entries (and Ollama ones) read the same.
        ...((model.backend ?? 'ollama') === 'ollama'
          ? {}
          : { backend: model.backend, label: model.label }),
        commit: snap.repo.commit,
        generatedAt: this.#now().toISOString(),
        durationMs: Date.now() - started,
        sourceFiles: [...new Set(excerpts.refs.map((r) => r.path))].sort(),
        sourceRefs: excerpts.refs.map((r) => `${r.path}:${r.start}-${r.end}`),
        body,
        refsChecked: checked,
        refsInvalid: invalid,
      };
      this.#o.cache.put(cached);
    }
    const title = `${service.name} · ${CODE_DOC_TITLES[l.kind]}`;
    const provenance: Provenance = {
      repository: collection,
      commit: cached.commit,
      sourceFiles: cached.sourceFiles,
      sourceRefs: cached.sourceRefs,
      domain: domainOf(service.name),
      generatedAt: cached.generatedAt,
      // Who actually wrote this document (a reused local one keeps its own label: unchanged).
      generator: resolved.fallback ? cachedLabel(cached) : model.label,
      verification: 'unverified',
    };
    const markdown = [
      `# ${title}`,
      '',
      GENERATED_NOTE[cached.backend ?? 'ollama'],
      '',
      provenanceBlock(provenance),
      '',
      cached.body,
    ].join('\n');
    return {
      ok: true,
      markdown,
      meta: {
        title,
        sourceUrl: null,
        project: collection,
        domain: provenance.domain,
        version: null,
        commit: cached.commit,
        updatedAt: cached.generatedAt,
        area: CODE_DOC_AREAS[l.kind],
        extra: provenanceMetadata(provenance),
      },
    };
  }

  /* ----------------------------------------------------------- detailed */

  #detailBudget(): number {
    return Math.min(
      this.#o.model.excerptBudget ?? EXCERPT_BUDGET,
      this.#o.detailPartChars ?? DETAIL_PART_BUDGET,
    );
  }

  /**
   * The service's files, read and planned for every kind (`planDetail`). Kept for the last few
   * services: enumerating and every fetch of a run ask for the same one.
   */
  #detail(
    snap: Snapshot,
    service: Service,
    signal: AbortSignal | undefined,
  ): Promise<DetailContext> {
    const budget = this.#detailBudget();
    const files = [
      ...service.manifests,
      ...service.code,
      ...service.tests,
      ...(service.readme ? [service.readme] : []),
    ];
    const memo = sha256(
      JSON.stringify([
        snap.repo.dir,
        snap.repo.commit,
        service.dir,
        budget,
        files.map((f) => `${f.path}\0${f.object}`),
      ]),
    );
    const hit = this.#detailMemo.find((m) => m.memo === memo);
    if (hit) return hit.value;
    const value = (async (): Promise<DetailContext> => {
      const skipped = { count: 0 };
      const texts: ServiceTexts = await this.#readService(
        snap.repo,
        service,
        DETAIL_FILE_BYTES_MAX,
        signal,
        skipped,
      );
      return {
        memo,
        service,
        budget,
        unread: skipped.count,
        objects: new Map(files.map((f) => [f.path, f.object])),
        plans: new Map(CODE_DOC_KINDS.map((kind) => [kind, planDetail(kind, texts, budget)])),
      };
    })();
    // A failed read (an aborted run) is not kept: the next call reads again.
    value.catch(() => {
      this.#detailMemo = this.#detailMemo.filter((m) => m.memo !== memo);
    });
    this.#detailMemo = [{ memo, value }, ...this.#detailMemo].slice(0, 4);
    return value;
  }

  /** The units of a kind, parts first: the summary is written from them. */
  #detailUnits(ctx: DetailContext, kind: CodeDocKind): DetailUnit[] {
    const plan = ctx.plans.get(kind);
    const service = ctx.service;
    const parts = plan?.parts ?? [];
    if (parts.length === 0)
      return [{ kind, unit: 0, parts: 0, key: detailEmptyKey({ kind, service }) }];
    const model = cacheModelId(this.#o.model);
    const keys = parts.map((part) =>
      detailPartKey({ model, kind, service, budget: ctx.budget, part, objects: ctx.objects }),
    );
    if (keys.length === 1) return [{ kind, unit: 0, parts: 1, key: keys[0]! }];
    return [
      ...keys.map((key, i) => ({ kind, unit: i + 1, parts: keys.length, key })),
      {
        kind,
        unit: 0,
        parts: keys.length,
        key: detailMergeKey({ model, kind, service, role: 'summary', from: keys }),
      },
    ];
  }

  /**
   * The "## Kapsam" section of a unit, from the current state of the area. It is not part of the
   * unit's cache key (the model's text does not depend on it): a unit whose lines did not change
   * keeps its text, and its coverage still follows the area (`detailSourceHash`).
   */
  #detailCoverage(ctx: DetailContext, unit: DetailUnit): string {
    const plan = ctx.plans.get(unit.kind);
    const parts = plan?.parts ?? [];
    if (!plan || parts.length === 0) return '';
    if (unit.unit > 0 || parts.length === 1) {
      const part = parts[unit.unit > 0 ? unit.unit - 1 : 0];
      return part
        ? partCoverage({
            part,
            parts: parts.length,
            matchedFiles: plan.matchedFiles,
            unread: ctx.unread,
          })
        : '';
    }
    return summaryCoverage({
      parts: parts.length,
      matchedFiles: plan.matchedFiles,
      unread: ctx.unread,
    });
  }

  #detailPages(
    collection: string,
    ctx: DetailContext,
    unit: DetailUnit,
    cached: CachedDoc,
  ): DetailPage[] {
    return renderDetailPages({
      title: detailTitle({
        service: ctx.service.name,
        kind: unit.kind,
        unit: unit.unit,
        parts: unit.parts,
        label: cached.detail?.label ?? '',
      }),
      note: GENERATED_NOTE[cached.backend ?? 'ollama'],
      repository: collection,
      commit: cached.commit,
      files: cached.sourceFiles,
      domain: domainOf(ctx.service.name),
      generatedAt: cached.generatedAt,
      generator: cachedLabel(cached),
      body: cached.body,
      // Not the cached text: what the area looks like NOW (unread files, parts, matching files).
      coverage: this.#detailCoverage(ctx, unit),
      nameOf: (page) =>
        path.posix.basename(detailDocumentName(unit.kind, unit.unit, unit.parts, page)),
    });
  }

  /** One model call: the profile guard first, the answer cleaned and its citations checked. */
  async #write(
    input: { system: string; prompt: string },
    refs: readonly ExcerptRef[],
    signal: AbortSignal,
    /** Applied to the answer before its citations are checked (a summary: `settleCitations`). */
    settle: (answer: string) => string = (answer) => answer,
  ): Promise<{ body: string; checked: number; invalid: number }> {
    // K-183 (`deny`): checked right before the model sees company code. K-317 (`allow`): open.
    if (!(await this.#o.allowGenerate())) throw new SourceError('profile_not_local');
    let answer: string;
    try {
      answer = await this.#o.model.generate(input, signal);
    } catch (err) {
      // The model's error code only (`model_rate_limited` …), never content.
      const code = err instanceof CodegenError ? err.message.slice(0, 60) : 'model_failed';
      this.#o.onModelError?.(code);
      throw new SourceError('item_unreadable', `code model failed: ${code}`);
    }
    const processed = postProcess(settle(answer), refs, { spanning: true });
    if (processed.body.replace(/\s+/g, '').length < 15)
      throw new SourceError('item_unreadable', 'code model answer empty');
    return processed;
  }

  /**
   * The summary of a kind, from its part documents. What does not fit one call is condensed in
   * rounds (each round's documents are cached, so a failed last call does not redo them).
   */
  async #summarize(
    collection: string,
    snap: Snapshot,
    ctx: DetailContext,
    kind: CodeDocKind,
    items: (MergeItem & { key: string })[],
    refs: readonly ExcerptRef[],
    signal: AbortSignal,
    settle: (answer: string) => string,
  ): Promise<{
    body: string;
    checked: number;
    invalid: number;
    inputChars: number;
    calls: number;
  }> {
    const model = this.#o.model;
    const service = ctx.service;
    let current = items;
    let calls = 0;
    let inputChars = 0;
    for (;;) {
      const batches = mergeBatches(current, DETAIL_SUMMARY_INPUT);
      if (batches.length <= 1 || batches.length === current.length) {
        const out = await this.#write(
          {
            system: SUMMARY_SYSTEM,
            prompt: summaryPrompt({
              kind,
              service: service.name,
              repository: collection,
              items: current,
              final: true,
            }),
          },
          refs,
          signal,
          settle,
        );
        inputChars += current.reduce((n, item) => n + item.body.length, 0);
        return { ...out, inputChars, calls: calls + 1 };
      }
      const next: (MergeItem & { key: string })[] = [];
      for (const batch of batches) {
        const key = detailMergeKey({
          model: cacheModelId(model),
          kind,
          service,
          role: 'round',
          from: batch.map((item) => item.key),
        });
        let round = this.#o.cache.get(key);
        if (!round) {
          const started = Date.now();
          const out = await this.#write(
            {
              system: SUMMARY_SYSTEM,
              prompt: summaryPrompt({
                kind,
                service: service.name,
                repository: collection,
                items: batch,
                final: false,
              }),
            },
            refs,
            signal,
            settle,
          );
          const size = batch.reduce((n, item) => n + item.body.length, 0);
          calls += 1;
          inputChars += size;
          round = {
            v: 1,
            key,
            kind,
            service: service.name,
            model: model.model,
            backend: model.backend ?? 'ollama',
            label: model.label,
            commit: snap.repo.commit,
            generatedAt: this.#now().toISOString(),
            durationMs: Date.now() - started,
            sourceFiles: [],
            sourceRefs: [],
            body: out.body,
            refsChecked: out.checked,
            refsInvalid: out.invalid,
            detail: {
              unit: -1,
              parts: batch.length,
              label: '',
              coverage: '',
              inputChars: size,
              calls: 1,
            },
          };
          this.#o.cache.put(round);
        }
        const first = batch[0]!.heading.split(' — ')[0]!;
        const last = batch[batch.length - 1]!.heading.split(' — ')[0]!;
        next.push({ key, heading: `ara özet: ${first} – ${last}`, body: round.body });
      }
      current = next;
    }
  }

  /** The cached document of a unit; written now when it is not there yet. */
  async #detailUnit(
    collection: string,
    snap: Snapshot,
    ctx: DetailContext,
    unit: DetailUnit,
    signal: AbortSignal,
  ): Promise<CachedDoc> {
    const hit = this.#o.cache.get(unit.key);
    if (hit) return hit;
    const model = this.#o.model;
    const plan = ctx.plans.get(unit.kind);
    const parts = plan?.parts ?? [];
    const started = Date.now();
    const base = {
      v: 1 as const,
      key: unit.key,
      kind: unit.kind,
      service: ctx.service.name,
      model: model.model,
      backend: model.backend ?? ('ollama' as const),
      label: model.label,
      commit: snap.repo.commit,
    };
    let doc: CachedDoc;
    if (!plan || parts.length === 0) {
      doc = {
        ...base,
        generatedAt: this.#now().toISOString(),
        durationMs: 0,
        sourceFiles: [],
        sourceRefs: [],
        body: EMPTY_BODIES[unit.kind],
        refsChecked: 0,
        refsInvalid: 0,
        detail: { unit: 0, parts: 0, label: '', coverage: '', inputChars: 0, calls: 0 },
      };
    } else if (unit.unit > 0 || parts.length === 1) {
      const part = parts[unit.unit > 0 ? unit.unit - 1 : 0];
      if (!part) throw new SourceError('item_unreadable');
      const out = await this.#write(
        {
          system: DETAIL_SYSTEM,
          prompt: detailPrompt({
            kind: unit.kind,
            service: ctx.service.name,
            repository: collection,
            part,
            parts: parts.length,
          }),
        },
        part.refs,
        signal,
      );
      doc = {
        ...base,
        generatedAt: this.#now().toISOString(),
        durationMs: Date.now() - started,
        sourceFiles: part.files,
        sourceRefs: part.refs.map((r) => `${r.path}:${r.start}-${r.end}`),
        body: out.body,
        refsChecked: out.checked,
        refsInvalid: out.invalid,
        detail: {
          unit: unit.unit,
          parts: parts.length,
          label: partLabel(part),
          coverage: this.#detailCoverage(ctx, unit),
          inputChars: part.text.length,
          calls: 1,
        },
      };
    } else {
      const units = this.#detailUnits(ctx, unit.kind).filter((u) => u.unit > 0);
      const width = Math.max(2, String(parts.length).length);
      const items: (MergeItem & { key: string })[] = [];
      // A bare file name is unique in its part, not always in the area: the summary gets (and, if
      // the model drops them again, is given back) the folders that tell such files apart.
      const area = [...new Set(parts.flatMap((p) => p.files))];
      const cited: PartCitations[] = [];
      for (const u of units) {
        const written = await this.#detailUnit(collection, snap, ctx, u, signal);
        // A citation marked in a part is checked again in the summary: not marked twice.
        const body = written.body.replaceAll(' (doğrulanamadı)', '');
        cited.push(citationsOf(body, written.sourceFiles));
        items.push({
          key: u.key,
          heading: `parça ${String(u.unit).padStart(width, '0')}/${parts.length} — ${compactFiles(written.sourceFiles, 600)}`,
          body: qualifyCitations(body, written.sourceFiles, area),
        });
      }
      const out = await this.#summarize(
        collection,
        snap,
        ctx,
        unit.kind,
        items,
        parts.flatMap((p) => p.refs),
        signal,
        (answer) => settleCitations(answer, cited, area),
      );
      doc = {
        ...base,
        generatedAt: this.#now().toISOString(),
        durationMs: Date.now() - started,
        sourceFiles: [...new Set(parts.flatMap((p) => p.files))],
        sourceRefs: [],
        body: out.body,
        refsChecked: out.checked,
        refsInvalid: out.invalid,
        detail: {
          unit: 0,
          parts: parts.length,
          label: '',
          coverage: this.#detailCoverage(ctx, unit),
          inputChars: out.inputChars,
          calls: out.calls,
        },
      };
    }
    this.#o.cache.put(doc);
    return doc;
  }

  async #generatedDetail(
    source: AdapterSource,
    l: Extract<Locator, { t: 'det' }>,
    signal: AbortSignal,
  ): Promise<FetchResult> {
    const collection = this.#collection(source);
    const snap = await this.#snapshot(source, signal);
    const service = this.#services(source, snap).find((s) => s.dir === l.dir);
    if (!service || !source.options.codeDetail) return { ok: false, skip: 'invalid' };
    const ctx = await this.#detail(snap, service, signal);
    const unit = this.#detailUnits(ctx, l.kind).find((u) => u.unit === l.unit);
    if (!unit) return { ok: false, skip: 'invalid' };
    const cached = await this.#detailUnit(collection, snap, ctx, unit, signal);
    const pages = this.#detailPages(collection, ctx, unit, cached);
    const page = pages[l.page - 1];
    // A page the document no longer has (it was rewritten shorter).
    if (!page) return { ok: false, skip: 'invalid' };
    const provenance: Provenance = {
      repository: collection,
      commit: cached.commit,
      sourceFiles: cached.sourceFiles,
      sourceRefs: cached.sourceRefs,
      domain: domainOf(service.name),
      generatedAt: cached.generatedAt,
      generator: cachedLabel(cached),
      verification: 'unverified',
    };
    return {
      ok: true,
      markdown: page.markdown,
      meta: {
        title: page.title,
        sourceUrl: null,
        project: collection,
        domain: provenance.domain,
        version: null,
        commit: cached.commit,
        updatedAt: cached.generatedAt,
        area: CODE_DOC_AREAS[l.kind],
        extra: {
          ...provenanceMetadata(provenance),
          detail_unit:
            unit.unit === 0
              ? unit.parts > 1
                ? `summary of ${unit.parts} parts`
                : 'single'
              : `part ${unit.unit}/${unit.parts}`,
          detail_page: `${l.page}/${pages.length}`,
        },
      },
    };
  }
}
