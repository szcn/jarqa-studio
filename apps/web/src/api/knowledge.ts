/**
 * FAZ 7.3: `/api/knowledge/*` (`docs/KNOWLEDGE.md`, `packages/contracts/src/knowledge.ts`).
 *
 *  - With the module off only `health` answers (`enabled: false`); every other call is refused
 *    with 409 `knowledge_disabled`. That is a state of the install, read with
 *    `isKnowledgeDisabled`, never told as an error.
 *  - `documentContent` returns the text as it is stored in the bank, UNMASKED unless the source
 *    masks (#249). It is asked for only when the user opens a preview; see
 *    `useKnowledgeDocumentContent` for how long it is kept (not at all).
 *  - A preview reads and inspects the whole source on the server, and a sync start plans it
 *    again: both get the long deadline. Nothing here talks to Hindsight itself.
 */
import {
  KnowledgeDocument,
  KnowledgeDocumentContent,
  KnowledgeDocumentListResponse,
  KnowledgeHealth,
  KnowledgeProfileStatus,
  KnowledgeRunListResponse,
  KnowledgeSource,
  KnowledgeSourceDeleteResponse,
  KnowledgeSourceListResponse,
  KnowledgeSyncPlan,
  KnowledgeSyncRun,
  type CreateKnowledgeSourceRequest,
  type KnowledgeDocumentRef,
  type KnowledgeDocumentStatus,
  type UpdateKnowledgeSourceRequest,
} from '@studio/contracts';
import type { z } from 'zod';
import {
  ApiClientError,
  createApiClient,
  type ApiClientOptions,
  type ReadOptions,
  type RequestOptions,
} from './client';
import { queryString, seg } from './request';

export type CreateKnowledgeSourceInput = z.input<typeof CreateKnowledgeSourceRequest>;
export type UpdateKnowledgeSourceInput = z.input<typeof UpdateKnowledgeSourceRequest>;

/** The server asks Hindsight (health, document text, one delete): its own limit is 10–30 s. */
export const KNOWLEDGE_REMOTE_TIMEOUT_MS = 35_000;
/** A preview or a sync start enumerates and inspects the source (the server allows 5 min). */
export const KNOWLEDGE_PLAN_TIMEOUT_MS = 5 * 60_000 + 5000;
export const KNOWLEDGE_WRITE_TIMEOUT_MS = 15_000;

export type KnowledgeApi = ReturnType<typeof createKnowledgeApi>;

export function createKnowledgeApi(options: ApiClientOptions = {}) {
  const { request } = createApiClient(options);
  const base = '/api/knowledge';
  const source = (id: string) => `${base}/sources/${seg(id)}`;
  const run = (id: string) => `${base}/runs/${seg(id)}`;

  const get = (read: ReadOptions = {}, timeoutMs?: number): RequestOptions => ({
    ...(read.signal ? { signal: read.signal } : {}),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  const send = (
    method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    body?: unknown,
    timeoutMs: number = KNOWLEDGE_WRITE_TIMEOUT_MS,
  ): RequestOptions => ({
    method,
    timeoutMs,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  return {
    /** Answers with the module off as well (`enabled: false`). */
    health: (read?: ReadOptions) =>
      request(KnowledgeHealth, `${base}/health`, get(read, KNOWLEDGE_REMOTE_TIMEOUT_MS)),
    /** The owner's declaration. Studio never changes Hindsight's profile. */
    setProfile: (declared: 'local' | 'subscription') =>
      request(
        KnowledgeProfileStatus,
        `${base}/profile`,
        send('PUT', { declared }, KNOWLEDGE_REMOTE_TIMEOUT_MS),
      ),

    sources: {
      /** `{items, adapters, roots, bankPrefix}`. */
      list: (read?: ReadOptions) =>
        request(KnowledgeSourceListResponse, `${base}/sources`, get(read)),
      /** 201. */
      create: (body: CreateKnowledgeSourceInput) =>
        request(KnowledgeSource, `${base}/sources`, send('POST', body)),
      update: (id: string, body: UpdateKnowledgeSourceInput) =>
        request(KnowledgeSource, source(id), send('PATCH', body)),
      /** 202: the purge run that takes the source's documents out of every bank. */
      remove: (id: string) => request(KnowledgeSourceDeleteResponse, source(id), send('DELETE')),
      /** Counts and content check; nothing is written to any bank. */
      preview: (id: string, body: { maxDocs?: number } = {}) =>
        request(
          KnowledgeSyncPlan,
          `${source(id)}/preview`,
          send('POST', body, KNOWLEDGE_PLAN_TIMEOUT_MS),
        ),
      /** 202. 409 `knowledge_profile_refused` when the profile does not allow the source. */
      sync: (id: string, body: { maxDocs?: number; allowMassDelete?: boolean } = {}) =>
        request(
          KnowledgeSyncRun,
          `${source(id)}/sync`,
          send('POST', body, KNOWLEDGE_PLAN_TIMEOUT_MS),
        ),
    },

    runs: {
      list: (params: { sourceId?: string; limit?: number } = {}, read?: ReadOptions) =>
        request(KnowledgeRunListResponse, `${base}/runs${queryString(params)}`, get(read)),
      get: (id: string, read?: ReadOptions) => request(KnowledgeSyncRun, run(id), get(read)),
      cancel: (id: string) => request(KnowledgeSyncRun, `${run(id)}/cancel`, send('POST')),
      /** 202. */
      resume: (id: string) =>
        request(KnowledgeSyncRun, `${run(id)}/resume`, send('POST', undefined, 35_000)),
    },

    documents: {
      list: (
        params: {
          sourceId: string;
          status?: KnowledgeDocumentStatus;
          limit?: number;
          after?: string;
        },
        read?: ReadOptions,
      ) =>
        request(
          KnowledgeDocumentListResponse,
          `${base}/documents${queryString(params)}`,
          get(read),
        ),
      /** Document ids hold `/`: they travel in the query and in bodies, never in the path. */
      content: (ref: KnowledgeDocumentRef, read?: ReadOptions) =>
        request(
          KnowledgeDocumentContent,
          `${base}/documents/content${queryString({ ...ref })}`,
          get(read, KNOWLEDGE_REMOTE_TIMEOUT_MS),
        ),
      /** Out of the bank now, and kept out of later syncs (`user_excluded`). */
      remove: (ref: KnowledgeDocumentRef) =>
        request(
          KnowledgeDocument,
          `${base}/documents/delete`,
          send('POST', ref, KNOWLEDGE_REMOTE_TIMEOUT_MS),
        ),
      /** Clears the exclusion: the next sync brings the document back. */
      include: (ref: KnowledgeDocumentRef) =>
        request(KnowledgeDocument, `${base}/documents/include`, send('POST', ref)),
    },
  };
}

export const knowledgeApi = createKnowledgeApi();

/** The server's code of a refusal, as it was sent; null for anything that is not one. */
export function knowledgeErrorCode(error: unknown): string | null {
  return error instanceof ApiClientError && error.kind === 'api'
    ? (error.serverCode ?? null)
    : null;
}

/** 409 `knowledge_disabled`: the module is off on this install. A state, not a failure. */
export const isKnowledgeDisabled = (error: unknown): boolean =>
  knowledgeErrorCode(error) === 'knowledge_disabled';

/**
 * 409 (400 for a `git` source that asks for an external model) `knowledge_profile_refused`: the
 * server's own sentence says why and is shown as it is.
 */
export function profileRefusalReason(error: unknown): string | null {
  return knowledgeErrorCode(error) === 'knowledge_profile_refused'
    ? (error as ApiClientError).message
    : null;
}
