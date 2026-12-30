import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { EnvironmentSecretName, Id, SetEnvironmentSecretRequest } from '@studio/contracts';
import type {
  AdminVaultEnvironmentsResponse,
  AdminVaultWriteResponse,
  EnvironmentSecretsResponse,
} from '@studio/contracts';
import type { StudioContext } from '../context.ts';
import {
  ForbiddenError,
  IdentityRequiredError,
  NotFoundError,
  parseOrThrow,
  TooManyRequestsError,
  ValidationError,
} from '../errors.ts';
import { isPublicEntry } from '../execution/environment-secrets.ts';
import { ADMIN_VAULT_PREFIX, adminKeysFile } from '../http/security.ts';
import { AdminKeys } from '../identity/admin-keys.ts';

const Params = z.object({ id: Id });
const SecretParams = z.object({ id: Id, name: EnvironmentSecretName });
/** Changes one key makes in a minute. */
const WRITES_PER_MINUTE = 60;
/** A request's whole body; a value is a password, not a file. */
const BODY_LIMIT = 8192;
const CONTROL = new RegExp(
  '[' + String.fromCharCode(0) + '-' + String.fromCharCode(31) + String.fromCharCode(127) + ']',
);

/**
 * K-375: an environment's vault, written from outside the sign-in with an administrator's key
 * (shared installation only). Names are listed, values are written, replaced and deleted; NO
 * answer here carries a value, and nothing else of Studio is reachable with the key: not an
 * environment's address or proxy (a key that could move those could send the vault elsewhere),
 * not a conversation, not a run. A `production` environment's vault is never written this way.
 * What was done is noted with the key: who, when, which environment, which name; never a value.
 */
export function registerAdminVaultRoutes(app: FastifyInstance, ctx: StudioContext): void {
  if (ctx.config.deployment !== 'pod') return;
  const { environments } = ctx.execution;
  const keys = new AdminKeys({ file: adminKeysFile(ctx.config.dataDir) });
  const writes = new Map<string, number[]>();

  /** The security hook let nothing but a working key of this scope through; checked again. */
  const keyOf = (request: FastifyRequest): string => {
    const key = request.actor?.adminKey;
    if (key === undefined || key.scope !== 'vault:write')
      throw new IdentityRequiredError('Geçerli bir yönetici anahtarı gerekiyor');
    return key.id;
  };
  const vault = () => {
    const secrets = ctx.execution.secrets;
    if (!secrets) throw new NotFoundError('Bu sunucuda ortam kasası yok');
    return secrets;
  };
  /** The environment a change is for; never a production one. Counts against the key's rate. */
  const target = (request: FastifyRequest, keyId: string) => {
    const { id, name } = parseOrThrow(SecretParams, request.params, 'params');
    const environment = environments.get(id);
    if (environment.kind === 'production')
      throw new ForbiddenError('Üretim ortamının kasasına bu yoldan yazılmaz.');
    const now = Date.now();
    const recent = (writes.get(keyId) ?? []).filter((at) => now - at < 60_000);
    if (recent.length >= WRITES_PER_MINUTE) {
      writes.set(keyId, recent);
      throw new TooManyRequestsError('Bu anahtarla dakikada en çok 60 değişiklik yapılır');
    }
    writes.set(keyId, [...recent, now]);
    return { environment, name };
  };

  app.get(
    ADMIN_VAULT_PREFIX + '/environments',
    async (request): Promise<AdminVaultEnvironmentsResponse> => {
      keys.record(keyOf(request));
      return { items: environments.list().map(({ id, name, kind }) => ({ id, name, kind })) };
    },
  );

  app.get(
    ADMIN_VAULT_PREFIX + '/environments/:id/names',
    async (request): Promise<EnvironmentSecretsResponse> => {
      const keyId = keyOf(request);
      const { id } = parseOrThrow(Params, request.params, 'params');
      environments.get(id);
      keys.record(keyId);
      return { names: await vault().names(id) };
    },
  );

  app.put(
    ADMIN_VAULT_PREFIX + '/environments/:id/secrets/:name',
    { bodyLimit: BODY_LIMIT },
    async (request): Promise<AdminVaultWriteResponse> => {
      const keyId = keyOf(request);
      const body = parseOrThrow(SetEnvironmentSecretRequest, request.body, 'body');
      const { environment, name } = target(request, keyId);
      // A `*_user` entry's value is shown in clear to agents (K-327): from outside the sign-in it
      // is one line of plain text, not something that could be read as instructions on new lines.
      if (isPublicEntry(name) && CONTROL.test(body.value))
        throw new ValidationError(
          [{ path: 'body.value', message: 'control_character' }],
          'Kullanıcı adı girdisi (`_user`) tek satır olmalı; denetim karakteri içeremez',
        );
      const result = (await vault().names(environment.id)).includes(name) ? 'updated' : 'created';
      await vault().set(environment.id, name, body.value);
      keys.record(keyId, {
        action: result,
        environmentId: environment.id,
        environmentName: environment.name,
        name,
      });
      request.log.info(
        { adminKey: keyId, environmentId: environment.id, name, result },
        'vault entry written with an administrator key',
      );
      ctx.bus.publish({ type: 'environment.changed', payload: { environmentId: environment.id } });
      return { result };
    },
  );

  app.delete(ADMIN_VAULT_PREFIX + '/environments/:id/secrets/:name', async (request, reply) => {
    const keyId = keyOf(request);
    const { environment, name } = target(request, keyId);
    if (!(await vault().delete(environment.id, name)))
      throw new NotFoundError('Gizli girdi bulunamadı');
    keys.record(keyId, {
      action: 'deleted',
      environmentId: environment.id,
      environmentName: environment.name,
      name,
    });
    request.log.info(
      { adminKey: keyId, environmentId: environment.id, name, result: 'deleted' },
      'vault entry deleted with an administrator key',
    );
    ctx.bus.publish({ type: 'environment.changed', payload: { environmentId: environment.id } });
    return reply.code(204).send();
  });
}
