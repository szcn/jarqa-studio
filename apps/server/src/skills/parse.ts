import { parseDocument } from 'yaml';
import type { Document } from 'yaml';
import { DefinitionName } from '@studio/contracts';
import type {
  DefinitionIssue,
  SkillDocument,
  SkillSection,
  SkillSectionKind,
  SkillWorkflowStep,
} from '@studio/contracts';

/**
 * `SKILL.md` → `SkillDocument`. Tolerant by design: whatever the text is, a document comes
 * back (with defaults where the file says nothing usable) together with the parse-level
 * issues. Everything else that can be wrong with a skill is judged in `validate.ts`.
 *
 * The result also keeps the positions (line indexes, frontmatter offsets) that `edit.ts`
 * needs to change the text locally.
 */

export const PORTABLE_KEYS = [
  'name',
  'description',
  'license',
  'compatibility',
  'allowed-tools',
  'metadata',
] as const;

export const FALLBACK_NAME = 'unnamed';
export const DEFAULT_VERSION = '1.0.0';
const VERSION = /^\d+\.\d+\.\d+$/;

const SECTION_HEADINGS: Record<Exclude<SkillSectionKind, 'other'>, string[]> = {
  purpose: ['Amaç', 'Purpose', 'Overview', 'Genel bakış'],
  when_to_use: ['Ne zaman kullanılır', 'When to use'],
  inputs: ['Girdiler', 'Inputs'],
  outputs: ['Çıktılar', 'Beklenen çıktılar', 'Outputs', 'Expected outputs'],
  preconditions: ['Ön koşullar', 'Preconditions', 'Prerequisites'],
  workflow: ['İş akışı', 'Adımlar', 'Workflow', 'Steps', 'Instructions'],
  rules: ['Kurallar', 'Rules'],
  decision_points: ['Karar noktaları', 'Decision points'],
  quality_gates: ['Kalite kapıları', 'Quality gates'],
  evidence: ['Kanıt gereksinimleri', 'Kanıt', 'Evidence', 'Evidence requirements'],
  references: ['Referanslar', 'Kaynaklar', 'References', 'Additional resources'],
};

/** Case- and Turkish-character-insensitive form of a heading. */
export function foldHeading(text: string): string {
  return text
    .toLocaleLowerCase('tr')
    .replaceAll('ı', 'i')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s*:$/, '');
}

const KIND_BY_HEADING = new Map<string, SkillSectionKind>();
for (const [kind, headings] of Object.entries(SECTION_HEADINGS))
  for (const heading of headings)
    KIND_BY_HEADING.set(foldHeading(heading), kind as SkillSectionKind);

export function sectionKindOf(heading: string): SkillSectionKind {
  return KIND_BY_HEADING.get(foldHeading(heading)) ?? 'other';
}

/** The first heading the editor writes for a section kind. */
export function defaultHeadingOf(kind: SkillSectionKind): string | null {
  return kind === 'other' ? null : SECTION_HEADINGS[kind][0]!;
}

/** Lines WITH their terminators, so joining them gives back the exact text. */
export function splitKeepingEol(text: string): string[] {
  if (text === '') return [];
  return text.split(/(?<=\n)/);
}

export function stripEol(line: string): string {
  return line.replace(/\r?\n$/, '');
}

/** A UTF-8 byte order mark at the start of the file is not content. */
function stripBom(line: string): string {
  return line.charCodeAt(0) === 0xfeff ? line.slice(1) : line;
}

function isBlank(line: string): boolean {
  return line.trim() === '';
}

const FENCE = /^\s*(`{3,}|~{3,})/;

/**
 * Lines longer than this are not scanned for headings, step heads or links: the patterns used
 * there backtrack, and one enormous line (200 000 characters fit in a draft) would cost time
 * quadratic in its length. Such a line stays in the text untouched and is reported as
 * `line.too_long`.
 */
export const LINE_SCAN_MAX = 2000;

/** Tracks fenced code blocks while walking lines top to bottom. */
function fenceTracker(): (line: string) => boolean {
  let open: string | null = null;
  return (line) => {
    const match = FENCE.exec(line);
    if (!match) return open !== null;
    const marker = match[1]![0]!;
    if (open === null) open = marker;
    else if (open === marker) open = null;
    // The fence line itself counts as code.
    return true;
  };
}

export interface ParsedFrontmatter {
  /** Line indexes (0-based) of the opening and closing `---`. */
  openLine: number;
  closeLine: number;
  /** Character offsets of the YAML text inside the whole file. */
  start: number;
  end: number;
  text: string;
  /** Null when the YAML could not be parsed into a map. */
  doc: Document.Parsed | null;
  data: Record<string, unknown> | null;
}

export interface ParsedSection extends SkillSection {
  /** 0-based line indexes. `endIndex` is the last line of the section, blank lines included. */
  headingIndex: number;
  endIndex: number;
  /** First and last non-blank body line; null when the section has no content. */
  contentStart: number | null;
  contentEnd: number | null;
}

export interface ParsedStep extends SkillWorkflowStep {
  /** 0-based line indexes: the marker line and the item's last non-blank line. */
  firstLine: number;
  lastLine: number;
  indent: string;
  number: number;
  delimiter: string;
  /** Column where the item's text starts; continuation lines are indented this far. */
  contentIndent: number;
  /** The "(zorunlu)" / "(required)" word as written, when present. */
  requiredWord: string | null;
  /** First line of the detail as written after the title on the marker line. */
  headDetail: string;
}

export interface ParsedLink {
  path: string;
  status: 'ok' | 'missing' | 'outside';
  line: number;
}

export interface ParsedSkill {
  document: SkillDocument;
  /** Parse-level issues only (`frontmatter.*`). */
  issues: DefinitionIssue[];
  lines: string[];
  eol: string;
  frontmatter: ParsedFrontmatter | null;
  /** 0-based index of the first body line. */
  bodyStart: number;
  bodyEmpty: boolean;
  sections: ParsedSection[];
  /** The section the workflow was read from, if any. */
  workflowSection: ParsedSection | null;
  steps: ParsedStep[];
  links: ParsedLink[];
  /** Frontmatter values exactly as the YAML gave them. */
  raw: Record<string, unknown>;
  /** Lists as written, before clipping to the contract's limits. */
  lists: {
    supportedAgents: string[];
    taskTypes: string[];
    requiredCapabilities: string[];
    allowedTools: string[];
  };
}

export interface ParseSkillOptions {
  /** Directory name; used as the name when the frontmatter has no usable one. */
  dirName?: string;
  /** Whether a relative path exists as a regular file inside the skill directory. */
  fileExists?: (relPath: string) => boolean;
}

function splitList(value: unknown, separator: RegExp): string[] {
  if (Array.isArray(value))
    return value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item !== '');
  if (typeof value !== 'string') return [];
  return value
    .split(separator)
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed.slice(0, max);
}

function clip(items: string[], maxItems: number, maxLength: number): string[] {
  return [...new Set(items)].filter((item) => item.length <= maxLength).slice(0, maxItems);
}

function slug(heading: string): string {
  const base = foldHeading(heading)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
  return base === '' ? 'section' : base;
}

function parseFrontmatter(
  markdown: string,
  lines: string[],
  issues: DefinitionIssue[],
): ParsedFrontmatter | null {
  const first = lines[0] === undefined ? '' : stripBom(stripEol(lines[0]));
  if (first.trimEnd() !== '---') {
    issues.push({
      severity: 'error',
      code: 'frontmatter.missing',
      message: 'Dosya "---" ile başlayan bir ön bilgi bloğu içermiyor',
      line: 1,
    });
    return null;
  }
  let closeLine = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (stripEol(lines[i]!).trimEnd() === '---') {
      closeLine = i;
      break;
    }
  }
  if (closeLine === -1) {
    issues.push({
      severity: 'error',
      code: 'frontmatter.invalid_yaml',
      message: 'Ön bilgi bloğu "---" ile kapatılmamış',
      line: 1,
    });
    return null;
  }
  const start = lines[0]!.length;
  let end = start;
  for (let i = 1; i < closeLine; i += 1) end += lines[i]!.length;
  const yamlText = markdown.slice(start, end);
  const frontmatter: ParsedFrontmatter = {
    openLine: 0,
    closeLine,
    start,
    end,
    text: yamlText,
    doc: null,
    data: null,
  };

  const invalid = (message: string, line?: number): ParsedFrontmatter => {
    issues.push({
      severity: 'error',
      code: 'frontmatter.invalid_yaml',
      message: message.slice(0, 500),
      ...(line !== undefined ? { line } : {}),
    });
    return frontmatter;
  };
  try {
    const doc = parseDocument(yamlText, { uniqueKeys: true, merge: false });
    const error = doc.errors[0];
    if (error) {
      const line = error.linePos?.[0]?.line;
      return invalid(
        `Ön bilgi YAML olarak ayrıştırılamadı: ${error.message.split('\n', 1)[0] ?? ''}`,
        line !== undefined ? line + 1 : undefined,
      );
    }
    const data: unknown = doc.toJS({ maxAliasCount: 50 });
    if (data === null || typeof data !== 'object' || Array.isArray(data))
      return invalid('Ön bilgi anahtar-değer haritası olmalı', 2);
    frontmatter.doc = doc;
    frontmatter.data = data as Record<string, unknown>;
  } catch {
    return invalid('Ön bilgi YAML olarak ayrıştırılamadı', 2);
  }
  return frontmatter;
}

function parseSections(lines: string[], bodyStart: number): ParsedSection[] {
  const sections: ParsedSection[] = [];
  const inFence = fenceTracker();
  const used = new Map<string, number>();
  const starts: Array<{ index: number; heading: string }> = [];
  for (let i = bodyStart; i < lines.length; i += 1) {
    const line = stripEol(lines[i]!);
    if (inFence(line) || line.length > LINE_SCAN_MAX) continue;
    const match = /^##[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (match && match[1]!.trim() !== '') starts.push({ index: i, heading: match[1]!.trim() });
  }
  starts.forEach((start, position) => {
    const endIndex = (starts[position + 1]?.index ?? lines.length) - 1;
    let contentStart: number | null = null;
    let contentEnd: number | null = null;
    for (let i = start.index + 1; i <= endIndex; i += 1) {
      if (isBlank(lines[i]!)) continue;
      contentStart ??= i;
      contentEnd = i;
    }
    const base = slug(start.heading);
    const count = (used.get(base) ?? 0) + 1;
    used.set(base, count);
    sections.push({
      id: count === 1 ? base : `${base}-${count}`,
      kind: sectionKindOf(start.heading),
      heading: start.heading.slice(0, 200),
      level: 2,
      markdown:
        contentStart === null || contentEnd === null
          ? ''
          : stripEol(lines.slice(contentStart, contentEnd + 1).join('')),
      startLine: start.index + 1,
      endLine: endIndex + 1,
      headingIndex: start.index,
      endIndex,
      contentStart,
      contentEnd,
    });
  });
  return sections;
}

const ITEM = /^( {0,3})(\d{1,9})([.)])([ \t]+|$)(.*)$/;
const REQUIRED = /\s*\((zorunlu|required)\)/i;

export interface StepHead {
  title: string;
  required: boolean;
  requiredWord: string | null;
  detail: string;
}

/** `**Başlık** (zorunlu) — ayrıntı`, or without bold: first sentence / text before ` — ` or `:`. */
export function parseStepHead(source: string): StepHead {
  if (source.length > LINE_SCAN_MAX) {
    // Not analysed (see LINE_SCAN_MAX): the start is the title, the rest the detail.
    const whole = source.trim();
    return {
      title: whole.slice(0, 200),
      required: false,
      requiredWord: null,
      detail: whole.slice(200),
    };
  }
  const bold = /^\*\*(.+?)\*\*(.*)$/.exec(source.trim());
  if (bold) {
    let tail = bold[2]!;
    const required = REQUIRED.exec(tail);
    if (required)
      tail = tail.slice(0, required.index) + tail.slice(required.index + required[0].length);
    return {
      title: bold[1]!.trim().replace(/\s*:$/, ''),
      required: required !== null,
      requiredWord: required?.[1] ?? null,
      detail: tail.replace(/^\s*(?:[—–:-]\s+|[—–:]$)?/, '').trim(),
    };
  }
  let rest = source.trim();
  const required = REQUIRED.exec(rest);
  if (required)
    rest = (rest.slice(0, required.index) + rest.slice(required.index + required[0].length)).trim();
  const head = { required: required !== null, requiredWord: required?.[1] ?? null };
  const separator = /\s[—–]\s|:\s|^[—–]\s/.exec(rest);
  if (separator)
    return {
      ...head,
      title: rest.slice(0, separator.index).trim(),
      detail: rest.slice(separator.index + separator[0].length).trim(),
    };
  const sentence = /^(.+?[.!?])\s+(\S.*)$/.exec(rest);
  if (sentence) return { ...head, title: sentence[1]!.replace(/\.$/, ''), detail: sentence[2]! };
  return { ...head, title: rest.replace(/:$/, ''), detail: '' };
}

function parseSteps(lines: string[], section: ParsedSection): ParsedStep[] {
  const steps: ParsedStep[] = [];
  const inFence = fenceTracker();
  let listIndent = -1;
  let current: ParsedStep | null = null;
  let continuation: string[] = [];
  let previousBlank = false;

  const finish = (): void => {
    if (!current) return;
    const extra = continuation.slice(0, current.lastLine - current.firstLine);
    current.detail = [current.headDetail, ...extra].join('\n').trim();
    steps.push(current);
    current = null;
    continuation = [];
  };

  for (let i = section.headingIndex + 1; i <= section.endIndex; i += 1) {
    const line = stripEol(lines[i]!);
    const fenced = inFence(line);
    const item = fenced ? null : ITEM.exec(line);
    if (listIndent === -1) {
      if (!item) continue;
      listIndent = item[1]!.length;
    }
    if (item && item[1]!.length === listIndent) {
      finish();
      const head = parseStepHead(item[5]!);
      current = {
        index: steps.length,
        title: head.title.slice(0, 200),
        detail: '',
        required: head.required,
        firstLine: i,
        lastLine: i,
        indent: item[1]!,
        number: Number(item[2]),
        delimiter: item[3]!,
        contentIndent: item[1]!.length + item[2]!.length + 1 + Math.max(item[4]!.length, 1),
        requiredWord: head.requiredWord,
        headDetail: head.detail,
      };
      previousBlank = false;
      continue;
    }
    if (!current) break;
    if (isBlank(line)) {
      continuation.push('');
      previousBlank = true;
      continue;
    }
    const indent = /^[ \t]*/.exec(line)![0].length;
    const belongs = fenced || indent > listIndent || (!previousBlank && !/^#{1,6}\s/.test(line));
    if (!belongs) break;
    continuation.push(line.slice(Math.min(indent, current.contentIndent)));
    current.lastLine = i;
    previousBlank = false;
  }
  finish();
  return steps;
}

const LINK = /!?\[[^\]]*\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+[^)]*)?\)/g;

function parseLinks(
  lines: string[],
  bodyStart: number,
  fileExists: ((relPath: string) => boolean) | undefined,
): ParsedLink[] {
  const links = new Map<string, ParsedLink>();
  const inFence = fenceTracker();
  for (let i = bodyStart; i < lines.length; i += 1) {
    const line = stripEol(lines[i]!);
    if (inFence(line) || line.length > LINE_SCAN_MAX) continue;
    for (const match of line.replace(/`[^`]*`/g, '').matchAll(LINK)) {
      let target = match[1]!;
      if (target.startsWith('<')) target = target.slice(1, -1);
      target = target.split('#', 1)[0]!.split('?', 1)[0]!.trim();
      if (target === '' || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target) || target.startsWith('//'))
        continue;
      try {
        target = decodeURI(target);
      } catch {
        // keep as written
      }
      const segments: string[] = [];
      let outside = target.startsWith('/') || target.includes('\\');
      for (const segment of target.split('/')) {
        if (segment === '' || segment === '.') continue;
        if (segment === '..') {
          if (segments.length === 0) outside = true;
          else segments.pop();
        } else segments.push(segment);
      }
      const normalized = outside ? target : segments.join('/');
      if (normalized === '' || links.has(normalized)) continue;
      let status: ParsedLink['status'] = 'missing';
      if (outside) status = 'outside';
      else if (fileExists) {
        try {
          if (fileExists(normalized)) status = 'ok';
        } catch {
          status = 'missing';
        }
      }
      links.set(normalized, { path: normalized, status, line: i + 1 });
    }
  }
  return [...links.values()];
}

export function parseSkill(markdown: string, options: ParseSkillOptions = {}): ParsedSkill {
  const issues: DefinitionIssue[] = [];
  const lines = splitKeepingEol(markdown);
  const frontmatter = parseFrontmatter(markdown, lines, issues);
  const bodyStart = frontmatter ? frontmatter.closeLine + 1 : 0;
  const raw = frontmatter?.data ?? {};
  const metadata =
    raw.metadata !== null && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)
      ? (raw.metadata as Record<string, unknown>)
      : {};

  const tooLong: number[] = [];
  for (let i = bodyStart; i < lines.length; i += 1)
    if (stripEol(lines[i]!).length > LINE_SCAN_MAX) tooLong.push(i + 1);
  if (tooLong.length > 0)
    issues.push({
      severity: 'warning',
      code: 'line.too_long',
      message:
        `${tooLong.length === 1 ? `Satır ${tooLong[0]}` : `${tooLong.length} satır`} ${LINE_SCAN_MAX} karakterden uzun; ` +
        'bu satırlarda başlık, adım ve bağlantı aranmaz. Satırı bölün.',
      line: tooLong[0]!,
    });

  const sections = parseSections(lines, bodyStart);
  const workflowSection = sections.find((section) => section.kind === 'workflow') ?? null;
  const steps = workflowSection ? parseSteps(lines, workflowSection) : [];
  const links = parseLinks(lines, bodyStart, options.fileExists);

  const rawName = typeof raw.name === 'string' ? raw.name.trim() : '';
  const name = DefinitionName.safeParse(rawName).success
    ? rawName
    : options.dirName !== undefined && DefinitionName.safeParse(options.dirName).success
      ? options.dirName
      : FALLBACK_NAME;
  const version = text(metadata['studio-version'], 40);
  const lists = {
    supportedAgents: splitList(metadata['studio-supported-agents'], /,/),
    taskTypes: splitList(metadata['studio-task-types'], /,/),
    requiredCapabilities: splitList(metadata['studio-required-capabilities'], /,/),
    allowedTools: splitList(raw['allowed-tools'], /[\s,]+/),
  };

  const document: SkillDocument = {
    metadata: {
      name,
      title: text(metadata['studio-title'], 120) ?? name,
      description: text(raw.description, 1024) ?? '',
      version: version !== null && VERSION.test(version) ? version : DEFAULT_VERSION,
      author: text(metadata['studio-author'], 120),
      domain: text(metadata['studio-domain'], 80),
      tags: clip(splitList(metadata['studio-tags'], /,/), 20, 40),
      supportedAgents: clip(lists.supportedAgents, 20, 64).filter(
        (agent) => DefinitionName.safeParse(agent).success,
      ),
      requiredCapabilities: clip(lists.requiredCapabilities, 20, 60),
      allowedTools: clip(lists.allowedTools, 40, 80),
      taskTypes: clip(lists.taskTypes, 20, 60),
      license: text(raw.license, 200),
    },
    sections: sections.map((section) => ({
      id: section.id,
      kind: section.kind,
      heading: section.heading,
      level: section.level,
      markdown: section.markdown,
      startLine: section.startLine,
      endLine: section.endLine,
    })),
    workflow: steps.map((step) => ({
      index: step.index,
      title: step.title,
      detail: step.detail,
      required: step.required,
    })),
    unknownFrontmatterKeys: Object.keys(raw).filter(
      (key) => !(PORTABLE_KEYS as readonly string[]).includes(key),
    ),
    links: links.map((link) => ({ path: link.path, exists: link.status === 'ok' })),
  };

  return {
    document,
    issues,
    lines,
    eol: markdown.includes('\r\n') ? '\r\n' : '\n',
    frontmatter,
    bodyStart,
    bodyEmpty: lines.slice(bodyStart).every((line) => isBlank(line)),
    sections,
    workflowSection,
    steps,
    links,
    raw,
    lists,
  };
}
