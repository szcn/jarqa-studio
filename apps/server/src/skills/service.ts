import { DefinitionName } from '@studio/contracts';
import type {
  DefinitionDiff,
  DefinitionIssue,
  DefinitionRevisionContent,
  ImportSkillRequest,
  PreviewSkillEditResponse,
  RevisionOrigin,
  SkillBundle,
  SkillDetail,
  SkillEditOp,
  SkillFile,
  SkillFileContent,
  SkillSummary,
  ValidateSkillResponse,
} from '@studio/contracts';
import { diffLines } from '../definitions/diff.ts';
import { DefinitionConflictError, DefinitionInvalidError } from '../definitions/errors.ts';
import { DEFINITION_FILE_MAX, resolveInside } from '../definitions/store.ts';
import type {
  DefinitionFileInput,
  DefinitionRecord,
  DefinitionStore,
} from '../definitions/store.ts';
import { PayloadTooLargeError, UnsupportedMediaTypeError, ValidationError } from '../errors.ts';
import { decodeBundle, decodeText, encodeBundle, SKILL_FILE } from './bundle.ts';
import { applySkillOps, setFrontmatterValue, SkillEditError } from './edit.ts';
import { parseSkill } from './parse.ts';
import type { ParsedSkill } from './parse.ts';
import { hasErrors, validateSkill } from './validate.ts';

/**
 * Skills on top of the definition store: parsing, validation, the save rules of
 * docs/SKILLS.md (invalid content is never written, the patch number is bumped when content
 * changes under an unchanged version) and import/export. Publishes no events; callers do.
 */

export const SKILL_FILE_READ_MAX = 256 * 1024;

export interface SkillServiceOptions {
  store: DefinitionStore;
  /** Agents a skill is assigned to, derived from the agent definitions. */
  assignedAgents?: (skillName: string) => readonly string[];
  /** Ids of all agents; null when unknown (the `agents.unknown` check is skipped). */
  knownAgents?: () => readonly string[] | null;
}

export interface SkillWriteOptions {
  note?: string;
  /** Who writes: `user` (default) or `agent` (the `skill.save` tool). */
  origin?: RevisionOrigin;
}

/** Reads the version a skill file declares; used by the store for revision entries. */
export function skillVersionOf(markdown: string): string | null {
  const parsed = parseSkill(markdown);
  return parsed.frontmatter?.data ? parsed.document.metadata.version : null;
}

function bumpPatch(version: string): string {
  const [major, minor, patch] = version.split('.').map(Number);
  return `${major ?? 1}.${minor ?? 0}.${(patch ?? 0) + 1}`;
}

function fileKind(relPath: string): SkillFile['kind'] {
  if (relPath === SKILL_FILE) return 'skill';
  if (relPath.startsWith('references/')) return 'reference';
  if (relPath.startsWith('scripts/')) return 'script';
  if (relPath.startsWith('assets/')) return 'asset';
  return 'other';
}

function existsIn(dir: string): (relPath: string) => boolean {
  return (relPath) => {
    try {
      resolveInside(dir, relPath, true);
      return true;
    } catch {
      return false;
    }
  };
}

interface Analysis {
  parsed: ParsedSkill;
  issues: DefinitionIssue[];
}

export class SkillService {
  readonly store: DefinitionStore;
  private assignedAgents: (skillName: string) => readonly string[];
  private knownAgents: () => readonly string[] | null;

  constructor(options: SkillServiceOptions) {
    this.store = options.store;
    this.assignedAgents = options.assignedAgents ?? (() => []);
    this.knownAgents = options.knownAgents ?? (() => null);
  }

  /** Wires the agent side in after both services exist. */
  setAgentLookup(lookup: {
    assignedAgents: (skillName: string) => readonly string[];
    knownAgents: () => readonly string[] | null;
  }): void {
    this.assignedAgents = lookup.assignedAgents;
    this.knownAgents = lookup.knownAgents;
  }

  /* ------------------------------ reading ------------------------------ */

  /** `archived: false` (default) lists the active skills, `true` the archived ones. */
  list(filter: { archived?: boolean } = {}): SkillSummary[] {
    const archived = filter.archived ?? false;
    return this.store
      .list()
      .filter((record) => record.archived === archived)
      .map((record) => this.summary(record, this.analyze(record)));
  }

  /** Every skill with its content, archived ones included (agent runtime, selection). */
  listAll(): SkillDetail[] {
    return this.store.list().map((record) => this.detail(record));
  }

  exists(name: string): boolean {
    return this.store.exists(name);
  }

  /** Null instead of 404; for callers (agent runtime) that treat a missing skill as data. */
  find(name: string): SkillDetail | null {
    const record = this.store.get(name);
    return record ? this.detail(record) : null;
  }

  get(name: string): SkillDetail {
    return this.detail(this.store.require(name));
  }

  /**
   * Parses and validates text without saving anything. With `expectedName` the frontmatter
   * name must be that name (`name.mismatch` otherwise) and links resolve against that skill.
   */
  validate(markdown: string, expectedName?: string): ValidateSkillResponse {
    const { parsed, issues } = this.analyzeText(markdown, { expectedName });
    return { document: parsed.document, issues, valid: !hasErrors(issues) };
  }

  /** Applies editor operations to the text; saves nothing. Bad operation → 400. */
  previewEdit(markdown: string, ops: readonly SkillEditOp[]): PreviewSkillEditResponse {
    let edited: string;
    try {
      edited = applySkillOps(markdown, ops);
    } catch (err) {
      if (err instanceof SkillEditError)
        throw new ValidationError(
          [{ path: `body.ops.${err.opIndex ?? 0}`, message: err.message }],
          'Değişiklik uygulanamadı',
        );
      throw err;
    }
    return { ...this.validate(edited), markdown: edited };
  }

  revisionContent(name: string, revision: number): DefinitionRevisionContent {
    return { revision, markdown: this.store.readRevision(name, revision) };
  }

  diff(name: string, from: number, to: number): DefinitionDiff {
    const before = this.store.readRevision(name, from);
    const after = this.store.readRevision(name, to);
    return { from, to, ...diffLines(before, after) };
  }

  /** Text files only, cut at 256 kB. Binary content → 415. Scripts are read, never run. */
  readFile(name: string, relPath: string): SkillFileContent {
    const read = this.store.readFile(name, relPath, SKILL_FILE_READ_MAX);
    const content = decodeText(read.data, read.truncated);
    if (content === null)
      throw new UnsupportedMediaTypeError('İkili dosya metin olarak gösterilemez');
    return { path: relPath, content, truncated: read.truncated };
  }

  exportBundle(name: string): SkillBundle {
    const record = this.store.require(name);
    if (record.oversize) throw new PayloadTooLargeError('SKILL.md boyut sınırını aşıyor');
    const files: DefinitionFileInput[] = [];
    for (const file of this.store.listFiles(name)) {
      if (file.path === SKILL_FILE) continue;
      const read = this.store.readFile(name, file.path, DEFINITION_FILE_MAX);
      if (read.truncated)
        throw new PayloadTooLargeError(`Dosya paketlenemeyecek kadar büyük: ${file.path}`);
      files.push({ path: file.path, data: read.data });
    }
    return encodeBundle(record.name, record.markdown, files);
  }

  /* ------------------------------ writing ------------------------------ */

  /** New skill; the name comes from the frontmatter. Invalid → 400, name taken → 409. */
  create(markdown: string, options: SkillWriteOptions = {}): SkillDetail {
    const { parsed, issues } = this.analyzeText(markdown, { ownDir: false });
    if (hasErrors(issues)) throw new DefinitionInvalidError(issues, 'Skill geçersiz; kaydedilmedi');
    const record = this.store.create({
      name: parsed.document.metadata.name,
      markdown,
      origin: options.origin ?? 'user',
      note: options.note ?? null,
      source: 'user',
    });
    return this.detail(record);
  }

  /**
   * New revision of an existing skill. Stale `baseRevision` → 409; error-level issues → 400
   * and the file stays as it is. Content changed under an unchanged version → patch + 1.
   */
  update(
    name: string,
    input: { markdown: string; baseRevision: number } & SkillWriteOptions,
  ): SkillDetail {
    const current = this.store.require(name);
    if (input.baseRevision !== current.revision)
      throw new DefinitionConflictError(
        'stale_revision',
        `Skill bu arada değişti (güncel revizyon ${current.revision}); yeniden yükleyin`,
        [{ path: 'currentRevision', message: String(current.revision) }],
      );
    const parsed = parseSkill(input.markdown, { dirName: name, fileExists: existsIn(current.dir) });
    const issues = validateSkill(parsed, { dirName: name, knownAgents: this.knownAgents() });
    if (hasErrors(issues)) throw new DefinitionInvalidError(issues, 'Skill geçersiz; kaydedilmedi');
    const record = this.store.save({
      name,
      markdown: this.bumped(current, input.markdown, parsed.document.metadata.version),
      origin: input.origin ?? 'user',
      note: input.note ?? null,
      baseRevision: input.baseRevision,
    });
    return this.detail(record);
  }

  /** Copy under a new name (supporting files included), starting at revision 1. */
  duplicate(name: string, newName: string): SkillDetail {
    const source = this.store.require(name);
    if (this.store.exists(newName))
      throw new DefinitionConflictError('name_conflict', `"${newName}" adında bir skill zaten var`);
    const markdown = this.renamed(source.markdown, newName);
    return this.detail(this.store.duplicate(name, newName, markdown, `"${name}" kopyası`));
  }

  setArchived(name: string, archived: boolean): SkillDetail {
    return this.detail(this.store.setArchived(name, archived));
  }

  /** The old revision's content becomes a NEW revision. An invalid revision is refused. */
  rollback(name: string, revision: number): SkillDetail {
    const current = this.store.require(name);
    const markdown = this.store.readRevision(name, revision);
    const parsed = parseSkill(markdown, { dirName: name, fileExists: existsIn(current.dir) });
    const issues = validateSkill(parsed, { dirName: name, knownAgents: this.knownAgents() });
    if (hasErrors(issues))
      throw new DefinitionInvalidError(issues, `Revizyon ${revision} geçersiz; geri yüklenemez`);
    return this.detail(this.store.rollback(name, revision));
  }

  /**
   * Deletes a user skill or the user copy of a builtin. Returns the revision of the builtin
   * that is visible again, or null when the name is gone. Builtin without a copy → 409.
   */
  delete(name: string): { revision: number | null } {
    return { revision: this.store.delete(name)?.revision ?? null };
  }

  /**
   * Import of a single `SKILL.md` or a bundle. Untrusted input: validated completely before
   * the first byte is written. Name already taken: 409 `name_conflict` (`version_conflict`
   * when the version is the same too) unless `onConflict` says `rename` (with `newName`) or
   * `new_revision`.
   */
  importSkill(request: ImportSkillRequest): SkillDetail {
    const decoded = request.bundle
      ? decodeBundle(request.bundle)
      : { name: null, markdown: request.markdown ?? '', files: [] };
    const bundled = new Set(decoded.files.map((file) => file.path));

    const probe = parseSkill(decoded.markdown);
    const declared = probe.document.metadata.name;
    const existing = probe.frontmatter?.data ? this.store.get(declared) : null;
    const merging = existing !== null && request.onConflict === 'new_revision';
    const inTarget = merging ? existsIn(existing.dir) : () => false;
    const parsed = parseSkill(decoded.markdown, {
      fileExists: (relPath) => bundled.has(relPath) || inTarget(relPath),
    });
    const issues = validateSkill(parsed, {
      ...(decoded.name !== null ? { dirName: decoded.name } : {}),
      knownAgents: this.knownAgents(),
    });
    if (hasErrors(issues))
      throw new DefinitionInvalidError(issues, 'Skill geçersiz; içe aktarılmadı');

    const name = parsed.document.metadata.name;
    const version = parsed.document.metadata.version;
    if (!existing) {
      return this.detail(
        this.store.create({
          name,
          markdown: decoded.markdown,
          origin: 'import',
          source: 'imported',
          files: decoded.files,
        }),
      );
    }

    const existingVersion = parseSkill(existing.markdown).document.metadata.version;
    if (request.onConflict === undefined) {
      const sameVersion = existingVersion === version;
      throw new DefinitionConflictError(
        sameVersion ? 'version_conflict' : 'name_conflict',
        sameVersion
          ? `"${name}" skill'i ${version} sürümüyle zaten var`
          : `"${name}" adında bir skill zaten var (sürüm ${existingVersion}; gelen ${version})`,
        [
          { path: 'name', message: name },
          { path: 'existingVersion', message: existingVersion },
          { path: 'importedVersion', message: version },
        ],
      );
    }
    if (request.onConflict === 'rename') {
      const newName = request.newName;
      if (newName === undefined)
        throw new ValidationError([
          { path: 'body.newName', message: 'Yeniden adlandırma için yeni ad gerekli' },
        ]);
      if (newName === name || this.store.exists(newName))
        throw new DefinitionConflictError(
          'name_conflict',
          `"${newName}" adında bir skill zaten var`,
          [{ path: 'name', message: newName }],
        );
      return this.detail(
        this.store.create({
          name: newName,
          markdown: this.renamed(decoded.markdown, newName),
          origin: 'import',
          note: `"${name}" olarak içe aktarıldı, yeniden adlandırıldı`,
          source: 'imported',
          files: decoded.files,
        }),
      );
    }
    return this.detail(
      this.store.save({
        name,
        markdown: this.bumped(existing, decoded.markdown, version),
        origin: 'import',
        note: 'İçe aktarıldı',
        files: decoded.files,
      }),
    );
  }

  /* ------------------------------ internals ------------------------------ */

  /** Same version, different content: the patch number goes up and is written to the file. */
  private bumped(current: DefinitionRecord, markdown: string, version: string): string {
    if (markdown === current.markdown) return markdown;
    const currentVersion = parseSkill(current.markdown).document.metadata.version;
    if (version !== currentVersion) return markdown;
    return setFrontmatterValue(markdown, ['metadata', 'studio-version'], bumpPatch(version));
  }

  /** The same text with the frontmatter `name` replaced. Unreadable frontmatter → 400. */
  renamed(markdown: string, newName: string): string {
    try {
      return setFrontmatterValue(markdown, ['name'], newName);
    } catch (err) {
      if (err instanceof SkillEditError)
        throw new DefinitionInvalidError(
          validateSkill(parseSkill(markdown)),
          'Skill geçersiz; adı değiştirilemedi',
        );
      throw err;
    }
  }

  /** Text that is not (yet) tied to a directory: links resolve against the named skill. */
  private analyzeText(
    markdown: string,
    options: { ownDir?: boolean; expectedName?: string | undefined } = {},
  ): Analysis {
    const probe = parseSkill(markdown);
    const target =
      options.expectedName ?? (probe.frontmatter?.data ? probe.document.metadata.name : null);
    const record = options.ownDir !== false && target !== null ? this.store.get(target) : null;
    const parsed = record ? parseSkill(markdown, { fileExists: existsIn(record.dir) }) : probe;
    return {
      parsed,
      issues: validateSkill(parsed, {
        ...(options.expectedName !== undefined ? { dirName: options.expectedName } : {}),
        knownAgents: this.knownAgents(),
      }),
    };
  }

  private analyze(record: DefinitionRecord): Analysis {
    const parsed = parseSkill(record.markdown, {
      dirName: record.name,
      fileExists: existsIn(record.dir),
    });
    if (record.oversize)
      return {
        parsed,
        issues: [
          {
            severity: 'error',
            code: 'size.too_large',
            message: 'SKILL.md boyut sınırını (200 kB) aşıyor; içerik okunmadı',
          },
        ],
      };
    return {
      parsed,
      issues: validateSkill(parsed, { dirName: record.name, knownAgents: this.knownAgents() }),
    };
  }

  /** A failing agent lookup must not take the skill list down with it. */
  private assignedTo(name: string): readonly string[] {
    try {
      return this.assignedAgents(name);
    } catch {
      return [];
    }
  }

  private summary(record: DefinitionRecord, analysis: Analysis): SkillSummary {
    const { parsed, issues } = analysis;
    const errorCount = issues.filter((issue) => issue.severity === 'error').length;
    const assigned = this.assignedTo(record.name);
    return {
      ...parsed.document.metadata,
      // The directory is the identity; a mismatching frontmatter name is reported as an issue.
      name: record.name,
      source: record.source,
      valid: errorCount === 0,
      errorCount,
      warningCount: issues.length - errorCount,
      archived: record.archived,
      revision: record.revision,
      workflowStepCount: parsed.steps.length,
      assignedAgents: [...new Set(assigned)].filter(
        (agent) => DefinitionName.safeParse(agent).success,
      ),
      updatedAt: record.updatedAt,
    };
  }

  private detail(record: DefinitionRecord): SkillDetail {
    const analysis = this.analyze(record);
    return {
      skill: this.summary(record, analysis),
      markdown: record.markdown,
      document: {
        ...analysis.parsed.document,
        metadata: { ...analysis.parsed.document.metadata, name: record.name },
      },
      issues: analysis.issues,
      files: this.store
        .listFiles(record.name)
        .filter((file) => file.path.length <= 300)
        .map((file) => ({ path: file.path, size: file.size, kind: fileKind(file.path) })),
      revisions: record.revisions,
    };
  }
}
