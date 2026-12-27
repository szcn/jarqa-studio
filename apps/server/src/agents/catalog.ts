import { AGENT_DEFAULT_LIMITS } from '@studio/contracts';
import type {
  AgentDefinition,
  AgentDetail,
  AgentStatus,
  AgentSummary,
  DefinitionDiff,
  DefinitionIssue,
  DefinitionRevision,
  RevisionOrigin,
  ToolInfo,
} from '@studio/contracts';
import { diffLines } from '../definitions/diff.ts';
import { DefinitionInvalidError } from '../definitions/errors.ts';
import type { DefinitionRecord, DefinitionStore } from '../definitions/store.ts';
import { NotFoundError, ValidationError } from '../errors.ts';
import type { EventBus } from '../events/bus.ts';
import {
  applyDefinition,
  bumpPatch,
  parseAgentFile,
  patchAgentFile,
  serializeAgentFile,
} from './agent-file.ts';
import type { ParsedAgentFile, SkillLookup } from './agent-file.ts';
import type { SkillCatalog } from './ports.ts';
import type { ToolCatalog } from './tool-catalog.ts';

export interface LoadedAgent {
  id: string;
  record: DefinitionRecord;
  parsed: ParsedAgentFile;
  /** The parsed definition, or a disabled placeholder when the file cannot be read as one. */
  definition: AgentDefinition;
  summary: AgentSummary;
  /** Parsed without error-level issues: the only state in which an agent can run. */
  valid: boolean;
}

export interface AgentValidation {
  definition: AgentDefinition | null;
  issues: DefinitionIssue[];
  valid: boolean;
}

export interface AgentWrite {
  /** Exactly one of `markdown` / `definition`. */
  markdown?: string | undefined;
  definition?: AgentDefinition | undefined;
  note?: string | undefined;
  origin?: RevisionOrigin;
}

export interface AgentServiceOptions {
  /** Definition store over `library/agents` (builtin) and `<dataDir>/agents` (user). */
  store: DefinitionStore;
  skills: SkillCatalog;
  bus: EventBus;
  /** Which tools work on this server (shared with the runtime). */
  tools: ToolCatalog;
}

/** Shown for a file that cannot be parsed, so it still appears (invalid) in the catalogue. */
function placeholder(id: string, issues: DefinitionIssue[]): AgentDefinition {
  const first = issues.find((issue) => issue.severity === 'error')?.message ?? 'Tanım okunamadı';
  return {
    id,
    name: id,
    description: first.slice(0, 600),
    role: '—',
    expertise: [],
    instructions: '',
    capabilities: [],
    supportedTasks: [],
    allowedTools: [],
    skills: [],
    provider: null,
    model: null,
    inputs: [],
    outputFormat: [],
    qualityCriteria: [],
    evidenceRequirements: [],
    limits: { ...AGENT_DEFAULT_LIMITS },
    version: '1.0.0',
    status: 'disabled',
  };
}

/**
 * The agent catalogue: every operation on `AGENT.md` files. The file is the source of truth;
 * this class parses, validates, and writes through the versioned definition store. Every
 * change publishes `agent.changed`.
 */
export class AgentService {
  readonly #store: DefinitionStore;
  readonly #skills: SkillCatalog;
  readonly #bus: EventBus;
  readonly #tools: ToolCatalog;

  constructor(options: AgentServiceOptions) {
    this.#store = options.store;
    this.#skills = options.skills;
    this.#bus = options.bus;
    this.#tools = options.tools;
  }

  tools(): ToolInfo[] {
    return this.#tools.list();
  }

  #skillLookup: SkillLookup = (name) => {
    const skill = this.#skills.get(name);
    if (!skill) return 'missing';
    if (!skill.valid) return 'invalid';
    return skill.archived ? 'archived' : 'ok';
  };

  #load(record: DefinitionRecord): LoadedAgent {
    const parsed: ParsedAgentFile = record.oversize
      ? {
          definition: null,
          issues: [
            {
              severity: 'error',
              code: 'size.too_large',
              message: 'AGENT.md boyut sınırını aşıyor',
            },
          ],
          valid: false,
          unknownKeys: [],
        }
      : parseAgentFile(record.markdown, {
          expectedId: record.name,
          skillLookup: this.#skillLookup,
        });
    const definition = parsed.definition
      ? { ...parsed.definition, id: record.name }
      : placeholder(record.name, parsed.issues);
    const { instructions: _instructions, ...rest } = definition;
    const summary: AgentSummary = {
      ...rest,
      source: record.source,
      valid: parsed.valid,
      errorCount: parsed.issues.filter((issue) => issue.severity === 'error').length,
      warningCount: parsed.issues.filter((issue) => issue.severity === 'warning').length,
      revision: record.revision,
      unavailableTools: definition.allowedTools.filter((tool) => !this.#tools.isAvailable(tool)),
      missingSkills: definition.skills.filter((name) => this.#skillLookup(name) !== 'ok'),
      updatedAt: record.updatedAt,
    };
    return { id: record.name, record, parsed, definition, summary, valid: parsed.valid };
  }

  #detail(agent: LoadedAgent): AgentDetail {
    return {
      agent: agent.summary,
      definition: agent.definition,
      markdown: agent.record.markdown,
      issues: agent.parsed.issues,
      revisions: agent.record.revisions,
    };
  }

  #changed(agentId: string, revision: number | null): void {
    this.#bus.publish({ type: 'agent.changed', payload: { agentId, revision } });
  }

  /* ------------------------------ reading ------------------------------ */

  /** Without a filter: every agent that is not archived. */
  list(filter: { status?: AgentStatus | undefined } = {}): AgentSummary[] {
    return this.loadAll()
      .map((agent) => agent.summary)
      .filter((summary) =>
        filter.status !== undefined
          ? summary.status === filter.status
          : summary.status !== 'archived',
      );
  }

  loadAll(): LoadedAgent[] {
    return this.#store.list().map((record) => this.#load(record));
  }

  load(id: string): LoadedAgent | undefined {
    const record = this.#store.get(id);
    return record ? this.#load(record) : undefined;
  }

  get(id: string): AgentDetail {
    const agent = this.load(id);
    if (!agent) throw new NotFoundError('Ajan bulunamadı');
    return this.#detail(agent);
  }

  validate(markdown: string, expectedId?: string): AgentValidation {
    const parsed = parseAgentFile(markdown, { expectedId, skillLookup: this.#skillLookup });
    return { definition: parsed.definition, issues: parsed.issues, valid: parsed.valid };
  }

  /** Structured definition → `AGENT.md` text, on top of `baseMarkdown` when given. Saves nothing. */
  preview(
    definition: AgentDefinition,
    baseMarkdown?: string,
  ): AgentValidation & { markdown: string } {
    const markdown =
      baseMarkdown !== undefined
        ? applyDefinition(baseMarkdown, definition)
        : serializeAgentFile(definition);
    return { markdown, ...this.validate(markdown) };
  }

  revisions(id: string): DefinitionRevision[] {
    return this.#store.require(id).revisions;
  }

  revisionContent(id: string, revision: number): string {
    return this.#store.readRevision(id, revision);
  }

  diff(id: string, from: number, to: number): DefinitionDiff {
    return {
      from,
      to,
      ...diffLines(this.#store.readRevision(id, from), this.#store.readRevision(id, to)),
    };
  }

  /** Ids of every agent file, readable or not. */
  ids(): string[] {
    return this.#store.list().map((record) => record.name);
  }

  /**
   * Skill name → ids of the agents it is assigned to (the skill side's `assignedAgents`).
   * Reads the agent files only: it must not ask the skill side anything, because the skill
   * side calls this while it builds its own answers.
   */
  agentsBySkill(): Map<string, string[]> {
    const map = new Map<string, string[]>();
    for (const record of this.#store.list()) {
      if (record.oversize) continue;
      for (const skill of parseAgentFile(record.markdown).definition?.skills ?? []) {
        const list = map.get(skill) ?? [];
        list.push(record.name);
        map.set(skill, list);
      }
    }
    return map;
  }

  assignedAgents(skillName: string): string[] {
    return this.agentsBySkill().get(skillName) ?? [];
  }

  /* ------------------------------ writing ------------------------------ */

  #requireValid(markdown: string, expectedId?: string): AgentDefinition {
    const checked = this.validate(markdown, expectedId);
    if (!checked.valid || !checked.definition) throw new DefinitionInvalidError(checked.issues);
    return checked.definition;
  }

  create(input: AgentWrite): AgentDetail {
    const markdown =
      input.definition !== undefined
        ? serializeAgentFile(input.definition)
        : (input.markdown ?? '');
    const definition = this.#requireValid(markdown);
    const record = this.#store.create({
      name: definition.id,
      markdown,
      origin: input.origin ?? 'user',
      note: input.note ?? null,
    });
    this.#changed(record.name, record.revision);
    return this.get(record.name);
  }

  /**
   * New revision. Invalid content is refused (400) and the file stays as it was; a stale
   * `baseRevision` is a 409. When the content changed but the version was left alone, the
   * patch number goes up by one.
   */
  update(id: string, input: AgentWrite & { baseRevision: number }): AgentDetail {
    const current = this.#store.require(id);
    let markdown =
      input.definition !== undefined
        ? applyDefinition(current.markdown, input.definition)
        : (input.markdown ?? '');
    const definition = this.#requireValid(markdown, id);
    if (markdown !== current.markdown) {
      const before = parseAgentFile(current.markdown).definition;
      if (before && before.version === definition.version)
        markdown = patchAgentFile(markdown, { version: bumpPatch(definition.version) }) ?? markdown;
    }
    const record = this.#store.save({
      name: id,
      markdown,
      origin: input.origin ?? 'user',
      note: input.note ?? null,
      baseRevision: input.baseRevision,
    });
    if (record.revision !== current.revision || record.location !== current.location)
      this.#changed(id, record.revision);
    return this.get(id);
  }

  duplicate(id: string, newId: string): AgentDetail {
    const source = this.load(id);
    if (!source) throw new NotFoundError('Ajan bulunamadı');
    const markdown = patchAgentFile(source.record.markdown, {
      id: newId,
      title: `${source.definition.name} (kopya)`.slice(0, 80),
    });
    if (markdown === null) throw new DefinitionInvalidError(source.parsed.issues);
    const record = this.#store.duplicate(id, newId, markdown);
    this.#changed(record.name, record.revision);
    return this.get(record.name);
  }

  /** Disabling or archiving works on any readable file; enabling needs a valid definition. */
  setStatus(id: string, status: AgentStatus): AgentDetail {
    const current = this.load(id);
    if (!current) throw new NotFoundError('Ajan bulunamadı');
    if (current.parsed.definition?.status === status) return this.#detail(current);
    const markdown = patchAgentFile(current.record.markdown, { status });
    if (markdown === null) throw new DefinitionInvalidError(current.parsed.issues);
    if (status === 'enabled') this.#requireValid(markdown, id);
    const record = this.#store.save({
      name: id,
      markdown,
      origin: 'user',
      note: `Durum: ${status}`,
      baseRevision: current.record.revision,
    });
    this.#changed(id, record.revision);
    return this.get(id);
  }

  /** Every name must be an existing, valid, non-archived skill; otherwise 400 and no write. */
  assignSkills(id: string, skills: string[], baseRevision: number): AgentDetail {
    const current = this.load(id);
    if (!current) throw new NotFoundError('Ajan bulunamadı');
    const names = [...new Set(skills)];
    const problems = names.flatMap((name, index) => {
      const state = this.#skillLookup(name);
      if (state === 'ok') return [];
      return [
        {
          path: `body.skills.${index}`,
          message:
            state === 'missing'
              ? `"${name}" adında bir skill yok`
              : state === 'invalid'
                ? `"${name}" skill'i geçersiz; ajana atanamaz`
                : `"${name}" skill'i arşivde; ajana atanamaz`,
        },
      ];
    });
    if (problems.length > 0) throw new ValidationError(problems, 'Skill ataması geçersiz');
    const patched = patchAgentFile(current.record.markdown, { skills: names });
    if (patched === null) throw new DefinitionInvalidError(current.parsed.issues);
    return this.update(id, { markdown: patched, baseRevision, note: 'Skill ataması' });
  }

  /** The old revision's content becomes a NEW revision. An invalid revision is refused (400). */
  rollback(id: string, revision: number): AgentDetail {
    const before = this.#store.require(id);
    const checked = this.validate(this.#store.readRevision(id, revision), id);
    if (!checked.valid || !checked.definition)
      throw new DefinitionInvalidError(
        checked.issues,
        `Revizyon ${revision} geçersiz; geri yüklenemez`,
      );
    const record = this.#store.rollback(id, revision);
    if (record.revision !== before.revision) this.#changed(id, record.revision);
    return this.get(id);
  }

  /** The library ships an agent with this id (a user copy of it shadows the builtin). */
  hasBuiltin(id: string): boolean {
    return this.#store.hasBuiltin(id);
  }

  /** Removes a user agent or the user copy of a builtin (which then shows again). */
  delete(id: string): void {
    const shown = this.#store.delete(id);
    this.#changed(id, shown?.revision ?? null);
  }
}
