import type { DefinitionIssue, SkillDetail, SkillDocument } from '@studio/contracts';
import { useCallback, useRef, useState } from 'react';
import { conflictKind } from '../api/conflict';
import { applySkillDetail, definitionKeys } from '../api/definitionQueries';
import { queryClient } from '../api/queries';
import { skillsApi, type SkillEditOpInput } from '../api/skills';
import { describeFailure, type Failure } from './errors';
import { rebaseText } from './lineDiff';

/** The unsaved state of a skill: the text the SERVER produced from the edit operations. */
export interface WorkingCopy {
  markdown: string;
  document: SkillDocument;
  issues: DefinitionIssue[];
  valid: boolean;
  /** The revision the edits started from; sent as `baseRevision` on save. */
  base: number;
  /** Every operation applied so far, in order (replayed when the skill changed underneath). */
  ops: SkillEditOpInput[];
  /**
   * The section bodies of the saved file the edits started from, by section id. A section
   * edit replaces the whole body; when the skill changed underneath, this is what tells the
   * user's own change apart from the text they merely started with.
   */
  baseSections: Record<string, string>;
}

const sectionsOf = (document: SkillDocument): Record<string, string> =>
  Object.fromEntries(document.sections.map((section) => [section.id, section.markdown]));

/**
 * The unsaved operations, made again for a newer saved file. A `set_section` carries a whole
 * section body written against the OLD file: replayed as it is, it would silently undo what
 * someone else saved in that section in the meantime. So its body is merged by lines: only the
 * lines this session added or removed are applied to the section as it is now.
 */
export function rebaseOps(
  ops: readonly SkillEditOpInput[],
  baseSections: Readonly<Record<string, string>>,
  newestSections: Readonly<Record<string, string>>,
): SkillEditOpInput[] {
  const mine: Record<string, string | undefined> = { ...baseSections };
  const theirs: Record<string, string | undefined> = { ...newestSections };
  return ops.map((op) => {
    if (op.op !== 'set_section') return op;
    const before = mine[op.id];
    const newest = theirs[op.id];
    mine[op.id] = op.markdown;
    // A section this session added, or one that is gone from the newest file: nothing to merge.
    if (before === undefined || newest === undefined) return op;
    const merged = rebaseText(before, op.markdown, newest);
    theirs[op.id] = merged;
    return { ...op, markdown: merged };
  });
}

export interface ValidationResult {
  valid: boolean;
  errors: number;
  warnings: number;
}

/**
 * The editing session of one saved skill. Visual changes are sent to
 * `POST /api/skills/preview-edit`; the returned text, parsed form and issues become the working
 * copy. Nothing is written until `save` (PUT with `baseRevision`). The interface never
 * composes `SKILL.md` text.
 */
export function useSkillEditor(detail: SkillDetail) {
  const [working, setWorking] = useState<WorkingCopy | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [saving, setSaving] = useState(false);
  const [validating, setValidating] = useState(false);
  const [validation, setValidation] = useState<ValidationResult | null>(null);
  /** A save was refused because the base revision is no longer the newest. */
  const [refused, setRefused] = useState(false);
  // The newest working copy, for operations that follow each other within one render.
  const latest = useRef<WorkingCopy | null>(null);
  latest.current = working;

  const name = detail.skill.name;
  const revision = detail.skill.revision;
  /** Someone else (a person, an agent, a rollback) saved while there are unsaved changes. */
  const stale = working !== null && (refused || working.base !== revision);

  const applyOps = useCallback(
    async (ops: SkillEditOpInput[]): Promise<boolean> => {
      const current = latest.current;
      setFailure(null);
      setValidation(null);
      try {
        const preview = await skillsApi.previewEdit(current?.markdown ?? detail.markdown, ops);
        const next: WorkingCopy = {
          markdown: preview.markdown,
          document: preview.document,
          issues: preview.issues,
          valid: preview.valid,
          base: current?.base ?? revision,
          ops: [...(current?.ops ?? []), ...ops],
          baseSections: current?.baseSections ?? sectionsOf(detail.document),
        };
        latest.current = next;
        // An operation that changed nothing leaves no unsaved state behind.
        setWorking(next.markdown === detail.markdown && current === null ? null : next);
        return true;
      } catch (error) {
        setFailure(describeFailure(error));
        return false;
      }
    },
    [detail.document, detail.markdown, revision],
  );

  const discard = useCallback(() => {
    latest.current = null;
    setWorking(null);
    setFailure(null);
    setValidation(null);
    setRefused(false);
  }, []);

  const save = useCallback(
    async (note: string): Promise<boolean> => {
      const current = latest.current;
      if (current === null) return false;
      setSaving(true);
      setFailure(null);
      try {
        const saved = await skillsApi.update(name, {
          markdown: current.markdown,
          baseRevision: current.base,
          ...(note.trim() === '' ? {} : { note: note.trim() }),
        });
        applySkillDetail(saved);
        discard();
        return true;
      } catch (error) {
        if (conflictKind(error) === 'stale_revision') {
          setRefused(true);
          // Read the newer file now, so the difference can be shown.
          void queryClient.invalidateQueries({ queryKey: definitionKeys.skill(name) });
        } else setFailure(describeFailure(error));
        return false;
      } finally {
        setSaving(false);
      }
    },
    [discard, name],
  );

  /**
   * Makes the unsaved operations again on the newest saved text (after a stale revision),
   * keeping what was saved there in the meantime (`rebaseOps`).
   */
  const reapply = useCallback(async (): Promise<boolean> => {
    const current = latest.current;
    if (current === null) return false;
    setFailure(null);
    try {
      const newest = sectionsOf(detail.document);
      const ops = rebaseOps(current.ops, current.baseSections, newest);
      const preview = await skillsApi.previewEdit(detail.markdown, ops);
      const next: WorkingCopy = { ...preview, base: revision, ops, baseSections: newest };
      latest.current = next;
      setWorking(next);
      setRefused(false);
      return true;
    } catch (error) {
      setFailure(describeFailure(error));
      return false;
    }
  }, [detail.document, detail.markdown, revision]);

  const validate = useCallback(async (): Promise<void> => {
    const current = latest.current;
    setValidating(true);
    setFailure(null);
    try {
      const result = await skillsApi.validate(current?.markdown ?? detail.markdown);
      if (current !== null) {
        const next = { ...current, ...result };
        latest.current = next;
        setWorking(next);
      }
      setValidation({
        valid: result.valid,
        errors: result.issues.filter((issue) => issue.severity === 'error').length,
        warnings: result.issues.filter((issue) => issue.severity === 'warning').length,
      });
    } catch (error) {
      setFailure(describeFailure(error));
    } finally {
      setValidating(false);
    }
  }, [detail.markdown]);

  return {
    working,
    dirty: working !== null,
    stale,
    failure,
    clearFailure: useCallback(() => setFailure(null), []),
    saving,
    validating,
    validation,
    applyOps,
    save,
    discard,
    reapply,
    validate,
  };
}
