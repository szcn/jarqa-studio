import type { SkillDetail, SkillSummary } from '@studio/contracts';
import type { EventBus } from '../events/bus.ts';
import type { SkillService } from '../skills/service.ts';
import type { LoadedSkill, SkillPort } from './ports.ts';

function loaded(detail: SkillDetail): LoadedSkill {
  return {
    summary: detail.skill,
    markdown: detail.markdown,
    revision: detail.skill.revision,
    valid: detail.skill.valid,
    archived: detail.skill.archived,
  };
}

/**
 * FAZ 8 §7 (K-247, K-253): a run's skill may be a PINNED version instead of a library name.
 *  - `draft:<draftId>@<iteration>`: a skill draft (a composition's SKILL.md) at one iteration;
 *    the text is the immutable pinned copy (`skill_pins`), pinned at first use.
 *  - `<name>@<revision>`: a library skill at one saved revision (its revision file).
 * The runtime asks for skills by these strings exactly as for names (`StandaloneRunRequest.skills`);
 * an unknown or unkept version is "missing" there, never silently the current text.
 */
export const DRAFT_REF = /^draft:([A-Za-z0-9_-]{1,128})@([1-9]\d{0,8})$/;
export const LIBRARY_REF = /^([a-z0-9]+(?:-[a-z0-9]+)*)@([1-9]\d{0,8})$/;

/** Late-bound source of pinned draft texts (the drafts service is built after the port). */
export interface DraftPinSource {
  pinned(
    draftId: string,
    iteration: number,
  ): { name: string; content: string; iteration: number; pinnedAt: string } | undefined;
}

/** sha256 of a skill text, as `PinnedSkill.sha256` records it. */
export { sha256Of as skillSha256 } from './drafts-store.ts';

/**
 * The skill engine as the agent runtime sees it. SkillService publishes nothing itself (its
 * routes do), so a save made on behalf of an agent or a workspace draft publishes
 * `skill.changed` here.
 */
export function createSkillPort(
  service: SkillService,
  bus: EventBus,
  pins: () => DraftPinSource | null = () => null,
): SkillPort {
  /** A text that is not the library's current file, read as a skill of its own. */
  const fromText = (
    markdown: string,
    revision: number,
    source: SkillSummary['source'],
    updatedAt: string,
  ): LoadedSkill => {
    const result = service.validate(markdown);
    const errors = result.issues.filter((issue) => issue.severity === 'error').length;
    return {
      summary: {
        ...result.document.metadata,
        source,
        valid: result.valid,
        errorCount: errors,
        warningCount: result.issues.length - errors,
        archived: false,
        revision,
        workflowStepCount: result.document.workflow.length,
        assignedAgents: [],
        updatedAt,
      },
      markdown,
      revision,
      valid: result.valid,
      archived: false,
    };
  };

  const pinnedRef = (ref: string): LoadedSkill | undefined => {
    const draft = DRAFT_REF.exec(ref);
    if (draft) {
      const pin = pins()?.pinned(draft[1]!, Number(draft[2]));
      return pin ? fromText(pin.content, pin.iteration, 'user', pin.pinnedAt) : undefined;
    }
    const library = LIBRARY_REF.exec(ref);
    if (library) {
      const detail = service.find(library[1]!);
      if (!detail) return undefined;
      const revision = Number(library[2]);
      if (revision === detail.skill.revision) return loaded(detail);
      let markdown: string;
      try {
        markdown = service.revisionContent(detail.skill.name, revision).markdown;
      } catch {
        return undefined;
      }
      const old = fromText(markdown, revision, detail.skill.source, detail.skill.updatedAt);
      return { ...old, archived: detail.skill.archived };
    }
    return undefined;
  };

  return {
    list: () => service.listAll().map(loaded),
    get: (name) => {
      if (name.includes('@')) return pinnedRef(name);
      const detail = service.find(name);
      return detail ? loaded(detail) : undefined;
    },
    hasBuiltin: (name) => service.store.hasBuiltin(name),
    readFile: (name, path) => {
      const file = service.readFile(name, path);
      return file.truncated ? `${file.content}\n\n[… dosya kesildi]` : file.content;
    },
    validate: (markdown, expectedName) => {
      const result = service.validate(markdown, expectedName === '' ? undefined : expectedName);
      return {
        issues: result.issues,
        valid: result.valid,
        title: result.document.metadata.title || null,
        allowedTools: [...result.document.metadata.allowedTools],
      };
    },
    save: (input) => {
      const options = {
        origin: input.origin,
        ...(input.note !== null ? { note: input.note } : {}),
      };
      const detail =
        input.baseRevision === null
          ? service.create(input.markdown, options)
          : service.update(input.name, {
              markdown: input.markdown,
              baseRevision: input.baseRevision,
              ...options,
            });
      bus.publish({
        type: 'skill.changed',
        payload: { name: detail.skill.name, revision: detail.skill.revision },
      });
      return { revision: detail.skill.revision };
    },
    rename: (markdown, name) => service.renamed(markdown, name),
    outline: (markdown) =>
      service.validate(markdown).document.sections.map((section) => ({
        id: section.id,
        startLine: section.startLine,
        endLine: section.endLine,
      })),
  };
}
