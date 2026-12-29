/**
 * Code-derived technical documents (7.3 §5 "gerekli durumlarda yerel modelle koddan teknik
 * Markdown", K-202). For one service of an authorised repository, seven documents:
 * `company-knowledge/services/<service>/{overview,business-rules,api-contracts,dependencies,
 * validations,error-handling,test-scenarios}.md`.
 *
 * - Written by the local model, called directly on the host Ollama (`OllamaCodeModel`,
 *   loopback), or, since K-317 (owner: company code may go through Claude, the company
 *   subscription), by Studio's subscription Claude Code provider (`ClaudeCodeModel`,
 *   `codegen-claude.ts`; never an API key, never the Hindsight bridge). Which one:
 *   `STUDIO_KNOWLEDGE_CODE_GENERATOR`. With `STUDIO_KNOWLEDGE_CODE_EXTERNAL=deny` only Ollama, and
 *   the K-183 profile guard is checked before every generation (the adapter does it).
 * - The model sees bounded, RELEVANT excerpts (line-numbered windows around what the document is
 *   about, `selectExcerpts`), never a whole repository. Secrets in code are masked before the model
 *   sees them.
 * - Every document carries its provenance (repository, commit, source files, `file:line`
 *   references, domain, generation time, generator, `verification status: unverified`). The
 *   model's own `file:line` citations are checked against the excerpts; one that points nowhere
 *   is marked "(doğrulanamadı)".
 * - Cache (`CodegenCache`): key = prompt version + model + kind + service + the blob ids of the
 *   service's files. Unchanged code is never sent to the model again, whatever the commit. The
 *   key formula is unchanged by K-317 (an Ollama model id is still the bare model name); a Claude
 *   model's id is `claude:<model>`. Documents the local model already wrote are reused when the
 *   generator moves to Claude (`fallbackModels` in the adapter): they stay `unchanged`.
 * - Generations run one at a time (the machine is shared): `OllamaCodeModel` queues them.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { KnowledgeLogicalArea } from '@studio/contracts';
import { sanitizeJiraText } from '../jira/text.ts';
import { sha256 } from './adapter.ts';

export const CODEGEN_PROMPT_VERSION = '1';

export const CODE_DOC_KINDS = [
  'overview',
  'business-rules',
  'api-contracts',
  'dependencies',
  'validations',
  'error-handling',
  'test-scenarios',
] as const;
export type CodeDocKind = (typeof CODE_DOC_KINDS)[number];

export const CODE_DOC_TITLES: Record<CodeDocKind, string> = {
  overview: 'Genel bakış',
  'business-rules': 'İş kuralları',
  'api-contracts': 'API sözleşmeleri',
  dependencies: 'Bağımlılıklar',
  validations: 'Doğrulamalar',
  'error-handling': 'Hata yönetimi',
  'test-scenarios': 'Test senaryoları',
};

export const CODE_DOC_AREAS: Record<CodeDocKind, KnowledgeLogicalArea> = {
  overview: 'architecture',
  'business-rules': 'business_rules',
  'api-contracts': 'architecture',
  dependencies: 'architecture',
  validations: 'business_rules',
  'error-handling': 'architecture',
  'test-scenarios': 'qa_standards',
};

/* ------------------------------------------------------------- services */

export const CODE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.kt',
  '.kts',
  '.java',
  '.scala',
  '.go',
  '.py',
  '.rb',
  '.php',
  '.cs',
  '.swift',
  '.rs',
  '.groovy',
  '.sql',
  // Single-file components: the screens of a Vue / Svelte front end live here.
  '.vue',
  '.svelte',
]);
export const MANIFEST_FILES = new Set([
  'package.json',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
  'pom.xml',
  'go.mod',
  'pyproject.toml',
  'requirements.txt',
  'Cargo.toml',
  'Gemfile',
  'composer.json',
]);
const TEST_PATH =
  /(?:^|\/)(?:test|tests|__tests__|spec|specs|androidTest|testFixtures)\/|\.(?:test|spec)\.[a-z0-9]+$|(?:Test|Tests|Spec|IT)\.(?:kt|java|scala|cs|swift|groovy)$|_test\.(?:go|py)$|(?:^|\/)test_[^/]+\.py$/;

export const isTestPath = (p: string): boolean => TEST_PATH.test(p);

export interface ServiceFile {
  path: string;
  object: string;
  size: number;
}

export interface Service {
  /** Short name (path segment of the document id). */
  name: string;
  /** Directory relative to the repository ('' = the repository itself). */
  dir: string;
  manifests: ServiceFile[];
  code: ServiceFile[];
  tests: ServiceFile[];
  readme: ServiceFile | null;
  /** Direct documents other than README/CHANGELOG/LICENSE (Markdown, OpenAPI, test spec). */
  docCount: number;
}

const NAME_SAFE = (raw: string): string =>
  raw
    .toLowerCase()
    .replace(/^@[^/]+\//, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 60) || 'service';

/** `favorites-service` → `favorites`. */
export const domainOf = (service: string): string =>
  service.replace(/[-_](?:service|svc|api|app|backend|server)$/i, '') || service;

const README = /^readme(?:\.[a-z]+)?$/i;
const NOT_SERVICE_DOC =
  /^(?:readme|changelog|license|licence|contributing|code_of_conduct|security)(?:\.[a-z]+)?$/i;

/**
 * Services of a repository: every directory holding a build manifest; the repository root is one
 * when it has a manifest or nothing else is found. A file belongs to the deepest service above
 * it. `files` are the already-allowed blobs (exclusions applied); `docs` the direct documents.
 */
export function detectServices(
  files: readonly ServiceFile[],
  docs: readonly string[],
  collection: string,
  /** Extensions counted as code besides `CODE_EXTENSIONS` (the detailed mode adds Razor views). */
  extraExtensions: ReadonlySet<string> = new Set(),
): Service[] {
  const isCode = (ext: string): boolean => CODE_EXTENSIONS.has(ext) || extraExtensions.has(ext);
  const dirOf = (p: string): string => path.posix.dirname(p).replace(/^\.$/, '');
  const dirs = new Set<string>();
  for (const file of files)
    if (MANIFEST_FILES.has(path.posix.basename(file.path))) dirs.add(dirOf(file.path));
  const under = (p: string): boolean => [...dirs].some((d) => d === '' || p.startsWith(`${d}/`));
  // Code outside every manifest directory (or no manifest at all) forms the root service.
  if (
    !dirs.has('') &&
    (dirs.size === 0 ||
      files.some((f) => isCode(path.posix.extname(f.path).toLowerCase()) && !under(f.path)))
  )
    dirs.add('');
  const ordered = [...dirs].sort((a, b) => b.length - a.length);
  const owner = (p: string): string => ordered.find((d) => d === '' || p.startsWith(`${d}/`)) ?? '';
  const used = new Set<string>();
  const services = new Map<string, Service>();
  for (const dir of [...dirs].sort()) {
    let name = NAME_SAFE(dir === '' ? collection : path.posix.basename(dir));
    for (let i = 2; used.has(name); i += 1)
      name = `${NAME_SAFE(dir === '' ? collection : path.posix.basename(dir))}-${i}`;
    used.add(name);
    services.set(dir, { name, dir, manifests: [], code: [], tests: [], readme: null, docCount: 0 });
  }
  for (const file of files) {
    const service = services.get(owner(file.path));
    if (!service) continue;
    const base = path.posix.basename(file.path);
    const ext = path.posix.extname(base).toLowerCase();
    if (MANIFEST_FILES.has(base) && dirOf(file.path) === service.dir) service.manifests.push(file);
    else if (README.test(base) && dirOf(file.path) === service.dir) service.readme = file;
    else if (isCode(ext)) (isTestPath(file.path) ? service.tests : service.code).push(file);
  }
  for (const doc of docs) {
    const service = services.get(owner(doc));
    if (service && !NOT_SERVICE_DOC.test(path.posix.basename(doc))) service.docCount += 1;
  }
  return [...services.values()];
}

/* ------------------------------------------------------------- excerpts */

export interface SourceText {
  path: string;
  text: string;
}

export interface ExcerptRef {
  path: string;
  start: number;
  end: number;
}

export interface Excerpts {
  /** Line-numbered blocks, in the order given to the model. */
  text: string;
  refs: ExcerptRef[];
  /** Files with a line the document's pattern matches (the files the document could be about). */
  matchedFiles: number;
  /** How many of those have at least one excerpt in `text`. */
  seenFiles: number;
}

/** Most characters of excerpts per document (~6k tokens; num_ctx 16k leaves room to answer). */
export const EXCERPT_BUDGET = 20_000;
/** The budget of a model with a large context (Claude); `STUDIO_KNOWLEDGE_CODEGEN_CLAUDE_EXCERPT_CHARS`. */
export const CLAUDE_EXCERPT_BUDGET = 120_000;
/**
 * Version of the selection below; part of the cache key. 2: files take turns (one window each per
 * round) instead of the file with most hits filling the budget alone, and `api-contracts` knows
 * ASP.NET attributes. Measured on four services (2026-12-25): at 20k the old selection left
 * 15–98 % of the matching excerpts out and showed 1–3 of 55–229 matching files.
 */
export const EXCERPT_SELECTION_VERSION = 2;

export const KIND_PATTERNS: Record<Exclude<CodeDocKind, 'overview'>, RegExp> = {
  'business-rules':
    /\b(?:rule|kural|limit|max|min|must|cannot|only|allowed|exceed|throw|status|state|published|policy|quota|count|if\s*\()|>=|<=/i,
  'api-contracts':
    /(?:router\.|app\.(?:get|post|put|patch|delete)|\.(?:get|post|put|patch|delete)\(\s*['"`/]|@(?:Get|Post|Put|Delete|Patch|Request)Mapping|@RestController|@Controller|@(?:GET|POST|PUT|DELETE|Path)\b|res\.status|\.status\(\d|\.json\(|HttpStatus|endpoint|route|\[(?:Http(?:Get|Post|Put|Delete|Patch|Head|Options)|Route|RoutePrefix|AcceptVerbs|ApiController|Authorize|AllowAnonymous)\b|:\s*(?:Api)?Controller(?:Base)?\b|\b(?:IActionResult|ActionResult|IHttpActionResult|JsonResult)\b)/i,
  dependencies:
    /^\s*(?:import|from\s+\S+\s+import|require\(|using\s|use\s)|new\s+[A-Z]\w*(?:Client|Pool|Repository|Template)\b|fetch\(|axios|process\.env|System\.getenv|@Value|baseUrl|TIMEOUT|RETRIES|SELECT |INSERT |UPDATE |DELETE FROM/i,
  validations:
    /(?:\bz\.|zod|schema|valid|@Valid|@NotNull|@NotBlank|@Size|@Min|@Max|@Pattern|\.min\(|\.max\(|\.int\(|\.positive\(|\.trim\(|\.default\(|regex|assert|require\(|check|\.parse\(|coerce)/i,
  'error-handling':
    /(?:throw|catch|Error\b|Exception|reject|status\(\s*[45]\d\d|\b[45]\d\d\b|retry|RETRIES|timeout|TIMEOUT|fallback|errorHandler|@ExceptionHandler|console\.error|logger\.error)/,
  'test-scenarios':
    /(?:describe\(|\bit\(|test\(|@Test|Scenario|expect\(|assert|should|rejects|toThrow)/,
};

export const DECLARATION =
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+|data\s+|public\s+|private\s+|internal\s+)*(?:class|interface|enum|object|function|fun|def|type|const\s+\w+\s*=\s*(?:new|\(|async))\b/;
const ENTRY = /(?:^|\/)(?:index|main|app|server|application|Application|Main)\.[a-z]+$/i;
/** Files that declare HTTP endpoints: first in line for `api-contracts`. */
const API_FILE = /(?:Controller|Endpoints?|Routes?|Router|RouteConfig|Resource|Handler)\.[a-z]+$/;

export function numbered(file: SourceText, start: number, end: number, lines: string[]): string {
  const body = lines
    .slice(start - 1, end)
    .map((line, i) => `${start + i}| ${line}`)
    .join('\n');
  return `--- ${file.path}:${start}-${end} ---\n${body}`;
}

/** Windows of `radius` lines around matching lines, merged. 1-based inclusive. */
export function windows(
  lines: string[],
  match: (line: string) => boolean,
  radius: number,
): [number, number][] {
  const out: [number, number][] = [];
  lines.forEach((line, index) => {
    if (!match(line)) return;
    const start = Math.max(1, index + 1 - radius);
    const end = Math.min(lines.length, index + 1 + radius);
    const last = out[out.length - 1];
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else out.push([start, end]);
  });
  return out;
}

class Budget {
  readonly blocks: string[] = [];
  readonly refs: ExcerptRef[] = [];
  used = 0;
  readonly max: number;
  constructor(max: number) {
    this.max = max;
  }

  add(file: SourceText, lines: string[], start: number, end: number): boolean {
    let last = end;
    let block = numbered(file, start, last, lines);
    while (this.used + block.length > this.max && last > start) {
      last = start + Math.floor((last - start) / 2);
      block = numbered(file, start, last, lines);
    }
    if (this.used + block.length > this.max) return false;
    this.blocks.push(block);
    this.refs.push({ path: file.path, start, end: last });
    this.used += block.length + 2;
    return true;
  }
}

/**
 * Excerpts around the lines `pattern` matches. Files take turns: each round gives every matching
 * file its next window (files with most hits first, `prefer`red paths before them), so one large
 * file cannot fill the budget alone. A window that does not fit is skipped, not cut, unless it is
 * the very first one. Blocks are emitted grouped by file, in line order.
 */
function addMatches(
  budget: Budget,
  files: SourceText[],
  pattern: RegExp,
  radius: number,
  prefer?: RegExp,
): { matched: number; seen: number } {
  const rank = (p: string): number => (prefer?.test(p) ? 0 : 1);
  const scored = files
    .map((file) => {
      const lines = file.text.split('\n');
      const spans = windows(lines, (line) => pattern.test(line), radius);
      const hits = lines.filter((line) => pattern.test(line)).length;
      return { file, lines, spans, hits, taken: [] as [number, number][] };
    })
    .filter((s) => s.spans.length > 0)
    .sort(
      (a, b) =>
        rank(a.file.path) - rank(b.file.path) ||
        b.hits - a.hits ||
        a.file.path.localeCompare(b.file.path),
    );
  let used = budget.used;
  const size = (s: (typeof scored)[number], start: number, end: number): number =>
    numbered(s.file, start, end, s.lines).length + 2;
  const rounds = scored.reduce((n, s) => Math.max(n, s.spans.length), 0);
  for (let round = 0; round < rounds && used < budget.max; round += 1) {
    for (const s of scored) {
      const span = s.spans[round];
      if (!span) continue;
      const start = span[0];
      let end = span[1];
      let length = size(s, start, end);
      // Only the first window of all may be cut to fit (a single huge match must not leave the
      // document empty); later ones are skipped whole.
      while (used === budget.used && used + length > budget.max && end > start) {
        end = start + Math.floor((end - start) / 2);
        length = size(s, start, end);
      }
      if (used + length > budget.max) continue;
      s.taken.push([start, end]);
      used += length;
    }
  }
  let seen = 0;
  for (const s of scored) {
    if (s.taken.length === 0) continue;
    seen += 1;
    for (const [start, end] of s.taken.sort((x, y) => x[0] - y[0])) {
      budget.blocks.push(numbered(s.file, start, end, s.lines));
      budget.refs.push({ path: s.file.path, start, end });
    }
  }
  budget.used = used;
  return { matched: scored.length, seen };
}

export interface ServiceTexts {
  manifests: SourceText[];
  code: SourceText[];
  tests: SourceText[];
  readme: SourceText | null;
  /** Every file path of the service (names only), for the overview. */
  paths: string[];
}

/** The excerpts a document of `kind` is written from. Deterministic. */
export function selectExcerpts(
  kind: CodeDocKind,
  texts: ServiceTexts,
  max = EXCERPT_BUDGET,
): Excerpts {
  const budget = new Budget(max);
  const whole = (file: SourceText, limit: number): void => {
    const lines = file.text.split('\n');
    budget.add(file, lines, 1, Math.min(lines.length, limit));
  };
  let cover: { matched: number; seen: number };
  switch (kind) {
    case 'overview': {
      const tree = texts.paths.slice(0, 150).join('\n');
      budget.blocks.push(`--- dosya listesi (yalnız adlar) ---\n${tree}`);
      budget.used += tree.length + 40;
      if (texts.readme) whole(texts.readme, 60);
      for (const manifest of texts.manifests) whole(manifest, 60);
      for (const file of texts.code.filter((f) => ENTRY.test(f.path))) whole(file, 60);
      cover = addMatches(budget, texts.code, DECLARATION, 2);
      break;
    }
    case 'dependencies':
      for (const manifest of texts.manifests) whole(manifest, 120);
      cover = addMatches(budget, texts.code, KIND_PATTERNS.dependencies, 1);
      break;
    case 'test-scenarios': {
      const tests = new Budget(Math.floor(max * 0.65));
      cover = addMatches(tests, texts.tests, KIND_PATTERNS['test-scenarios'], 3);
      budget.blocks.push(...tests.blocks);
      budget.refs.push(...tests.refs);
      budget.used = tests.used;
      if (tests.refs.length > 0) addMatches(budget, texts.code, KIND_PATTERNS['business-rules'], 2);
      break;
    }
    case 'api-contracts':
      cover = addMatches(budget, texts.code, KIND_PATTERNS[kind], 4, API_FILE);
      break;
    default:
      cover = addMatches(budget, texts.code, KIND_PATTERNS[kind], 3);
  }
  return {
    text: budget.blocks.join('\n\n'),
    refs: budget.refs,
    matchedFiles: cover.matched,
    seenFiles: cover.seen,
  };
}

/**
 * The closing section of a generated document: how much of the service the model was shown. A
 * reader must be able to tell "the rule is not in the code" from "the file was not shown".
 */
export function coverageNote(excerpts: Excerpts, budget: number): string {
  if (excerpts.matchedFiles === 0) return '';
  const all = excerpts.seenFiles >= excerpts.matchedFiles;
  return [
    '## Kapsam',
    '',
    all
      ? `Konuyla eşleşen ${excerpts.matchedFiles} kaynak dosyanın hepsinden alıntı görüldü (alıntı bütçesi ${budget} karakter; her dosyanın tamamı değil, eşleşen satırların çevresi).`
      : `Konuyla eşleşen ${excerpts.matchedFiles} kaynak dosyanın ${excerpts.seenFiles} tanesinden alıntı görüldü (alıntı bütçesi ${budget} karakter). Görülmeyen ${excerpts.matchedFiles - excerpts.seenFiles} dosyadaki içerik bu belgede YOKTUR; "kodda görülmedi" ifadesi yalnız görülen alıntılar için geçerlidir.`,
  ].join('\n');
}

/** Masks secrets line by line (line numbers stay right). The local model never needs a value. */
export function maskCodeSecrets(text: string): string {
  return text
    .split('\n')
    .map((line) =>
      line.trim() === '' ? line : sanitizeJiraText(line, 4000, { personalData: false }).text,
    )
    .join('\n');
}

/* --------------------------------------------------------------- prompts */

export const CODEGEN_SYSTEM = `You write internal technical documentation for a QA team from source-code excerpts.
Rules:
- Use ONLY facts visible in the excerpts. Do not guess. Never invent endpoints, fields, numbers, error codes, class names or behaviour. If the excerpts do not show something, write "Kodda görülmedi".
- After each statement cite its source as (path:line) or (path:start-end), using the line numbers printed at the start of each excerpt line.
- Write in Turkish. Keep identifiers, file paths, HTTP methods, status codes and error codes exactly as in the code.
- Output Markdown only. Start directly with a "##" section heading. No top-level "#" title, no preamble, no closing remarks, no code fence around the whole answer.
- Be concise and precise: a QA engineer must be able to derive test cases from it.`;

const TASKS: Record<CodeDocKind, string> = {
  overview:
    'Describe the service: purpose, main components (files/classes and what each does), data storage, external systems, configuration (environment variables) and entry point. Sections: "## Amaç", "## Bileşenler", "## Veri ve dış sistemler", "## Yapılandırma".',
  'business-rules':
    'List the business rules the code enforces as a numbered list. For each: the rule, its condition, what happens when it is violated (error class, HTTP status, error code) and the source. Only domain rules, not technical plumbing. Section "## Kurallar"; anything unclear goes under "## Belirsiz noktalar".',
  'api-contracts':
    'Document the HTTP endpoints implemented in the code: method, path, inputs (path/query/header/body with their constraints), success response (status and body) and error responses (status and code). One "###" subsection per endpoint, with a table of inputs and a list of responses, under "## Uç noktaları".',
  dependencies:
    'Document the dependencies: libraries from the manifest and what they are used for, other services called (with timeouts and retries), databases and tables, environment variables. Sections: "## Kütüphaneler", "## Diğer servisler", "## Veri depoları", "## Ortam değişkenleri".',
  validations:
    'Document the input validations: for each input the rule (type, range, length, default, transformation) and the result when it fails. A table with the columns Girdi | Kural | İhlalde sonuç | Kaynak, under "## Doğrulamalar".',
  'error-handling':
    'Document error handling: error classes, HTTP status, error code, message, where they are thrown, retries, timeouts and fallbacks, and how unexpected errors are handled. A table Hata | HTTP | Kod | Ne zaman | Kaynak, then notes. Sections: "## Hatalar", "## Yeniden deneme ve zaman aşımı", "## Beklenmeyen hatalar".',
  'test-scenarios':
    'List the scenarios the existing tests cover, one line each (Given / When / Then, with the source). Then, under "## Önerilen senaryolar (doğrulanmadı)", list important behaviour visible in the code excerpts that these tests do not cover. Sections: "## Mevcut testler", "## Önerilen senaryolar (doğrulanmadı)".',
};

export function codegenPrompt(input: {
  kind: CodeDocKind;
  service: string;
  repository: string;
  excerpts: string;
}): string {
  return [
    `Service: ${input.service}`,
    `Repository: ${input.repository}`,
    `Document: ${CODE_DOC_TITLES[input.kind]}`,
    `Task: ${TASKS[input.kind]}`,
    '',
    'Excerpts (each line starts with its line number):',
    '',
    input.excerpts,
  ].join('\n');
}

/** What a kind says when its excerpts are empty (no model call). */
export const EMPTY_BODIES: Record<CodeDocKind, string> = {
  overview: '## Amaç\n\nKodda görülmedi: serviste okunabilir kaynak dosyası yok.',
  'business-rules': '## Kurallar\n\nKodda görülmedi: iş kuralı içeren satır bulunmadı.',
  'api-contracts': '## Uç noktaları\n\nKodda görülmedi: HTTP ucu tanımlayan satır bulunmadı.',
  dependencies: '## Kütüphaneler\n\nKodda görülmedi: bağımlılık bildirimi bulunmadı.',
  validations: '## Doğrulamalar\n\nKodda görülmedi: girdi doğrulaması bulunmadı.',
  'error-handling': '## Hatalar\n\nKodda görülmedi: hata işleyen satır bulunmadı.',
  'test-scenarios': '## Mevcut testler\n\nKodda görülmedi: bu serviste test dosyası yok.',
};

/* ---------------------------------------------------------- post-process */

const REF = /([A-Za-z0-9_][A-Za-z0-9_./-]*\.[A-Za-z0-9]+):(\d+)(?:\s*[-–]\s*(\d+))?/g;

/**
 * Cleans the model's answer (fences, a stray `#` title, thinking blocks) and checks every
 * `path:line` citation against the excerpts. A citation outside them is marked
 * "(doğrulanamadı)". A shortened path counts when it is the end of exactly one excerpt path.
 */
export function postProcess(
  raw: string,
  refs: readonly ExcerptRef[],
  /**
   * `spanning` (the detailed mode): a range whose first and last line are both excerpt lines of the
   * file is accepted even when lines between them were not shown (it runs over two windows).
   */
  options: { spanning?: boolean } = {},
): { body: string; checked: number; invalid: number } {
  let text = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fenced = /^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i.exec(text);
  if (fenced) text = fenced[1]!.trim();
  text = text.replace(/^#(?=\s)/gm, '##');
  let checked = 0;
  let invalid = 0;
  // K-317: Claude often cites a file by a shorter path (`Foo.kt:12`). A citation names an
  // excerpt file when it is that path, or the end of exactly one excerpt path (on a `/`).
  const paths = [...new Set(refs.map((r) => r.path))];
  const resolve = (file: string): string | null => {
    if (paths.includes(file)) return file;
    const found = paths.filter((p) => p.endsWith(`/${file}`));
    return found.length === 1 ? found[0]! : null;
  };
  text = text.replace(REF, (whole, cited: string, a: string, b: string | undefined) => {
    checked += 1;
    const start = Number(a);
    const end = b ? Number(b) : start;
    const file = resolve(cited);
    const shown = (line: number): boolean =>
      refs.some((r) => r.path === file && line >= r.start && line <= r.end);
    const ok =
      refs.some((r) => r.path === file && start >= r.start && end <= r.end && start <= end) ||
      (options.spanning === true && start <= end && shown(start) && shown(end));
    if (ok) return whole;
    invalid += 1;
    return `${whole} (doğrulanamadı)`;
  });
  return { body: text, checked, invalid };
}

/* ------------------------------------------------------------ provenance */

export interface Provenance {
  repository: string;
  commit: string;
  sourceFiles: string[];
  sourceRefs: string[];
  domain: string | null;
  generatedAt: string;
  generator: string | null;
  verification: 'source' | 'unverified';
}

const LIST_MAX = 40;
const listText = (items: string[]): string =>
  items.length === 0
    ? '—'
    : items.length > LIST_MAX
      ? `${items.slice(0, LIST_MAX).join(', ')} … (+${items.length - LIST_MAX})`
      : items.join(', ');

/** The provenance block every Git document starts with (7.3 §5). */
export function provenanceBlock(p: Provenance): string {
  return [
    '## Kaynak bilgisi',
    '',
    `- Repository: ${p.repository}`,
    `- Commit: ${p.commit}`,
    `- Source file${p.sourceFiles.length === 1 ? '' : 's'}: ${listText(p.sourceFiles)}`,
    `- Source references: ${listText(p.sourceRefs)}`,
    `- Domain: ${p.domain ?? '—'}`,
    `- Generated: ${p.generatedAt}`,
    ...(p.generator ? [`- Generator: ${p.generator}`] : []),
    `- Verification status: ${p.verification}`,
  ].join('\n');
}

/** Hindsight metadata of the same provenance (`FetchedMeta.extra`). */
export function provenanceMetadata(p: Provenance): Record<string, string> {
  return {
    repository: p.repository,
    source_files: listText(p.sourceFiles),
    source_refs: listText(p.sourceRefs),
    generated_at: p.generatedAt,
    ...(p.generator ? { generator: p.generator } : {}),
    verification_status: p.verification,
  };
}

/* ----------------------------------------------------------------- cache */

export interface CachedDoc {
  v: 1;
  key: string;
  kind: CodeDocKind;
  service: string;
  model: string;
  /** K-317: who wrote it; absent = `ollama` (every document written before K-317). */
  backend?: CodeModelBackend;
  /** K-317: the provenance label it was written under; absent = `<model> (yerel, Ollama)`. */
  label?: string;
  /** HEAD when it was generated (the files have not changed since: they are in the key). */
  commit: string;
  generatedAt: string;
  durationMs: number;
  sourceFiles: string[];
  sourceRefs: string[];
  body: string;
  refsChecked: number;
  refsInvalid: number;
  /** Detailed mode (`codegen-detail.ts`): what the rendered pages need besides the body. */
  detail?: CachedDetail;
}

/** The detailed-mode part of a cached document. */
export interface CachedDetail {
  /** 0 = the kind's top document (the only one, or the summary of the parts); n = part n. */
  unit: number;
  /** Parts the kind was split into when this was written (0: nothing matched). */
  parts: number;
  /** Short label of what the unit covers (first … last file), for the title. */
  label: string;
  /** The closing "## Kapsam" section (without the page line). */
  coverage: string;
  /** Characters of excerpts (a part) or of part documents (a summary) the model was given. */
  inputChars: number;
  /** Model calls it took (a summary over many parts is written in rounds). */
  calls: number;
}

export function codegenKey(input: {
  model: string;
  kind: CodeDocKind;
  service: Pick<Service, 'name' | 'dir' | 'manifests' | 'code' | 'tests' | 'readme'>;
  /** Excerpt budget of the writing model (default: the local model's). */
  budget?: number;
}): string {
  const s = input.service;
  const files = [...s.manifests, ...s.code, ...s.tests, ...(s.readme ? [s.readme] : [])]
    .map((f) => `${f.path}\0${f.object}`)
    .sort();
  return sha256(
    JSON.stringify([
      CODEGEN_PROMPT_VERSION,
      input.budget ?? EXCERPT_BUDGET,
      input.model,
      input.kind,
      s.name,
      s.dir,
      files,
      `selection:${EXCERPT_SELECTION_VERSION}`,
    ]),
  );
}

/**
 * Generated documents by key: `<dataDir>/knowledge/codegen/<key>.json` (0600, directory 0700;
 * Studio's own storage, never the source repository). Without a directory (tests), in memory.
 */
export class CodegenCache {
  readonly #dir: string | null;
  readonly #memory = new Map<string, CachedDoc>();

  constructor(dir: string | null) {
    this.#dir = dir;
  }

  get(key: string): CachedDoc | null {
    if (!/^[0-9a-f]{64}$/.test(key)) return null;
    const hit = this.#memory.get(key);
    if (hit) return hit;
    if (this.#dir === null) return null;
    try {
      const doc = JSON.parse(
        readFileSync(path.join(this.#dir, `${key}.json`), 'utf8'),
      ) as CachedDoc;
      if (doc.v !== 1 || doc.key !== key || typeof doc.body !== 'string') return null;
      this.#memory.set(key, doc);
      return doc;
    } catch {
      return null;
    }
  }

  put(doc: CachedDoc): void {
    this.#memory.set(doc.key, doc);
    if (this.#dir === null) return;
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    const file = path.join(this.#dir, `${doc.key}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(doc), { mode: 0o600 });
    renameSync(tmp, file);
  }
}

/* ----------------------------------------------------------------- model */

export type CodeModelBackend = 'ollama' | 'claude';

/** The model that writes code-derived documents. Tests inject a stub. */
export interface CodeModel {
  /** Shown in the provenance (`gemma3:12b (yerel, Ollama)`). */
  readonly label: string;
  readonly model: string;
  /** K-317: absent = `ollama`. */
  readonly backend?: CodeModelBackend;
  /** Most characters of excerpts this model is given per document; absent = `EXCERPT_BUDGET`. */
  readonly excerptBudget?: number;
  generate(input: { system: string; prompt: string }, signal: AbortSignal): Promise<string>;
}

/**
 * The model part of the cache key: the bare model name for Ollama (the pre-K-317 formula, so the
 * documents already generated keep their keys), `claude:<model>` for Claude.
 */
export const cacheModelId = (model: Pick<CodeModel, 'model' | 'backend'>): string =>
  (model.backend ?? 'ollama') === 'ollama' ? model.model : `${model.backend}:${model.model}`;

/** The provenance label of a cached document (older entries carry none: Ollama). */
export const cachedLabel = (doc: CachedDoc): string => doc.label ?? `${doc.model} (yerel, Ollama)`;

/** The note under a generated document's title, by who wrote it. */
export const GENERATED_NOTE: Record<CodeModelBackend, string> = {
  ollama: '> Koddan yerel modelle üretildi; doğrulanmadı. Kodla çelişirse kod geçerlidir.',
  claude:
    '> Koddan Claude ile üretildi (sahibi kararı K-317); doğrulanmadı. Kodla çelişirse kod geçerlidir.',
};

export class CodegenError extends Error {
  override name = 'CodegenError';
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** Context the host's gemma3:12b is loaded with: the same, so no reload under other users. */
export const OLLAMA_NUM_CTX = 16_384;
const ANSWER_MAX_BYTES = 1024 * 1024;

/**
 * Host Ollama `/api/chat`, non-streaming, loopback only (the URL is checked in config). One
 * generation at a time; low temperature and a fixed seed. No content in errors or logs.
 */
export class OllamaCodeModel implements CodeModel {
  readonly model: string;
  readonly label: string;
  readonly backend = 'ollama' as const;
  readonly #url: string;
  readonly #timeoutMs: number;
  readonly #fetch: FetchLike;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: { url: string; model: string; timeoutMs: number; fetch?: FetchLike }) {
    const url = new URL(options.url);
    if (!/^(?:127\.\d+\.\d+\.\d+|localhost|\[::1\])$/.test(url.hostname))
      throw new Error('the code model must be on loopback');
    this.#url = url.origin;
    this.model = options.model;
    this.label = `${options.model} (yerel, Ollama)`;
    this.#timeoutMs = options.timeoutMs;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
  }

  generate(input: { system: string; prompt: string }, signal: AbortSignal): Promise<string> {
    const run = this.#queue.then(() => this.#call(input, signal));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #call(input: { system: string; prompt: string }, signal: AbortSignal): Promise<string> {
    if (signal.aborted) throw new CodegenError('aborted');
    let res: Response;
    try {
      res = await this.#fetch(`${this.#url}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.#timeoutMs)]),
        body: JSON.stringify({
          model: this.model,
          stream: false,
          messages: [
            { role: 'system', content: input.system },
            { role: 'user', content: input.prompt },
          ],
          options: { temperature: 0.2, seed: 7, num_ctx: OLLAMA_NUM_CTX, num_predict: 1800 },
        }),
      });
    } catch {
      throw new CodegenError('model_unreachable');
    }
    if (!res.ok) throw new CodegenError(`model_status_${res.status}`);
    const raw = await res.text();
    if (raw.length > ANSWER_MAX_BYTES) throw new CodegenError('model_answer_too_large');
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new CodegenError('model_bad_answer');
    }
    const content = (body as { message?: { content?: unknown } }).message?.content;
    if (typeof content !== 'string') throw new CodegenError('model_bad_answer');
    return content;
  }
}
