import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  API_PREFIX,
  conversationOfPreferenceScope,
  PREFERENCE_KEYS,
  PreferenceKey,
  PreferenceScope,
  PutPreferenceRequest,
  DEFAULT_WORKSPACE_LAYOUT,
  WORKSPACE_LAYOUT_PREFERENCE_MAX_BYTES,
  WORKSPACE_LAYOUT_RESET_KEYS,
  WORKSPACE_PREFERENCE_VALUES,
  WorkspaceLayout,
  WorkspacePreferenceKey,
} from '@studio/contracts';
import type {
  Json,
  PreferenceResponse,
  PreferencesResponse,
  WorkspaceLayoutsReset,
  WorkspaceLayoutsSummary,
} from '@studio/contracts';
import type { StudioContext } from '../context.ts';
import { NotFoundError, PayloadTooLargeError, parseOrThrow, ValidationError } from '../errors.ts';

export const PREFERENCE_VALUE_MAX_BYTES = 64 * 1024;

const ScopeParams = z.object({ scope: PreferenceScope });
const KeyParams = z.object({ scope: PreferenceScope, key: PreferenceKey });

/** Known keys carry a schema; unknown keys accept any JSON value. */
const KNOWN_VALUE_SCHEMAS: Record<string, z.ZodType> = {
  [`${PREFERENCE_KEYS.workspaceLayout.scope}/${PREFERENCE_KEYS.workspaceLayout.key}`]:
    WorkspaceLayout,
  [`${PREFERENCE_KEYS.sidebarCollapsed.scope}/${PREFERENCE_KEYS.sidebarCollapsed.key}`]:
    z.boolean(),
};

/** Structural equality of two JSON values; key order does not matter. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((item, index) => sameJson(item, b[index]));
  const left = Object.keys(a);
  const right = Object.keys(b);
  return (
    left.length === right.length &&
    left.every(
      (key) =>
        Object.hasOwn(b, key) &&
        sameJson((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
    )
  );
}

/** A stored layout that differs from the default; a layout that cannot be read counts as one. */
const customised = (layout: unknown): boolean => {
  const parsed = WorkspaceLayout.safeParse(layout);
  return !parsed.success || !sameJson(parsed.data, DEFAULT_WORKSPACE_LAYOUT);
};

export function registerPreferenceRoutes(app: FastifyInstance, ctx: StudioContext): void {
  const repo = ctx.repos.preferences;

  /**
   * A conversation's scope (`workspace:<conversationId>`): the conversation must exist and
   * only the keys of this phase are accepted. Returns the conversation id, null for the
   * global scopes.
   */
  const conversationScope = (scope: PreferenceScope, key?: string): string | null => {
    const conversationId = conversationOfPreferenceScope(scope);
    if (conversationId === null) return null;
    if (!ctx.stores.conversations.getConversation(conversationId))
      throw new NotFoundError('Konuşma bulunamadı');
    if (key !== undefined && !WorkspacePreferenceKey.safeParse(key).success)
      throw new ValidationError([
        {
          path: 'params.key',
          message: `Bilinmeyen çalışma alanı tercihi; geçerli anahtarlar: ${WorkspacePreferenceKey.options.join(', ')}`,
        },
      ]);
    return conversationId;
  };
  const announce = (scope: PreferenceScope, key: string, conversationId: string | null): void => {
    ctx.bus.publish({
      type: 'preferences.updated',
      sessionId: conversationId,
      payload: { scope, key },
    });
  };

  /**
   * FAZ 7.1 (B71-02, K-170): what "reset the layout" in Settings would reset. A conversation's
   * record is the web app's own (`{ v, layout, mode, timeline, unknownPanels }`); only its
   * `layout` field is compared with the default.
   */
  app.get(
    `${API_PREFIX}/workspace-layouts`,
    async (_request, reply): Promise<WorkspaceLayoutsSummary> => {
      const global = (await repo.list(PREFERENCE_KEYS.workspaceLayout.scope))[
        PREFERENCE_KEYS.workspaceLayout.key
      ];
      const records = await repo.conversationLayouts();
      const layoutOf = (value: Json): unknown =>
        typeof value === 'object' && value !== null && !Array.isArray(value)
          ? value.layout
          : undefined;
      void reply.header('cache-control', 'no-store');
      return {
        globalCustomised: global !== undefined && customised(global),
        conversationsCustomised: records.filter((record) => customised(layoutOf(record.value)))
          .length,
        conversationsStored: records.length,
      };
    },
  );

  /** Deletes every stored layout: the user-wide one and each conversation's record. */
  app.delete(`${API_PREFIX}/workspace-layouts`, async (): Promise<WorkspaceLayoutsReset> => {
    const removed = await repo.deleteWorkspaceLayouts(
      WORKSPACE_LAYOUT_RESET_KEYS,
      PREFERENCE_KEYS.workspaceLayout,
    );
    const conversations = new Set<string>();
    let global = false;
    for (const { scope, key } of removed) {
      const conversationId = conversationOfPreferenceScope(scope);
      if (conversationId === null) global = true;
      else if (key === 'layout') conversations.add(conversationId);
      announce(scope, key, conversationId);
    }
    return { global, conversations: conversations.size };
  });

  app.get(`${API_PREFIX}/preferences/:scope`, async (request): Promise<PreferencesResponse> => {
    const { scope } = parseOrThrow(ScopeParams, request.params, 'params');
    conversationScope(scope);
    return { scope, values: await repo.list(scope) };
  });

  app.put(`${API_PREFIX}/preferences/:scope/:key`, async (request): Promise<PreferenceResponse> => {
    const { scope, key } = parseOrThrow(KeyParams, request.params, 'params');
    const body = parseOrThrow(PutPreferenceRequest, request.body, 'body');

    const conversationId = conversationScope(scope, key);
    const schema =
      conversationId !== null
        ? WORKSPACE_PREFERENCE_VALUES[key as WorkspacePreferenceKey]
        : KNOWN_VALUE_SCHEMAS[`${scope}/${key}`];
    // Known keys are stored in their parsed form (schema defaults applied).
    const value: unknown = schema ? parseOrThrow(schema, body.value, 'body.value') : body.value;

    const valueJson = JSON.stringify(value);
    const maxBytes =
      conversationId !== null ? WORKSPACE_LAYOUT_PREFERENCE_MAX_BYTES : PREFERENCE_VALUE_MAX_BYTES;
    if (Buffer.byteLength(valueJson, 'utf8') > maxBytes) {
      throw new PayloadTooLargeError(`Preference value exceeds ${maxBytes} bytes`);
    }

    const saved = await repo.put(scope, key, valueJson);
    announce(scope, key, conversationId);
    return saved;
  });

  app.delete(`${API_PREFIX}/preferences/:scope/:key`, async (request, reply) => {
    const { scope, key } = parseOrThrow(KeyParams, request.params, 'params');
    const conversationId = conversationScope(scope, key);
    if (await repo.delete(scope, key)) announce(scope, key, conversationId);
    return reply.code(204).send();
  });
}
