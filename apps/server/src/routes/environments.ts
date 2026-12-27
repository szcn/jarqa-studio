import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  API_PREFIX,
  EnvironmentSecretName,
  Id,
  SaveEnvironmentRequest,
  SetEnvironmentSecretRequest,
} from '@studio/contracts';
import type {
  Environment,
  EnvironmentListResponse,
  EnvironmentSecretsResponse,
} from '@studio/contracts';
import type { StudioContext } from '../context.ts';
import { NotFoundError, parseOrThrow } from '../errors.ts';

const BASE = `${API_PREFIX}/environments`;
const Params = z.object({ id: Id });
const SecretParams = z.object({ id: Id, name: EnvironmentSecretName });

/** Test environments: the only addresses a run may touch. Only the user changes them. */
export function registerEnvironmentRoutes(app: FastifyInstance, ctx: StudioContext): void {
  const { environments } = ctx.execution;
  const idOf = (params: unknown): string => parseOrThrow(Params, params, 'params').id;

  app.get(BASE, async (): Promise<EnvironmentListResponse> => ({ items: environments.list() }));

  app.post(BASE, async (request, reply) => {
    const body = parseOrThrow(SaveEnvironmentRequest, request.body, 'body');
    const created: Environment = await environments.create(body);
    return reply.code(201).send(created);
  });

  app.put(`${BASE}/:id`, async (request): Promise<Environment> => {
    const body = parseOrThrow(SaveEnvironmentRequest, request.body, 'body');
    return await environments.update(idOf(request.params), body);
  });

  app.delete(`${BASE}/:id`, async (request, reply) => {
    environments.remove(idOf(request.params));
    return reply.code(204).send();
  });

  /*
   * K-320: the environment's own vault. Names only ever leave the server; a value goes in once
   * (over the loopback API) and is used by runs as `{{secret:NAME}}`.
   */
  const vault = () => {
    const secrets = ctx.execution.secrets;
    if (!secrets) throw new NotFoundError('Bu sunucuda ortam kasası yok');
    return secrets;
  };

  app.get(`${BASE}/:id/secrets`, async (request): Promise<EnvironmentSecretsResponse> => {
    const id = idOf(request.params);
    environments.get(id);
    return { names: await vault().names(id) };
  });

  app.put(`${BASE}/:id/secrets/:name`, async (request, reply) => {
    const { id, name } = parseOrThrow(SecretParams, request.params, 'params');
    environments.get(id);
    const body = parseOrThrow(SetEnvironmentSecretRequest, request.body, 'body');
    await vault().set(id, name, body.value);
    return reply.code(204).send();
  });

  app.delete(`${BASE}/:id/secrets/:name`, async (request, reply) => {
    const { id, name } = parseOrThrow(SecretParams, request.params, 'params');
    environments.get(id);
    if (!(await vault().delete(id, name))) throw new NotFoundError('Gizli girdi bulunamadı');
    return reply.code(204).send();
  });
}
