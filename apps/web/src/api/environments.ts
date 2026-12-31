import {
  Environment,
  EnvironmentListResponse,
  EnvironmentSecretsResponse,
  type EnvironmentProxy,
  type SaveEnvironmentRequest,
  type SetEnvironmentSecretRequest,
} from '@studio/contracts';
import type { z } from 'zod';
import { createApiClient, type ApiClientOptions, type ReadOptions } from './client';
import { seg, write } from './request';

/**
 * What a save sends; `extraOrigins` may be left out. `proxy` may NOT (K-316): a save is the
 * whole record and the server reads a missing proxy as "remove it", so every save says which
 * proxy it means (null: none). An edit that forgot it would drop the environment's tunnel.
 */
export type SaveEnvironmentInput = Omit<z.input<typeof SaveEnvironmentRequest>, 'proxy'> & {
  proxy: EnvironmentProxy | null;
};

export type EnvironmentsApi = ReturnType<typeof createEnvironmentsApi>;

/**
 * `/api/environments`: the addresses a test run may touch. A save resolves the address on the
 * server (DNS), so it uses the write deadline. Studio's own addresses and non-http(s) schemes
 * are refused (`environment_forbidden`, with the reason in `message`);
 * `production` never allows writes.
 */
export function createEnvironmentsApi(options: ApiClientOptions = {}) {
  const { request, requestEmpty } = createApiClient(options);
  const base = '/api/environments';
  const path = (id: string) => `${base}/${seg(id)}`;

  return {
    list: () => request(EnvironmentListResponse, base),
    /** 201. */
    create: (body: SaveEnvironmentInput) => request(Environment, base, write('POST', body)),
    update: (id: string, body: SaveEnvironmentInput) =>
      request(Environment, path(id), write('PUT', body)),
    /** 204. */
    remove: (id: string) => requestEmpty(path(id), write('DELETE')),
    /**
     * K-425 (#657): the environment's vault. Names only: no answer carries a value. 404 when
     * this server has no vault at all.
     */
    secretNames: (id: string, read: ReadOptions = {}) =>
      request(EnvironmentSecretsResponse, `${path(id)}/secrets`, { signal: read.signal }),
    /** 204. The value travels in the request body and nowhere else (not the path, not a query). */
    setSecret: (id: string, name: string, body: SetEnvironmentSecretRequest) =>
      requestEmpty(`${path(id)}/secrets/${seg(name)}`, write('PUT', body)),
    /** 204; 404 when there is no such entry. */
    removeSecret: (id: string, name: string) =>
      requestEmpty(`${path(id)}/secrets/${seg(name)}`, write('DELETE')),
  };
}

export const environmentsApi = createEnvironmentsApi();
