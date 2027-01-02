import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  API_PREFIX,
  conversationDraftId,
  CreateConversationRequest,
  EditMessageRequest,
  Id,
  ListConversationsQuery,
  ListMessagesQuery,
  RetryMessageRequest,
  SendMessageRequest,
  UpdateConversationRequest,
  workspacePreferenceScope,
} from '@studio/contracts';
import type {
  CancelResponse,
  Conversation,
  ConversationDetail,
  ConversationListResponse,
  ConversationOutcome,
  Message,
  MessageListResponse,
} from '@studio/contracts';
import type { StudioContext } from '../context.ts';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  parseOrThrow,
  ValidationError,
} from '../errors.ts';
import { isDeviceRef } from '../device-bridge/index.ts';
import { ConversationListing } from '../conversations/listing.ts';
import { withOwner } from '../identity/ownership.ts';

const ConversationParams = z.object({ id: Id });
const MessageParams = z.object({ id: Id, messageId: Id });
const DetailQuery = ListMessagesQuery.pick({ limit: true });
const BASE = `${API_PREFIX}/conversations`;

function encodeCursor(c: Conversation): string {
  return Buffer.from(JSON.stringify([c.updatedAt, c.id])).toString('base64url');
}

function decodeCursor(raw: string): { updatedAt: string; id: string } {
  try {
    const parsed = z
      .tuple([z.iso.datetime(), Id])
      .parse(JSON.parse(Buffer.from(raw, 'base64url').toString()));
    return { updatedAt: parsed[0], id: parsed[1] };
  } catch {
    throw new ValidationError([{ path: 'query.cursor', message: 'Geçersiz imleç' }]);
  }
}

export function registerConversationRoutes(app: FastifyInstance, ctx: StudioContext): void {
  const { conversations: store } = ctx.stores;
  const engine = ctx.engine;
  const listing = new ConversationListing(ctx.database.sqlite, store, ctx.reports.store);
  const deleteWorkspacePreferences = ctx.database.sqlite.prepare(
    'DELETE FROM preferences WHERE scope = ?',
  );

  /** K-342 (pod): the conversation's next model call runs with this person's Claude account. */
  const actsIn = (request: FastifyRequest, conversationId: string): void => {
    if (request.actor !== null) ctx.identity.setConversationActor(conversationId, request.actor.id);
    // K-358 (local with personal MCP keys): a message nobody in particular sent (the web app,
    // the shared MCP token) runs with the machine's own sign-in, not the last person's token.
    else if (ctx.config.delegateSecret !== undefined)
      ctx.identity.clearConversationActor(conversationId);
  };

  const requireConversation = (id: string): Conversation => {
    const record = store.getConversation(id);
    if (!record) throw new NotFoundError('Konuşma bulunamadı');
    return record.conversation;
  };

  /**
   * K-450: search, scope, status, totals and row summaries are additive; a call with none of them
   * answers as it always did (`ConversationListing`).
   */
  app.get(BASE, async (request): Promise<ConversationListResponse> => {
    const query = parseOrThrow(ListConversationsQuery, request.query, 'query');
    const seen = ctx.ownership.viewer(request);
    // K-450: `scope=mine` narrows an administrator to their own; nothing widens anybody
    // (`scope=all` is the viewer as K-373 / K-374 made it, and locally there is no viewer).
    const viewer = seen !== null && query.scope === 'mine' ? { id: seen.id, all: false } : seen;
    const { items, hasMore, total, counts } = listing.page({
      archived: query.archived === 'true',
      limit: query.limit,
      cursor: query.cursor !== undefined ? decodeCursor(query.cursor) : undefined,
      viewer,
      q: query.q,
      ownerSearch: seen?.all === true,
      status: query.status,
      total: query.includeTotal === '1',
      counts: query.includeCounts === '1',
      summary: query.include === 'summary',
    });
    return {
      items: items.map((item) => withOwner(request, 'conversation', item)),
      nextCursor: hasMore ? encodeCursor(items[items.length - 1]!) : null,
      ...(total !== undefined ? { total } : {}),
      ...(counts !== undefined ? { counts } : {}),
    };
  });

  app.post(BASE, async (request, reply) => {
    const { knowledge, device, ...body } = parseOrThrow(
      CreateConversationRequest,
      request.body,
      'body',
    );
    // K-391: the computer, device and test app chosen by hand for a bridged mobile test.
    const bridge = ctx.deviceBridge;
    if (device !== undefined) {
      if (bridge === null)
        throw new AppError(
          'device_bridge_unavailable',
          409,
          'Bu kurulumda cihaz köprüsü yok; cihaz seçilemez.',
        );
      if (device.deviceId !== undefined && !isDeviceRef(device.deviceId))
        throw new ValidationError([
          { path: 'body.device.deviceId', message: 'Cihaz kimliği geçersiz' },
        ]);
      // Düzeltme 8: at most one app per platform (an Android and an iPhone build of one app).
      const chosen = (device.appIds ?? []).map((id) => ctx.testApps.get(id));
      if (chosen.some((app) => app === null))
        throw new ValidationError([
          { path: 'body.device.appIds', message: 'Seçilen test uygulaması bulunamadı' },
        ]);
      if (new Set(chosen.map((app) => app?.platform)).size !== chosen.length)
        throw new ValidationError([
          {
            path: 'body.device.appIds',
            message: 'Her platform için en çok bir uygulama seçilebilir',
          },
        ]);
    }
    // K-360: knowledge settings are a setting; an ordinary user does not choose them.
    if (knowledge !== undefined && request.actor?.restricted === true)
      throw new ForbiddenError('Bilgi ayarı kayıtlı kullanıcıya kapalı.');
    // K-359: this conversation's own knowledge settings, stored with it before the first turn.
    if (knowledge !== undefined && !ctx.knowledge)
      throw new AppError(
        'knowledge_disabled',
        409,
        'Şirket bilgisi kapalı (STUDIO_KNOWLEDGE_ENABLED).',
      );
    const gstore = ctx.knowledge?.gateway.store;
    const created = await engine.create(
      body,
      (knowledge !== undefined && gstore) || (device !== undefined && bridge !== null)
        ? (conversationId) => {
            if (knowledge !== undefined && gstore)
              gstore.setConversationOverrides(conversationId, knowledge, new Date().toISOString());
            if (device !== undefined && bridge !== null) bridge.choose(conversationId, device);
          }
        : undefined,
      { userId: request.actor?.id ?? null, device: device ?? null },
    );
    actsIn(request, created.conversation.id);
    return reply.code(202).send(created);
  });

  app.get(`${BASE}/:id`, async (request): Promise<ConversationDetail> => {
    const { id } = parseOrThrow(ConversationParams, request.params, 'params');
    const { limit } = parseOrThrow(DetailQuery, request.query, 'query');
    const conversation = withOwner(request, 'conversation', requireConversation(id));
    const page = store.listMessages(id, { limit });
    return {
      conversation,
      messages: page.items.map((r) => engine.live(r)),
      hasMore: page.hasMore,
      queue: ctx.line.shown(id, ctx.ownership.mine(request, 'conversation', id)),
    };
  });

  /** K-453: what the last request to test has come to, over every run it opened. */
  app.get(`${BASE}/:id/outcome`, async (request): Promise<ConversationOutcome> => {
    const { id } = parseOrThrow(ConversationParams, request.params, 'params');
    requireConversation(id);
    return {
      ...ctx.reports.outcome(id),
      queue: ctx.line.shown(id, ctx.ownership.mine(request, 'conversation', id)),
    };
  });

  app.patch(`${BASE}/:id`, async (request): Promise<Conversation> => {
    const { id } = parseOrThrow(ConversationParams, request.params, 'params');
    const body = parseOrThrow(UpdateConversationRequest, request.body, 'body');
    const current = requireConversation(id);
    if (body.model !== undefined && body.model !== null) {
      const status = ctx.providers.status(current.providerKind);
      if (status && status.models.length > 0 && !status.models.some((m) => m.id === body.model))
        throw new ValidationError([
          { path: 'body.model', message: 'Sağlayıcı bu modeli sunmuyor' },
        ]);
    }
    store.updateConversation(id, {
      ...(body.title !== undefined ? { title: body.title, titleSource: 'user' as const } : {}),
      ...(body.model !== undefined ? { model: body.model } : {}),
      ...(body.archived !== undefined
        ? { archivedAt: body.archived ? (current.archivedAt ?? new Date().toISOString()) : null }
        : {}),
    });
    ctx.bus.publish({
      type: 'conversation.updated',
      sessionId: id,
      payload: { conversationId: id },
    });
    return requireConversation(id);
  });

  /**
   * Irreversible. The conversation's live test runs are cancelled and a running answer is
   * stopped first; the conversation's draft and its workspace preferences (`workspace:<id>`)
   * go too.
   */
  app.delete(`${BASE}/:id`, async (request, reply) => {
    const { id } = parseOrThrow(ConversationParams, request.params, 'params');
    requireConversation(id);
    // C-02 (K-130): the runs first, with their own reason; a run that waits for an answer or
    // is paused would otherwise keep its slot, browser context and secrets with no way out.
    const ended = await ctx.execution.runs.endForConversation(id);
    if (ended > 0)
      request.log.info(
        { conversationId: id, runs: ended },
        'runs of a deleted conversation cancelled',
      );
    await engine.stopFor(id);
    const stored = store.getConversation(id);
    if (store.getConversation(id)?.conversation.activeMessageId)
      throw new ConflictError('Süren yanıt durdurulamadı; konuşma silinmedi');
    store.transaction(() => {
      store.deleteDraft(conversationDraftId(id));
      deleteWorkspacePreferences.run(workspacePreferenceScope(id));
      store.deleteConversation(id);
    });
    // What the provider itself kept for this conversation goes too (best effort).
    if (stored?.providerSessionId)
      ctx.providers
        .get(stored.conversation.providerKind)
        ?.forget?.(stored.providerSessionId)
        .catch((err: unknown) =>
          request.log.warn(
            { conversationId: id, reason: err instanceof Error ? err.name : typeof err },
            'provider transcript could not be removed',
          ),
        );
    ctx.bus.publish({
      type: 'conversation.deleted',
      sessionId: id,
      payload: { conversationId: id },
    });
    return reply.code(204).send();
  });

  app.get(`${BASE}/:id/messages`, async (request): Promise<MessageListResponse> => {
    const { id } = parseOrThrow(ConversationParams, request.params, 'params');
    const query = parseOrThrow(ListMessagesQuery, request.query, 'query');
    requireConversation(id);
    let beforeOrdinal: number | undefined;
    if (query.before !== undefined) {
      const anchor = store.getMessage(id, query.before);
      if (!anchor) throw new NotFoundError('İleti bulunamadı');
      beforeOrdinal = anchor.ordinal;
    }
    const page = store.listMessages(id, {
      limit: query.limit,
      ...(beforeOrdinal !== undefined ? { beforeOrdinal } : {}),
    });
    return { items: page.items.map((r) => engine.live(r)), hasMore: page.hasMore };
  });

  app.post(`${BASE}/:id/messages`, async (request, reply) => {
    const { id } = parseOrThrow(ConversationParams, request.params, 'params');
    const body = parseOrThrow(SendMessageRequest, request.body, 'body');
    actsIn(request, id);
    if (body.jiraQuestionId === undefined) return reply.code(202).send(await engine.send(id, body));
    // E-02 (K-150): the answer to a Jira open question is a user message like any other; the
    // server words it (so a `local_only` question is not quoted) and keeps the answer.
    if (body.questionId !== undefined)
      throw new ValidationError([
        { path: 'body.jiraQuestionId', message: 'questionId ile birlikte verilemez' },
      ]);
    requireConversation(id);
    const { jiraQuestionId, ...rest } = body;
    const { text, target } = ctx.jira.service.prepareQuestionAnswer(
      id,
      jiraQuestionId,
      body.text,
      body.clientRequestId,
    );
    const accepted = await engine.send(id, { ...rest, text });
    ctx.jira.service.recordQuestionAnswer(id, target, {
      text: body.text,
      clientRequestId: body.clientRequestId,
      userMessageId: accepted.userMessage.id,
    });
    return reply.code(202).send(accepted);
  });

  /** A streaming answer is returned with the text generated so far. */
  app.get(`${BASE}/:id/messages/:messageId`, async (request): Promise<Message> => {
    const { id, messageId } = parseOrThrow(MessageParams, request.params, 'params');
    const record = store.getMessage(id, messageId);
    if (!record) throw new NotFoundError('İleti bulunamadı');
    return engine.live(record);
  });

  app.post(`${BASE}/:id/messages/:messageId/retry`, async (request, reply) => {
    const { id, messageId } = parseOrThrow(MessageParams, request.params, 'params');
    const body = parseOrThrow(RetryMessageRequest, request.body, 'body');
    actsIn(request, id);
    return reply.code(202).send(await engine.retry(id, messageId, body));
  });

  app.post(`${BASE}/:id/messages/:messageId/edit`, async (request, reply) => {
    const { id, messageId } = parseOrThrow(MessageParams, request.params, 'params');
    const body = parseOrThrow(EditMessageRequest, request.body, 'body');
    actsIn(request, id);
    return reply.code(202).send(await engine.edit(id, messageId, body));
  });

  app.post(`${BASE}/:id/cancel`, async (request): Promise<CancelResponse> => {
    const { id } = parseOrThrow(ConversationParams, request.params, 'params');
    return engine.cancel(id);
  });
}
