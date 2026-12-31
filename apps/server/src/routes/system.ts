import type { FastifyInstance } from 'fastify';
import { API_PREFIX } from '@studio/contracts';
import type {
  BrandResponse,
  CapacityResponse,
  ExecutionPolicy,
  HealthResponse,
  MetaResponse,
  ReadinessResponse,
} from '@studio/contracts';
import { guardsOf } from '../config.ts';
import type { StudioContext } from '../context.ts';

/** K-330: the execution policy this server applies (`STUDIO_GUARDS`). */
export function executionPolicy(ctx: Pick<StudioContext, 'config'>): ExecutionPolicy {
  const guards = guardsOf(ctx.config);
  return { guards, skillMode: guards === 'off' };
}

export function registerSystemRoutes(app: FastifyInstance, ctx: StudioContext): void {
  /** Liveness: answers as long as the process serves HTTP. Never touches the database. */
  app.get(`${API_PREFIX}/health`, async (): Promise<HealthResponse> => ({
    status: 'ok',
    name: 'jarqa-studio',
    version: ctx.version,
    bootId: ctx.bootId,
    uptimeMs: Math.max(0, Date.now() - ctx.startedAtMs),
    time: new Date().toISOString(),
    policy: executionPolicy(ctx),
  }));

  /** K-330: the same policy on its own, for the interface and M5. */
  app.get(`${API_PREFIX}/execution/policy`, async (): Promise<ExecutionPolicy> =>
    executionPolicy(ctx),
  );

  app.get(`${API_PREFIX}/ready`, async (_request, reply): Promise<ReadinessResponse> => {
    let body: ReadinessResponse;
    try {
      if (ctx.closing) throw new Error('shutting down');
      const schemaVersion = ctx.database.probe();
      body = { status: 'ready', checks: { database: { ok: true, schemaVersion } } };
    } catch (err) {
      if (!ctx.closing) app.log.warn({ err }, 'readiness check failed');
      const detail = ctx.closing ? 'server is shutting down' : 'database unavailable';
      body = {
        status: 'not_ready',
        checks: { database: { ok: false, schemaVersion: null, detail } },
      };
    }
    void reply.code(body.status === 'ready' ? 200 : 503);
    return body;
  });

  /**
   * The organisation's logo for the report header, as a `data:` picture. Fixed for the life of the
   * process; the file's path is never part of the answer.
   */
  app.get(`${API_PREFIX}/brand`, async (): Promise<BrandResponse> => ({
    organisation: ctx.brand.organisation,
  }));

  /**
   * K-419: the container's memory and the work in it, as numbers only (no command line, no
   * path, no name). For the people who size the pod: nobody can look inside it otherwise.
   */
  app.get(`${API_PREFIX}/system/capacity`, async (): Promise<CapacityResponse> => {
    const snapshot = ctx.capacity.snapshot();
    const parallel = ctx.execution.runs.parallelLimits();
    const agentRuns = ctx.agents.runtime.load();
    return {
      time: new Date().toISOString(),
      ...snapshot,
      runs: ctx.execution.runs.load(),
      agentRuns,
      limits: {
        maxTestRuns: parallel.maxTestRuns,
        maxAgentRuns: agentRuns.limit,
        concurrentExecutors: parallel.maxConcurrentExecutors,
        liveRunsPerConversation: parallel.maxLiveRunsPerConversation,
        askWaitChat: ctx.config.askWaitChat === true,
        memoryAdmitPercent: snapshot.admitPercent,
      },
      processes: await ctx.capacity.processes(),
    };
  });

  app.get(`${API_PREFIX}/meta`, async (): Promise<MetaResponse> => {
    const install = await ctx.repos.metadata.getInstall();
    return {
      version: ctx.version,
      schemaVersion: ctx.database.probe(),
      installedAt: install.installedAt,
      installId: install.installId,
    };
  });
}
