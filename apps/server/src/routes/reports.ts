import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  API_PREFIX,
  DefinitionName,
  GenerateNarrativeRequest,
  Id,
  RerunPlanQuery,
} from '@studio/contracts';
import type {
  RerunPlan,
  RunComparison,
  RunNarrative,
  RunReport,
  RunSnapshot,
  SnapshotDefinitionContent,
  TestRunFacets,
} from '@studio/contracts';
import type { StudioContext } from '../context.ts';
import { NotFoundError, parseOrThrow, ValidationError } from '../errors.ts';
import { REPORT_CSP } from '../reports/html.ts';

const BASE = `${API_PREFIX}/test-runs`;
const Params = z.object({ id: Id });
const CompareParams = z.object({ id: Id, other: Id });
const DefinitionParams = z.object({
  id: Id,
  kind: z.enum(['agent', 'skill']),
  name: DefinitionName,
});
const DownloadQuery = z.object({ download: z.enum(['0', '1']).optional() });

/** FAZ 6: reports, snapshots, narrative, comparison. All GETs derive on read and write nothing. */
export function registerReportRoutes(app: FastifyInstance, ctx: StudioContext): void {
  const { reports, execution } = ctx;
  const idOf = (params: unknown): string => parseOrThrow(Params, params, 'params').id;
  const fileName = (id: string, extension: string): string =>
    `jarqa-rapor-${id.replace(/[^A-Za-z0-9-]/g, '').slice(0, 36)}.${extension}`;

  /** Environments, agents and skills that occur in recorded runs (filter options). */
  app.get(`${BASE}/facets`, async (request): Promise<TestRunFacets> =>
    reports.facets(ctx.ownership.viewer(request)),
  );

  /** The report as the application shows it. */
  app.get(`${BASE}/:id/report`, async (request, reply) => {
    const report: RunReport | undefined = await reports.report(idOf(request.params));
    if (!report) throw new NotFoundError('Koşu bulunamadı');
    return reply.header('cache-control', 'no-store').send(report);
  });

  /** Export: the same model with every text re-masked. */
  app.get(`${BASE}/:id/report.json`, async (request, reply) => {
    const id = idOf(request.params);
    const query = parseOrThrow(DownloadQuery, request.query, 'query');
    const report = await reports.exported(id);
    if (!report) throw new NotFoundError('Koşu bulunamadı');
    if (query.download === '1')
      reply.header('content-disposition', `attachment; filename="${fileName(id, 'json')}"`);
    return reply
      .header('cache-control', 'no-store')
      .header('x-content-type-options', 'nosniff')
      .send(report);
  });

  /** Export: one self-contained file; no script, no external request. */
  app.get(`${BASE}/:id/report.html`, async (request, reply) => {
    const id = idOf(request.params);
    const query = parseOrThrow(DownloadQuery, request.query, 'query');
    const html = await reports.html(id);
    if (html === undefined) throw new NotFoundError('Koşu bulunamadı');
    return reply
      .header('content-type', 'text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'no-referrer')
      .header('content-security-policy', `${REPORT_CSP}; sandbox`)
      .header(
        'content-disposition',
        `${query.download === '1' ? 'attachment' : 'inline'}; filename="${fileName(id, 'html')}"`,
      )
      .send(html);
  });

  app.get(`${BASE}/:id/snapshot`, async (request): Promise<RunSnapshot> =>
    reports.snapshots.get(execution.runs.get(idOf(request.params))),
  );

  /** The recorded text of one agent or skill of the run. */
  app.get(
    `${BASE}/:id/snapshot/definitions/:kind/:name`,
    async (request): Promise<SnapshotDefinitionContent> => {
      const params = parseOrThrow(DefinitionParams, request.params, 'params');
      const content = reports.snapshots.content(
        execution.runs.get(params.id),
        params.kind,
        params.name,
      );
      if (!content) throw new NotFoundError('Bu koşuda böyle bir tanım yok');
      return content;
    },
  );

  app.get(`${BASE}/:id/report/narrative`, async (request): Promise<RunNarrative> =>
    reports.narrative.get(idOf(request.params)),
  );

  /**
   * 202 while generating. A provider that cannot be used is a STATE (`provider_unavailable`,
   * 200), not an error: the report itself never depends on the narrative.
   */
  app.post(`${BASE}/:id/report/narrative`, async (request, reply) => {
    const body = parseOrThrow(GenerateNarrativeRequest, request.body ?? {}, 'body');
    const narrative = await reports.narrative.generate(idOf(request.params), body.model ?? null);
    return reply.code(narrative.status === 'generating' ? 202 : 200).send(narrative);
  });

  /** What a rerun would do; starts nothing. */
  app.get(`${BASE}/:id/rerun-plan`, async (request): Promise<RerunPlan> => {
    const query = parseOrThrow(RerunPlanQuery, request.query, 'query');
    return reports.rerunPlan(execution.runs.get(idOf(request.params)), {
      scope: query.scope,
      caseIds: query.caseIds,
      allowSideEffects: query.allowSideEffects === '1',
      onMissingVersion: query.onMissingVersion,
    });
  });

  // `/api/test-runs/:a/compare/:b`; the first parameter shares its name with the sibling routes.
  app.get(`${BASE}/:id/compare/:other`, async (request): Promise<RunComparison> => {
    const params = parseOrThrow(CompareParams, request.params, 'params');
    if (params.id === params.other)
      throw new ValidationError([
        { path: 'params.other', message: 'Bir koşu kendisiyle karşılaştırılamaz' },
      ]);
    return reports.compare(params.id, params.other);
  });
}
