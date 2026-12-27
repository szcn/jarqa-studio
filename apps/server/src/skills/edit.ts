import { isMap, isScalar, parseDocument, stringify } from 'yaml';
import type { Pair, YAMLMap } from 'yaml';
import type { SkillEditOp } from '@studio/contracts';
import { defaultHeadingOf, parseSkill, stripEol } from './parse.ts';
import type { ParsedSection, ParsedSkill, ParsedStep } from './parse.ts';

/**
 * The visual editor's changes, applied to the text LOCALLY. Lines an operation does not
 * concern are never re-serialised: comments, unknown frontmatter keys, key order, quoting
 * and the user's own sections come out byte for byte as they went in.
 *
 * Frontmatter: the `yaml` Document API locates the key and its value in the source; only
 * that range is replaced (or one line inserted / removed). The result is parsed again and
 * compared with the intended data; if a construct defeats the local edit, the Document API
 * rewrites the frontmatter instead (comments and key order still survive).
 *
 * Body: line-range splices on the positions the parser reports.
 */

/** The operation cannot be applied to this text (unknown section, step out of range, …). */
export class SkillEditError extends Error {
  override name = 'SkillEditError';
  /** Index of the failing operation in the list given to `applySkillOps`. */
  opIndex: number | null = null;
}

type MetadataField = Extract<SkillEditOp, { op: 'set_metadata' }>['field'];

const FIELD_PATHS: Record<MetadataField, string[]> = {
  title: ['metadata', 'studio-title'],
  description: ['description'],
  version: ['metadata', 'studio-version'],
  author: ['metadata', 'studio-author'],
  domain: ['metadata', 'studio-domain'],
  tags: ['metadata', 'studio-tags'],
  supportedAgents: ['metadata', 'studio-supported-agents'],
  requiredCapabilities: ['metadata', 'studio-required-capabilities'],
  allowedTools: ['allowed-tools'],
  taskTypes: ['metadata', 'studio-task-types'],
};
const LIST_FIELDS: readonly MetadataField[] = [
  'tags',
  'supportedAgents',
  'requiredCapabilities',
  'allowedTools',
  'taskTypes',
];

/* ------------------------------ frontmatter ------------------------------ */

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
    .join(',')}}`;
}

/** A YAML scalar on one line: plain when that is safe, double-quoted otherwise. */
function yamlScalar(value: string): string {
  const plain = stringify(value, { lineWidth: 0 }).replace(/\n$/, '');
  return plain.includes('\n') || plain.startsWith('|') || plain.startsWith('>')
    ? JSON.stringify(value)
    : plain;
}

function findPair(map: YAMLMap, key: string): Pair | undefined {
  return map.items.find((pair) => isScalar(pair.key) && pair.key.value === key);
}

function rangeOf(node: unknown): [number, number, number] | null {
  const range = (node as { range?: [number, number, number] | null } | null)?.range;
  return range ?? null;
}

class LocalEditUnsupported extends Error {}

/** Replaces, inserts or removes exactly one key of the frontmatter text. */
function editYamlLocally(
  yamlText: string,
  root: YAMLMap,
  keyPath: string[],
  value: string | null,
  eol: string,
): string {
  const lineStart = (offset: number): number => yamlText.lastIndexOf('\n', offset - 1) + 1;
  const lineEnd = (offset: number): number => {
    const newline = yamlText.indexOf('\n', offset);
    return newline === -1 ? yamlText.length : newline + 1;
  };
  const terminated = (text: string): string =>
    text === '' || text.endsWith('\n') ? text : text + eol;

  const key = keyPath[keyPath.length - 1]!;
  let map = root;
  let indent = '';
  if (keyPath.length === 2) {
    const parent = findPair(root, keyPath[0]!);
    if (!parent) {
      if (value === null) return yamlText;
      return `${terminated(yamlText)}${keyPath[0]!}:${eol}  ${key}: ${yamlScalar(value)}${eol}`;
    }
    if (!isMap(parent.value) || parent.value.flow === true || parent.value.items.length === 0)
      throw new LocalEditUnsupported();
    map = parent.value;
    const firstKey = rangeOf(map.items[0]!.key);
    if (!firstKey) throw new LocalEditUnsupported();
    indent = yamlText.slice(lineStart(firstKey[0]), firstKey[0]);
    if (indent.trim() !== '') throw new LocalEditUnsupported();
  } else if (root.flow === true) throw new LocalEditUnsupported();

  const pair = findPair(map, key);
  const endOf = (target: Pair): number => {
    const keyRange = rangeOf(target.key);
    const valueRange = rangeOf(target.value);
    if (!keyRange) throw new LocalEditUnsupported();
    return Math.max(valueRange ? valueRange[1] : keyRange[1], keyRange[1]);
  };

  if (!pair) {
    if (value === null) return yamlText;
    const line = `${indent}${key}: ${yamlScalar(value)}${eol}`;
    if (map === root) return terminated(yamlText) + line;
    const last = map.items[map.items.length - 1]!;
    const at = lineEnd(Math.max(endOf(last) - 1, 0));
    return terminated(yamlText.slice(0, at)) + line + yamlText.slice(at);
  }

  const keyRange = rangeOf(pair.key);
  if (!keyRange) throw new LocalEditUnsupported();
  const end = endOf(pair);
  if (value === null) {
    const from = lineStart(keyRange[0]);
    if (yamlText.slice(from, keyRange[0]).trim() !== '') throw new LocalEditUnsupported();
    return yamlText.slice(0, from) + yamlText.slice(lineEnd(Math.max(end - 1, keyRange[0])));
  }
  const removed = yamlText.slice(keyRange[0], end);
  const keySource = yamlText.slice(keyRange[0], keyRange[1]);
  return (
    yamlText.slice(0, keyRange[0]) +
    `${keySource}: ${yamlScalar(value)}` +
    (removed.endsWith('\n') ? eol : '') +
    yamlText.slice(end)
  );
}

function setIn(data: Record<string, unknown>, keyPath: string[], value: string | null): unknown {
  const copy: Record<string, unknown> = { ...data };
  if (keyPath.length === 1) {
    if (value === null) delete copy[keyPath[0]!];
    else copy[keyPath[0]!] = value;
    return copy;
  }
  const parent = copy[keyPath[0]!];
  const isRecord = parent !== null && typeof parent === 'object' && !Array.isArray(parent);
  if (value === null && !isRecord) return copy;
  const child: Record<string, unknown> = isRecord ? { ...(parent as Record<string, unknown>) } : {};
  if (value === null) delete child[keyPath[1]!];
  else child[keyPath[1]!] = value;
  copy[keyPath[0]!] = child;
  return copy;
}

/**
 * Sets (or with null removes) one frontmatter value: `['description']`,
 * `['metadata', 'studio-version']`. Everything else in the file keeps its bytes.
 */
export function setFrontmatterValue(
  markdown: string,
  keyPath: string[],
  value: string | null,
): string {
  const parsed = parseSkill(markdown);
  const frontmatter = parsed.frontmatter;
  if (!frontmatter?.doc || !frontmatter.data || !isMap(frontmatter.doc.contents))
    throw new SkillEditError('Ön bilgi okunamadığı için alan değiştirilemedi');
  const expected = canonical(setIn(frontmatter.data, keyPath, value));
  const matches = (yamlText: string): boolean => {
    try {
      const doc = parseDocument(yamlText, { uniqueKeys: true, merge: false });
      return doc.errors.length === 0 && canonical(doc.toJS({ maxAliasCount: 50 })) === expected;
    } catch {
      return false;
    }
  };
  const put = (yamlText: string): string =>
    markdown.slice(0, frontmatter.start) + yamlText + markdown.slice(frontmatter.end);

  try {
    const local = editYamlLocally(
      frontmatter.text,
      frontmatter.doc.contents,
      keyPath,
      value,
      parsed.eol,
    );
    if (matches(local)) return put(local);
  } catch (err) {
    if (!(err instanceof LocalEditUnsupported)) throw err;
  }

  // A construct the local edit does not handle (flow maps, exotic layouts).
  const doc = parseDocument(frontmatter.text, { uniqueKeys: true, merge: false });
  if (keyPath.length === 2 && !isMap(doc.get(keyPath[0]!, true))) {
    if (value === null) return markdown;
    doc.delete(keyPath[0]!);
  }
  if (value === null) doc.deleteIn(keyPath);
  else doc.setIn(keyPath, value);
  let rewritten = doc.toString({ lineWidth: 0 });
  if (parsed.eol === '\r\n') rewritten = rewritten.replace(/\r?\n/g, '\r\n');
  if (!matches(rewritten)) throw new SkillEditError('Ön bilgi alanı güvenle değiştirilemedi');
  return put(rewritten);
}

function setMetadata(markdown: string, op: Extract<SkillEditOp, { op: 'set_metadata' }>): string {
  const isList = LIST_FIELDS.includes(op.field);
  let value: string;
  if (Array.isArray(op.value)) {
    if (!isList) throw new SkillEditError(`"${op.field}" tek bir metin değeri alır`);
    const items = op.value.map((item) => item.trim()).filter((item) => item !== '');
    value = items.join(op.field === 'allowedTools' ? ' ' : ', ');
  } else value = op.value.trim();
  if (/[\r\n]/.test(value) && op.field !== 'description')
    throw new SkillEditError(`"${op.field}" tek satır olmalı`);
  // An empty value removes the key (the default applies); the description is mandatory.
  const next = value === '' && op.field !== 'description' ? null : value;
  return setFrontmatterValue(markdown, FIELD_PATHS[op.field], next);
}

/* ------------------------------ body ------------------------------ */

function contentLines(markdown: string): string[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  while (lines.length > 0 && lines[0]!.trim() === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop();
  return lines;
}

/** Joins lines back; every line but the last is guaranteed a terminator. */
function join(lines: string[], eol: string): string {
  return lines
    .map((line, i) => (i < lines.length - 1 && !line.endsWith('\n') ? line + eol : line))
    .join('');
}

function withEol(lines: string[], eol: string): string[] {
  return lines.map((line) => line + eol);
}

/** Whether this document leaves a blank line between a heading and its content. */
function isSpaced(parsed: ParsedSkill): boolean {
  const withContent = parsed.sections.filter((section) => section.contentStart !== null);
  if (withContent.length === 0) return true;
  return withContent.some((section) => section.contentStart! > section.headingIndex + 1);
}

function requireSection(parsed: ParsedSkill, id: string): ParsedSection {
  const section = parsed.sections.find((candidate) => candidate.id === id);
  if (!section) throw new SkillEditError(`Bölüm bulunamadı: ${id}`);
  return section;
}

function setSection(parsed: ParsedSkill, id: string, markdown: string): string {
  const section = requireSection(parsed, id);
  const lines = [...parsed.lines];
  const content = withEol(contentLines(markdown), parsed.eol);
  if (section.contentStart !== null && section.contentEnd !== null) {
    lines.splice(section.contentStart, section.contentEnd - section.contentStart + 1, ...content);
  } else if (content.length > 0) {
    const lead = isSpaced(parsed) ? [parsed.eol] : [];
    lines.splice(section.headingIndex + 1, 0, ...lead, ...content);
  }
  return join(lines, parsed.eol);
}

function insertSection(
  parsed: ParsedSkill,
  heading: string,
  content: string[],
  afterId: string | undefined,
): string {
  const lines = [...parsed.lines];
  const title = heading
    .replace(/[\r\n]+/g, ' ')
    .replace(/^#+\s*/, '')
    .trim();
  if (title === '') throw new SkillEditError('Bölüm başlığı boş olamaz');
  let at: number;
  if (afterId !== undefined) {
    const after = requireSection(parsed, afterId);
    at = (after.contentEnd ?? after.headingIndex) + 1;
  } else {
    at = lines.length;
    while (at > parsed.bodyStart && lines[at - 1]!.trim() === '') at -= 1;
  }
  const block = [
    ...(at > 0 ? [''] : []),
    `## ${title}`,
    ...(content.length > 0 && isSpaced(parsed) ? [''] : []),
    ...content,
  ];
  lines.splice(at, 0, ...withEol(block, parsed.eol));
  return join(lines, parsed.eol);
}

function removeSection(parsed: ParsedSkill, id: string): string {
  const section = requireSection(parsed, id);
  const lines = [...parsed.lines];
  let from = section.headingIndex;
  if (section.endIndex === lines.length - 1) {
    // Last section: the blank lines that separated it would be left dangling at the end.
    while (from > parsed.bodyStart && lines[from - 1]!.trim() === '') from -= 1;
  }
  lines.splice(from, section.endIndex - from + 1);
  return join(lines, parsed.eol);
}

/* ------------------------------ workflow steps ------------------------------ */

interface StepContent {
  title: string;
  detail: string;
  required: boolean;
}

/** Block constructs cannot share the marker line with the title. */
const BLOCK_START = /^(?:[-*+]\s|\d+[.)]\s|```|~~~|#|>|\|)/;

function stepTitle(title: string): string {
  const clean = title.replace(/\s+/g, ' ').trim();
  if (clean === '') throw new SkillEditError('Adım başlığı boş olamaz');
  return clean;
}

function stepHead(content: StepContent, word: string, headDetail: string): string {
  return (
    `**${stepTitle(content.title)}**` +
    (content.required ? ` (${word})` : '') +
    (headDetail !== '' ? ` — ${headDetail}` : '')
  );
}

function renderStep(
  content: StepContent,
  style: { indent: string; number: number; delimiter: string; requiredWord: string },
): string[] {
  const marker = `${style.indent}${style.number}${style.delimiter} `;
  const pad = ' '.repeat(marker.length);
  const detail = contentLines(content.detail);
  const inline = detail.length > 0 && !BLOCK_START.test(detail[0]!.trimStart());
  const rest = inline ? detail.slice(1) : detail;
  return [
    marker + stepHead(content, style.requiredWord, inline ? detail[0]!.trim() : ''),
    ...rest.map((line) => (line.trim() === '' ? '' : pad + line)),
  ];
}

interface Numbering {
  same: boolean;
  start: number;
}

function numberingOf(steps: ParsedStep[]): Numbering {
  const start = steps[0]?.number ?? 1;
  return { same: steps.length > 1 && steps.every((step) => step.number === start), start };
}

function styleOf(parsed: ParsedSkill, reference: ParsedStep | undefined) {
  return {
    indent: reference?.indent ?? '',
    delimiter: reference?.delimiter ?? '.',
    requiredWord:
      parsed.steps.find((step) => step.requiredWord !== null)?.requiredWord ?? 'zorunlu',
  };
}

/** Rewrites only the digits of the markers that are out of sequence. */
function renumber(markdown: string, numbering: Numbering): string {
  const parsed = parseSkill(markdown);
  const lines = [...parsed.lines];
  parsed.steps.forEach((step, position) => {
    const expected = numbering.same ? numbering.start : numbering.start + position;
    if (step.number === expected) return;
    const line = lines[step.firstLine]!;
    const digits = String(step.number).length;
    lines[step.firstLine] =
      line.slice(0, step.indent.length) +
      String(expected) +
      line.slice(step.indent.length + digits);
  });
  return lines.join('');
}

function requireStep(parsed: ParsedSkill, index: number): ParsedStep {
  const step = parsed.steps[index];
  if (!step) throw new SkillEditError(`İş akışında ${index} numaralı adım yok`);
  return step;
}

/** Blank lines the list keeps between two items. */
function gapOf(parsed: ParsedSkill): string[] {
  const [first, second] = parsed.steps;
  return first && second ? parsed.lines.slice(first.lastLine + 1, second.firstLine) : [];
}

function addStep(parsed: ParsedSkill, op: Extract<SkillEditOp, { op: 'add_step' }>): string {
  const content: StepContent = {
    title: op.title,
    detail: op.detail ?? '',
    required: op.required ?? false,
  };
  const { steps, eol } = parsed;
  const section = parsed.workflowSection;
  const at = op.index ?? steps.length;
  if (at > steps.length) throw new SkillEditError(`Adım ${at}. konuma eklenemez`);

  if (!section) {
    const block = renderStep(content, { ...styleOf(parsed, undefined), number: 1 });
    return insertSection(parsed, defaultHeadingOf('workflow')!, block, undefined);
  }
  const lines = [...parsed.lines];
  if (steps.length === 0) {
    const block = renderStep(content, { ...styleOf(parsed, undefined), number: 1 });
    const lead = section.contentEnd !== null || isSpaced(parsed) ? [''] : [];
    lines.splice(
      (section.contentEnd ?? section.headingIndex) + 1,
      0,
      ...withEol([...lead, ...block], eol),
    );
    return join(lines, eol);
  }

  const numbering = numberingOf(steps);
  const reference = steps[Math.min(at, steps.length - 1)]!;
  const block = withEol(
    renderStep(content, { ...styleOf(parsed, reference), number: numbering.start + at }),
    eol,
  );
  const gap = gapOf(parsed);
  if (at < steps.length) lines.splice(steps[at]!.firstLine, 0, ...block, ...gap);
  else lines.splice(steps[steps.length - 1]!.lastLine + 1, 0, ...gap, ...block);
  return renumber(join(lines, eol), numbering);
}

function updateStep(parsed: ParsedSkill, op: Extract<SkillEditOp, { op: 'update_step' }>): string {
  const step = requireStep(parsed, op.index);
  const content: StepContent = {
    title: op.title ?? step.title,
    detail: op.detail ?? step.detail,
    required: op.required ?? step.required,
  };
  const word = step.requiredWord ?? styleOf(parsed, step).requiredWord;
  const lines = [...parsed.lines];
  const detailChanged = op.detail !== undefined && op.detail.trim() !== step.detail;
  if (!detailChanged) {
    if (content.title === step.title && content.required === step.required) return lines.join('');
    // Only the marker line changes; the continuation lines keep their bytes.
    const original = lines[step.firstLine]!;
    const terminator = original.slice(stripEol(original).length);
    const written = stripEol(original).slice(0, step.contentIndent);
    const marker = /\s$/.test(written) ? written : `${written} `;
    lines[step.firstLine] = marker + stepHead(content, word, step.headDetail) + terminator;
    return lines.join('');
  }
  const block = renderStep(content, {
    indent: step.indent,
    number: step.number,
    delimiter: step.delimiter,
    requiredWord: word,
  });
  lines.splice(step.firstLine, step.lastLine - step.firstLine + 1, ...withEol(block, parsed.eol));
  return join(lines, parsed.eol);
}

function removeStep(parsed: ParsedSkill, index: number): string {
  const step = requireStep(parsed, index);
  const { steps } = parsed;
  const lines = [...parsed.lines];
  let from = step.firstLine;
  let to = step.lastLine;
  if (index < steps.length - 1) to = steps[index + 1]!.firstLine - 1;
  else if (index > 0) from = steps[index - 1]!.lastLine + 1;
  lines.splice(from, to - from + 1);
  return renumber(join(lines, parsed.eol), numberingOf(steps));
}

function moveStep(parsed: ParsedSkill, fromIndex: number, toIndex: number): string {
  requireStep(parsed, fromIndex);
  requireStep(parsed, toIndex);
  if (fromIndex === toIndex) return parsed.lines.join('');
  const { steps, eol } = parsed;
  const blocks = steps.map((step) => parsed.lines.slice(step.firstLine, step.lastLine + 1));
  const gaps = steps
    .slice(0, -1)
    .map((step, i) => parsed.lines.slice(step.lastLine + 1, steps[i + 1]!.firstLine));
  const order = blocks.map((_, i) => i);
  order.splice(toIndex, 0, ...order.splice(fromIndex, 1));
  const region: string[] = [];
  order.forEach((blockIndex, position) => {
    // A block that ended the file may lack a terminator; inside the list it needs one.
    const block = blocks[blockIndex]!.map((line) => (line.endsWith('\n') ? line : line + eol));
    region.push(...block, ...(gaps[position] ?? []));
  });
  const first = steps[0]!.firstLine;
  const last = steps[steps.length - 1]!.lastLine;
  const hadTerminator = parsed.lines[last]!.endsWith('\n');
  if (!hadTerminator) region[region.length - 1] = stripEol(region[region.length - 1]!);
  const lines = [...parsed.lines];
  lines.splice(first, last - first + 1, ...region);
  return renumber(join(lines, eol), numberingOf(steps));
}

/* ------------------------------ entry point ------------------------------ */

function applyOp(markdown: string, op: SkillEditOp): string {
  if (op.op === 'set_metadata') return setMetadata(markdown, op);
  const parsed = parseSkill(markdown);
  switch (op.op) {
    case 'set_section':
      return setSection(parsed, op.id, op.markdown);
    case 'add_section':
      return insertSection(parsed, op.heading, contentLines(op.markdown), op.afterId);
    case 'remove_section':
      return removeSection(parsed, op.id);
    case 'add_step':
      return addStep(parsed, op);
    case 'update_step':
      return updateStep(parsed, op);
    case 'remove_step':
      return removeStep(parsed, op.index);
    case 'move_step':
      return moveStep(parsed, op.from, op.to);
  }
}

/**
 * Applies the operations in order, each to the result of the previous one (section ids and
 * step indexes refer to the text as it is at that point). Throws `SkillEditError` naming the
 * failing operation; nothing is partially returned.
 */
export function applySkillOps(markdown: string, ops: readonly SkillEditOp[]): string {
  let current = markdown;
  ops.forEach((op, index) => {
    try {
      current = applyOp(current, op);
    } catch (err) {
      if (err instanceof SkillEditError && err.opIndex === null) err.opIndex = index;
      throw err;
    }
  });
  return current;
}
