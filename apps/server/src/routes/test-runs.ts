import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  API_PREFIX,
  AssertionStatus,
  EVIDENCE_PAGE_MAX,
  EVIDENCE_SLICE_DEFAULT_BYTES,
  EVIDENCE_SLICE_MAX_BYTES,
  EvidenceType,
  Id,
  isRunTerminal,
  RerunRequest,
  TestRunListQuery,
  RetractCaseRequest,
  RunInstructionRequest,
} from '@studio/contracts';
import type {
  AssertionListResponse,
  Evidence,
  EvidenceContentSlice,
  EvidenceListResponse,
  RerunResponse,
  RetractCaseResponse,
  RunControlResponse,
  RunInstruction,
  RunInstructionListResponse,
  RunQueueState,
  RunStepListResponse,
  RunSummary,
  TestRunDetailResponse,
  TestRunListResponse,
} from '@studio/contracts';
import type { StudioContext } from '../context.ts';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  parseOrThrow,
  UnsupportedMediaTypeError,
  ValidationError,
} from '../errors.ts';
import { cutTextSlice, sliceWindow } from '../execution/evidence-slice.ts';
import { RerunGate } from '../execution/rerun-gate.ts';
import { summarizeRun } from '../execution/summary.ts';
import { InvalidCursorError, listVerdicts } from '../reports/index.ts';
import { byAdministrator, withOwner } from '../identity/ownership.ts';

const BASE = `${API_PREFIX}/test-runs`;
const EVIDENCE = `${API_PREFIX}/evidence`;
const Params = z.object({ id: Id });
/** K-355: `after` = the sequence the caller already shows; the same sequence answers 304. */
const FrameQuery = z.object({ after: z.coerce.number().int().min(0).optional() });
const CaseParams = z.object({ id: Id, caseId: Id });
const limit = (max: number, fallback: number) =>
  z.coerce.number().int().min(1).max(max).default(fallback);
const StepsQuery = z.object({
  caseId: Id.optional(),
  after: z.coerce.number().int().min(-1).optional(),
  limit: limit(500, 200),
});
const AssertionsQuery = z.object({
  caseId: Id.optional(),
  status: AssertionStatus.optional(),
  after: Id.optional(),
  limit: limit(500, 200),
});
const EvidenceQuery = z.object({
  caseId: Id.optional(),
  stepId: Id.optional(),
  type: EvidenceType.optional(),
  after: Id.optional(),
  // The default is the maximum: a client that does not page gets what it always got.
  limit: limit(EVIDENCE_PAGE_MAX, EVIDENCE_PAGE_MAX),
});
const ContentQuery = z.object({
  download: z.enum(['0', '1']).optional(),
  /** Slice mode (`EvidenceContentSlice`): UTF-8 byte positions in the stored, masked file. */
  offset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  limit: z.coerce.number().int().min(1).max(EVIDENCE_SLICE_MAX_BYTES).optional(),
});

/** Only text can be cut into readable slices; images and archives are read whole. */
function sliceableMediaType(evidence: Evidence): string | null {
  const base = (evidence.mediaType.split(';', 1)[0] ?? '').trim().toLowerCase();
  return base === 'application/json' || base.startsWith('text/') ? base : null;
}

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks);
}

/** The only types a browser may render in place; everything else is downloaded. */
const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'application/json', 'text/plain']);

/** Evidence bytes are data from the application under test: never rendered as a document. */
function contentHeaders(reply: FastifyReply, evidence: Evidence, download: boolean): void {
  const base = (evidence.mediaType.split(';', 1)[0] ?? '').trim().toLowerCase();
  const mediaType = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(base) ? base : 'application/octet-stream';
  const textual = mediaType === 'application/json' || mediaType.startsWith('text/');
  reply.header('content-type', textual ? `${mediaType}; charset=utf-8` : mediaType);
  reply.header('x-content-type-options', 'nosniff');
  reply.header('content-security-policy', "default-src 'none'; sandbox");
  const name = evidence.relativePath.split('/').pop() ?? evidence.id;
  const inline = INLINE_TYPES.has(mediaType) && !evidence.sensitive && !download;
  reply.header(
    'content-disposition',
    `${inline ? 'inline' : 'attachment'}; filename="${name.replace(/[^A-Za-z0-9._-]/g, '_')}"`,
  );
}

export function registerTestRunRoutes(app: FastifyInstance, ctx: StudioContext): void {
  const { runs, evidence } = ctx.execution;
  const reruns = new RerunGate<RerunResponse>();
  const idOf = (params: unknown): string => parseOrThrow(Params, params, 'params').id;
  /** K-466: where the conversation's test stands in line; the names in it are its owner's. */
  const queueFor = (request: FastifyRequest, conversationId: string): RunQueueState | null =>
    ctx.line.shown(conversationId, ctx.ownership.mine(request, 'conversation', conversationId));

  /**
   * Newest first (`createdAt`, then insertion order). Filters, search and cursor paging:
   * `TestRunListQuery`. Without parameters the answer is what it always was, plus paging fields.
   */
  app.get(BASE, async (request): Promise<TestRunListResponse> => {
    const query = parseOrThrow(TestRunListQuery, request.query, 'query');
    try {
      const page = ctx.reports.list(query, ctx.ownership.viewer(request));
      return {
        items: page.items.map((item) => withOwner(request, 'run', item)),
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
        ...(page.total !== null ? { total: page.total } : {}),
        ...(query.conversationId !== undefined
          ? { queue: queueFor(request, query.conversationId) }
          : {}),
      };
    } catch (err) {
      if (err instanceof InvalidCursorError)
        throw new ValidationError([{ path: 'query.cursor', message: 'Geçersiz sayfa imleci' }]);
      throw err;
    }
  });

  app.get(`${BASE}/:id`, async (request): Promise<TestRunDetailResponse> => {
    const detail = runs.detail(idOf(request.params));
    const whole = ctx.reports.requestBeside(detail.run);
    const { conversationId, state } = detail.run;
    return {
      ...detail,
      run: withOwner(request, 'run', detail.run),
      queue:
        conversationId === null || isRunTerminal(state) ? null : queueFor(request, conversationId),
      // K-462: one run that passed does not pass what it was opened for.
      request: whole && {
        verdict: whole.overall,
        verdictLabel: whole.label,
        verdictReason: whole.reason,
        run: whole.run.id === detail.run.id ? null : { id: whole.run.id, title: whole.run.title },
      },
    };
  });

  app.get(`${BASE}/:id/steps`, async (request): Promise<RunStepListResponse> =>
    runs.steps(idOf(request.params), parseOrThrow(StepsQuery, request.query, 'query')),
  );

  app.get(`${BASE}/:id/assertions`, async (request): Promise<AssertionListResponse> =>
    runs.assertions(idOf(request.params), parseOrThrow(AssertionsQuery, request.query, 'query')),
  );

  /** Oldest first. `after` is the id of the last evidence already seen (`nextCursor`). */
  app.get(`${BASE}/:id/evidence`, async (request): Promise<EvidenceListResponse> => {
    const id = idOf(request.params);
    const query = parseOrThrow(EvidenceQuery, request.query, 'query');
    runs.get(id);
    if (query.after !== undefined && ctx.execution.store.getEvidence(query.after)?.runId !== id)
      throw new ValidationError([{ path: 'query.after', message: 'Bu koşunun kanıtı değil' }]);
    const items = runs.evidence(id, { ...query, limit: query.limit + 1 });
    const hasMore = items.length > query.limit;
    if (hasMore) items.pop();
    return { items, hasMore, nextCursor: hasMore ? (items[items.length - 1]?.id ?? null) : null };
  });

  /** Derived on every call from what the engine recorded; starts and changes nothing. */
  app.get(`${BASE}/:id/summary`, async (request): Promise<RunSummary> => {
    const summary = summarizeRun(ctx.database.sqlite, ctx.execution.store, idOf(request.params));
    if (!summary) throw new NotFoundError('Koşu bulunamadı');
    // K-453: the report's own decision; `run.result` may be no more than the agent's word.
    const [judged] = listVerdicts(ctx.reports.store, [summary.run]);
    return {
      ...summary,
      verdict: judged!.verdict.overall,
      verdictLabel: judged!.verdict.label,
      verdictReason: judged!.verdict.reasons[0]?.message ?? null,
    };
  });

  /** The latest browser frame (JPEG). 404 until the run has produced one. */
  app.get(`${BASE}/:id/frame`, async (request, reply) => {
    const id = idOf(request.params);
    runs.get(id);
    const { after } = parseOrThrow(FrameQuery, request.query, 'query');
    const own = runs.frame(id);
    // K-355: a skill-mode run has no engine browser; its frame is its own browser's or device's.
    const skill =
      own === null && ctx.skillFrames !== undefined
        ? await ctx.skillFrames.frame({ testRunId: id, ...runs.frameOwners(id) })
        : null;
    const frame =
      own !== null
        ? {
            sequence: own.sequence,
            capturedAt: own.capturedAt,
            contentType: 'image/jpeg',
            body: own.jpeg,
            sensitive: runs.frameSensitive(id),
            platform: null,
          }
        : skill !== null
          ? { ...skill, sensitive: false }
          : null;
    if (!frame) throw new NotFoundError('Bu koşunun henüz karesi yok');
    reply
      .header('cache-control', 'no-store')
      .header('x-content-type-options', 'nosniff')
      .header('x-frame-sequence', String(frame.sequence))
      .header('x-frame-sensitive', frame.sensitive ? '1' : '0')
      .header('x-frame-captured-at', frame.capturedAt);
    // K-390: a device's picture names its platform; the run's `devices` has the device.
    if (frame.platform !== null) reply.header('x-frame-platform', frame.platform);
    if (after !== undefined && after === frame.sequence) return reply.code(304).send();
    return reply.header('content-type', frame.contentType).send(frame.body);
  });

  app.post(`${BASE}/:id/pause`, async (request): Promise<RunControlResponse> => ({
    run: runs.pause(idOf(request.params)),
  }));

  app.post(`${BASE}/:id/resume`, async (request): Promise<RunControlResponse> => ({
    run: runs.resume(idOf(request.params)),
  }));

  // K-429: an administrator may stop somebody else's run; the reason then says so.
  app.post(`${BASE}/:id/stop`, async (request): Promise<RunControlResponse> => {
    const id = idOf(request.params);
    return {
      run: await runs.stop(id, byAdministrator(request, 'run', id) ? 'administrator' : 'owner'),
    };
  });

  /** The user withdraws the failure of a wrongly built test; allowed after the run ended too. */
  app.post(`${BASE}/:id/cases/:caseId/retract`, async (request): Promise<RetractCaseResponse> => {
    const params = parseOrThrow(CaseParams, request.params, 'params');
    const body = parseOrThrow(RetractCaseRequest, request.body, 'body');
    return runs.retractByUser(params.id, params.caseId, body.reason);
  });

  /** 202: the new run executes the recorded actions in the background, without a model. */
  app.post(`${BASE}/:id/rerun`, async (request, reply) => {
    const body = parseOrThrow(RerunRequest, request.body ?? {}, 'body');
    const id = idOf(request.params);
    const source = runs.get(id);
    // C-05 (K-133): a repeated request gets the same run; a second rerun of one source waits.
    const response = await reruns.run(
      id,
      body.clientRequestId,
      () =>
        ctx.execution.store
          .listLiveRunIds()
          .some((live) => ctx.execution.store.getRun(live)?.rerunOf === id),
      async (): Promise<RerunResponse> => {
        // Judged before the start, against the environment as it is now; the source is only read.
        const rerun = await ctx.reports.rerunPlan(source, body);
        let start = body;
        if (rerun.missingVersion?.applied === 'exclude_cases' && (rerun.cases.excluded ?? 0) > 0) {
          // The engine replays exactly the cases the plan kept.
          const kept = (rerun.predictions ?? []).filter((p) => p.outcome !== 'excluded');
          if (kept.length === 0)
            throw new ConflictError(rerun.blocker ?? 'Yeniden yürütülecek test yok');
          start = { ...body, caseIds: kept.map((p) => p.caseId) };
        }
        return { run: await runs.rerun(id, start), rerun };
      },
    );
    return reply.code(202).send(response);
  });

  app.get(`${BASE}/:id/instructions`, async (request): Promise<RunInstructionListResponse> => ({
    items: runs.instructions(idOf(request.params)),
  }));

  app.post(`${BASE}/:id/instructions`, async (request, reply) => {
    const body = parseOrThrow(RunInstructionRequest, request.body, 'body');
    const created: RunInstruction = runs.addInstruction(idOf(request.params), body.text);
    return reply.code(201).send(created);
  });

  app.get(`${EVIDENCE}/:id`, async (request): Promise<Evidence> =>
    evidence.get(idOf(request.params)),
  );

  /**
   * Raw bytes. 410 when the file is gone (retention); never rendered as HTML.
   * With `offset` and/or `limit`: a JSON `EvidenceContentSlice` of textual evidence instead,
   * so a large body or log is read piece by piece. The file is stored masked, and the slice
   * boundaries never split a character or a mask token (`execution/evidence-slice.ts`).
   */
  app.get(`${EVIDENCE}/:id/content`, async (request, reply) => {
    const query = parseOrThrow(ContentQuery, request.query, 'query');
    const item = evidence.get(idOf(request.params));
    const sliced = query.offset !== undefined || query.limit !== undefined;
    const offset = query.offset ?? 0;
    const sliceLimit = query.limit ?? EVIDENCE_SLICE_DEFAULT_BYTES;
    const mediaType = sliceableMediaType(item);
    if (sliced && (mediaType === null || item.sensitive))
      throw new UnsupportedMediaTypeError(
        'Yalnız hassas olmayan metin kanıtı (application/json, text/*) dilimlenebilir',
      );
    const window = sliceWindow(offset, sliceLimit);
    const content = sliced ? evidence.open(item, window) : evidence.open(item);
    if (content.status === 'missing')
      throw new AppError('not_found', 410, 'Kanıt dosyası artık yok (saklama süresi doldu)');
    if (content.status === 'unsafe') throw new ForbiddenError('Kanıt dosyası okunamıyor');
    if (sliced) {
      if (offset > content.sizeBytes) {
        content.stream.destroy();
        throw new ValidationError([
          { path: 'query.offset', message: `İçerik ${content.sizeBytes} bayt; offset bunu aşıyor` },
        ]);
      }
      const bytes = await readAll(content.stream);
      const slice: EvidenceContentSlice = {
        evidenceId: item.id,
        mediaType: mediaType ?? 'text/plain',
        totalBytes: content.sizeBytes,
        ...cutTextSlice(bytes, window.start, content.sizeBytes, offset, sliceLimit),
      };
      return reply
        .header('cache-control', 'no-store')
        .header('x-content-type-options', 'nosniff')
        .send(slice);
    }
    contentHeaders(reply, item, query.download === '1');
    return reply
      .header('cache-control', 'no-store')
      .header('content-length', String(content.sizeBytes))
      .send(content.stream);
  });
}
