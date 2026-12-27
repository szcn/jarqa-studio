import {
  DefinitionDiff,
  DefinitionRevisionContent,
  PreviewSkillEditResponse,
  SkillBundle,
  SkillDetail,
  SkillFileContent,
  SkillListResponse,
  ValidateSkillResponse,
  type ArchiveDefinitionRequest,
  type CreateSkillRequest,
  type DuplicateDefinitionRequest,
  type ImportSkillRequest,
  type PreviewSkillEditRequest,
  type RollbackDefinitionRequest,
  type SkillEditOp,
  type UpdateSkillRequest,
  type ValidateSkillRequest,
} from '@studio/contracts';
import type { z } from 'zod';
import { createApiClient, type ApiClientOptions } from './client';
import { queryString, seg, write } from './request';

/** Applying visual-editor changes to a large file is server work, not a model call. */
export const SKILL_PREVIEW_TIMEOUT_MS = 15_000;
/** An import may carry a whole bundle (many files) and is checked file by file. */
export const SKILL_IMPORT_TIMEOUT_MS = 30_000;

export interface SkillsApiOptions extends ApiClientOptions {
  previewTimeoutMs?: number;
  importTimeoutMs?: number;
}

/** What the visual editor sends; defaults (`detail`, `required`) may be left out. */
export type SkillEditOpInput = z.input<typeof SkillEditOp>;

export type SkillsApi = ReturnType<typeof createSkillsApi>;

/**
 * `/api/skills*`. Writes that lose to another save answer 409 `conflict`; read the reason with
 * `conflictKind(error)`. A save with error-level issues answers 400 and changes nothing.
 */
export function createSkillsApi(options: SkillsApiOptions = {}) {
  const { previewTimeoutMs, importTimeoutMs, ...clientOptions } = options;
  const { request, requestEmpty } = createApiClient(clientOptions);
  const base = '/api/skills';
  const path = (name: string) => `${base}/${seg(name)}`;

  return {
    /** Without `archived` the server lists the skills that are not archived. */
    list: (params: { archived?: boolean } = {}) =>
      request(
        SkillListResponse,
        `${base}${queryString({
          archived: params.archived === undefined ? undefined : String(params.archived),
        })}`,
      ),

    get: (name: string) => request(SkillDetail, path(name)),

    /** Parses and validates without saving. */
    validate: (markdown: string) =>
      request(
        ValidateSkillResponse,
        `${base}/validate`,
        write('POST', { markdown } satisfies ValidateSkillRequest),
      ),

    /** Applies visual-editor changes to the text on the server. Saves nothing. */
    previewEdit: (markdown: string, ops: SkillEditOpInput[]) =>
      request(
        PreviewSkillEditResponse,
        `${base}/preview-edit`,
        write(
          'POST',
          { markdown, ops } satisfies z.input<typeof PreviewSkillEditRequest>,
          previewTimeoutMs ?? SKILL_PREVIEW_TIMEOUT_MS,
        ),
      ),

    /** 201. The name is read from the front matter; an existing name is a `name_conflict`. */
    create: (body: CreateSkillRequest) => request(SkillDetail, base, write('POST', body)),

    /** A new revision. An outdated `baseRevision` is a `stale_revision` conflict. */
    update: (name: string, body: UpdateSkillRequest) =>
      request(SkillDetail, path(name), write('PUT', body)),

    /** 204. A built-in without a user copy is a `builtin_read_only` conflict. */
    remove: (name: string) => requestEmpty(path(name), write('DELETE')),

    duplicate: (name: string, newName: string) =>
      request(
        SkillDetail,
        `${path(name)}/duplicate`,
        write('POST', { name: newName } satisfies DuplicateDefinitionRequest),
      ),

    archive: (name: string, archived: boolean) =>
      request(
        SkillDetail,
        `${path(name)}/archive`,
        write('POST', { archived } satisfies ArchiveDefinitionRequest),
      ),

    /** Writes the old content as a NEW revision. */
    rollback: (name: string, revision: number) =>
      request(
        SkillDetail,
        `${path(name)}/rollback`,
        write('POST', { revision } satisfies RollbackDefinitionRequest),
      ),

    revision: (name: string, revision: number) =>
      request(DefinitionRevisionContent, `${path(name)}/revisions/${seg(String(revision))}`),

    diff: (name: string, from: number, to: number) =>
      request(DefinitionDiff, `${path(name)}/diff${queryString({ from, to })}`),

    /** A text file of the skill directory (`references/x.md`). */
    file: (name: string, filePath: string) =>
      request(SkillFileContent, `${path(name)}/file${queryString({ path: filePath })}`),

    /**
     * 201. Exactly one of `markdown` and `bundle`. With an existing name and no `onConflict` the
     * answer is a `name_conflict` (or `version_conflict`) the user resolves.
     */
    import: (body: ImportSkillRequest) =>
      request(
        SkillDetail,
        `${base}/import`,
        write('POST', body, importTimeoutMs ?? SKILL_IMPORT_TIMEOUT_MS),
      ),

    export: (name: string) => request(SkillBundle, `${path(name)}/export`),
  };
}

export const skillsApi = createSkillsApi();
