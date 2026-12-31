import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  API_PREFIX,
  DEFAULT_KNOWLEDGE_SETTINGS,
  DefinitionName,
  Id,
  KNOWLEDGE_EXPLORE_LINES,
  KnowledgeBankListQuery,
  KnowledgeDocumentTraceQuery,
  KnowledgeExploreRequest,
  KnowledgeGatewayDocumentQuery,
  KnowledgeRecallRequest,
  KnowledgeReflectRequest,
  KnowledgeScenarioTraceQuery,
  KnowledgeUsageQuery,
  PutKnowledgeSkillSettingRequest,
  UpdateConversationKnowledgeRequest,
  UpdateGlobalKnowledgeSettingsRequest,
} from '@studio/contracts';
import type {
  ConversationKnowledge,
  KnowledgeBankListResponse,
  KnowledgeBankStatesResponse,
  KnowledgeDocumentInfo,
  KnowledgeDocumentTrace,
  KnowledgeExploreLine,
  KnowledgeExploreResponse,
  KnowledgeGatewayDocument,
  KnowledgeGatewayStatus,
  KnowledgeRecallResponse,
  KnowledgeReflectResponse,
  KnowledgeScenarioTrace,
  KnowledgeSearchTimings,
  KnowledgeSettings,
  KnowledgeSkillSetting,
  KnowledgeSkillSettingList,
  KnowledgeUsageResponse,
  KnowledgeUsedSource,
} from '@studio/contracts';
import { DEFAULT_KNOWLEDGE_GATEWAY } from '../config.ts';
import type { StudioContext } from '../context.ts';
import { AppError, errorBody, NotFoundError, parseOrThrow, toAppError } from '../errors.ts';
import { clientGone } from '../http/client-gone.ts';
import { KnowledgeGateway } from '../knowledge/gateway.ts';
import type { RecallResult } from '../knowledge/gateway.ts';
import type { UsageRow } from '../knowledge/gateway-store.ts';
import { KnowledgeServiceError } from '../knowledge/hindsight.ts';
import { narrowed } from '../identity/ownership.ts';

const KNOWLEDGE = `${API_PREFIX}/knowledge`;

const IdParams = z.object({ id: Id });
const NameParams = z.object({ name: DefinitionName });

const REASON_TEXT: Record<string, string> = {
  bank_not_permitted: 'Bu banka izinli değil.',
  privacy_mode: 'Gizlilik kipi izin vermiyor.',
  local_only: 'Yerel belge bu kipte verilmez.',
  code_density: 'Belgede kod blokları çıkarılınca metin kalmadı.',
  code_source_off: 'Kod bilgisinin bu kaynağı kapalı.',
  source_disabled: 'Belgenin kaynağı kapalı.',
  document_excluded: 'Belge bilgiden çıkarılmış.',
  unknown_document: 'Belge Studio kaynaklarında bilinmiyor.',
  not_found: 'Belge bankada bulunamadı.',
};

/** The recall as the contract carries it (the numeric label is the gateway's own). */
function recallView(result: RecallResult): KnowledgeRecallResponse {
  return {
    ...result,
    documents: result.documents.map(({ n: _n, ...doc }) => doc),
  };
}

/** Usage rows → one entry per document (ids and counts; no content). */
export function usedSources(
  gateway: KnowledgeGateway,
  rows: readonly UsageRow[],
): KnowledgeUsageResponse {
  const groups = new Map<string, UsageRow[]>();
  for (const row of rows) {
    const key = `${row.scopeKey}\u0000${row.bank}\u0000${row.documentId}`;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  const labelInfo = new Map<string, Map<number, KnowledgeDocumentInfo>>();
  const infoOf = (scope: string, label: number): KnowledgeDocumentInfo | null => {
    let map = labelInfo.get(scope);
    if (!map) {
      map = new Map(gateway.store.labels(scope).map((l) => [l.label, l.info]));
      labelInfo.set(scope, map);
    }
    return map.get(label) ?? null;
  };
  const items: KnowledgeUsedSource[] = [];
  const local = new Set<string>();
  for (const list of groups.values()) {
    const first = list[0]!;
    const last = list[list.length - 1]!;
    const document =
      infoOf(first.scopeKey, first.label) ??
      gateway.store.documentInfo(first.documentId, first.bank);
    if (!document) continue;
    if (first.contentPolicy === 'local_only' || document.contentPolicy === 'local_only')
      local.add(first.documentId);
    items.push({
      label: `K${first.label}`,
      document,
      uses: list.length,
      via: [...new Set(list.map((r) => r.via))],
      agents: [...new Set(list.map((r) => r.agentId))],
      agentRunIds: [...new Set(list.map((r) => r.agentRunId))].slice(0, 50),
      firstUsedAt: first.at,
      lastUsedAt: last.at,
    });
  }
  items.sort((a, b) => Number(a.label.slice(1)) - Number(b.label.slice(1)));
  return { items, localDocumentIds: [...local] };
}

/**
 * FAZ 7.4 knowledge gateway (`docs/KNOWLEDGE.md` "Bilgi geçidi"): settings, privacy modes, the
 * status, banks, recall / reflect / explore for the Knowledge screen (the local user; agents use
 * the `knowledge.*` tools), documents, the usage log and the traceability views. With knowledge off
 * only `GET …/gateway/status` answers (`enabled: false`); the rest is `knowledge_disabled`.
 */
export function registerKnowledgeGatewayRoutes(app: FastifyInstance, ctx: StudioContext): void {
  const gateway = (): KnowledgeGateway => {
    if (!ctx.knowledge)
      throw new AppError(
        'knowledge_disabled',
        409,
        'Şirket bilgisi kapalı (STUDIO_KNOWLEDGE_ENABLED).',
      );
    return ctx.knowledge.gateway;
  };
  const conversation = (id: string): void => {
    if (!ctx.stores.conversations.getConversation(id))
      throw new NotFoundError('Konuşma bulunamadı.');
  };
  const changed = (conversationId: string | null): void => {
    ctx.bus.publish({
      type: 'knowledge.settings.changed',
      payload: { conversationId },
      sessionId: conversationId,
    });
  };
  const failed = (err: unknown): never => {
    if (err instanceof KnowledgeServiceError)
      throw new AppError('knowledge_unavailable', 503, 'Bilgi servisine (Hindsight) ulaşılamadı.');
    throw err;
  };

  /* ------------------------------------------------------------ settings */

  app.get(`${KNOWLEDGE}/settings`, async (): Promise<KnowledgeSettings> =>
    gateway().store.globalSettings(),
  );

  app.put(`${KNOWLEDGE}/settings`, async (request): Promise<KnowledgeSettings> => {
    const body = parseOrThrow(UpdateGlobalKnowledgeSettingsRequest, request.body, 'body');
    const g = gateway();
    const next: KnowledgeSettings = { ...g.store.globalSettings(), ...body };
    g.store.setGlobalSettings(next, new Date().toISOString());
    changed(null);
    return next;
  });

  const conversationView = (g: KnowledgeGateway, id: string): ConversationKnowledge => {
    const effective = g.effective(id);
    const usage = usedSources(g, g.store.usage({ conversationId: id }));
    return {
      conversationId: id,
      settings: effective.settings,
      inherited: effective.inherited,
      overrides: effective.overrides,
      privacy: effective.privacy,
      localDocumentIds: usage.localDocumentIds,
      usedSources: usage.items,
      activity: g.store.latestActivity(id),
    };
  };

  app.get(`${KNOWLEDGE}/conversations/:id`, async (request): Promise<ConversationKnowledge> => {
    const { id } = parseOrThrow(IdParams, request.params, 'params');
    const g = gateway();
    conversation(id);
    return conversationView(g, id);
  });

  app.put(`${KNOWLEDGE}/conversations/:id`, async (request): Promise<ConversationKnowledge> => {
    const { id } = parseOrThrow(IdParams, request.params, 'params');
    const body = parseOrThrow(UpdateConversationKnowledgeRequest, request.body, 'body');
    const g = gateway();
    conversation(id);
    if ('inherit' in body) g.store.clearConversationOverrides(id);
    else
      g.store.setConversationOverrides(
        id,
        { ...(g.store.conversationOverrides(id) ?? {}), ...body },
        new Date().toISOString(),
      );
    changed(id);
    return conversationView(g, id);
  });

  // K-243: every active skill, a skill without a saved mode with `privacyMode: null` (and no
  // `updatedAt`); a saved mode of an archived skill stays listed.
  app.get(`${KNOWLEDGE}/skills`, async (): Promise<KnowledgeSkillSettingList> => {
    const saved = new Map(
      gateway()
        .store.skillSettings()
        .map((row) => [row.skill, row]),
    );
    const items: KnowledgeSkillSetting[] = [...saved.values()];
    for (const skill of ctx.skills.list())
      if (!saved.has(skill.name))
        items.push({ skill: skill.name, privacyMode: null, updatedAt: null });
    return { items: items.sort((a, b) => a.skill.localeCompare(b.skill)) };
  });

  app.put(`${KNOWLEDGE}/skills/:name`, async (request): Promise<KnowledgeSkillSetting> => {
    const { name } = parseOrThrow(NameParams, request.params, 'params');
    const body = parseOrThrow(PutKnowledgeSkillSettingRequest, request.body, 'body');
    const g = gateway();
    if (!ctx.skills.exists(name)) throw new NotFoundError('Skill bulunamadı.');
    const at = new Date().toISOString();
    g.store.setSkillMode(name, body.privacyMode, at);
    changed(null);
    return { skill: name, privacyMode: body.privacyMode, updatedAt: at };
  });

  /* -------------------------------------------------------- status, banks */

  app.get(`${KNOWLEDGE}/gateway/status`, async (): Promise<KnowledgeGatewayStatus> => {
    if (!ctx.knowledge)
      return {
        enabled: false,
        available: false,
        health: 'unknown',
        version: null,
        profile: 'unknown',
        profileVerifiedLocal: false,
        codePolicy: null,
        banks: [],
        sync: {
          sources: 0,
          enabledSources: 0,
          documents: 0,
          activeRuns: 0,
          failedSources: 0,
          lastSyncAt: null,
        },
        defaults: { ...DEFAULT_KNOWLEDGE_SETTINGS },
        limits: {
          recallTimeoutMs: DEFAULT_KNOWLEDGE_GATEWAY.recallTimeoutMs,
          reflectTimeoutMs: DEFAULT_KNOWLEDGE_GATEWAY.reflectTimeoutMs,
          queryBudget: DEFAULT_KNOWLEDGE_GATEWAY.queryBudget,
          cacheTtlMs: DEFAULT_KNOWLEDGE_GATEWAY.cacheTtlMs,
        },
        error: null,
        checkedAt: new Date().toISOString(),
      };
    return ctx.knowledge.gateway.status();
  });

  app.get(`${KNOWLEDGE}/gateway/banks`, async (request): Promise<KnowledgeBankListResponse> => {
    const query = parseOrThrow(KnowledgeBankListQuery, request.query, 'query');
    const g = gateway();
    if (query.conversationId) conversation(query.conversationId);
    // K-242: `privacyMode` previews an unsaved mode; it replaces the mode only.
    const mode = query.privacyMode ?? g.effective(query.conversationId ?? null).privacy.mode;
    const banks = await g.permittedBanks(mode);
    return {
      privacyMode: mode,
      items: banks.map((b) => KnowledgeGateway.view(b)),
      attachedPatterns: [...(ctx.config.knowledge?.gateway?.attachedBanks ?? [])],
    };
  });

  /**
   * The attached banks' real document counts and the key check. Its own route so the status
   * above never waits for Hindsight's banks; kept for a minute on the server.
   */
  app.get(`${KNOWLEDGE}/gateway/bank-states`, async (): Promise<KnowledgeBankStatesResponse> => {
    gateway();
    return ctx.knowledge!.bankStates.read();
  });

  app.get(`${KNOWLEDGE}/gateway/document`, async (request): Promise<KnowledgeGatewayDocument> => {
    const query = parseOrThrow(KnowledgeGatewayDocumentQuery, request.query, 'query');
    const g = gateway();
    const result = await g
      .document({
        bank: query.bank,
        documentId: query.documentId,
        audience: 'user',
        privacyMode: g.effective(null).privacy.mode,
      })
      .catch(failed);
    if (!result.ok) {
      if (result.reason === 'not_found' || result.reason === 'unknown_document')
        throw new NotFoundError(REASON_TEXT[result.reason]);
      throw new AppError('knowledge_not_permitted', 403, REASON_TEXT[result.reason] ?? 'İzin yok.');
    }
    return result.value;
  });

  /* ---------------------------------------------------- recall, reflect */

  const recallFor = async (
    g: KnowledgeGateway,
    body: {
      query: string;
      areas?: KnowledgeSettings['areas'];
      domains?: string[];
      projects?: string[];
      sourceIds?: string[];
      banks?: string[];
      budget?: 'low' | 'mid' | 'high';
      maxResults?: number;
      privacyMode?: KnowledgeSettings['privacyMode'];
      /** K-241: the client's query id: the answer's, and the stages are published under it. */
      queryId?: string;
      conversationId: string | null;
      agentId: string | null;
      signal: AbortSignal;
      /** K-423: the answer so far, each time a bank adds to it. */
      onPartial?: ((soFar: KnowledgeRecallResponse) => void) | undefined;
    },
  ): Promise<KnowledgeRecallResponse> => {
    const effective = g.effective(body.conversationId);
    if (!effective.settings.enabled)
      return recallView({
        queryId: body.queryId ?? randomUUID(),
        status: 'disabled',
        facts: [],
        documents: [],
        banks: [],
        filtered: {},
        cached: false,
        durationMs: 0,
        applied: {
          user: 'local',
          audience: 'user',
          agentId: body.agentId,
          projects: [],
          areas: [],
          sourceIds: [],
          banks: [],
          privacyMode: effective.privacy.mode,
        },
        budgetLeft: null,
      });
    const result = await g.recall({
      query: body.query,
      areas: body.areas ?? effective.settings.areas,
      domains: body.domains ?? effective.settings.domains,
      projects: body.projects,
      sourceIds: body.sourceIds ?? effective.settings.sourceIds,
      banks: body.banks ?? effective.settings.banks,
      budget: body.budget,
      maxResults: body.maxResults,
      privacyMode: body.privacyMode ?? effective.privacy.mode,
      // The Knowledge screen is the local user: answers stay on this machine.
      audience: 'user',
      agentId: body.agentId,
      // Labels of the screen are per answer (they are not a model's citations).
      labelScope: null,
      queryId: body.queryId,
      signal: body.signal,
      ...(body.onPartial ? { onPartial: (soFar) => body.onPartial?.(recallView(soFar)) } : {}),
      // K-241: the real stages of this query, live, under the client's id (no conversation: a
      // screen query is no task flow). The privacy state only when the mode is the effective one.
      onStage:
        body.queryId !== undefined && ctx.knowledge
          ? ctx.knowledge.flow.queryStages(
              body.queryId,
              body.agentId,
              body.privacyMode === undefined || body.privacyMode === effective.privacy.mode
                ? effective.privacy
                : null,
            )
          : undefined,
    });
    return recallView(result);
  };

  app.post(`${KNOWLEDGE}/recall`, async (request, reply): Promise<KnowledgeRecallResponse> => {
    const body = parseOrThrow(KnowledgeRecallRequest, request.body, 'body');
    const g = gateway();
    if (body.context.conversationId) conversation(body.context.conversationId);
    return recallFor(g, {
      ...body,
      conversationId: body.context.conversationId,
      agentId: body.context.agentId,
      signal: clientGone(reply),
    });
  });

  app.post(`${KNOWLEDGE}/reflect`, async (request, reply): Promise<KnowledgeReflectResponse> => {
    const body = parseOrThrow(KnowledgeReflectRequest, request.body, 'body');
    const g = gateway();
    if (body.context.conversationId) conversation(body.context.conversationId);
    const effective = g.effective(body.context.conversationId);
    if (!effective.settings.enabled)
      return {
        status: 'disabled',
        text: null,
        verification: 'derived',
        documents: [],
        profile: 'unknown',
        code: null,
        durationMs: 0,
      };
    return g.reflect({
      query: body.query,
      bank: body.bank,
      budget: body.budget,
      privacyMode: body.privacyMode ?? effective.privacy.mode,
      signal: clientGone(reply),
    });
  });

  app.post(
    `${KNOWLEDGE}/explore`,
    async (request, reply): Promise<KnowledgeExploreResponse | FastifyReply> => {
      const body = parseOrThrow(KnowledgeExploreRequest, request.body, 'body');
      const g = gateway();
      const signal = clientGone(reply);
      const answer = async (
        onPartial?: (soFar: KnowledgeRecallResponse) => void,
      ): Promise<KnowledgeExploreResponse> => {
        const recall = await recallFor(g, {
          query: body.question,
          ...(body.areas ? { areas: body.areas } : {}),
          ...(body.sourceIds ? { sourceIds: body.sourceIds } : {}),
          ...(body.banks ? { banks: body.banks } : {}),
          ...(body.privacyMode ? { privacyMode: body.privacyMode } : {}),
          ...(body.queryId ? { queryId: body.queryId } : {}),
          conversationId: null,
          agentId: null,
          signal,
          onPartial,
        });
        let synthesis: KnowledgeReflectResponse | null = null;
        // K-240: nobody waits for a synthesis of a cancelled question.
        if (body.synthesize && !signal.aborted) {
          const bank = body.reflectBank ?? recall.documents[0]?.bank ?? recall.applied.banks[0];
          if (bank)
            synthesis = await g.reflect({
              query: body.question,
              bank,
              privacyMode: body.privacyMode ?? g.effective(null).privacy.mode,
              signal,
            });
        }
        return { recall, synthesis };
      };
      if (!request.headers.accept?.includes(KNOWLEDGE_EXPLORE_LINES)) return answer();

      // K-423: line by line, so the screen shows what each bank brings while the others are out.
      const lines = new PassThrough();
      const write = (line: KnowledgeExploreLine): void => {
        if (!lines.destroyed) lines.write(`${JSON.stringify(line)}\n`);
      };
      void answer((recall) => write({ type: 'partial', recall }))
        .then(
          (response) => write({ type: 'done', response }),
          (err: unknown) => {
            // The answer's status is out already; the last line says what the status would have.
            const failure = toAppError(err);
            request.log.warn({ code: failure.code }, 'knowledge explore failed while answering');
            write({ type: 'error', error: errorBody(failure, request.id).error });
          },
        )
        .finally(() => lines.end());
      return reply
        .type(`${KNOWLEDGE_EXPLORE_LINES}; charset=utf-8`)
        .header('cache-control', 'no-store')
        .header('x-accel-buffering', 'no')
        .send(lines);
    },
  );

  /** K-424: how long the last searches took and where: bank names, codes and numbers only. */
  app.get(`${KNOWLEDGE}/gateway/searches`, async (): Promise<KnowledgeSearchTimings> =>
    gateway().searches(),
  );

  /* ------------------------------------------------------ usage, trace */

  app.get(`${KNOWLEDGE}/usage`, async (request): Promise<KnowledgeUsageResponse> => {
    const query = parseOrThrow(KnowledgeUsageQuery, request.query, 'query');
    const g = gateway();
    return usedSources(
      g,
      g.store.usage(
        query.conversationId !== undefined
          ? { conversationId: query.conversationId }
          : { agentRunId: query.agentRunId! },
      ),
    );
  });

  app.get(`${KNOWLEDGE}/trace/document`, async (request): Promise<KnowledgeDocumentTrace> => {
    const query = parseOrThrow(KnowledgeDocumentTraceQuery, request.query, 'query');
    const g = gateway();
    const usage = g.store
      .usage({ documentId: query.documentId })
      .filter((r) => !query.bank || r.bank === query.bank);
    const seen = new Set<string>();
    const agentRuns: KnowledgeDocumentTrace['agentRuns'] = [];
    for (const row of usage) {
      const key = `${row.agentRunId}\u0000${row.via}`;
      if (seen.has(key)) continue;
      seen.add(key);
      agentRuns.push({
        agentRunId: row.agentRunId,
        agentId: row.agentId,
        conversationId: row.conversationId,
        via: row.via,
        at: row.at,
      });
    }
    return {
      documentId: query.documentId,
      document: g.store.documentInfo(query.documentId, query.bank),
      scenarios: narrowed(
        request,
        'conversation',
        g.store.scenarioLinksForDocument(query.documentId, query.bank),
        (l) => l.conversationId,
      ).map((l) => ({
        conversationId: l.conversationId,
        draftId: l.draftId,
        iteration: l.iteration,
        scenarioId: l.scenarioId,
        scenarioTitle: l.scenarioTitle,
        label: `K${l.label}`,
        basis: l.basis,
        linkedAt: l.linkedAt,
      })),
      agentRuns: narrowed(request, 'agentRun', agentRuns, (r) => r.agentRunId).slice(0, 200),
      testRuns: narrowed(
        request,
        'run',
        g.store.testRunsOf([...new Set(usage.map((r) => r.rootRunId))]),
        (t) => t.testRunId,
      ).slice(0, 200),
    };
  });

  app.get(`${KNOWLEDGE}/trace/scenario`, async (request): Promise<KnowledgeScenarioTrace> => {
    const query = parseOrThrow(KnowledgeScenarioTraceQuery, request.query, 'query');
    const g = gateway();
    const found = g.store.scenarioLinks(query.draftId, query.scenarioId);
    if (found.iteration === 0) throw new NotFoundError('Bu senaryonun bilgi bağı yok.');
    const scope = found.rows[0]?.conversationId;
    const labels = new Map(scope ? g.store.labels(scope).map((l) => [l.label, l.info]) : []);
    return {
      draftId: query.draftId,
      iteration: found.iteration,
      scenarioId: query.scenarioId,
      basis: found.rows[0]?.basis ?? 'none',
      documents: found.rows.map((row) => {
        const info = labels.get(row.label) ?? g.store.documentInfo(row.documentId, row.bank);
        return {
          label: `K${row.label}`,
          documentId: row.documentId,
          bank: row.bank,
          title: info?.title ?? null,
          sourceType: info?.sourceType ?? null,
          docKind: info?.docKind ?? 'document',
          verification: info?.verification ?? 'unverified',
          codeDerived: info?.codeDerived ?? false,
        };
      }),
    };
  });
}
