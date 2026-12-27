import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  API_PREFIX,
  ArchiveDefinitionRequest,
  CreateSkillRequest,
  DefinitionName,
  DiffQuery,
  DuplicateDefinitionRequest,
  ImportSkillRequest,
  PreviewSkillEditRequest,
  RollbackDefinitionRequest,
  UpdateSkillRequest,
  ValidateSkillRequest,
} from '@studio/contracts';
import type {
  DefinitionDiff,
  DefinitionRevisionContent,
  PreviewSkillEditResponse,
  SkillBundle,
  SkillDetail,
  SkillFileContent,
  SkillListResponse,
  ValidateSkillResponse,
} from '@studio/contracts';
import type { StudioContext } from '../context.ts';
import { parseOrThrow } from '../errors.ts';

const BASE = `${API_PREFIX}/skills`;
const NameParams = z.object({ name: DefinitionName });
const RevisionParams = z.object({
  name: DefinitionName,
  revision: z.coerce.number().int().positive(),
});
const ListQuery = z.object({ archived: z.enum(['true', 'false']).default('false') });
const FileQuery = z.object({ path: z.string().min(1).max(300) });

/** A `SKILL.md` of 200 000 characters, JSON-escaped, with room for the editor operations. */
const MARKDOWN_BODY_LIMIT = 2 * 1024 * 1024;
/** A bundle of 10 MB, base64 encoded inside JSON. */
const IMPORT_BODY_LIMIT = 16 * 1024 * 1024;

export function registerSkillRoutes(app: FastifyInstance, ctx: StudioContext): void {
  const skills = ctx.skills;
  const changed = (detail: SkillDetail): SkillDetail => {
    ctx.bus.publish({
      type: 'skill.changed',
      payload: { name: detail.skill.name, revision: detail.skill.revision },
    });
    return detail;
  };
  const nameOf = (params: unknown): string => parseOrThrow(NameParams, params, 'params').name;

  app.get(BASE, async (request): Promise<SkillListResponse> => {
    const query = parseOrThrow(ListQuery, request.query, 'query');
    return { items: skills.list({ archived: query.archived === 'true' }) };
  });

  app.post(
    `${BASE}/validate`,
    { bodyLimit: MARKDOWN_BODY_LIMIT },
    async (request): Promise<ValidateSkillResponse> => {
      const body = parseOrThrow(ValidateSkillRequest, request.body, 'body');
      return skills.validate(body.markdown);
    },
  );

  app.post(
    `${BASE}/preview-edit`,
    { bodyLimit: MARKDOWN_BODY_LIMIT },
    async (request): Promise<PreviewSkillEditResponse> => {
      const body = parseOrThrow(PreviewSkillEditRequest, request.body, 'body');
      return skills.previewEdit(body.markdown, body.ops);
    },
  );

  app.post(`${BASE}/import`, { bodyLimit: IMPORT_BODY_LIMIT }, async (request, reply) => {
    const body = parseOrThrow(ImportSkillRequest, request.body, 'body');
    return reply.code(201).send(changed(skills.importSkill(body)));
  });

  app.post(BASE, { bodyLimit: MARKDOWN_BODY_LIMIT }, async (request, reply) => {
    const body = parseOrThrow(CreateSkillRequest, request.body, 'body');
    return reply
      .code(201)
      .send(changed(skills.create(body.markdown, body.note ? { note: body.note } : {})));
  });

  app.get(`${BASE}/:name`, async (request): Promise<SkillDetail> => {
    return skills.get(nameOf(request.params));
  });

  app.put(
    `${BASE}/:name`,
    { bodyLimit: MARKDOWN_BODY_LIMIT },
    async (request): Promise<SkillDetail> => {
      const name = nameOf(request.params);
      const body = parseOrThrow(UpdateSkillRequest, request.body, 'body');
      const before = skills.get(name).skill.revision;
      const detail = skills.update(name, {
        markdown: body.markdown,
        baseRevision: body.baseRevision,
        ...(body.note ? { note: body.note } : {}),
      });
      // Identical content is not a new revision and not a change.
      return detail.skill.revision === before ? detail : changed(detail);
    },
  );

  /** User skill or user copy of a builtin: gone (the builtin shows again). Builtin: 409. */
  app.delete(`${BASE}/:name`, async (request, reply) => {
    const name = nameOf(request.params);
    const { revision } = skills.delete(name);
    ctx.bus.publish({ type: 'skill.changed', payload: { name, revision } });
    return reply.code(204).send();
  });

  app.post(`${BASE}/:name/duplicate`, async (request, reply) => {
    const name = nameOf(request.params);
    const body = parseOrThrow(DuplicateDefinitionRequest, request.body, 'body');
    return reply.code(201).send(changed(skills.duplicate(name, body.name)));
  });

  app.post(`${BASE}/:name/archive`, async (request): Promise<SkillDetail> => {
    const name = nameOf(request.params);
    const body = parseOrThrow(ArchiveDefinitionRequest, request.body, 'body');
    return changed(skills.setArchived(name, body.archived));
  });

  app.post(`${BASE}/:name/rollback`, async (request): Promise<SkillDetail> => {
    const name = nameOf(request.params);
    const body = parseOrThrow(RollbackDefinitionRequest, request.body, 'body');
    return changed(skills.rollback(name, body.revision));
  });

  app.get(
    `${BASE}/:name/revisions/:revision`,
    async (request): Promise<DefinitionRevisionContent> => {
      const params = parseOrThrow(RevisionParams, request.params, 'params');
      return skills.revisionContent(params.name, params.revision);
    },
  );

  app.get(`${BASE}/:name/diff`, async (request): Promise<DefinitionDiff> => {
    const name = nameOf(request.params);
    const query = parseOrThrow(DiffQuery, request.query, 'query');
    return skills.diff(name, query.from, query.to);
  });

  /** Text only; scripts are shown, never executed. */
  app.get(`${BASE}/:name/file`, async (request): Promise<SkillFileContent> => {
    const name = nameOf(request.params);
    const query = parseOrThrow(FileQuery, request.query, 'query');
    return skills.readFile(name, query.path);
  });

  app.get(`${BASE}/:name/export`, async (request): Promise<SkillBundle> => {
    return skills.exportBundle(nameOf(request.params));
  });
}
