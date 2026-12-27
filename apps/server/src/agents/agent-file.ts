import { Document, isCollection, isMap, isNode, parseDocument, stringify, YAMLSeq } from 'yaml';
import {
  AGENT_DEFAULT_LIMITS,
  AgentCapability,
  AgentDefinition,
  AgentLimits,
  AgentStatus,
  DefinitionName,
  ProviderKind,
  StudioTool,
  TaskType,
  Version,
} from '@studio/contracts';
import type { DefinitionIssue } from '@studio/contracts';

/**
 * `AGENT.md` ↔ `AgentDefinition` (docs/AGENTS.md). The file is the source of truth:
 *
 *   ---
 *   name, description, model, tools            portable keys
 *   studio: { title, role, version, status, provider, expertise, capabilities,
 *             supported-tasks, skills, inputs, output-format, quality-criteria,
 *             evidence-requirements, limits: { max-turns, max-duration-ms } }
 *   ---
 *   body = instructions
 *
 * Parsing is tolerant (a broken file still yields issues instead of an exception); writing
 * goes through the YAML document, so comments, key order and unknown keys survive.
 */

export const AGENT_FILE_NAME = 'AGENT.md';
const DEFAULT_VERSION = '1.0.0';

const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

const TOP_KEYS = new Set(['name', 'description', 'model', 'tools', 'studio']);
const STUDIO_KEYS = new Set([
  'title',
  'role',
  'version',
  'status',
  'provider',
  'expertise',
  'capabilities',
  'supported-tasks',
  'skills',
  'inputs',
  'output-format',
  'quality-criteria',
  'evidence-requirements',
  'limits',
]);

/** Frontmatter keys whose value must be a YAML list (all of them; everything else is scalar). */
export const AGENT_LIST_FIELDS = [
  'tools',
  'studio.expertise',
  'studio.capabilities',
  'studio.supported-tasks',
  'studio.skills',
  'studio.inputs',
  'studio.output-format',
  'studio.quality-criteria',
  'studio.evidence-requirements',
] as const;

/** The same, as one sentence for tool descriptions. */
export const AGENT_LIST_FIELDS_TEXT = `AGENT.md ön bilgisinde şu alanlar YAML LİSTESİDİR, düz metin (dizge) değil: ${AGENT_LIST_FIELDS.map((key) => `\`${key}\``).join(', ')}. Tek öğe de liste olarak yazılır: \`output-format: [Kısa özet, Bulgular tablosu]\`. Öğe virgül ya da iki nokta üst üste içeriyorsa tırnak içine alınır ya da alt alta "- öğe" biçimi kullanılır. Diğer alanlar (\`name\`, \`description\`, \`model\`, \`title\`, \`role\`, \`version\`, \`status\`, \`provider\`) tek değerdir; \`limits\` bir haritadır.`;

const LIST_EXAMPLES: Record<string, string> = {
  tools: 'tools: [skill.list, skill.read]',
  capabilities: 'capabilities: [test_design, ui_testing]',
  'supported-tasks': 'supported-tasks: [ui_test, api_test]',
  skills: 'skills: [professional-qa]',
  expertise: 'expertise: [Form doğrulama, Sınır değer analizi]',
  inputs: 'inputs: [Görev metni, Varsa gereksinim]',
  'output-format': 'output-format: [Kısa özet, Bulgular tablosu]',
  'quality-criteria': 'quality-criteria: [Her bulgunun kanıtı var]',
  'evidence-requirements': 'evidence-requirements: [Her hüküm bir araç sonucuna dayanır]',
};

/** "Must be a list", with what was given instead and a one-line example of the right shape. */
function listShapeMessage(key: string, value: unknown): string {
  const label = key === 'tools' ? '"tools"' : `"studio.${key}"`;
  const given =
    typeof value === 'string'
      ? 'düz metin (dizge) verildi'
      : Array.isArray(value)
        ? 'listenin bir öğesi metin değil (öğede ": " varsa YAML onu haritaya çevirir; öğeyi tırnak içine al)'
        : 'liste olmayan bir değer verildi';
  return `${label} bir YAML metin listesi olmalı; ${given}. Beklenen biçim, ör.: ${LIST_EXAMPLES[key] ?? `${key}: [öğe 1, öğe 2]`}`;
}

export type SkillLookup = (name: string) => 'ok' | 'missing' | 'invalid' | 'archived';

export interface ParseAgentOptions {
  /** Directory name / id the file is stored under; a different `name` is `name.mismatch`. */
  expectedId?: string | undefined;
  /** When given, assigned skills that cannot be used become `skills.missing` warnings. */
  skillLookup?: SkillLookup | undefined;
}

export interface ParsedAgentFile {
  /** Null when the file cannot be read as a definition at all. */
  definition: AgentDefinition | null;
  issues: DefinitionIssue[];
  /** No error-level issue. Only a valid definition can be saved, enabled or run. */
  valid: boolean;
  /** Frontmatter keys Studio does not know (`studio.x` for nested ones); they are preserved. */
  unknownKeys: string[];
}

interface Split {
  yaml: string;
  body: string;
  /** 1-based line of the first frontmatter line. */
  yamlLine: number;
}

function split(markdown: string): Split | null {
  const match = FRONTMATTER.exec(markdown);
  if (!match) return null;
  return { yaml: match[1] ?? '', body: markdown.slice(match[0].length), yamlLine: 2 };
}

/** The Studio version in the file's frontmatter, for the definition store's revision list. */
export function agentVersionOf(markdown: string): string | null {
  const parts = split(markdown);
  if (!parts) return null;
  try {
    const doc = parseDocument(parts.yaml);
    const version = doc.getIn(['studio', 'version']);
    const text = typeof version === 'number' ? String(version) : version;
    return typeof text === 'string' && Version.safeParse(text).success ? text : null;
  } catch {
    return null;
  }
}

function error(code: string, message: string, line?: number): DefinitionIssue {
  return { severity: 'error', code, message, ...(line !== undefined ? { line } : {}) };
}

function warning(code: string, message: string): DefinitionIssue {
  return { severity: 'warning', code, message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** YAML list of scalars, or (portable `tools` form) one comma/space separated string. */
function stringList(value: unknown, allowInline: boolean): string[] | null {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') out.push(item.trim());
      else if (typeof item === 'number' || typeof item === 'boolean') out.push(String(item));
      else return null;
    }
    return out.filter((item) => item !== '');
  }
  if (typeof value === 'string' && allowInline)
    return value
      .split(/[\s,]+/)
      .map((item) => item.trim())
      .filter((item) => item !== '');
  return null;
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

/**
 * Parses and validates. Unknown tools, capabilities and task types are reported and LEFT OUT
 * of the returned definition: nothing outside the closed catalogues ever reaches a run.
 */
export function parseAgentFile(markdown: string, options: ParseAgentOptions = {}): ParsedAgentFile {
  const issues: DefinitionIssue[] = [];
  const done = (definition: AgentDefinition | null, unknownKeys: string[] = []) => ({
    definition,
    issues,
    valid: definition !== null && !issues.some((issue) => issue.severity === 'error'),
    unknownKeys,
  });

  const parts = split(markdown);
  if (!parts) {
    issues.push(
      error('frontmatter.missing', 'Dosya "---" ile ayrılmış bir ön bilgiyle başlamalı', 1),
    );
    return done(null);
  }
  const doc = parseDocument(parts.yaml);
  if (doc.errors.length > 0) {
    for (const problem of doc.errors.slice(0, 5))
      issues.push(
        error(
          'frontmatter.invalid_yaml',
          `Ön bilgi YAML olarak okunamadı: ${(problem.message.split('\n')[0] ?? '').slice(0, 300)}`,
          problem.linePos?.[0] ? problem.linePos[0].line + parts.yamlLine - 1 : undefined,
        ),
      );
    return done(null);
  }
  let raw: unknown;
  try {
    raw = doc.toJS({ maxAliasCount: 0 });
  } catch {
    raw = null;
  }
  if (!isRecord(raw)) {
    issues.push(error('frontmatter.invalid_yaml', 'Ön bilgi bir anahtar–değer haritası olmalı', 1));
    return done(null);
  }

  const studioRaw = raw.studio;
  if (studioRaw !== undefined && studioRaw !== null && !isRecord(studioRaw))
    issues.push(error('studio.invalid', '"studio" bir harita olmalı'));
  const studio: Record<string, unknown> = isRecord(studioRaw) ? studioRaw : {};
  const unknownKeys = [
    ...Object.keys(raw).filter((key) => !TOP_KEYS.has(key)),
    ...Object.keys(studio)
      .filter((key) => !STUDIO_KEYS.has(key))
      .map((key) => `studio.${key}`),
  ];

  /* ---- name ---- */
  let id = '';
  if (typeof raw.name !== 'string' || raw.name.trim() === '')
    issues.push(error('name.missing', 'Ön bilgide "name" yok'));
  else {
    id = raw.name.trim();
    if (!DefinitionName.safeParse(id).success)
      issues.push(
        error(
          'name.invalid',
          `"name" yalnız küçük harf, rakam ve tire içerebilir: "${id.slice(0, 80)}"`,
        ),
      );
    else if (options.expectedId !== undefined && options.expectedId !== id)
      issues.push(
        error(
          'name.mismatch',
          `"name" (${id}) ajan kimliğiyle (${options.expectedId}) aynı olmalı`,
        ),
      );
  }

  /* ---- description ---- */
  let description = '';
  if (typeof raw.description !== 'string' || raw.description.trim() === '')
    issues.push(error('description.missing', 'Ön bilgide "description" yok'));
  else description = raw.description.trim();

  /* ---- tools: the closed catalogue ---- */
  const allowedTools: StudioTool[] = [];
  const toolNames = stringList(raw.tools, true);
  if (toolNames === null) issues.push(error('tools.unknown', listShapeMessage('tools', raw.tools)));
  for (const name of unique(toolNames ?? [])) {
    const parsed = StudioTool.safeParse(name);
    if (parsed.success) allowedTools.push(parsed.data);
    else
      issues.push(
        error(
          'tools.unknown',
          `"${name.slice(0, 80)}" bir Studio aracı değil; ajanlara yalnız Studio araç kataloğundan araç verilebilir`,
        ),
      );
  }

  /* ---- enumerated lists ---- */
  const capabilities: AgentCapability[] = [];
  const capabilityNames = stringList(studio.capabilities, false);
  if (capabilityNames === null)
    issues.push(
      error('capabilities.unknown', listShapeMessage('capabilities', studio.capabilities)),
    );
  for (const name of unique(capabilityNames ?? [])) {
    const parsed = AgentCapability.safeParse(name);
    if (parsed.success) capabilities.push(parsed.data);
    else issues.push(error('capabilities.unknown', `Tanınmayan yetenek: "${name.slice(0, 80)}"`));
  }

  const supportedTasks: TaskType[] = [];
  const taskNames = stringList(studio['supported-tasks'], false);
  if (taskNames === null)
    issues.push(
      error('tasks.unknown', listShapeMessage('supported-tasks', studio['supported-tasks'])),
    );
  for (const name of unique(taskNames ?? [])) {
    const parsed = TaskType.safeParse(name);
    if (parsed.success) supportedTasks.push(parsed.data);
    else issues.push(error('tasks.unknown', `Tanınmayan görev türü: "${name.slice(0, 80)}"`));
  }

  /* ---- skills ---- */
  const skills: string[] = [];
  const skillNames = stringList(studio.skills, false);
  if (skillNames === null)
    issues.push(error('skills.invalid_name', listShapeMessage('skills', studio.skills)));
  for (const name of unique(skillNames ?? [])) {
    if (!DefinitionName.safeParse(name).success) {
      issues.push(error('skills.invalid_name', `Geçersiz skill adı: "${name.slice(0, 80)}"`));
      continue;
    }
    skills.push(name);
    const state = options.skillLookup?.(name);
    if (state !== undefined && state !== 'ok')
      issues.push(
        warning(
          'skills.missing',
          state === 'missing'
            ? `"${name}" adında bir skill yok; çalıştırmada kullanılmaz`
            : state === 'invalid'
              ? `"${name}" skill'i geçersiz; çalıştırmada kullanılmaz`
              : `"${name}" skill'i arşivde; çalıştırmada kullanılmaz`,
        ),
      );
  }

  /* ---- scalars ---- */
  let version = DEFAULT_VERSION;
  if (studio.version !== undefined && studio.version !== null) {
    const text = String(studio.version);
    if (Version.safeParse(text).success) version = text;
    else
      issues.push(
        error('version.invalid', `"studio.version" 1.0.0 biçiminde olmalı: "${text.slice(0, 40)}"`),
      );
  }

  let status: AgentStatus = 'enabled';
  if (studio.status !== undefined && studio.status !== null) {
    const parsed = AgentStatus.safeParse(studio.status);
    if (parsed.success) status = parsed.data;
    else
      issues.push(
        error('status.invalid', '"studio.status" enabled, disabled ya da archived olmalı'),
      );
  }

  let provider: ProviderKind | null = null;
  if (studio.provider !== undefined && studio.provider !== null) {
    const parsed = ProviderKind.safeParse(studio.provider);
    if (parsed.success) provider = parsed.data;
    else
      issues.push(
        error('provider.invalid', '"studio.provider" bilinen bir sağlayıcı ya da null olmalı'),
      );
  }

  let model: string | null = null;
  if (raw.model !== undefined && raw.model !== null) {
    if (typeof raw.model === 'string' && raw.model.trim() !== '') model = raw.model.trim();
    else issues.push(error('model.invalid', '"model" bir dizge ya da null olmalı'));
  }

  let limits: AgentLimits = { ...AGENT_DEFAULT_LIMITS };
  if (studio.limits !== undefined && studio.limits !== null) {
    const given = isRecord(studio.limits) ? studio.limits : null;
    const parsed = AgentLimits.safeParse({
      maxTurns: given?.['max-turns'] ?? AGENT_DEFAULT_LIMITS.maxTurns,
      maxDurationMs: given?.['max-duration-ms'] ?? AGENT_DEFAULT_LIMITS.maxDurationMs,
    });
    if (given !== null && parsed.success) limits = parsed.data;
    else
      issues.push(
        error(
          'limits.invalid',
          '"studio.limits": max-turns 1–200, max-duration-ms 10000–3600000 arasında tam sayı olmalı',
        ),
      );
  }

  const title =
    typeof studio.title === 'string' && studio.title.trim() !== '' ? studio.title.trim() : id;
  const role =
    typeof studio.role === 'string' && studio.role.trim() !== '' ? studio.role.trim() : title;

  const freeList = (key: string): string[] => {
    const list = stringList(studio[key], false);
    if (list === null) {
      issues.push(error('field.invalid', listShapeMessage(key, studio[key])));
      return [];
    }
    return list;
  };

  const instructions = parts.body.trim();
  if (instructions === '')
    issues.push(error('instructions.empty', 'Gövde boş: ajanın yönergesi yazılmalı'));

  const candidate = {
    id,
    name: title,
    description,
    role,
    expertise: freeList('expertise'),
    instructions,
    capabilities,
    supportedTasks,
    allowedTools,
    skills,
    provider,
    model,
    inputs: freeList('inputs'),
    outputFormat: freeList('output-format'),
    qualityCriteria: freeList('quality-criteria'),
    evidenceRequirements: freeList('evidence-requirements'),
    limits,
    version,
    status,
  };
  const checked = AgentDefinition.safeParse(candidate);
  if (checked.success) return done(checked.data, unknownKeys);

  // Whatever the specific checks above did not name (length and count limits).
  const named = new Set(['id', 'description']);
  for (const issue of checked.error.issues.slice(0, 20)) {
    const field = String(issue.path[0] ?? '');
    if (
      named.has(field) &&
      issues.some((known) => known.code.startsWith(field === 'id' ? 'name.' : field))
    )
      continue;
    issues.push(error('field.invalid', `${issue.path.join('.')}: ${issue.message}`.slice(0, 500)));
  }
  return done(null, unknownKeys);
}

/* ------------------------------ writing ------------------------------ */

const YAML_OUT = { lineWidth: 0, flowCollectionPadding: false } as const;

type YamlValue = string | number | null | readonly string[] | Record<string, number>;

/** One value as it is written after `key: ` on a single line; null when it needs more lines. */
function inline(value: YamlValue): string | null {
  let text: string;
  if (value === null) text = 'null';
  else if (typeof value === 'number') text = String(value);
  else if (typeof value === 'string') text = stringify(value, YAML_OUT).replace(/\n$/, '');
  else if (Array.isArray(value)) {
    const seq = new YAMLSeq();
    seq.flow = true;
    for (const item of value) seq.add(item);
    text = new Document(seq).toString(YAML_OUT).replace(/\n$/, '');
  } else
    text = `{ ${Object.entries(value as Record<string, number>)
      .map(([key, item]) => `${key}: ${item}`)
      .join(', ')} }`;
  return text.includes('\n') ? null : text;
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function readPath(yaml: string, path: readonly string[]): { ok: boolean; value: unknown } {
  const doc = parseDocument(yaml);
  if (doc.errors.length > 0) return { ok: false, value: undefined };
  try {
    return { ok: true, value: pick(doc.toJS({ maxAliasCount: 0 }), path) };
  } catch {
    return { ok: false, value: undefined };
  }
}

function pick(root: unknown, path: readonly string[]): unknown {
  let current: unknown = root;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

function lineEnd(text: string, from: number): number {
  const index = text.indexOf('\n', from);
  return index === -1 ? text.length : index;
}

/**
 * Sets one frontmatter value by editing only that value's characters in the source text, so
 * every other byte (comments, spacing, key order, unknown keys) stays as the author wrote it.
 * The result is parsed again and compared; when the surgical edit cannot express the change
 * (multi-line strings, exotic layouts) the YAML document is re-serialized instead.
 */
function setYamlPath(yaml: string, path: readonly string[], value: YamlValue): string {
  const doc = parseDocument(yaml);
  const text = inline(value);
  const verified = (candidate: string | null): string | null => {
    if (candidate === null) return null;
    const check = readPath(candidate, path);
    return check.ok && sameValue(check.value, value) ? candidate : null;
  };

  const surgical = (): string | null => {
    if (text === null || doc.errors.length > 0) return null;
    if (doc.contents === null && path.length === 1) return `${yaml}${path[0]}: ${text}\n`;
    if (!isMap(doc.contents)) return null;
    const node = doc.getIn(path, true);
    if (isNode(node) && node.range) {
      const [start, end] = node.range;
      // An empty value (`key:`) has no characters of its own: the new one needs a space.
      const gap = start === end && yaml[start - 1] === ':' ? ' ' : '';
      return `${yaml.slice(0, start)}${gap}${text}${yaml.slice(end)}`;
    }
    const base = yaml === '' || yaml.endsWith('\n') ? yaml : `${yaml}\n`;
    if (path.length === 1) return `${base}${path[0]}: ${text}\n`;
    const parent = doc.getIn(path.slice(0, -1), true);
    const key = path[path.length - 1]!;
    if (parent === undefined && path.length === 2) return `${base}${path[0]}:\n  ${key}: ${text}\n`;
    if (!isMap(parent) || parent.flow || parent.items.length === 0 || !parent.range) return null;
    const firstKey = parent.items[0]!.key;
    if (!isNode(firstKey) || !firstKey.range) return null;
    const keyStart = firstKey.range[0];
    const indent = yaml.slice(yaml.lastIndexOf('\n', keyStart - 1) + 1, keyStart);
    if (indent.trim() !== '') return null;
    const last = parent.items[parent.items.length - 1]!;
    const anchor = isNode(last.value) && last.value.range ? last.value.range[1] : null;
    if (anchor === null) return null;
    const at = lineEnd(yaml, Math.max(anchor - 1, 0));
    return `${yaml.slice(0, at)}\n${indent}${key}: ${text}${yaml.slice(at)}`;
  };

  const done = verified(surgical());
  if (done !== null) return done;
  // Fallback: let the YAML library write the document (formatting may be normalized).
  const fresh = doc.errors.length > 0 || !isMap(doc.contents) ? new Document({}) : doc;
  const node = fresh.createNode(value);
  if (isCollection(node))
    node.flow = Array.isArray(value) ? value.every((item) => item.length <= 60) : true;
  fresh.setIn(path as string[], node);
  return fresh.toString(YAML_OUT);
}

/** Every definition field as a frontmatter path, in the order a new file lists them. */
function fields(definition: AgentDefinition): Array<[string[], YamlValue]> {
  return [
    [['name'], definition.id],
    [['description'], definition.description],
    [['model'], definition.model],
    [['tools'], definition.allowedTools],
    [['studio', 'title'], definition.name],
    [['studio', 'role'], definition.role],
    [['studio', 'version'], definition.version],
    [['studio', 'status'], definition.status],
    [['studio', 'provider'], definition.provider],
    [['studio', 'expertise'], definition.expertise],
    [['studio', 'capabilities'], definition.capabilities],
    [['studio', 'supported-tasks'], definition.supportedTasks],
    [['studio', 'skills'], definition.skills],
    [['studio', 'inputs'], definition.inputs],
    [['studio', 'output-format'], definition.outputFormat],
    [['studio', 'quality-criteria'], definition.qualityCriteria],
    [['studio', 'evidence-requirements'], definition.evidenceRequirements],
    [
      ['studio', 'limits'],
      {
        'max-turns': definition.limits.maxTurns,
        'max-duration-ms': definition.limits.maxDurationMs,
      },
    ],
  ];
}

/** Writes every field whose value differs from what the frontmatter already says. */
function applyFields(yaml: string, definition: AgentDefinition): string {
  let text = yaml;
  for (const [path, value] of fields(definition)) {
    const current = readPath(text, path);
    let now = current.value;
    // The portable inline form (`tools: a, b`) counts as equal to the same list.
    if (path[0] === 'tools') now = stringList(now, true) ?? now;
    if (path[1] === 'version' && typeof now === 'number') now = String(now);
    if (current.ok && now !== undefined && sameValue(now, value)) continue;
    text = setYamlPath(text, path, value);
  }
  return text;
}

function assemble(yaml: string, body: string): string {
  return `---\n${yaml === '' || yaml.endsWith('\n') ? yaml : `${yaml}\n`}---\n${body}`;
}

/** A new `AGENT.md` from a definition. */
export function serializeAgentFile(definition: AgentDefinition): string {
  return assemble(applyFields('', definition), `\n${definition.instructions.trim()}\n`);
}

/**
 * Writes a structured definition onto an existing file: only fields whose value changed are
 * rewritten, unknown frontmatter keys and comments stay, and the body is replaced only when
 * the instructions really differ. A base that cannot be parsed is replaced by a fresh file.
 */
export function applyDefinition(baseMarkdown: string, definition: AgentDefinition): string {
  const parts = split(baseMarkdown);
  if (!parts) return serializeAgentFile(definition);
  const doc = parseDocument(parts.yaml);
  if (doc.errors.length > 0 || (doc.contents !== null && !isMap(doc.contents)))
    return serializeAgentFile(definition);
  const body =
    parts.body.trim() === definition.instructions.trim()
      ? parts.body
      : `\n${definition.instructions.trim()}\n`;
  return assemble(applyFields(parts.yaml, definition), body);
}

export interface AgentFilePatch {
  id?: string;
  title?: string;
  status?: AgentStatus;
  skills?: string[];
  version?: string;
}

/**
 * Changes single frontmatter fields in place (assign skills, set status, rename a copy, bump
 * the version). The body is kept byte for byte; so is everything in the frontmatter that is
 * not named in the patch. Returns null when the file has no readable frontmatter.
 */
export function patchAgentFile(markdown: string, patch: AgentFilePatch): string | null {
  const parts = split(markdown);
  if (!parts) return null;
  const doc = parseDocument(parts.yaml);
  if (doc.errors.length > 0 || !isMap(doc.contents)) return null;
  let yaml = parts.yaml;
  if (patch.id !== undefined) yaml = setYamlPath(yaml, ['name'], patch.id);
  if (patch.title !== undefined) yaml = setYamlPath(yaml, ['studio', 'title'], patch.title);
  if (patch.status !== undefined) yaml = setYamlPath(yaml, ['studio', 'status'], patch.status);
  if (patch.version !== undefined) yaml = setYamlPath(yaml, ['studio', 'version'], patch.version);
  if (patch.skills !== undefined) yaml = setYamlPath(yaml, ['studio', 'skills'], patch.skills);
  return assemble(yaml, parts.body);
}

/** 1.4.2 → 1.4.3 */
export function bumpPatch(version: string): string {
  const [major, minor, patch] = version.split('.').map(Number);
  return `${major ?? 1}.${minor ?? 0}.${(patch ?? 0) + 1}`;
}
