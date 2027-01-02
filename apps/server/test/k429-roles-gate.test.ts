/**
 * K-429 (shared installation, the owner's decision of 31.12.2026): roles. With
 * `STUDIO_DEFAULT_ROLE=tester` the people of `STUDIO_ADMINS` are administrators and everybody
 * else is a Test mühendisi: they run tests in their own conversations and change nothing the
 * installation shares. This file holds the setting, `GET /api/me`, the gate (every route, every
 * role), the audit line, and the promise that without the setting nothing changes. The paths the
 * route table cannot see are in `k429-roles-doors.test.ts`. Synthetic data only.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { ROLE_FORBIDDEN_MESSAGE } from '@studio/contracts';
import { loadConfig } from '../src/config.ts';
import { ForbiddenError, RoleForbiddenError } from '../src/errors.ts';
import { mayWriteShared, mayWriteVault } from '../src/identity/actor.ts';
import {
  Ownership,
  ROUTE_SCOPES,
  routeRefusal,
  rulesOf,
  testerMarkOf,
} from '../src/identity/ownership.ts';
import type { RoleCheck } from '../src/identity/ownership.ts';
import { chat, rid } from './chat-helpers.ts';
import { captureLogger, waitFor } from './helpers.ts';
import { skillMd } from './skill-fixtures.ts';

const SECRET = 'kume-mcp-ortak-sirri-0123456789';
const INGRESS = '10.42.0.17';
const ADMIN = 'sahip@example.test';
const AYSE = 'ayse@example.test';
const BORA = 'bora@example.test';
const VALUE = 'uydurma-parola-7c21';
type Who = { headers: Record<string, string>; remoteAddress?: string };
/** Through the company sign-in (the ingress). */
const web = (email: string): Who => ({
  headers: { 'x-forwarded-email': email },
  remoteAddress: INGRESS,
});
/** Through Studio's own MCP server (K-371): with the `user` role of a personal key, or without. */
const mcp = (email: string, role?: string): Who => ({
  headers: {
    'x-studio-delegate-secret': SECRET,
    'x-studio-delegate-user': email,
    ...(role ? { 'x-studio-delegate-role': role } : {}),
  },
});

async function world(
  options: {
    roles?: boolean;
    admins?: string[];
    logger?: Awaited<ReturnType<typeof captureLogger>>['logger'];
  } = {},
) {
  const admins = options.admins ?? [ADMIN];
  const built = await chat({
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    config: {
      deployment: 'pod',
      identityHeader: 'x-forwarded-email',
      delegateSecret: SECRET,
      ...(admins.length > 0 ? { admins } : {}),
      ...(options.roles !== false ? { defaultRole: 'tester' as const } : {}),
    },
  });
  built.provider.script = async function* () {
    yield { type: 'text', text: 'tamam' };
    yield { type: 'done', stopReason: 'end_turn', usage: null };
  };
  const { app } = built;
  const call = (method: string, url: string, who: Who, payload?: object) =>
    app.inject({
      method: method as 'GET',
      url,
      headers: { ...who.headers, ...(payload ? { 'content-type': 'application/json' } : {}) },
      ...(who.remoteAddress !== undefined ? { remoteAddress: who.remoteAddress } : {}),
      ...(payload ? { payload } : {}),
    });
  const start = async (who: Who): Promise<string> => {
    const created = await call('POST', '/api/conversations', who, {
      text: 'merhaba',
      clientRequestId: rid(),
    });
    expect(created.statusCode, created.body).toBe(202);
    const id = created.json().conversation.id as string;
    await waitFor(
      () =>
        app.studio.stores.conversations.getConversation(id)!.conversation.activeMessageId === null,
    );
    return id;
  };
  const environment = async (who: Who = web(ADMIN)) =>
    call('POST', '/api/environments', who, {
      name: `Test sitesi ${randomUUID().slice(0, 6)}`,
      baseUrl: `https://site-${randomUUID().slice(0, 8)}.example.test`,
      extraOrigins: [],
      kind: 'test',
      allowWrites: false,
    });
  return { app, built, call, start, environment };
}

/** The address of a route with every parameter filled in (nothing by these ids exists). */
const addressOf = (pattern: string): string =>
  pattern.replace(/:([A-Za-z]+)/g, (_all, name: string) =>
    name === 'scope' ? 'app' : name === 'key' ? 'sidebar.collapsed' : randomUUID(),
  );
const paramsOf = (pattern: string): Record<string, string> =>
  Object.fromEntries(
    [...pattern.matchAll(/:([A-Za-z]+)/g)].map(([, name]) => [
      name!,
      name === 'scope' ? 'app' : name === 'key' ? 'sidebar.collapsed' : randomUUID(),
    ]),
  );
const WRITES = Object.keys(ROUTE_SCOPES).filter(
  (route) => !route.startsWith('GET ') && testerMarkOf(route) !== 'none',
);
const errorOf = (res: {
  statusCode: number;
  body: string;
}): { code?: string; message?: string } => {
  try {
    return (JSON.parse(res.body) as { error?: { code?: string; message?: string } }).error ?? {};
  } catch {
    return {};
  }
};

describe('K-429: the setting', () => {
  const pod = { STUDIO_DEPLOYMENT: 'pod', STUDIO_ADMINS: ADMIN };

  it('tester switches the roles on; unset or empty leaves them off', () => {
    expect(loadConfig({ ...pod, STUDIO_DEFAULT_ROLE: 'tester' }).defaultRole).toBe('tester');
    expect(loadConfig({ ...pod, STUDIO_DEFAULT_ROLE: ' tester ' }).defaultRole).toBe('tester');
    // Capitals in the secret must not keep the pod down.
    expect(loadConfig({ ...pod, STUDIO_DEFAULT_ROLE: 'Tester' }).defaultRole).toBe('tester');
    expect(loadConfig(pod).defaultRole).toBeUndefined();
    expect(loadConfig({ ...pod, STUDIO_DEFAULT_ROLE: '' }).defaultRole).toBeUndefined();
    expect(loadConfig({}).defaultRole).toBeUndefined();
  });

  it('any other value stops the start', () => {
    for (const value of ['viewer', 'admin', 'testers', 'on'])
      expect(() => loadConfig({ ...pod, STUDIO_DEFAULT_ROLE: value }), value).toThrow(
        /STUDIO_DEFAULT_ROLE: tek geçerli değer "tester"/,
      );
  });

  it('without administrators the start stops: nobody could change the installation', () => {
    expect(() => loadConfig({ STUDIO_DEPLOYMENT: 'pod', STUDIO_DEFAULT_ROLE: 'tester' })).toThrow(
      /STUDIO_DEFAULT_ROLE=tester için STUDIO_ADMINS gerekir/,
    );
    expect(() =>
      loadConfig({ STUDIO_DEPLOYMENT: 'pod', STUDIO_ADMINS: ' , ', STUDIO_DEFAULT_ROLE: 'tester' }),
    ).toThrow(/STUDIO_ADMINS gerekir/);
  });

  it('a pod’s only, like STUDIO_ADMINS: given locally the start stops', () => {
    expect(() => loadConfig({ STUDIO_DEFAULT_ROLE: 'tester' })).toThrow(
      /STUDIO_DEFAULT_ROLE yalnız ortak kurulumda/,
    );
  });
});

describe('K-429: who is what (GET /api/me)', () => {
  it('administrators by STUDIO_ADMINS, everybody else a tester; the MCP server at most a tester', async () => {
    const w = await world();
    const me = async (who: Who) => (await w.call('GET', '/api/me', who)).json();

    const admin = await me(web(ADMIN));
    expect(admin.identity.user).toMatchObject({ admin: true, role: 'admin' });
    expect(admin.capabilities).not.toHaveProperty('sharedWrite');
    expect(admin.capabilities).not.toHaveProperty('vaultWrite');

    const tester = await me(web(AYSE));
    expect(tester.identity.user.role).toBe('tester');
    expect(tester.identity.user).not.toHaveProperty('admin');
    expect(tester.capabilities).toMatchObject({ sharedWrite: false, vaultWrite: false });

    // K-374: the administrator through the MCP server is not one, with either kind of key.
    for (const through of [mcp(ADMIN), mcp(ADMIN, 'user'), mcp(AYSE), mcp(AYSE, 'user')]) {
      const seen = await me(through);
      expect(seen.identity.user.role).toBe('tester');
      expect(seen.identity.user).not.toHaveProperty('admin');
      expect(seen.capabilities).toMatchObject({ sharedWrite: false, vaultWrite: false });
    }
  });

  it('the rules themselves', () => {
    const person = { id: 'u-1', name: 'Kişi' };
    expect(mayWriteShared(null)).toBe(true);
    expect(mayWriteShared(person)).toBe(true);
    expect(mayWriteShared({ ...person, role: 'admin' })).toBe(true);
    expect(mayWriteShared({ ...person, role: 'tester' })).toBe(false);
    expect(mayWriteVault({ ...person, role: 'tester' })).toBe(false);
    expect(mayWriteVault({ ...person, role: 'admin' })).toBe(true);
  });
});

describe('K-429: every route says what a tester may do', () => {
  it('no route that changes something is left unmarked', () => {
    expect(WRITES.length).toBeGreaterThan(100);
    // A new write route without `tester` or `admin` in ROUTE_SCOPES fails here (and is closed
    // to a tester until somebody decides).
    expect(WRITES.filter((route) => testerMarkOf(route) === null)).toEqual([]);
    expect(WRITES.filter((route) => testerMarkOf(route) === 'tester')).toHaveLength(70);
    // K-444: +3, the Figma / Zeplin token routes (save, remove, try).
    expect(WRITES.filter((route) => testerMarkOf(route) === 'admin')).toHaveLength(63);
  });

  it('what the owner decided is closed, and what a tester works with is open', () => {
    const closed = [
      'POST /api/agents',
      'PUT /api/agents/:id',
      'DELETE /api/agents/:id',
      'POST /api/agents/:id/rollback',
      'POST /api/skills',
      'PUT /api/skills/:name',
      'DELETE /api/skills/:name',
      'POST /api/skills/import',
      'POST /api/skills/:name/rollback',
      'POST /api/environments',
      'PUT /api/environments/:id',
      'DELETE /api/environments/:id',
      'PUT /api/environments/:id/secrets/:name',
      'DELETE /api/environments/:id/secrets/:name',
      'POST /api/jira/connections',
      'PUT /api/jira/connections/:id/credential',
      'POST /api/jira/connections/:id/check',
      'POST /api/mcp-connections',
      'PUT /api/mcp-connections/:id/secrets/:name',
      'PUT /api/app-builds/token',
      'PUT /api/sources/:provider/token',
      'DELETE /api/sources/:provider/token',
      'POST /api/sources/:provider/test',
      'PUT /api/providers/anthropic-api/credential',
      'POST /api/knowledge/sources',
      'PUT /api/knowledge/settings',
      'PUT /api/knowledge/profile',
      'POST /api/knowledge/sources/:id/sync',
      'POST /api/devices/android/connect',
      'POST /api/devices/android/disconnect',
      'POST /api/me/admin-keys',
      'DELETE /api/skill-sessions',
      'DELETE /api/workspace-layouts',
      'POST /api/workspace-drafts/:id/save',
    ];
    for (const route of closed) expect(testerMarkOf(route), route).toBe('admin');
    const open = [
      'POST /api/conversations',
      'POST /api/conversations/:id/messages',
      'POST /api/agents/:id/runs',
      'POST /api/agents/validate',
      'POST /api/agents/preview',
      'POST /api/test-runs/:id/stop',
      'POST /api/test-runs/:id/rerun',
      'POST /api/questions/:id/answer',
      'PUT /api/me/claude-account',
      'POST /api/me/mcp-key',
      'DELETE /api/device-bridge/computers/:computerId',
      'POST /api/jira/issues/read',
      'POST /api/jira/defect-drafts',
      'POST /api/jira/approvals/:id/execute',
      'POST /api/knowledge/recall',
      'POST /api/test-apps/uploads',
      'DELETE /api/test-apps/:id',
      'PUT /api/workspace-drafts/:id',
    ];
    for (const route of open) expect(testerMarkOf(route), route).toBe('tester');
  });

  it('the gate, route by route and role by role', async () => {
    const { app } = await world();
    const ownership = new Ownership(app.studio.database.sqlite, { enforced: true });
    const request = (route: string): FastifyRequest => {
      const [method, pattern] = route.split(' ') as [string, string];
      return {
        method,
        routeOptions: { url: pattern },
        params: paramsOf(pattern),
        query: {},
        body: {},
      } as unknown as FastifyRequest;
    };
    const viewer = { id: randomUUID(), all: false };
    const ask = (route: string, restricted: boolean, roles: RoleCheck, all = false) =>
      routeRefusal(ownership, request(route), { ...viewer, all }, restricted, roles);
    let checked = 0;
    for (const [route, spec] of Object.entries(ROUTE_SCOPES)) {
      const mark = testerMarkOf(route);
      if (mark === 'none') continue;
      const write = mark !== 'read';
      const closed = write && mark !== 'tester';
      const user = spec.split(' ').includes('user');
      // An administrator: no route is closed by the role.
      expect(ask(route, false, { role: 'admin' }, true), route).not.toBeInstanceOf(
        RoleForbiddenError,
      );
      // A Test mühendisi, and a personal MCP key without the `user` role: the same.
      const tester = ask(route, false, { role: 'tester' });
      if (closed) {
        expect(tester, route).toBeInstanceOf(RoleForbiddenError);
        expect(tester).toMatchObject({
          code: 'role_forbidden',
          statusCode: 403,
          message: ROLE_FORBIDDEN_MESSAGE,
        });
      } else expect(tester, route).not.toBeInstanceOf(RoleForbiddenError);
      // The MCP server's ordinary user (K-360): its own short list first, then the role.
      const ordinary = ask(route, true, { role: 'tester' });
      if (!user) {
        expect(ordinary, route).toBeInstanceOf(ForbiddenError);
        expect(ordinary?.message, route).toContain('kayıtlı kullanıcıya kapalı');
      } else if (closed) expect(ordinary, route).toBeInstanceOf(RoleForbiddenError);
      else {
        expect(ordinary, route).not.toBeInstanceOf(RoleForbiddenError);
        expect(ordinary, route).not.toBeInstanceOf(ForbiddenError);
      }
      // Without roles nobody is refused for a role.
      expect(ask(route, false, {}), route).not.toBeInstanceOf(RoleForbiddenError);
      checked += 1;
    }
    expect(checked).toBeGreaterThan(200);
    // What an ordinary MCP user may change is all open to a tester: the two lists agree.
    expect(
      WRITES.filter(
        (route) =>
          ROUTE_SCOPES[route]!.split(' ').includes('user') && testerMarkOf(route) !== 'tester',
      ),
    ).toEqual([]);
  });

  it('the same on the running server: tester and both MCP keys, every registered write route', async () => {
    const w = await world();
    const registered = WRITES.filter((route) => w.app.routePatterns.includes(route));
    expect(registered.length).toBeGreaterThan(100);
    for (const route of registered) {
      const [method, pattern] = route.split(' ') as [string, string];
      const closed = testerMarkOf(route) !== 'tester';
      const user = ROUTE_SCOPES[route]!.split(' ').includes('user');
      for (const who of [web(AYSE), mcp(AYSE), mcp(ADMIN)]) {
        const res = await w.call(method, addressOf(pattern), who, {});
        const error = errorOf(res);
        if (closed) {
          expect(res.statusCode, route).toBe(403);
          expect(error, route).toMatchObject({
            code: 'role_forbidden',
            message: ROLE_FORBIDDEN_MESSAGE,
          });
        } else expect(error.code, route).not.toBe('role_forbidden');
      }
      const ordinary = await w.call(method, addressOf(pattern), mcp(AYSE, 'user'), {});
      if (!user) {
        expect(ordinary.statusCode, route).toBe(403);
        expect(errorOf(ordinary).code, route).toBe('forbidden');
      } else expect(errorOf(ordinary).code, route).not.toBe('role_forbidden');
    }
  });

  it('an administrator on the running server is closed out of nothing by the role', async () => {
    const w = await world();
    for (const route of WRITES.filter((known) => w.app.routePatterns.includes(known))) {
      const [method, pattern] = route.split(' ') as [string, string];
      const res = await w.call(method, addressOf(pattern), web(ADMIN), {});
      expect(errorOf(res).code, route).not.toBe('role_forbidden');
    }
  });

  it('a write route in the table with neither mark is closed to a tester: closed is the default', async () => {
    const { app } = await world();
    const ownership = new Ownership(app.studio.database.sqlite, { enforced: true });
    const rules = rulesOf({
      'POST /api/yeni-ortak': 'shared',
      'POST /api/yeni-acik': 'shared tester',
      'GET /api/yeni-ortak': 'shared',
    });
    const ask = (method: string, url: string, roles: RoleCheck) =>
      routeRefusal(
        ownership,
        {
          method,
          routeOptions: { url },
          params: {},
          query: {},
          body: {},
        } as unknown as FastifyRequest,
        { id: randomUUID(), all: false },
        false,
        roles,
        rules,
      );
    expect(ask('POST', '/api/yeni-ortak', { role: 'tester' })).toBeInstanceOf(RoleForbiddenError);
    expect(ask('POST', '/api/yeni-acik', { role: 'tester' })).toBeNull();
    expect(ask('GET', '/api/yeni-ortak', { role: 'tester' })).toBeNull();
    expect(ask('POST', '/api/yeni-ortak', { role: 'admin' })).toBeNull();
    expect(ask('POST', '/api/yeni-ortak', {})).toBeNull();
  });

  it('a route added later and not classified is closed, to a tester as to everybody', async () => {
    const w = await world();
    w.app.post('/api/yeni-uc/:id', async () => ({ ok: true }));
    for (const who of [web(AYSE), web(ADMIN)])
      expect((await w.call('POST', `/api/yeni-uc/${randomUUID()}`, who, {})).statusCode).toBe(403);
  });

  it('a tester’s own preferences are theirs; any other key is the installation’s', async () => {
    const w = await world();
    const mine = await w.start(web(AYSE));
    const theirs = await w.start(web(BORA));
    const put = (scope: string, key: string, who: Who, value: unknown = true) =>
      w.call('PUT', `/api/preferences/${scope}/${key}`, who, { value: value as never });
    expect((await put('app', 'sidebar.collapsed', web(AYSE))).statusCode).toBe(200);
    expect((await put(`workspace:${mine}`, 'followMode', web(AYSE), 'manual')).statusCode).toBe(
      200,
    );
    // Somebody else's conversation does not exist for them.
    expect((await put(`workspace:${theirs}`, 'followMode', web(AYSE), 'manual')).statusCode).toBe(
      404,
    );
    const unknown = await put('app', 'kurulum.ayari', web(AYSE));
    expect(unknown.statusCode).toBe(403);
    expect(errorOf(unknown).code).toBe('role_forbidden');
    expect(
      errorOf(await w.call('DELETE', '/api/preferences/app/kurulum.ayari', web(AYSE))).code,
    ).toBe('role_forbidden');
    expect((await put('app', 'kurulum.ayari', web(ADMIN))).statusCode).toBe(200);
    expect((await w.call('DELETE', '/api/workspace-layouts', web(AYSE))).statusCode).toBe(403);
  });

  it('a tester still reads what they work with: agents, skills, environments, vault names, connections', async () => {
    const w = await world();
    const made = await w.environment();
    expect(made.statusCode, made.body).toBe(201);
    for (const url of [
      '/api/agents',
      '/api/skills',
      '/api/environments',
      `/api/environments/${made.json().id as string}/secrets`,
      '/api/jira/connections',
      '/api/mcp-connections',
      '/api/test-apps',
      '/api/providers',
    ]) {
      const res = await w.call('GET', url, web(AYSE));
      expect(res.statusCode, `${url} ${res.body.slice(0, 120)}`).toBe(200);
    }
    // No value comes with the names.
    expect(
      (
        await w.call('GET', `/api/environments/${made.json().id as string}/secrets`, web(AYSE))
      ).json(),
    ).toEqual({ names: [] });
  });
});

describe('K-429: the audit line', () => {
  const roleLines = (lines: Array<Record<string, unknown>>) =>
    lines.filter((line) => typeof line.event === 'string' && line.event.startsWith('role.'));

  it('one line per shared write that is let through and per role refusal; never a value', async () => {
    const { logger, lines } = await captureLogger();
    const w = await world({ logger });
    const adminId = (await w.call('GET', '/api/me', web(ADMIN))).json().identity.user.id as string;
    const ayseId = (await w.call('GET', '/api/me', web(AYSE))).json().identity.user.id as string;
    const made = await w.environment();
    const id = made.json().id as string;
    const vault = `/api/environments/${id}/secrets/uye_a?iz=sorgu-degeri`;
    expect((await w.call('PUT', vault, web(ADMIN), { value: VALUE })).statusCode).toBe(204);
    expect((await w.call('PUT', vault, web(AYSE), { value: 'baska-deger-55' })).statusCode).toBe(
      403,
    );
    expect((await w.environment(web(AYSE))).statusCode).toBe(403);
    // Reading, and a tester's own work, leave no line.
    await w.call('GET', '/api/environments', web(AYSE));
    await w.start(web(AYSE));

    expect(
      roleLines(lines).map(({ event, userId, route, targetId, msg }) => ({
        event,
        userId,
        route,
        targetId,
        msg,
      })),
    ).toEqual([
      {
        event: 'role.shared_write',
        userId: adminId,
        route: 'POST /api/environments',
        targetId: null,
        msg: 'shared write',
      },
      {
        event: 'role.shared_write',
        userId: adminId,
        route: 'PUT /api/environments/:id/secrets/:name',
        targetId: id,
        msg: 'shared write',
      },
      {
        event: 'role.refused',
        userId: ayseId,
        route: 'PUT /api/environments/:id/secrets/:name',
        targetId: id,
        msg: 'role refusal',
      },
      {
        event: 'role.refused',
        userId: ayseId,
        route: 'POST /api/environments',
        targetId: null,
        msg: 'role refusal',
      },
    ]);
    // No value, no body, no name of a vault entry, no query, no sign-in identity.
    const written = JSON.stringify(roleLines(lines));
    for (const absent of [
      VALUE,
      'baska-deger-55',
      'uye_a',
      'sorgu-degeri',
      AYSE,
      ADMIN,
      'Test sitesi',
    ])
      expect(written, absent).not.toContain(absent);
  });
});

describe('K-429: without STUDIO_DEFAULT_ROLE nothing changes', () => {
  it('nobody has a role, nothing is said about shared writing, K-427 stays as it was', async () => {
    const w = await world({ roles: false });
    const ayse = (await w.call('GET', '/api/me', web(AYSE))).json();
    expect(Object.keys(ayse.identity.user).sort()).toEqual(['id', 'name']);
    expect(ayse.capabilities).not.toHaveProperty('sharedWrite');
    expect(ayse.capabilities.vaultWrite).toBe(false);
    const admin = (await w.call('GET', '/api/me', web(ADMIN))).json();
    expect(Object.keys(admin.identity.user).sort()).toEqual(['admin', 'id', 'name']);
    expect(admin.capabilities).not.toHaveProperty('sharedWrite');
    expect(admin.capabilities).not.toHaveProperty('vaultWrite');
    for (const through of [mcp(AYSE), mcp(AYSE, 'user')]) {
      const seen = (await w.call('GET', '/api/me', through)).json();
      expect(seen.identity.user).not.toHaveProperty('role');
      expect(seen.capabilities).not.toHaveProperty('sharedWrite');
    }
    const none = await world({ roles: false, admins: [] });
    const plain = (await none.call('GET', '/api/me', web(AYSE))).json();
    expect(Object.keys(plain.identity.user).sort()).toEqual(['id', 'name']);
    expect(plain.capabilities).not.toHaveProperty('sharedWrite');
    expect(plain.capabilities).not.toHaveProperty('vaultWrite');
  });

  it('somebody who is not an administrator changes what they changed before', async () => {
    const { logger, lines } = await captureLogger();
    const w = await world({ roles: false, logger });
    // An environment.
    const made = await w.environment(web(AYSE));
    expect(made.statusCode, made.body).toBe(201);
    const id = made.json().id as string;
    expect(
      (
        await w.call('PUT', `/api/environments/${id}`, web(AYSE), {
          name: 'Yeni ad',
          baseUrl: made.json().baseUrl as string,
          extraOrigins: [],
          kind: 'test',
          allowWrites: true,
        })
      ).statusCode,
    ).toBe(200);
    // The vault, where administrators are named: K-427's refusal, word for word.
    const vault = await w.call('PUT', `/api/environments/${id}/secrets/uye_a`, web(AYSE), {
      value: VALUE,
    });
    expect(vault.statusCode).toBe(403);
    expect(errorOf(vault)).toMatchObject({
      code: 'forbidden',
      message: 'Ortam kasasına yalnız yönetici yazar.',
    });
    // A skill, saved to the library and deleted again.
    const skill = await w.call('POST', '/api/skills', web(AYSE), {
      markdown: skillMd('giris-denetimi', { title: 'Giriş denetimi' }),
    });
    expect(skill.statusCode, skill.body).toBe(201);
    // A conversation's valid draft, saved by its owner.
    const conversationId = await w.start(web(AYSE));
    const draft = w.app.studio.agents.drafts.write({
      conversationId,
      kind: 'skill',
      name: 'sepet-denetimi',
      content: skillMd('sepet-denetimi', { title: 'Sepet denetimi' }),
      title: 'Sepet denetimi',
    });
    const saved = await w.call('POST', `/api/workspace-drafts/${draft.id}/save`, web(AYSE), {});
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().status).toBe('saved');
    expect((await w.call('DELETE', '/api/skills/giris-denetimi', web(AYSE))).statusCode).toBe(204);
    expect((await w.call('DELETE', `/api/environments/${id}`, web(AYSE))).statusCode).toBe(204);
    // An administrator still only views somebody else's draft.
    const other = w.app.studio.agents.drafts.write({
      conversationId,
      kind: 'skill',
      name: 'odeme-denetimi',
      content: skillMd('odeme-denetimi', { title: 'Ödeme denetimi' }),
      title: 'Ödeme denetimi',
    });
    const byAdmin = await w.call('POST', `/api/workspace-drafts/${other.id}/save`, web(ADMIN), {});
    expect(byAdmin.statusCode).toBe(403);
    expect(errorOf(byAdmin).message).toBe(
      'Bu başkasının işi: yönetici olarak yalnız görüntüleyebilirsin.',
    );
    // And not one line of the roles' audit.
    expect(lines.filter((line) => String(line.event ?? '').startsWith('role.'))).toEqual([]);
  });

  it('with no administrator named either, the vault is everybody’s (K-427)', async () => {
    const w = await world({ roles: false, admins: [] });
    const made = await w.environment(web(AYSE));
    expect(made.statusCode, made.body).toBe(201);
    const url = `/api/environments/${made.json().id as string}/secrets/uye_a`;
    expect((await w.call('PUT', url, web(AYSE), { value: VALUE })).statusCode).toBe(204);
    expect((await w.call('DELETE', url, web(BORA))).statusCode).toBe(204);
  });

  it('no registered write route answers with the role’s refusal, to anybody', async () => {
    const w = await world({ roles: false });
    for (const route of WRITES.filter((known) => w.app.routePatterns.includes(known))) {
      const [method, pattern] = route.split(' ') as [string, string];
      for (const who of [web(AYSE), mcp(AYSE)]) {
        const res = await w.call(method, addressOf(pattern), who, {});
        expect(errorOf(res).code, route).not.toBe('role_forbidden');
      }
    }
  });
});
