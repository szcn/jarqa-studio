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
import { SourceError } from './adapter.ts';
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
import type {
  CachedDoc,
  CodeDocKind,
  CodegenCache,
  CodeModel,
  Provenance,
  Service,
  ServiceFile,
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
const SERVICE_FILES_MAX = 300;
const SERVICE_BYTES_MAX = 4 * 1024 * 1024;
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
  | { t: 'chg'; key: string };

const genLocator = (kind: CodeDocKind, dir: string): string => `/gen/${kind}/${dir}`;

function parseLocator(raw: string): Locator {
  const unsafe = (p: string): boolean => p.split('/').some((part) => part === '..' || part === '.');
  if (raw.startsWith('/chg/')) {
    const key = raw.slice('/chg/'.length);
    if (!ISSUE_KEY.test(key)) throw new SourceError('item_unreadable');
    return { t: 'chg', key };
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
  reader?: GitReader;
  now?: () => Date;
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
    return detectServices(
      snap.files,
      snap.docs.map((d) => d.entry.path),
      this.#collection(source),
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

  async #readService(repo: RepoHead, service: Service, max: number, signal: AbortSignal) {
    let bytes = 0;
    const read = async (files: ServiceFile[]): Promise<SourceText[]> => {
      const out: SourceText[] = [];
      for (const file of files) {
        if (out.length >= SERVICE_FILES_MAX || bytes + file.size > SERVICE_BYTES_MAX) break;
        if (file.size > max) continue;
        const raw = decode(await this.#reader.blob(repo, file.object, max, signal));
        if (raw === null) continue;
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
}
