import { AgentCapability, DefinitionName, StudioTool, TaskType } from '@studio/contracts';
import type { DefinitionIssue } from '@studio/contracts';
import { PORTABLE_KEYS } from './parse.ts';
import type { ParsedSkill } from './parse.ts';

/** Every validation code of docs/SKILLS.md. Errors make a skill unsaveable and unassignable. */

export const RESERVED_SKILL_NAMES = ['anthropic-skills', 'synced'];
export const DESCRIPTION_MAX = 1024;
export const LARGE_SKILL_LINES = 500;
const VERSION = /^\d+\.\d+\.\d+$/;

export interface ValidateSkillOptions {
  /** Directory the skill lives in (or will live in); the frontmatter name must match it. */
  dirName?: string;
  /** Known agent ids; null or absent skips the `agents.unknown` check. */
  knownAgents?: readonly string[] | null;
}

export function validateSkill(
  parsed: ParsedSkill,
  options: ValidateSkillOptions = {},
): DefinitionIssue[] {
  const issues: DefinitionIssue[] = [...parsed.issues];
  const error = (code: string, message: string, line?: number): void => {
    issues.push({ severity: 'error', code, message, ...(line !== undefined ? { line } : {}) });
  };
  const warning = (code: string, message: string, line?: number): void => {
    issues.push({ severity: 'warning', code, message, ...(line !== undefined ? { line } : {}) });
  };

  const { raw, frontmatter } = parsed;
  if (frontmatter?.data) {
    const lineOf = (key: string): number | undefined => {
      const index = parsed.lines.findIndex(
        (line, i) => i > 0 && i < frontmatter.closeLine && line.startsWith(`${key}:`),
      );
      return index === -1 ? undefined : index + 1;
    };

    /* ---- name ---- */
    const name = raw.name;
    if (name === undefined || name === null || name === '')
      error('name.missing', 'Ön bilgide "name" yok');
    else if (typeof name !== 'string' || !DefinitionName.safeParse(name).success)
      error(
        'name.invalid',
        'Ad yalnız küçük harf, rakam ve tire içerebilir (en çok 64 karakter)',
        lineOf('name'),
      );
    else if (RESERVED_SKILL_NAMES.includes(name))
      error('name.reserved', `"${name}" ayrılmış bir addır`, lineOf('name'));
    else if (options.dirName !== undefined && name !== options.dirName)
      error(
        'name.mismatch',
        `Ön bilgideki ad ("${name}") dizin adıyla ("${options.dirName}") aynı olmalı`,
        lineOf('name'),
      );

    /* ---- description ---- */
    const description = raw.description;
    if (typeof description !== 'string' || description.trim() === '')
      error('description.missing', 'Ön bilgide "description" yok', lineOf('description'));
    else if (description.trim().length > DESCRIPTION_MAX)
      error(
        'description.too_long',
        `Açıklama en çok ${DESCRIPTION_MAX} karakter olabilir (${description.trim().length})`,
        lineOf('description'),
      );

    /* ---- metadata ---- */
    const metadata = raw.metadata;
    if (metadata !== undefined && metadata !== null) {
      if (typeof metadata !== 'object' || Array.isArray(metadata))
        error('metadata.not_map', '"metadata" anahtar-değer haritası olmalı', lineOf('metadata'));
      else {
        for (const [key, value] of Object.entries(metadata as Record<string, unknown>)) {
          if (typeof value !== 'string')
            error(
              'metadata.non_string',
              `"metadata.${key}" dizge olmalı (sayı ve listeler tırnak içinde yazılır)`,
              lineOf('metadata'),
            );
        }
        const version = (metadata as Record<string, unknown>)['studio-version'];
        if (typeof version === 'string' && !VERSION.test(version.trim()))
          error('version.invalid', `"studio-version" semver olmalı (1.0.0); "${version}" değil`);
      }
    }

    /* ---- tools, agents, task types, capabilities ---- */
    const tools = raw['allowed-tools'];
    if (tools !== undefined && tools !== null && typeof tools !== 'string' && !Array.isArray(tools))
      error('tools.unknown', '"allowed-tools" dizge ya da liste olmalı', lineOf('allowed-tools'));
    if (Array.isArray(tools) && tools.some((tool) => typeof tool !== 'string'))
      error(
        'tools.unknown',
        '"allowed-tools" yalnız araç adları içerebilir',
        lineOf('allowed-tools'),
      );
    for (const tool of new Set(parsed.lists.allowedTools)) {
      if (!StudioTool.safeParse(tool).success)
        error('tools.unknown', `"${tool}" bir Studio aracı değil`, lineOf('allowed-tools'));
    }
    for (const agent of new Set(parsed.lists.supportedAgents)) {
      const known =
        DefinitionName.safeParse(agent).success &&
        (options.knownAgents === undefined ||
          options.knownAgents === null ||
          options.knownAgents.includes(agent));
      if (!known) warning('agents.unknown', `"${agent}" bilinen bir ajan değil`);
    }
    for (const taskType of new Set(parsed.lists.taskTypes)) {
      if (!TaskType.safeParse(taskType).success)
        warning('task_types.unknown', `"${taskType}" bilinen bir görev türü değil`);
    }
    for (const capability of new Set(parsed.lists.requiredCapabilities)) {
      if (!AgentCapability.safeParse(capability).success)
        warning('capabilities.unknown', `"${capability}" bilinen bir yetenek değil`);
    }

    /* ---- portability ---- */
    for (const key of Object.keys(raw)) {
      if (!(PORTABLE_KEYS as readonly string[]).includes(key))
        warning(
          'frontmatter.unknown_key',
          `"${key}" taşınabilir bir anahtar değil; başka Claude yüzeylerinde reddedilebilir`,
          lineOf(key),
        );
    }
  }

  /* ---- body ---- */
  if (parsed.bodyEmpty) error('body.empty', 'Gövde boş', parsed.bodyStart + 1);
  else if (!parsed.workflowSection)
    warning('workflow.missing', 'İş akışı bölümü yok ("## İş akışı")');
  else if (parsed.steps.length === 0)
    warning(
      'workflow.empty',
      'İş akışı bölümünde numaralı adım yok',
      parsed.workflowSection.startLine,
    );

  for (const link of parsed.links) {
    if (link.status === 'outside')
      error('link.outside', `Bağ skill dizininin dışına gidiyor: ${link.path}`, link.line);
    else if (link.status === 'missing')
      warning('link.missing', `Bağın gösterdiği dosya yok: ${link.path}`, link.line);
  }

  if (parsed.lines.length > LARGE_SKILL_LINES)
    warning(
      'size.large',
      `Dosya ${parsed.lines.length} satır; ${LARGE_SKILL_LINES} satırı aşan skill'ler bölünmeli`,
    );

  return issues.map((issue) => ({ ...issue, message: issue.message.slice(0, 500) }));
}

export function hasErrors(issues: DefinitionIssue[]): boolean {
  return issues.some((issue) => issue.severity === 'error');
}
