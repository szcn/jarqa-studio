/**
 * Detailed mode of the code-derived documents (source option `codeDetail`; owner, 2026-12-27).
 *
 * The plain mode (`codegen.ts`) writes ONE concise document per kind from as many excerpts as fit
 * the budget; in a large area most matching files are never shown and the document says so in its
 * "## Kapsam" section. The detailed mode never leaves a matching line out:
 *
 * 1. **Split until it fits** (`planDetail`): every line the kind's pattern matches, with its
 *    surroundings, is a block; blocks are packed, in path order, into parts no larger than the part
 *    budget. Nothing is dropped: a file larger than a part is sliced across parts. So every part
 *    document has seen ALL the matching lines of its own files.
 * 2. **Part + merge**: each part gets an exhaustive document (`<kind>/<NN>.md`; "every rule /
 *    validation / error / endpoint, one entry each", not "concise"). With more than one part the
 *    kind's top document (`<kind>.md`) is a summary written from the part documents.
 * 3. **Pages** (`paginate`): an agent is given at most 12 000 characters of a document
 *    (`AGENT_DOCUMENT_MAX`), so no rendered document is longer: a long answer continues in
 *    `….p2.md`, `….p3.md` …, split between entries, with its headings and table header repeated.
 *
 * Pure (no I/O); `git.ts` reads the files, calls the model and keeps the cache.
 */
import path from 'node:path';
import { sha256 } from './adapter.ts';
import { CODE_DOC_TITLES, DECLARATION, KIND_PATTERNS, numbered, windows } from './codegen.ts';
import type { CodeDocKind, ExcerptRef, ServiceTexts, SourceText } from './codegen.ts';

/** Part of every detailed cache key: patterns, packing, prompts and page layout. */
export const DETAIL_VERSION = 1;
/**
 * Most characters of one rendered document. `AGENT_DOCUMENT_MAX` (12 000) less a margin: the sync
 * engine may still mask a secret in the text, which can lengthen it slightly.
 */
export const DETAIL_DOC_CHARS = 11_600;
/** Most characters of excerpts per part; `STUDIO_KNOWLEDGE_CODEGEN_PART_CHARS`. */
export const DETAIL_PART_BUDGET = 60_000;
/** Most characters of part documents one summary call is given; more is summarised in rounds. */
export const DETAIL_SUMMARY_INPUT = 240_000;
/** A code file up to this size is read in the detailed mode (the plain mode stops at 96 000). */
export const DETAIL_FILE_BYTES_MAX = 1024 * 1024;
/** Counted as code only in the detailed mode: server-side views carry rules and form fields. */
export const DETAIL_EXTENSIONS: ReadonlySet<string> = new Set([
  '.cshtml',
  '.razor',
  '.aspx',
  '.ascx',
]);

/* --------------------------------------------------------------- patterns */

/**
 * Lines that only declare (an auto-property, a `using`, a namespace): a word like `Status`,
 * `Count` or `IsValid` in them is a name, not a rule, a validation or an error.
 */
const PLAIN_DECLARATION =
  /\{\s*get;\s*(?:(?:private|protected|internal)\s+)?(?:set|init);\s*\}|^\s*(?:using\s+[\w.]+(?:\s*=\s*[\w.<>, ]+)?;|namespace\s+[\w.]+)\s*\{?\s*$/;

/** What the plain patterns miss in C# / Razor code. */
const EXTRA: Partial<Record<CodeDocKind, RegExp>> = {
  validations:
    /\[(?:Required|StringLength|MaxLength|MinLength|Range|RegularExpression|EmailAddress|Compare|Phone|CreditCard|Url|Remote)\b|RuleFor\(|\.(?:NotEmpty|NotNull|Length|Matches|GreaterThan|LessThan|InclusiveBetween|Must)\(|ModelState|IsNullOrEmpty|IsNullOrWhiteSpace|\.HasValue\b|TryParse|\b(?:maxlength|minlength|required|data-val[\w-]*)\b/,
  'api-contracts':
    /Url\.(?:Action|RouteUrl)|BeginForm|ActionLink|\$\.(?:ajax|get|post|getJSON)\b|Map(?:Http)?Route\(|\[(?:From(?:Body|Uri|Query|Route)|ValidateAntiForgeryToken|OutputCache|ResponseType)\b/,
  dependencies:
    /\breadonly\s+I[A-Z]\w*|AppSettings\[|ConfigurationManager|\b(?:Get|Post|Put|Delete|Send)Async\(|\b(?:Publish|Enqueue|Schedule)\w*\(|\.(?:ToTable|HasColumnName|HasKey|HasRequired|HasOptional|HasMany|WithMany|HasForeignKey|MapToStoredProcedures)\(|\b(?:SqlQuery|ExecuteSqlCommand|FromSql)\w*\(|\b(?:FROM|JOIN|EXEC)\s+\[?\w|\[dbo\]/,
  'test-scenarios':
    /\[(?:Test|TestCase|TestMethod|Fact|Theory|InlineData|SetUp|TestFixture|TestClass)\b|\bAssert\.|\.Should\(|\.Verify\(/,
  'error-handling':
    /AddModelError|\bErrorCodes?\b|\bErrorMessage\b|\bIsSuccess\b|HttpStatusCode|\bStatusCode\b|\.Fail(?:ure)?\(/,
};

/** C# type and member declarations, Razor directives, enum members: what a file IS. */
const CS_TYPE =
  /^\s*(?:(?:public|internal|protected|private|static|sealed|abstract|partial)\s+)*(?:class|interface|enum|struct|record)\s+[A-Z_]\w*/;
const CS_MEMBER = /^\s*(?:public|internal|protected)\s+[^=;(]*\(/;
const CS_PROPERTY = /^\s*public\s+[^=;(]+\{\s*(?:get|set)\b/;
const CS_CONST = /^\s*(?:public|internal)\s+(?:const|static\s+readonly)\s/;
const ENUM_MEMBER = /^\s*[A-Z]\w*\s*(?:=\s*-?(?:0x[0-9a-fA-F]+|\d+))?\s*,?\s*(?:\/\/.*)?$/;
/** `/// <summary>` blocks say what a member is for. */
const DOC_COMMENT = /^\s*\/\/\//;
const RAZOR =
  /^\s*@(?:model|inherits|section|helper|functions)\b|\bLayout\s*=|Html\.(?:Render)?Partial\(/;

/**
 * A line that opens a type or a member (any visibility; also `name(args) {` of a JS / TS class):
 * the "owner" of the lines below it.
 */
const MEMBER =
  /^\s*(?:(?:public|private|protected|internal|static|async|override|virtual|sealed|abstract|new|export|default)\s+)+[^=;(]*\(|^\s*(?:async\s+)?(?!(?:if|for|foreach|while|switch|catch|using|lock|else|return|function)\b)[A-Za-z_$][\w$]*\s*\([^;]*\)\s*(?::\s*[^={]+)?\{\s*$/;
const isOwner = (line: string): boolean =>
  CS_TYPE.test(line) || DECLARATION.test(line) || MEMBER.test(line);
const ATTRIBUTE = /^\s*\[[^\]]+\]\s*$/;
/** How far above a window its owner is looked for. */
const OWNER_REACH = 600;

/**
 * Adds to each window the line that declares the member it lies in (with the attributes directly
 * above it), like the function name in a diff hunk header: a rule is useless to a tester without
 * the method it belongs to. Windows stay sorted and merged.
 */
export function withOwners(lines: string[], spans: [number, number][]): [number, number][] {
  const all: [number, number][] = spans.map(([a, b]) => [a, b]);
  const covered = (n: number): boolean => spans.some(([a, b]) => n >= a && n <= b);
  for (const [start] of spans) {
    for (let n = start - 1; n >= Math.max(1, start - OWNER_REACH); n -= 1) {
      if (!isOwner(lines[n - 1]!)) continue;
      if (!covered(n)) {
        let first = n;
        while (first > 1 && n - first < 4 && ATTRIBUTE.test(lines[first - 2]!)) first -= 1;
        all.push([first, n]);
      }
      break;
    }
  }
  all.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const out: [number, number][] = [];
  for (const span of all) {
    const last = out[out.length - 1];
    if (last && span[0] <= last[1] + 1) last[1] = Math.max(last[1], span[1]);
    else out.push([span[0], span[1]]);
  }
  return out;
}

interface KindSpec {
  from: 'code' | 'tests';
  radius: number;
  match: (line: string) => boolean;
  /** Show the declaring line of the member each window lies in. */
  owners: boolean;
}

const either =
  (kind: Exclude<CodeDocKind, 'overview'>, plainDeclarations: boolean) =>
  (line: string): boolean => {
    if (!plainDeclarations && PLAIN_DECLARATION.test(line)) return false;
    return KIND_PATTERNS[kind].test(line) || (EXTRA[kind]?.test(line) ?? false);
  };

const SPECS: Record<CodeDocKind, KindSpec> = {
  overview: {
    from: 'code',
    radius: 1,
    owners: false,
    match: (line) =>
      DECLARATION.test(line) ||
      CS_TYPE.test(line) ||
      CS_MEMBER.test(line) ||
      CS_PROPERTY.test(line) ||
      CS_CONST.test(line) ||
      ENUM_MEMBER.test(line) ||
      RAZOR.test(line) ||
      DOC_COMMENT.test(line),
  },
  'business-rules': {
    from: 'code',
    radius: 5,
    owners: true,
    match: either('business-rules', false),
  },
  'api-contracts': { from: 'code', radius: 4, owners: true, match: either('api-contracts', true) },
  dependencies: { from: 'code', radius: 1, owners: true, match: either('dependencies', false) },
  validations: { from: 'code', radius: 5, owners: true, match: either('validations', false) },
  'error-handling': {
    from: 'code',
    radius: 5,
    owners: true,
    match: either('error-handling', false),
  },
  'test-scenarios': {
    from: 'tests',
    radius: 3,
    owners: true,
    match: either('test-scenarios', true),
  },
};

/* ------------------------------------------------------------------ parts */

export interface DetailPart {
  /** 1-based. */
  index: number;
  /** The excerpts given to the model (line-numbered blocks, grouped by file, in line order). */
  text: string;
  refs: ExcerptRef[];
  /** The files of this part, in path order. */
  files: string[];
  /** Files that continue in a neighbouring part (larger than one part). */
  sliced: string[];
}

export interface DetailPlan {
  kind: CodeDocKind;
  budget: number;
  parts: DetailPart[];
  /** Files with at least one matching line (each is in one part, or sliced over several). */
  matchedFiles: number;
}

interface Block {
  file: SourceText;
  start: number;
  end: number;
  text: string;
}

/** One window as blocks no larger than `budget` (cut between lines; a window is rarely that big). */
function blocksOf(
  file: SourceText,
  lines: string[],
  span: [number, number],
  budget: number,
): Block[] {
  const whole = numbered(file, span[0], span[1], lines);
  if (whole.length <= budget) return [{ file, start: span[0], end: span[1], text: whole }];
  const out: Block[] = [];
  let start = span[0];
  while (start <= span[1]) {
    let end = start;
    // Grow while the block fits; one overlong line still forms a block of its own.
    while (end < span[1] && numbered(file, start, end + 1, lines).length <= budget) end += 1;
    out.push({ file, start, end, text: numbered(file, start, end, lines) });
    start = end + 1;
  }
  return out;
}

const SEPARATOR = 2;

/**
 * Every matching line of the service for `kind`, packed into parts of at most `budget`
 * characters. Files stay whole when they fit a part; a directory is not split when the part is
 * already well filled. Deterministic: the same files give the same parts.
 */
export function planDetail(kind: CodeDocKind, texts: ServiceTexts, budget: number): DetailPlan {
  const spec = SPECS[kind];
  const groups: { path: string; blocks: Block[]; size: number }[] = [];
  const add = (file: SourceText, lines: string[], spans: [number, number][]): void => {
    const blocks = spans.flatMap((span) => blocksOf(file, lines, span, budget));
    if (blocks.length === 0) return;
    groups.push({
      path: file.path,
      blocks,
      size: blocks.reduce((n, b) => n + b.text.length + SEPARATOR, 0),
    });
  };
  if (kind === 'dependencies')
    for (const manifest of texts.manifests) {
      const lines = manifest.text.split('\n');
      add(manifest, lines, [[1, Math.min(lines.length, 120)]]);
    }
  const sources = [...(spec.from === 'tests' ? texts.tests : texts.code)].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  for (const file of sources) {
    const lines = file.text.split('\n');
    const spans = windows(lines, spec.match, spec.radius);
    add(file, lines, spec.owners ? withOwners(lines, spans) : spans);
  }

  const packed: Block[][] = [];
  let current: Block[] = [];
  let used = 0;
  let lastDir: string | null = null;
  const close = (): void => {
    if (current.length > 0) packed.push(current);
    current = [];
    used = 0;
  };
  for (const group of groups) {
    const dir = path.posix.dirname(group.path);
    if (used > 0 && used + group.size > budget) close();
    // A new directory starts a new part once the current one is well filled.
    else if (used >= budget * 0.6 && lastDir !== null && dir !== lastDir) close();
    lastDir = dir;
    if (group.size <= budget) {
      current.push(...group.blocks);
      used += group.size;
      continue;
    }
    // Larger than a part: sliced over as many parts as it takes.
    for (const block of group.blocks) {
      const size = block.text.length + SEPARATOR;
      if (used > 0 && used + size > budget) close();
      current.push(block);
      used += size;
    }
  }
  close();

  const partsOf = new Map<string, number>();
  for (const blocks of packed)
    for (const p of new Set(blocks.map((b) => b.file.path)))
      partsOf.set(p, (partsOf.get(p) ?? 0) + 1);
  const parts = packed.map((blocks, i): DetailPart => {
    const files = [...new Set(blocks.map((b) => b.file.path))];
    return {
      index: i + 1,
      text: blocks.map((b) => b.text).join('\n\n'),
      refs: blocks.map((b) => ({ path: b.file.path, start: b.start, end: b.end })),
      files,
      sliced: files.filter((p) => (partsOf.get(p) ?? 0) > 1),
    };
  });
  return { kind, budget, parts, matchedFiles: groups.length };
}

const stem = (file: string): string => path.posix.basename(file).replace(/\.[A-Za-z0-9]+$/, '');

/** `TicketService … TicketStateService`: what a part covers, for its title. */
export function partLabel(part: Pick<DetailPart, 'files'>): string {
  const first = part.files[0];
  const last = part.files[part.files.length - 1];
  if (first === undefined || last === undefined) return '';
  return first === last ? stem(first) : `${stem(first)} … ${stem(last)}`;
}

/* ------------------------------------------------------------------- keys */

interface KeyService {
  name: string;
  dir: string;
}

/** A part's cache key: the model, the kind and exactly the lines the part shows (by blob id). */
export function detailPartKey(input: {
  model: string;
  kind: CodeDocKind;
  service: KeyService;
  budget: number;
  part: Pick<DetailPart, 'refs'>;
  /** Blob id by path. */
  objects: ReadonlyMap<string, string>;
}): string {
  return sha256(
    JSON.stringify([
      'detail-part',
      DETAIL_VERSION,
      input.budget,
      input.model,
      input.kind,
      input.service.name,
      input.service.dir,
      input.part.refs.map(
        (r) => `${r.path}\0${input.objects.get(r.path) ?? ''}\0${r.start}-${r.end}`,
      ),
    ]),
  );
}

/** The key of a document written from other documents (a summary, or one round of it). */
export function detailMergeKey(input: {
  model: string;
  kind: CodeDocKind;
  service: KeyService;
  role: 'summary' | 'round';
  /** The keys of what it is written from, in order. */
  from: readonly string[];
}): string {
  return sha256(
    JSON.stringify([
      `detail-${input.role}`,
      DETAIL_VERSION,
      input.model,
      input.kind,
      input.service.name,
      input.service.dir,
      input.from,
    ]),
  );
}

/** The key of a kind nothing matched for (no model call; the fixed "Kodda görülmedi" body). */
export function detailEmptyKey(input: { kind: CodeDocKind; service: KeyService }): string {
  return sha256(
    JSON.stringify([
      'detail-empty',
      DETAIL_VERSION,
      input.kind,
      input.service.name,
      input.service.dir,
    ]),
  );
}

/**
 * What the sync engine compares to tell whether a page must be read again. The unit's key alone
 * while the coverage section is the one the unit was written with (so a bank written before this
 * rule keeps its hashes); the coverage's hash joins it once the area changed around an unchanged
 * unit (a file became readable, a part was added): the page is then read again, from the cache,
 * without a model call, and carries the coverage of the area as it is now.
 */
export function detailSourceHash(input: {
  key: string;
  page: number;
  /** The coverage stored with the written unit; null when the unit is not written yet. */
  written: string | null;
  /** The coverage of the unit now. */
  coverage: string;
}): string {
  const moved = input.written !== null && input.written !== input.coverage;
  const base = moved
    ? `gen:${input.key}:c${sha256(input.coverage).slice(0, 12)}`
    : `gen:${input.key}`;
  return input.page === 1 ? base : `${base}:p${input.page}`;
}

/* ---------------------------------------------------------------- prompts */

export const DETAIL_SYSTEM = `You write internal technical documentation for a QA team from source-code excerpts.
Rules:
- Use ONLY facts visible in the excerpts. Do not guess. Never invent endpoints, fields, numbers, error codes, class names or behaviour. If the excerpts do not show something, write "Kodda görülmedi".
- Be EXHAUSTIVE, not concise. List EVERY item the task asks for that is visible in the excerpts, one entry per item. Do not merge, sample, summarise or skip items, and never write "ve benzeri", "vb.", "etc." or "..." in place of items. Work through the excerpts file by file, top to bottom, so that nothing is left out. Length is not a problem: the answer is split into pages afterwards.
- Every entry stands on its own: it names the class and the method (or the field, the view) it is about and states the condition and the outcome with the exact values (numbers, enum members, messages, status codes).
- After each entry cite its source as (File.ext:line) or (File.ext:start-end), using the line numbers printed at the start of each excerpt line. Use the bare file name; add parent directories only when two excerpt files share a name.
- The excerpts are all the matching lines of the listed files, not the whole files (lines between two excerpts are not shown). Never state that something does not exist in the code.
- No filler. When a detail of an entry (its message, status code, caller, purpose) is not visible in the excerpts, leave that detail out silently: do not write "Kodda görülmedi" for it, and do not add entries or headings for things a file does not have. Only when the outcome of a condition matters for testing and is cut off by the end of an excerpt, say so in a few words ("sonucu alıntıda yok").
- Write in Turkish. Keep identifiers, file paths, HTTP methods, status codes, error codes and messages exactly as in the code.
- Output Markdown only. Start directly with a "##" section heading. No top-level "#" title, no preamble, no closing remarks, no code fence around the whole answer.
- Keep every list entry and every table row on ONE line. Use tables only where the task asks for one.
- If the excerpts hold nothing for this document, answer with the first section heading and the single line "Kodda görülmedi".`;

const PER_FILE =
  'Group the entries under one "### <file name>" subsection per source file, in the order of the excerpts.';

const DETAIL_TASKS: Record<CodeDocKind, string> = {
  overview: `Describe EVERY type in the excerpts. ${PER_FILE} For each class / interface / enum / view: one sentence on what it is (base type, attributes), then a list with every public method (name, parameters, return type, route or other attributes; what it does only when a comment or the excerpt shows it), every public property or field (name and type), every constant (name and value) and every enum member (name and value). List only what the excerpts show. Section "## Bileşenler".`,
  'business-rules': `List EVERY business rule the code enforces: conditions, limits, state transitions, permissions, calculations, defaults, feature switches, what is shown or hidden. ${PER_FILE} A numbered list per file; each entry: the rule, its condition, and the outcome (exception class, error code or message, returned value, status change). Only domain rules, not technical plumbing (logging, dependency injection, null checks without a domain meaning). Section "## Kurallar"; anything unclear goes under "## Belirsiz noktalar".`,
  'api-contracts': `Document EVERY HTTP endpoint (controller action, route) declared in the excerpts, and every endpoint the excerpts call (form posts, AJAX, URL helpers). ${PER_FILE} One list entry per endpoint: HTTP method and path (or controller/action), attributes (authorization, anti-forgery, caching), inputs (name, type, where from, constraints), success response (type, status) and error responses (status, code) as far as the excerpt shows them. Section "## Uç noktaları".`,
  dependencies: `Document EVERY dependency visible in the excerpts. ${PER_FILE} Per file: the injected services / repositories / clients (type and field), other services or HTTP endpoints called (with timeouts and retries when shown), database tables, columns, keys, relations and queries (entity mappings included), queues and events published, configuration keys read, and the libraries imported (not framework namespaces). Section "## Bağımlılıklar".`,
  validations: `Document EVERY input validation in the excerpts: attributes, validator rules, manual checks, HTML form constraints. ${PER_FILE} One list entry per validation, in this form: "\`input\` — rule (type, range, length, format, default, transformation) → result when it fails (message, error code, exception, status)". Section "## Doğrulamalar".`,
  'error-handling': `Document EVERY error path in the excerpts: exceptions thrown (class, message, code), catch blocks (what is caught, what happens: logged, rethrown, swallowed, mapped to which result), error codes and HTTP statuses returned, retries, timeouts and fallbacks. ${PER_FILE} One list entry per error path: where (class.method), when (condition), what (exception / code / status / message), how it is handled. Section "## Hatalar"; retries and timeouts also under "## Yeniden deneme ve zaman aşımı".`,
  'test-scenarios': `List EVERY test in the excerpts, one line each (Given / When / Then, with the source). ${PER_FILE} Section "## Mevcut testler".`,
};

/** The prompt of one part. */
export function detailPrompt(input: {
  kind: CodeDocKind;
  service: string;
  repository: string;
  part: DetailPart;
  parts: number;
}): string {
  return [
    `Service: ${input.service}`,
    `Repository: ${input.repository}`,
    `Document: ${CODE_DOC_TITLES[input.kind]} (ayrıntılı${input.parts > 1 ? `, parça ${input.part.index}/${input.parts}` : ''})`,
    `Task: ${DETAIL_TASKS[input.kind]}`,
    '',
    `Files in this document (${input.part.files.length}):`,
    ...input.part.files.map((f) => `- ${f}`),
    '',
    'Excerpts (each line starts with its line number):',
    '',
    input.part.text,
  ].join('\n');
}

export const SUMMARY_SYSTEM = `You are given the detailed documents ("parça") that were written from the code of one area, all of the same kind. You write the area-level summary of that kind for a QA team.
Rules:
- Use ONLY what the given documents say. Add no fact, name, number or citation of your own.
- Keep citations exactly as they are written in the documents ((File.ext:line)), and add the part number, like "(TicketService.cs:120; parça 03)".
- Write in Turkish. Keep identifiers, file paths, HTTP methods, status codes and error codes exactly as given.
- Output Markdown only. Start directly with a "##" section heading. No top-level "#" title, no preamble, no closing remarks, no code fence around the whole answer. Keep every list entry on ONE line.`;

const SUMMARY_SECTIONS: Record<CodeDocKind, string> = {
  overview: '"## Amaç" (what the area does), "## Bileşenler" (the main classes and what each does)',
  'business-rules': '"## Kurallar" (the most important and the cross-cutting rules, numbered)',
  'api-contracts': '"## Uç noktaları" (every endpoint in one line each: method, path, purpose)',
  dependencies: '"## Bağımlılıklar" (services, data stores, external systems, configuration keys)',
  validations: '"## Doğrulamalar" (the most important validations and the common patterns)',
  'error-handling': '"## Hatalar" (error classes, codes and statuses, and how errors are handled)',
  'test-scenarios': '"## Mevcut testler" (what is tested, by subject)',
};

export interface MergeItem {
  /** `parça 03/12 — TicketService … TicketStateService`, or a range for a round. */
  heading: string;
  body: string;
}

/**
 * The prompt of a summary (`final`) or of one round of it (a batch of parts condensed so that the
 * next round fits the model).
 */
export function summaryPrompt(input: {
  kind: CodeDocKind;
  service: string;
  repository: string;
  items: readonly MergeItem[];
  final: boolean;
}): string {
  const task = input.final
    ? `Write the summary document. First "## Parça dizini": one line per part: "parça NN — the files / classes it covers and its main topics" (keep every part). Then ${SUMMARY_SECTIONS[input.kind]}: the items a tester must know first, each with its citation and part number. The complete lists stay in the parts: say so in one line at the end of each section. At most about 9000 characters.`
    : `Condense these documents for a later summary. Keep one "parça NN — files and topics" line for EVERY part, then the most important items of each part with their citations and part numbers. At most about 12000 characters.`;
  return [
    `Service: ${input.service}`,
    `Repository: ${input.repository}`,
    `Document: ${CODE_DOC_TITLES[input.kind]} (özet)`,
    `Task: ${task}`,
    '',
    ...input.items.flatMap((item) => [`===== ${item.heading} =====`, '', item.body, '']),
  ].join('\n');
}

/** Consecutive batches of at most `max` characters (an item larger than `max` is alone). */
export function mergeBatches<T extends { body: string }>(items: readonly T[], max: number): T[][] {
  const out: T[][] = [];
  let current: T[] = [];
  let used = 0;
  for (const item of items) {
    if (current.length > 0 && used + item.body.length > max) {
      out.push(current);
      current = [];
      used = 0;
    }
    current.push(item);
    used += item.body.length;
  }
  if (current.length > 0) out.push(current);
  return out;
}

/* -------------------------------------------------------------- citations */

const CITED = /([A-Za-z0-9_][A-Za-z0-9_./-]*\.[A-Za-z0-9]+):(\d+)(?:\s*[-–]\s*(\d+))?/g;

/** The files of `files` a cited name stands for: that path, or the paths it is the end of. */
const filesNamed = (cited: string, files: readonly string[]): string[] =>
  files.includes(cited) ? [cited] : files.filter((p) => p.endsWith(`/${cited}`));

/** The shortest end of `file` (whole path segments) that names it alone among `files`. */
export function uniqueFileName(file: string, files: readonly string[]): string {
  const segments = file.split('/');
  for (let n = 1; n <= segments.length; n += 1) {
    const name = segments.slice(-n).join('/');
    const named = filesNamed(name, files);
    if (named.length === 1 && named[0] === file) return name;
  }
  return file;
}

/**
 * A part cites a file by its bare name (`Index.cshtml:86`), which names one file among the part's
 * own files. The summary is written from all parts, where the same name may stand for several
 * files of the area (every view folder has an `Index.cshtml`). This rewrites such citations of a
 * part's document with the folders that tell the file apart (`Listing/Index.cshtml:86`), so the
 * summary copies a citation that still names one file. Citations that are already unambiguous in
 * the area, or that the part's own files do not resolve, are left as they are.
 */
export function qualifyCitations(
  body: string,
  own: readonly string[],
  area: readonly string[],
): string {
  return body.replace(CITED, (whole, cited: string) => {
    if (filesNamed(cited, area).length <= 1) return whole;
    const mine = filesNamed(cited, own);
    if (mine.length !== 1) return whole;
    return uniqueFileName(mine[0]!, area) + whole.slice(cited.length);
  });
}

/** What a part cites: the file and the lines, by the bare file name. */
export interface PartCitations {
  /** Bare file name → the files of that name the part cites, each with its cited ranges. */
  byName: Map<string, Map<string, [number, number][]>>;
}

/** The citations of a part's document, resolved among the part's own files. */
export function citationsOf(body: string, own: readonly string[]): PartCitations {
  const byName: PartCitations['byName'] = new Map();
  for (const m of body.matchAll(CITED)) {
    const files = filesNamed(m[1]!, own);
    if (files.length !== 1) continue;
    const file = files[0]!;
    const name = path.posix.basename(file);
    const start = Number(m[2]);
    const end = m[3] ? Number(m[3]) : start;
    const ranges = byName.get(name) ?? new Map<string, [number, number][]>();
    ranges.set(file, [...(ranges.get(file) ?? []), [start, end]]);
    byName.set(name, ranges);
  }
  return { byName };
}

/**
 * The model's summary may still cite a file by a name several files of the area carry (it drops
 * the folder, or merges two citations into one range). Such a citation is given its folders when
 * the parts settle which file is meant: exactly one file of that name is cited in the parts with
 * the same lines, or, failing that, with lines that hold the cited ones. Otherwise it is left as
 * it is (and the citation check marks it).
 */
export function settleCitations(
  body: string,
  parts: readonly PartCitations[],
  area: readonly string[],
): string {
  return body.replace(CITED, (whole, cited: string, a: string, b: string | undefined) => {
    const candidates = filesNamed(cited, area);
    if (candidates.length <= 1) return whole;
    const start = Number(a);
    const end = b ? Number(b) : start;
    const name = path.posix.basename(cited);
    const cites = new Map<string, [number, number][]>();
    for (const part of parts)
      for (const [file, ranges] of part.byName.get(name) ?? [])
        if (candidates.includes(file)) cites.set(file, [...(cites.get(file) ?? []), ...ranges]);
    const exact = [...cites].filter(([, ranges]) =>
      ranges.some(([s, e]) => s === start && e === end),
    );
    const holding = [...cites].filter(([, ranges]) => {
      const low = Math.min(...ranges.map(([s]) => s));
      const high = Math.max(...ranges.map(([, e]) => e));
      return start >= low && end <= high;
    });
    const found = exact.length === 1 ? exact : exact.length === 0 ? holding : [];
    if (found.length !== 1) return whole;
    return uniqueFileName(found[0]![0], area) + whole.slice(cited.length);
  });
}

/* --------------------------------------------------------------- coverage */

/** The "## Kapsam" section of a part (or of a kind that fits one document). */
export function partCoverage(input: {
  part: DetailPart;
  parts: number;
  matchedFiles: number;
  /** Files of the service that could not be read (size, count or byte limit, binary). */
  unread: number;
}): string {
  const { part } = input;
  const n = part.files.length;
  const where = input.parts > 1 ? `parça ${part.index}/${input.parts}; ` : '';
  const first =
    input.unread === 0
      ? `Konuyla eşleşen ${n} kaynak dosyanın hepsinden alıntı görüldü (${where}bu dosyalardaki eşleşen satırların TAMAMI, çevresiyle; ${part.text.length} karakter alıntı; dosyaların tamamı değil).`
      : `Okunabilen dosyalardan konuyla eşleşen ${n} dosyadan alıntı görüldü (${where}${part.text.length} karakter alıntı). UYARI: alanda okunamayan ${input.unread} dosya var (boyut / sayı sınırı ya da ikili içerik); onların içeriği hiçbir belgede YOKTUR.`;
  const rest: string[] = [];
  if (input.parts > 1)
    rest.push(
      `Alanın tamamında konuyla eşleşen dosya sayısı ${input.matchedFiles}; diğer dosyalar öteki parçalardadır.`,
    );
  if (part.sliced.length > 0)
    rest.push(
      `Büyük olduğu için birden çok parçaya bölünen dosya: ${part.sliced
        .map((p) => {
          const refs = part.refs.filter((r) => r.path === p);
          return `${path.posix.basename(p)} (bu parçada satır ${refs[0]!.start}–${refs[refs.length - 1]!.end})`;
        })
        .join(', ')}.`,
    );
  return ['## Kapsam', '', [first, ...rest].join(' ')].join('\n');
}

/** The "## Kapsam" section of a summary. */
export function summaryCoverage(input: {
  parts: number;
  matchedFiles: number;
  unread: number;
}): string {
  const first =
    input.unread === 0
      ? `Bu özet alanın ${input.parts} ayrıntılı belgesinden (parça 1–${input.parts}) üretildi; onlar birlikte konuyla eşleşen ${input.matchedFiles} kaynak dosyanın hepsinden alıntı gördü.`
      : `Bu özet alanın ${input.parts} ayrıntılı belgesinden (parça 1–${input.parts}) üretildi; onlar okunabilen dosyalardan konuyla eşleşen ${input.matchedFiles} dosyadan alıntı gördü. UYARI: alanda okunamayan ${input.unread} dosya var; onların içeriği hiçbir belgede YOKTUR.`;
  return [
    '## Kapsam',
    '',
    `${first} Özet her maddeyi taşımaz: eksiksiz liste parça belgelerindedir.`,
  ].join('\n');
}

/* ------------------------------------------------------------------ pages */

interface Atom {
  text: string;
  type: 'h2' | 'h3' | 'row' | 'blank' | 'other';
}

const TABLE_SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function atomsOf(body: string): Atom[] {
  const out: Atom[] = [];
  let fence: string[] | null = null;
  for (const line of body.split('\n')) {
    if (fence) {
      fence.push(line);
      if (/^\s*(?:```|~~~)/.test(line)) {
        out.push({ text: fence.join('\n'), type: 'other' });
        fence = null;
      }
      continue;
    }
    if (/^\s*(?:```|~~~)/.test(line)) {
      fence = [line];
      continue;
    }
    if (line.trim() === '') out.push({ text: '', type: 'blank' });
    else if (/^##\s/.test(line)) out.push({ text: line, type: 'h2' });
    else if (/^#{3,6}\s/.test(line)) out.push({ text: line, type: 'h3' });
    else if (/^\s*\|/.test(line)) out.push({ text: line, type: 'row' });
    else {
      const last = out[out.length - 1];
      // An indented line continues the entry above it (a nested bullet, a wrapped line).
      if (/^\s/.test(line) && last?.type === 'other') last.text += `\n${line}`;
      else out.push({ text: line, type: 'other' });
    }
  }
  if (fence) out.push({ text: fence.join('\n'), type: 'other' });
  return out;
}

/** An entry longer than a page, cut between lines, then inside a line. */
function hardSplit(text: string, limit: number): string[] {
  const out: string[] = [];
  let current = '';
  const push = (piece: string): void => {
    if (current !== '' && current.length + 1 + piece.length > limit) {
      out.push(current);
      current = '';
    }
    current = current === '' ? piece : `${current}\n${piece}`;
  };
  for (const line of text.split('\n')) {
    if (line.length <= limit) push(line);
    else for (let i = 0; i < line.length; i += limit) push(line.slice(i, i + limit));
  }
  if (current !== '') out.push(current);
  return out;
}

const CONTINUED = ' (devam)';

/**
 * Splits a Markdown body into pages of at most `limit` characters, between entries (list items,
 * table rows, paragraphs), never inside one unless it alone is longer than a page. A page that
 * continues a section starts with that section's headings ("… (devam)") and, inside a table, the
 * table's header rows. A heading is never the last line of a page.
 */
export function paginate(body: string, limit: number): string[] {
  const max = Math.max(200, limit);
  if (body.length <= max) return [body];
  const atoms = atomsOf(body);
  const pages: string[] = [];
  let lines: string[] = [];
  let used = 0;
  let content = false;
  let h2: string | null = null;
  let h3: string | null = null;
  let table: string[] | null = null;
  const put = (text: string): void => {
    lines.push(text);
    used += text.length + 1;
  };
  const flush = (): void => {
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    if (content) pages.push(lines.join('\n'));
    lines = [];
    used = 0;
    content = false;
  };
  /** The lines a continuation page starts with, for an atom of `type` arriving next. */
  const prefix = (type: Atom['type']): string[] => {
    const out: string[] = [];
    if (type === 'h2') return out;
    if (h2) out.push(`${h2}${CONTINUED}`, '');
    if (type === 'h3') return out;
    if (h3) out.push(`${h3}${CONTINUED}`, '');
    if (type === 'row' && table) out.push(...table);
    return out;
  };
  const open = (type: Atom['type']): void => {
    for (const line of prefix(type)) put(line);
  };
  for (let i = 0; i < atoms.length; i += 1) {
    const atom = atoms[i]!;
    if (atom.type === 'blank') {
      if (lines.length > 0 && lines[lines.length - 1] !== '') put('');
      table = null;
      continue;
    }
    // A heading travels with the first entry under it.
    let need = atom.text.length + 1;
    if (atom.type === 'h2' || atom.type === 'h3')
      for (let j = i + 1; j < atoms.length; j += 1) {
        const next = atoms[j]!;
        need += next.text.length + 1;
        if (next.type === 'row' || next.type === 'other') break;
      }
    if (content && used + Math.min(need, max / 2) > max) flush();
    if (lines.length === 0) open(atom.type);
    if (atom.type === 'h2') {
      h2 = atom.text;
      h3 = null;
      table = null;
    } else if (atom.type === 'h3') {
      h3 = atom.text;
      table = null;
    } else if (atom.type === 'row') {
      const next = atoms[i + 1];
      if (table === null && next?.type === 'row' && TABLE_SEPARATOR.test(next.text))
        table = [atom.text, next.text];
    } else table = null;
    if (used + atom.text.length + 1 <= max) {
      put(atom.text);
      content ||= atom.type === 'row' || atom.type === 'other';
      continue;
    }
    // Longer than what is left even on a fresh page: cut it.
    const room = Math.max(100, max - prefix(atom.type).reduce((n, l) => n + l.length + 1, 0) - 1);
    for (const piece of hardSplit(atom.text, room)) {
      if (content && used + piece.length + 1 > max) flush();
      if (lines.length === 0) open(atom.type);
      put(piece);
      content = true;
    }
  }
  flush();
  return pages.length > 0 ? pages : [body.slice(0, max)];
}

/* ----------------------------------------------------------------- render */

/**
 * File paths as `dir/{A.cs, B.cs}` groups, at most `max` characters (a long list ends with
 * `… (+N)`): the reader resolves a bare `File.ext:line` citation with it.
 */
export function compactFiles(files: readonly string[], max = 1400): string {
  if (files.length === 0) return '—';
  const byDir = new Map<string, string[]>();
  for (const file of files) {
    const dir = path.posix.dirname(file);
    byDir.set(dir, [...(byDir.get(dir) ?? []), path.posix.basename(file)]);
  }
  const groups = [...byDir.entries()].map(([dir, names]) => {
    const prefix = dir === '.' ? '' : `${dir}/`;
    return {
      count: names.length,
      text: names.length === 1 ? `${prefix}${names[0]}` : `${prefix}{${names.join(', ')}}`,
    };
  });
  let out = '';
  let shown = 0;
  for (const group of groups) {
    const next = out === '' ? group.text : `${out}; ${group.text}`;
    if (next.length > max) break;
    out = next;
    shown += group.count;
  }
  if (shown === files.length) return out;
  // Not even the first group fits: its directory and a count.
  if (shown === 0) {
    const [dir, names] = [...byDir.entries()][0]!;
    out = `${dir === '.' ? '' : `${dir}/`}{${names.slice(0, 5).join(', ')}, …}`.slice(0, max);
    shown = Math.min(5, names.length);
  }
  return `${out} … (+${files.length - shown})`;
}

/** The document name of a unit's page inside `company-knowledge/services/<service>/`. */
export function detailDocumentName(
  kind: CodeDocKind,
  unit: number,
  parts: number,
  page: number,
): string {
  const width = Math.max(2, String(parts).length);
  const base = unit === 0 ? kind : `${kind}/${String(unit).padStart(width, '0')}`;
  return page <= 1 ? `${base}.md` : `${base}.p${page}.md`;
}

/** `ilan-servis · İş kuralları · parça 03/12 · TicketService … TicketStateService`. */
export function detailTitle(input: {
  service: string;
  kind: CodeDocKind;
  unit: number;
  parts: number;
  label: string;
}): string {
  const base = `${input.service} · ${CODE_DOC_TITLES[input.kind]}`;
  if (input.unit === 0) return input.parts > 1 ? `${base} · özet (${input.parts} parça)` : base;
  const width = Math.max(2, String(input.parts).length);
  const label = input.label === '' ? '' : ` · ${input.label}`;
  return `${base} · parça ${String(input.unit).padStart(width, '0')}/${input.parts}${label}`.slice(
    0,
    260,
  );
}

export interface DetailPage {
  title: string;
  markdown: string;
}

/**
 * The rendered pages of one unit: title, generation note, a compact provenance block, the page's
 * share of the body, and the coverage section. No page is longer than `DETAIL_DOC_CHARS`.
 */
export function renderDetailPages(input: {
  title: string;
  note: string;
  repository: string;
  commit: string;
  files: readonly string[];
  domain: string | null;
  generatedAt: string;
  generator: string;
  body: string;
  coverage: string;
  /** The file name of page `n` (for the "other pages" line). */
  nameOf: (page: number) => string;
  max?: number;
}): DetailPage[] {
  const max = input.max ?? DETAIL_DOC_CHARS;
  const provenance = [
    '## Kaynak bilgisi',
    '',
    `- Repository: ${input.repository}`,
    `- Commit: ${input.commit}`,
    `- Source files (${input.files.length}): ${compactFiles(input.files)}`,
    `- Domain: ${input.domain ?? '—'}`,
    `- Generated: ${input.generatedAt}`,
    `- Generator: ${input.generator}`,
    '- Verification status: unverified',
  ].join('\n');
  const build = (bodies: string[]): DetailPage[] =>
    bodies.map((body, i) => {
      const n = bodies.length;
      const title = n > 1 ? `${input.title} (sayfa ${i + 1}/${n})` : input.title;
      const pagesLine =
        n > 1
          ? `Bu belge ${n} sayfadır; bu sayfa ${i + 1}/${n}. Sayfalar: ${input.nameOf(1)}${n > 2 ? ` … ${input.nameOf(n)}` : `, ${input.nameOf(2)}`}.`
          : '';
      const tail = [input.coverage, pagesLine].filter((s) => s !== '').join('\n\n');
      return {
        title,
        markdown: [
          `# ${title}`,
          '',
          input.note,
          '',
          provenance,
          '',
          body,
          ...(tail ? ['', tail] : []),
        ].join('\n'),
      };
    });
  // What every page carries besides its share of the body (the page line is counted generously).
  const fixed = build(['']).reduce((n, p) => Math.max(n, p.markdown.length), 0) + 260;
  let limit = max - fixed;
  let pages = build(paginate(input.body, limit));
  // Belt and braces: a page still over the limit (very long headings repeated) is re-cut smaller.
  while (pages.some((p) => p.markdown.length > max) && limit > 600) {
    limit -= 400;
    pages = build(paginate(input.body, limit));
  }
  return pages;
}
