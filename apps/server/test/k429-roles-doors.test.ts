/**
 * K-429: the paths the route table cannot see. A Test mühendisi saves no skill or agent (by the
 * editor or by an agent's tool), writes to no vault (a question's secret, an acquired account),
 * registers no environment and opens no write permission, and their run starts only against a
 * registered environment, with guards on and off. An administrator stops somebody else's run and
 * saves somebody else's valid draft, and nothing else of theirs. Synthetic data only.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AccountAcquisitionDefinition, ROLE_FORBIDDEN_MESSAGE } from '@studio/contracts';
import type { AccountAcquisitionDefinitionInput, Environment } from '@studio/contracts';
import { MemoryJiraSecrets } from '../../../tests/fixtures/jira-mock/secrets.ts';
import { AccountLocks } from '../src/accounts/lock.ts';
import type { TestDbReader } from '../src/accounts/reader.ts';
import { AccountAcquisitionService, resultText } from '../src/accounts/service.ts';
import { AccountAcquisitionStore } from '../src/accounts/store.ts';
import { openDatabase } from '../src/db/connection.ts';
import { ExecutionRefusal } from '../src/execution/engine-api.ts';
import { EnvironmentSecrets } from '../src/execution/environment-secrets.ts';
import { runAs } from '../src/identity/actor.ts';
import type { Actor } from '../src/identity/actor.ts';
import { agentChat, byAgent, resultsOf } from './agent-helpers.ts';
import { rid } from './chat-helpers.ts';
import { BASE_URL, button, CASE, rig } from './execution-fakes.ts';
import { agentRig, ask, lastQuestion, START } from './faz5-helpers.ts';
import { captureLogger, onCleanup, startApp, tempDir, waitFor } from './helpers.ts';
import { skillMd } from './skill-fixtures.ts';

const SECRET = 'kume-mcp-ortak-sirri-0123456789';
const INGRESS = '10.42.0.17';
const ADMIN = 'sahip@example.test';
const AYSE = 'ayse@example.test';
const BORA = 'bora@example.test';
const UNREGISTERED = 'http://new.test';
const web = (email: string) => ({ 'x-forwarded-email': email });
const pod = (roles: boolean, extra: Record<string, unknown> = {}) => ({
  deployment: 'pod' as const,
  identityHeader: 'x-forwarded-email',
  delegateSecret: SECRET,
  admins: [ADMIN],
  ...(roles ? { defaultRole: 'tester' as const } : {}),
  ...extra,
});
const errorOf = (res: { body: string }): { code?: string; message?: string } =>
  (JSON.parse(res.body) as { error?: { code?: string; message?: string } }).error ?? {};

/** What every world here shares: requests as a person, the people's ids, seeded conversations. */
function people(app: FastifyInstance) {
  const call = (
    method: string,
    url: string,
    headers: Record<string, string>,
    payload?: object | Buffer,
  ) =>
    app.inject({
      method: method as 'GET',
      url,
      headers,
      remoteAddress: INGRESS,
      ...(payload !== undefined ? { payload } : {}),
    });
  const idOf = async (email: string): Promise<string> =>
    (await call('GET', '/api/me', web(email))).json().identity.user.id as string;
  const conversation = (ownerId: string | null): string => {
    const id = randomUUID();
    const now = new Date().toISOString();
    app.studio.database.sqlite
      .prepare(
        `INSERT INTO conversations (id, title, title_source, provider_kind, created_at, updated_at, created_by)
         VALUES (?, 'Konuşma', 'auto', 'claude-local', ?, ?, ?)`,
      )
      .run(id, now, now, ownerId);
    return id;
  };
  const actors = async () => {
    const ayse = await idOf(AYSE);
    const admin = await idOf(ADMIN);
    return {
      ayseId: ayse,
      adminId: admin,
      tester: { id: ayse, name: 'ayse', role: 'tester', vaultReadOnly: true } as Actor,
      admin: { id: admin, name: 'sahip', role: 'admin', admin: true } as Actor,
    };
  };
  return { call, idOf, conversation, actors };
}

async function podRig(
  options: { roles?: boolean; guards?: 'on' | 'off'; store?: MemoryJiraSecrets } = {},
) {
  const r = await rig({
    environmentSecrets: options.store ?? new MemoryJiraSecrets(),
    config: pod(options.roles !== false, options.guards ? { guards: options.guards } : {}),
  });
  return { r, ...people(r.app), ...(await people(r.app).actors()) };
}

/** `resumeAfterInput` as a promise whatever the engine returns. */
const resume = async (
  r: Awaited<ReturnType<typeof rig>>,
  ...args: Parameters<Awaited<ReturnType<typeof rig>>['tools']['resumeAfterInput']>
) => r.tools.resumeAfterInput(...args);

const code = async (work: Promise<unknown>): Promise<string> => {
  try {
    await work;
  } catch (err) {
    if (err instanceof ExecutionRefusal) return err.code;
    if (typeof (err as { code?: unknown }).code === 'string') return (err as { code: string }).code;
    throw err;
  }
  return 'accepted';
};

describe('K-429 (e): a tester’s run starts only against a registered environment', () => {
  for (const guards of ['on', 'off'] as const)
    it(`guards ${guards}: the registered one starts; another is refused and names the administrator`, async () => {
      const w = await podRig({ guards });
      const runId = await runAs(w.tester, () =>
        w.r.startRun({ conversationId: w.conversation(w.ayseId) }),
      );
      expect(w.r.execution.store.getRun(runId)?.environment.baseUrl).toBe(BASE_URL);

      const refused = await runAs(w.tester, () =>
        w.r.startRun({ conversationId: w.conversation(w.ayseId) }, UNREGISTERED),
      ).catch((err: unknown) => err);
      expect(refused).toBeInstanceOf(ExecutionRefusal);
      expect(refused).toMatchObject({ code: 'environment_admin_only' });
      expect((refused as Error).message).toContain(`${UNREGISTERED} kayıtlı bir test ortamı değil`);
      expect((refused as Error).message).toContain('ortamı yalnız yönetici ekler');
      // The turn outlived its request: nobody is asking now, the conversation is still a tester's.
      expect(
        await code(w.r.startRun({ conversationId: w.conversation(w.ayseId) }, UNREGISTERED)),
      ).toBe('environment_admin_only');
      // A trial run outside any conversation is its starter's.
      expect(await code(runAs(w.tester, () => w.r.startRun({}, UNREGISTERED)))).toBe(
        'environment_admin_only',
      );
      // An administrator is sent to the approval, as before.
      expect(
        await code(
          runAs(w.admin, () =>
            w.r.startRun({ conversationId: w.conversation(w.adminId) }, UNREGISTERED),
          ),
        ),
      ).toBe('environment_unknown');
      expect(w.r.execution.environments.list().map((e) => e.baseUrl)).toEqual([BASE_URL]);
    });

  it('the approval question is not put to a tester; it is to an administrator', async () => {
    const w = await podRig();
    const mine = w.conversation(w.ayseId);
    const asked = (wantsWrites: boolean, url = UNREGISTERED) =>
      code(
        runAs(w.tester, () =>
          w.r.tools.checkEnvironment(url, { conversationId: mine, wantsWrites }),
        ),
      );
    expect(await asked(false)).toBe('environment_admin_only');
    expect(await asked(true)).toBe('environment_admin_only');
    // The registered one (writes allowed) can be asked about: the answer changes nothing.
    expect(await asked(true, BASE_URL)).toBe('accepted');
    const readOnly = await w.r.execution.environments.create({
      name: 'Salt okunur',
      baseUrl: 'http://okuma.test',
      extraOrigins: [],
      kind: 'test',
      allowWrites: false,
    });
    expect(await asked(false, readOnly.baseUrl)).toBe('accepted');
    expect(await asked(true, readOnly.baseUrl)).toBe('environment_admin_only');
    expect(
      await code(
        runAs(w.admin, () =>
          w.r.tools.checkEnvironment(UNREGISTERED, {
            conversationId: w.conversation(w.adminId),
            wantsWrites: true,
          }),
        ),
      ),
    ).toBe('accepted');
  });

  it('without the setting the same person is sent to the approval, as before', async () => {
    const w = await podRig({ roles: false });
    const plain: Actor = { id: w.ayseId, name: 'ayse', vaultReadOnly: true };
    expect(
      await code(
        runAs(plain, () =>
          w.r.startRun({ conversationId: w.conversation(w.ayseId) }, UNREGISTERED),
        ),
      ),
    ).toBe('environment_unknown');
    expect(
      await code(
        runAs(plain, () =>
          w.r.tools.checkEnvironment(UNREGISTERED, {
            conversationId: w.conversation(w.ayseId),
            wantsWrites: true,
          }),
        ),
      ),
    ).toBe('accepted');
  });
});

describe('K-429 (c): a tester’s "allow" registers nothing and opens no writes', () => {
  const question = (app: FastifyInstance, conversationId: string, baseUrl: string): string => {
    const id = randomUUID();
    app.studio.database.sqlite
      .prepare(
        `INSERT INTO agent_questions (id, conversation_id, message_id, agent_id, questions_json, status, created_at)
         VALUES (?, ?, ?, 'ui-test-expert', ?, 'open', ?)`,
      )
      .run(
        id,
        conversationId,
        randomUUID(),
        JSON.stringify([
          {
            id: 'q1',
            kind: 'environment',
            text: 'Ortam?',
            environment: { baseUrl, wantsWrites: true },
          },
        ]),
        new Date().toISOString(),
      );
    return id;
  };
  const answer = (value: 'allow' | 'allow_read_only', baseUrl: string) => [
    { id: 'q1', kind: 'environment' as const, value, baseUrl },
  ];

  it('an unknown address is not registered for a tester; it is for an administrator', async () => {
    const w = await podRig();
    const mine = w.conversation(w.ayseId);
    for (const value of ['allow', 'allow_read_only'] as const) {
      const refused = await runAs(w.tester, () =>
        resume(w.r, question(w.r.app, mine, UNREGISTERED), answer(value, UNREGISTERED)),
      ).catch((err: unknown) => err);
      expect(refused).toMatchObject({ code: 'role_forbidden', statusCode: 403 });
      expect((refused as Error).message.startsWith(ROLE_FORBIDDEN_MESSAGE)).toBe(true);
      expect((refused as Error).message).toContain('ortamı bir yöneticinin eklemesi gerekir');
    }
    // Nobody asking now (the answer came through the MCP server's page): still the tester's.
    expect(
      await code(resume(w.r, question(w.r.app, mine, UNREGISTERED), answer('allow', UNREGISTERED))),
    ).toBe('role_forbidden');
    expect(w.r.execution.environments.list().map((e) => e.baseUrl)).toEqual([BASE_URL]);

    const own = w.conversation(w.adminId);
    const receipt = await runAs(w.admin, () =>
      resume(w.r, question(w.r.app, own, UNREGISTERED), answer('allow', UNREGISTERED)),
    );
    expect(receipt?.approvals).toEqual([{ id: 'q1', baseUrl: UNREGISTERED, allowWrites: true }]);
    expect(w.r.execution.environments.find(UNREGISTERED)?.allowWrites).toBe(true);
  });

  it('a read-only environment stays read-only for a tester; an answer that changes nothing passes', async () => {
    const w = await podRig();
    const readOnly = await w.r.execution.environments.create({
      name: 'Salt okunur',
      baseUrl: 'http://okuma.test',
      extraOrigins: [],
      kind: 'test',
      allowWrites: false,
    });
    const mine = w.conversation(w.ayseId);
    const refused = await runAs(w.tester, () =>
      resume(w.r, question(w.r.app, mine, readOnly.baseUrl), answer('allow', readOnly.baseUrl)),
    ).catch((err: unknown) => err);
    expect(refused).toMatchObject({ code: 'role_forbidden' });
    expect((refused as Error).message).toContain('veri değiştirme iznini yalnız yönetici açar');
    expect(w.r.execution.environments.get(readOnly.id).allowWrites).toBe(false);

    const kept = await runAs(w.tester, () =>
      resume(
        w.r,
        question(w.r.app, mine, readOnly.baseUrl),
        answer('allow_read_only', readOnly.baseUrl),
      ),
    );
    expect(kept?.approvals).toEqual([{ id: 'q1', baseUrl: readOnly.baseUrl, allowWrites: false }]);
    expect(w.r.execution.environments.get(readOnly.id)).toEqual(readOnly);

    const opened = await runAs(w.admin, () =>
      resume(
        w.r,
        question(w.r.app, w.conversation(w.adminId), readOnly.baseUrl),
        answer('allow', readOnly.baseUrl),
      ),
    );
    expect(opened?.approvals[0]).toMatchObject({ allowWrites: true });
  });
});

describe('K-429 (b): a secret a tester gives on a question card reaches the run only', () => {
  const TARGET = {
    environmentId: 'env-1',
    environmentName: 'Mağaza',
    entry: 'hesap_a',
    overwrites: false,
  };
  const NEW = 'Yeni-Synth-Parola-22';
  async function waiting() {
    const built = await agentRig();
    built.fake.vaultTargets.set('HESAP_A', TARGET);
    built.provider.script = byAgent(built.provider, {
      'ui-test-expert': (input) =>
        input.prompt.includes('başla')
          ? [
              START,
              ask([{ text: 'Parola', kind: 'secret', secretName: 'HESAP_A' }]),
              { text: 'Bekliyorum.' },
            ]
          : [{ text: 'sürdürdüm' }],
    });
    const first = await built.app.inject({
      method: 'POST',
      url: '/api/conversations',
      payload: { text: 'başla', clientRequestId: rid(), agentId: 'ui-test-expert' },
    });
    const conversationId = first.json().conversation.id as string;
    const idle = () =>
      waitFor(
        () =>
          built.app.studio.stores.conversations.getConversation(conversationId)?.conversation
            .activeMessageId === null,
      );
    await idle();
    return { ...built, idle, question: await lastQuestion(built.app, conversationId) };
  }

  it('the tester’s answer names no vault; the administrator’s is stored', async () => {
    const asTester = await waiting();
    await runAs({ id: 'u-2', name: 'Test mühendisi', role: 'tester' }, () =>
      asTester.app.studio.agents.runtime.answerQuestionDirect(asTester.question.id, [
        { id: 'q1', value: NEW },
      ]),
    );
    await asTester.idle();
    expect(asTester.fake.resumed.at(-1)!.answers).toEqual([
      { id: 'q1', kind: 'secret', value: NEW, secretName: 'HESAP_A' },
    ]);

    const asAdmin = await waiting();
    await runAs({ id: 'u-1', name: 'Yönetici', role: 'admin', admin: true }, () =>
      asAdmin.app.studio.agents.runtime.answerQuestionDirect(asAdmin.question.id, [
        { id: 'q1', value: NEW },
      ]),
    );
    await asAdmin.idle();
    expect(asAdmin.fake.resumed.at(-1)!.answers).toEqual([
      { id: 'q1', kind: 'secret', value: NEW, secretName: 'HESAP_A', saveTo: 'env-1' },
    ]);
  });

  it('with the real vault: nothing is written for a tester, the run still types the value', async () => {
    const store = new MemoryJiraSecrets();
    const w = await podRig({ store });
    const env = w.r.execution.environments.list()[0]!;
    const conversationId = w.conversation(w.ayseId);
    const caller = w.r.caller({ conversationId });
    const runId = await runAs(w.tester, () => w.r.startRun(caller));
    await w.r.tools.beginCase(runId, CASE, caller);
    const asked = randomUUID();
    w.r.app.studio.database.sqlite
      .prepare(
        `INSERT INTO agent_questions (id, conversation_id, message_id, agent_id, questions_json, status, test_run_id, created_at)
         VALUES (?, ?, ?, 'ui-test-expert', ?, 'open', ?, ?)`,
      )
      .run(
        asked,
        conversationId,
        randomUUID(),
        JSON.stringify([{ id: 'q1', kind: 'secret', text: 'Parola', secretName: 'HESAP_A' }]),
        runId,
        new Date().toISOString(),
      );
    w.r.tools.waitForInput(runId, asked);
    // What the runtime hands over for a tester: no `saveTo`.
    await resume(w.r, asked, [{ id: 'q1', kind: 'secret', value: NEW, secretName: 'HESAP_A' }]);
    expect(await w.r.execution.secrets!.names(env.id)).toEqual([]);
    await w.r.tools.act(
      runId,
      { action: 'fill', target: button('x'), value: '{{secret:HESAP_A}}' },
      caller,
    );
    expect(w.r.browser.sessions.at(-1)?.typed.at(-1)).toBe(NEW);
  });
});

describe('K-429 (d): an account a tester’s work acquires is not written to the vault', () => {
  const TOKEN = '1f0e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
  const DEFINITION: AccountAcquisitionDefinitionInput = {
    id: 'shop-test',
    title: 'Mağaza test sitesi',
    testHost: 'shop.test',
    liveHosts: ['shop.example'],
    database: { connection: 'sqlreader', database: 'shopdb' },
    emailDomains: ['magaza.test'],
    roles: {
      source: 'dbo.[User] u',
      userId: 'u.Id',
      username: 'u.Email',
      base: 'u.Active = 1',
      defined: { bireysel: { label: 'Bireysel', where: 'u.Kind = 1' } },
      conditions: {},
    },
    token: {
      sql: 'SELECT TOP (1) Token AS token FROM dbo.PasswordRecovery WHERE UserId = {user_id} AND Active = 1 ORDER BY Id DESC',
    },
    requestReset: {
      primePath: '/sifremi-unuttum',
      path: '/authentication/sendforgetpasswordmail/',
      json: { email: '{username}' },
      successKey: 'Success',
    },
    finishReset: {
      primePath: '/authentication/forgottenpassword/{token}',
      path: '/authentication/forgottenpassword/',
      json: { newPassword: '{password}', newPasswordConfirm: '{password}', token: '{token}' },
      successKey: 'Success',
    },
  };
  const ENVIRONMENT: Environment = {
    id: 'env-1',
    name: 'Mağaza test',
    baseUrl: 'http://shop.test',
    extraOrigins: [],
    kind: 'test',
    allowWrites: false,
    proxy: null,
    createdAt: '2026-12-22T10:00:00.000Z',
    updatedAt: '2026-12-22T10:00:00.000Z',
  };
  const reader: TestDbReader = {
    read: async (sql: string) =>
      sql.includes('PasswordRecovery')
        ? [{ token: TOKEN }]
        : [{ user_id: 101, username: 'ayse@example.com' }],
  };

  async function make(options: { limited: boolean; holds?: boolean }) {
    const handle = openDatabase(tempDir());
    onCleanup(() => handle.close());
    const { logger, lines } = await captureLogger('debug');
    const vault = new EnvironmentSecrets(new MemoryJiraSecrets());
    const posted: string[] = [];
    const passwords: string[] = [];
    const sealed: string[][] = [];
    const adopted: Array<{ work: unknown; environmentId: string; values: Map<string, string> }> =
      [];
    const service = new AccountAcquisitionService({
      definitions: [AccountAcquisitionDefinition.parse(DEFINITION)],
      environment: (id) => (id === ENVIRONMENT.id ? ENVIRONMENT : null),
      vault,
      reader: async () => ({ reader }),
      poster: async ({ request, fields }) => {
        posted.push(request.path);
        if (fields.password) passwords.push(fields.password);
        return 'ok';
      },
      locks: new AccountLocks(tempDir('studio-locks-')),
      store: new AccountAcquisitionStore(handle.sqlite),
      publish: () => undefined,
      logger,
      onSealed: (_environmentId, values) => sealed.push([...values.keys()]),
      roles: { limitsWork: () => options.limited },
      workVault: {
        holds: () => options.holds !== false,
        adopt: (work, environmentId, values) => {
          adopted.push({ work, environmentId, values: new Map(values) });
          return true;
        },
      },
    });
    const caller = {
      useKey: 'conversation:c-1',
      agentRunId: 'run-2',
      rootRunId: 'run-1',
      conversationId: 'c-1',
    };
    const acquire = () => service.acquire({ environmentId: 'env-1', role: 'bireysel' }, caller);
    return { service, vault, posted, passwords, sealed, adopted, acquire, caller, lines };
  }

  it('it goes to that work’s run and nowhere else; the tool says so', async () => {
    const m = await make({ limited: true });
    const result = await m.acquire();
    expect(result.code).toBe('edinildi');
    expect(await m.vault.names('env-1')).toEqual([]);
    expect(m.sealed).toEqual([]);
    expect(m.adopted).toHaveLength(1);
    expect(m.adopted[0]).toMatchObject({
      work: { conversationId: 'c-1', agentRunIds: ['run-1', 'run-2'] },
      environmentId: 'env-1',
    });
    const password = m.passwords[0]!;
    expect([...m.adopted[0]!.values.entries()].sort()).toEqual(
      [
        [result.vaultEntry, password],
        [result.userEntry, 'ayse@example.com'],
      ].sort(),
    );
    const text = resultText(result, m.service.runOnly(m.caller));
    expect(text).toContain('Parola ortamın kasasına YAZILMADI (kasaya yalnız yönetici yazar)');
    expect(text).not.toContain('Parola kasada');
    // Neither the password nor the token is in a result, a tool text or a log line.
    for (const written of [JSON.stringify(result), text, JSON.stringify(m.lines)]) {
      expect(written).not.toContain(password);
      expect(written).not.toContain(TOKEN);
    }
  });

  it('with nowhere to keep it nothing is reset', async () => {
    const m = await make({ limited: true, holds: false });
    expect((await m.acquire()).code).toBe('kasa_yazilamadi');
    expect(m.posted).toEqual([]);
    expect(m.adopted).toEqual([]);
  });

  it('an administrator’s work seals it in the vault, as before', async () => {
    const m = await make({ limited: false });
    const result = await m.acquire();
    expect(result.code).toBe('edinildi');
    expect((await m.vault.names('env-1')).sort()).toEqual(
      [result.vaultEntry!, result.userEntry!].sort(),
    );
    expect(m.adopted).toEqual([]);
    expect(m.sealed).toHaveLength(1);
    expect(resultText(result, m.service.runOnly(m.caller))).toContain('Parola kasada');
  });

  it('the run that gets it is the work’s own: not another conversation’s against the same environment', async () => {
    const w = await podRig();
    const env = w.r.execution.environments.list()[0]!;
    const mine = w.conversation(w.ayseId);
    const theirs = w.conversation(await w.idOf(BORA));
    const myCaller = w.r.caller({ conversationId: mine });
    const theirCaller = w.r.caller({ conversationId: theirs });
    const myRun = await w.r.startRun(myCaller);
    const theirRun = await w.r.startRun(theirCaller);
    await w.r.tools.beginCase(myRun, CASE, myCaller);
    await w.r.tools.beginCase(theirRun, CASE, theirCaller);
    const work = { conversationId: mine, agentRunIds: [] };
    expect(w.r.execution.runs.holdsWorkSecrets(work, env.id)).toBe(true);
    expect(
      w.r.execution.runs.adoptWorkSecrets(
        work,
        env.id,
        new Map([['edinilen_x', 'Synth-Parola-9']]),
      ),
    ).toBe(true);
    const fill = { action: 'fill' as const, target: button('x'), value: '{{secret:edinilen_x}}' };
    await w.r.tools.act(myRun, fill, myCaller);
    expect(w.r.browser.sessions.at(-1)?.typed.at(-1)).toBe('Synth-Parola-9');
    expect(await code(w.r.tools.act(theirRun, fill, theirCaller))).toBe('secret_unknown');
    expect(await w.r.execution.secrets!.names(env.id)).toEqual([]);
    // A trial run outside any conversation with no live run has nowhere to keep it.
    expect(
      w.r.execution.runs.holdsWorkSecrets({ conversationId: null, agentRunIds: ['yok'] }, env.id),
    ).toBe(false);
  });
});

describe('K-429 (a): saving a draft to the library', () => {
  async function world(roles = true) {
    const built = await agentChat({ config: pod(roles) });
    const p = people(built.app);
    const actors = await p.actors();
    const draft = (conversationId: string, name: string) =>
      built.app.studio.agents.drafts.write({
        conversationId,
        kind: 'skill',
        name,
        content: skillMd(name, { title: name }),
        title: name,
      });
    const saved = async (name: string): Promise<boolean> =>
      (await p.call('GET', `/api/skills/${name}`, web(ADMIN))).statusCode === 200;
    return { ...built, ...p, ...actors, draft, saved, drafts: built.app.studio.agents.drafts };
  }

  it('the editor: a tester is refused and the draft stays; an administrator saves it, theirs or not', async () => {
    const w = await world();
    const mine = w.draft(w.conversation(w.ayseId), 'giris-denetimi');
    const refused = await w.call('POST', `/api/workspace-drafts/${mine.id}/save`, web(AYSE), {});
    expect(refused.statusCode).toBe(403);
    expect(errorOf(refused)).toMatchObject({
      code: 'role_forbidden',
      message: ROLE_FORBIDDEN_MESSAGE,
    });
    expect(w.drafts.get(mine.id)).toMatchObject({ status: 'draft', content: mine.content });
    expect(await w.saved('giris-denetimi')).toBe(false);
    // Still theirs to edit.
    const edited = await w.call('PUT', `/api/workspace-drafts/${mine.id}`, web(AYSE), {
      content: skillMd('giris-denetimi', { title: 'giris-denetimi', body: 'Yeni amaç.' }),
    });
    expect(edited.statusCode, edited.body).toBe(200);

    const byAdmin = await w.call('POST', `/api/workspace-drafts/${mine.id}/save`, web(ADMIN), {});
    expect(byAdmin.statusCode, byAdmin.body).toBe(200);
    expect(byAdmin.json()).toMatchObject({ status: 'saved', savedRevision: 1 });
    expect(await w.saved('giris-denetimi')).toBe(true);
  });

  it('only that save: an administrator still changes nothing else of somebody else’s draft, and saves no invalid one', async () => {
    const w = await world();
    const conversationId = w.conversation(w.ayseId);
    const theirs = w.draft(conversationId, 'sepet-denetimi');
    for (const [method, url, body] of [
      ['PUT', `/api/workspace-drafts/${theirs.id}`, { content: 'başka' }],
      ['POST', `/api/workspace-drafts/${theirs.id}/discard`, {}],
    ] as const) {
      const res = await w.call(method, url, web(ADMIN), body);
      expect(res.statusCode, url).toBe(403);
      expect(errorOf(res).message).toBe(
        'Bu başkasının işi: yönetici olarak yalnız görüntüleyebilirsin.',
      );
    }
    const invalid = w.drafts.write({
      conversationId,
      kind: 'skill',
      name: 'bozuk',
      content: 'ön bilgi yok',
      title: 'bozuk',
    });
    expect(invalid.valid).toBe(false);
    const res = await w.call('POST', `/api/workspace-drafts/${invalid.id}/save`, web(ADMIN), {});
    expect(res.statusCode).toBe(400);
    expect(await w.saved('bozuk')).toBe(false);
    // Somebody else's draft is still nobody's business for another tester.
    expect(
      errorOf(await w.call('POST', `/api/workspace-drafts/${theirs.id}/save`, web(BORA), {})).code,
    ).toBe('role_forbidden');
  });

  it('the agent’s tool path (skill.save / agent.save end in the same save)', async () => {
    const w = await world();
    const ofTester = w.draft(w.conversation(w.ayseId), 'odeme-denetimi');
    const agentSave = (id: string) =>
      w.drafts.save(id, { origin: 'agent', actingAgentId: 'qa-orchestrator' });
    const refusal = (run: () => unknown): unknown => {
      try {
        run();
      } catch (err) {
        return err;
      }
      return null;
    };
    const refused = refusal(() => runAs(w.tester, () => agentSave(ofTester.id)));
    expect(refused).toMatchObject({ code: 'role_forbidden', statusCode: 403 });
    expect((refused as Error).message).toBe(
      `${ROLE_FORBIDDEN_MESSAGE} Taslak sohbette duruyor; kaydı bir yönetici yapar. Kaydetmeyi yeniden deneme.`,
    );
    // Nobody is asking now (the turn outlived its request): the conversation is a tester's.
    expect(refusal(() => agentSave(ofTester.id))).toMatchObject({ code: 'role_forbidden' });
    // An administrator's conversation driven through the MCP server (K-374): not an administrator.
    const ofAdmin = w.draft(w.conversation(w.adminId), 'arama-denetimi');
    expect(
      refusal(() =>
        runAs({ id: w.adminId, name: 'sahip', role: 'tester' }, () => agentSave(ofAdmin.id)),
      ),
    ).toMatchObject({ code: 'role_forbidden' });
    expect(
      refusal(() =>
        runAs({ id: 'mcp-service', name: 'MCP', restricted: true }, () => agentSave(ofAdmin.id)),
      ),
    ).toMatchObject({ code: 'role_forbidden' });
    expect(w.drafts.get(ofTester.id).status).toBe('draft');
    expect(w.drafts.get(ofAdmin.id).status).toBe('draft');
    expect(w.drafts.agentSaveClosed(ofTester.conversationId)).toBe(true);

    // The administrator's own agent saves (the approval is the tool's own check, not asked here).
    expect(runAs(w.admin, () => w.drafts.agentSaveClosed(ofAdmin.conversationId))).toBe(false);
    expect(runAs(w.admin, () => agentSave(ofAdmin.id))).toMatchObject({ status: 'saved' });
    expect(await w.saved('arama-denetimi')).toBe(true);
    expect(await w.saved('odeme-denetimi')).toBe(false);
  });

  it('through a real turn: the tool tells the agent, nothing is saved and no approval is asked', async () => {
    const w = await world();
    const SKILL = skillMd('login-checks', { title: 'Login Checks', body: 'Girişi sına.' });
    w.provider.script = byAgent(w.provider, {
      'qa-orchestrator': [
        { tool: 'skill.draft', args: { name: 'login-checks', markdown: SKILL } },
        { tool: 'skill.save', args: { name: 'login-checks' } },
        {
          tool: 'user.ask',
          args: {
            questions: [
              {
                text: 'Taslağı kaydedeyim mi?',
                approvesSave: { kind: 'skill', name: 'login-checks' },
              },
            ],
          },
        },
        { text: 'Kaydı bir yönetici yapacak.' },
      ],
    });
    const created = await w.call('POST', '/api/conversations', web(AYSE), {
      text: 'Giriş ekranı için bir skill yaz ve kaydet',
      clientRequestId: rid(),
      agentId: 'qa-orchestrator',
    });
    expect(created.statusCode, created.body).toBe(202);
    const conversationId = created.json().conversation.id as string;
    await waitFor(
      () =>
        w.app.studio.stores.conversations.getConversation(conversationId)!.conversation
          .activeMessageId === null,
    );
    const save = resultsOf(w.provider, 'skill.save')[0]!;
    expect(save.isError).toBe(true);
    expect(save.text).toContain(ROLE_FORBIDDEN_MESSAGE);
    expect(save.text).toContain('kaydı bir yönetici yapar');
    const asked = resultsOf(w.provider, 'user.ask')[0]!;
    expect(asked.isError).toBe(true);
    expect(asked.text).toContain(`Soru sorulmadı: ${ROLE_FORBIDDEN_MESSAGE}`);
    expect(w.app.studio.agents.questions.listByConversation(conversationId)).toEqual([]);
    expect(await w.saved('login-checks')).toBe(false);
    expect(w.drafts.find(conversationId, 'skill', 'login-checks')).toMatchObject({
      status: 'draft',
    });
  });

  it('without the setting an agent’s save is not refused for a role', async () => {
    const w = await world(false);
    const mine = w.draft(w.conversation(w.ayseId), 'liste-denetimi');
    expect(w.drafts.agentSaveClosed(mine.conversationId)).toBe(false);
    expect(
      runAs({ id: w.ayseId, name: 'ayse', vaultReadOnly: true }, () =>
        w.drafts.save(mine.id, { origin: 'agent', actingAgentId: 'qa-orchestrator' }),
      ),
    ).toMatchObject({ status: 'saved' });
  });
});

describe('K-429: an administrator stops somebody else’s run, and only stops it', () => {
  it('with roles: stopped; every other write to it is still refused, and another tester sees nothing', async () => {
    const { logger, lines } = await captureLogger();
    const r = await rig({ logger, config: pod(true) });
    const w = { r, ...people(r.app), ...(await people(r.app).actors()) };
    const conversationId = w.conversation(w.ayseId);
    const runId = await w.r.startRun({ conversationId });
    for (const [url, body] of [
      [`/api/test-runs/${runId}/pause`, {}],
      [`/api/test-runs/${runId}/instructions`, { text: 'dur' }],
      [`/api/conversations/${conversationId}/cancel`, {}],
    ] as const) {
      const res = await w.call('POST', url, web(ADMIN), body);
      expect(res.statusCode, url).toBe(403);
      expect(errorOf(res).message).toBe(
        'Bu başkasının işi: yönetici olarak yalnız görüntüleyebilirsin.',
      );
    }
    expect((await w.call('POST', `/api/test-runs/${runId}/stop`, web(BORA), {})).statusCode).toBe(
      404,
    );
    const stopped = await w.call('POST', `/api/test-runs/${runId}/stop`, web(ADMIN), {});
    expect(stopped.statusCode, stopped.body).toBe(200);
    expect(stopped.json().run.state).toBe('cancelled');
    // It is logged: who stopped whose run.
    expect(
      lines
        .filter((line) => line.event === 'role.shared_write')
        .map(({ userId, route, targetId }) => ({ userId, route, targetId })),
    ).toEqual([{ userId: w.adminId, route: 'POST /api/test-runs/:id/stop', targetId: runId }]);
    // The owner's own stop is their own work: no line.
    const own = await w.r.startRun({ conversationId: w.conversation(w.ayseId) });
    expect((await w.call('POST', `/api/test-runs/${own}/stop`, web(AYSE), {})).statusCode).toBe(
      200,
    );
    expect(lines.filter((line) => line.event === 'role.shared_write')).toHaveLength(1);
  });

  it('the reason says who stopped it: an administrator, or the person themselves', async () => {
    const OWN = 'Kullanıcı koşuyu durdurdu.';
    const w = await podRig();
    const stop = async (who: string, runId: string) => {
      const res = await w.call('POST', `/api/test-runs/${runId}/stop`, web(who), {});
      expect(res.statusCode, res.body).toBe(200);
      return res.json().run.stateReason as string;
    };
    // Somebody else's run, stopped by an administrator: said so, without a name.
    const theirs = await w.r.startRun({ conversationId: w.conversation(w.ayseId) });
    expect(await stop(ADMIN, theirs)).toBe('Bir yönetici koşuyu durdurdu.');
    expect(w.r.execution.store.getRun(theirs)?.stateReason).toBe('Bir yönetici koşuyu durdurdu.');
    // The owner's own stop, and an administrator's stop of their own run: as before.
    const own = await w.r.startRun({ conversationId: w.conversation(w.ayseId) });
    expect(await stop(AYSE, own)).toBe(OWN);
    const admins = await w.r.startRun({ conversationId: w.conversation(w.adminId) });
    expect(await stop(ADMIN, admins)).toBe(OWN);
    // Without roles: the owner's stop reads as before (an administrator's is refused there).
    const plain = await podRig({ roles: false });
    const run = await plain.r.startRun({ conversationId: plain.conversation(plain.ayseId) });
    const res = await plain.call('POST', `/api/test-runs/${run}/stop`, web(AYSE), {});
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().run.stateReason).toBe(OWN);
  });

  it('an agent run of somebody else’s is cancelled the same way', async () => {
    const w = await podRig();
    const conversationId = w.conversation(w.ayseId);
    const id = randomUUID();
    w.r.app.studio.database.sqlite
      .prepare(
        `INSERT INTO agent_runs (id, agent_id, agent_name, agent_revision, conversation_id, task_type,
           input, status, provider_kind, started_at, created_by)
         VALUES (?, 'ui-test-expert', 'UI uzmanı', 1, ?, 'chat', '', 'completed', 'claude-local', ?, NULL)`,
      )
      .run(id, conversationId, new Date().toISOString());
    expect((await w.call('POST', `/api/agent-runs/${id}/cancel`, web(ADMIN), {})).statusCode).toBe(
      200,
    );
    expect((await w.call('POST', `/api/agent-runs/${id}/cancel`, web(BORA), {})).statusCode).toBe(
      404,
    );
  });

  it('without the setting: refused, as before', async () => {
    const w = await podRig({ roles: false });
    const runId = await w.r.startRun({ conversationId: w.conversation(w.ayseId) });
    const res = await w.call('POST', `/api/test-runs/${runId}/stop`, web(ADMIN), {});
    expect(res.statusCode).toBe(403);
    expect(errorOf(res)).toMatchObject({
      code: 'forbidden',
      message: 'Bu başkasının işi: yönetici olarak yalnız görüntüleyebilirsin.',
    });
    expect(w.r.execution.store.getRun(runId)?.state).not.toBe('cancelled');
  });
});

describe('K-429: test apps', () => {
  async function world(roles = true) {
    const { logger, lines } = await captureLogger();
    const { app } = await startApp({
      logger,
      skillModePlaywright: () => null,
      config: pod(roles, { guards: 'off' }),
      testApps: {
        freeBytes: async () => 100 * 1024 * 1024 * 1024,
        inspect: async (_filePath, fileName) => ({
          ok: true,
          app: {
            platform: 'android',
            name: 'Ornek',
            package: `com.example.${fileName.replace(/[^a-z]/g, '')}`,
            version: '1.0.0',
            build: '42',
          },
        }),
        chunkBytes: 1000,
      },
    });
    const p = people(app);
    const upload = async (fileName: string, who: string): Promise<string> => {
      const bytes = randomBytes(600);
      const begun = await p.call('POST', '/api/test-apps/uploads', web(who), {
        fileName,
        sizeBytes: bytes.length,
      });
      expect(begun.statusCode, begun.body).toBe(201);
      const { uploadId } = begun.json() as { uploadId: string };
      const sent = await p.call(
        'PUT',
        `/api/test-apps/uploads/${uploadId}/0`,
        { ...web(who), 'content-type': 'application/octet-stream' },
        bytes,
      );
      expect(sent.statusCode, sent.body).toBe(204);
      const done = await p.call('POST', `/api/test-apps/uploads/${uploadId}/complete`, web(who));
      expect(done.statusCode, done.body).toBe(201);
      return done.json().id as string;
    };
    const listed = async (): Promise<string[]> =>
      ((await p.call('GET', '/api/test-apps', web(AYSE))).json().items as Array<{ id: string }>)
        .map((item) => item.id)
        .sort();
    return { app, lines, ...p, upload, listed };
  }

  it('a tester uploads, deletes their own and not somebody else’s; an administrator deletes any', async () => {
    const w = await world();
    const mine = await w.upload('ayse.apk', AYSE);
    const theirs = await w.upload('bora.apk', BORA);
    const admins = await w.upload('sahip.apk', ADMIN);
    for (const id of [theirs, admins]) {
      const refused = await w.call('DELETE', `/api/test-apps/${id}`, web(AYSE));
      expect(refused.statusCode).toBe(403);
      expect(errorOf(refused)).toMatchObject({
        code: 'role_forbidden',
        message: `${ROLE_FORBIDDEN_MESSAGE} Yalnız kendi yüklediğin test uygulamasını silebilirsin.`,
      });
    }
    expect(await w.listed()).toEqual([mine, theirs, admins].sort());
    // An id that is not there says the same as before, whoever asks.
    expect(
      (await w.call('DELETE', '/api/test-apps/00000000-0000-4000-8000-000000000000', web(AYSE)))
        .statusCode,
    ).toBe(404);
    expect((await w.call('DELETE', `/api/test-apps/${mine}`, web(AYSE))).statusCode).toBe(204);
    expect((await w.call('DELETE', `/api/test-apps/${theirs}`, web(ADMIN))).statusCode).toBe(204);
    expect(await w.listed()).toEqual([admins]);
    const ayseId = await w.idOf(AYSE);
    const role = w.lines.filter((line) => String(line.event ?? '').startsWith('role.'));
    expect(role.filter((line) => line.event === 'role.refused')).toHaveLength(2);
    expect(role.filter((line) => line.event === 'role.refused')[0]).toMatchObject({
      userId: ayseId,
      route: 'DELETE /api/test-apps/:id',
      targetId: theirs,
    });
    // Three uploads and two deletions were let through: one line each.
    expect(
      role.filter((line) => line.event === 'role.shared_write').map((line) => line.route),
    ).toEqual([
      'POST /api/test-apps/uploads/:id/complete',
      'POST /api/test-apps/uploads/:id/complete',
      'POST /api/test-apps/uploads/:id/complete',
      'DELETE /api/test-apps/:id',
      'DELETE /api/test-apps/:id',
    ]);
  });

  it('the list tells a tester which apps are theirs to delete, and nobody else anything', async () => {
    const w = await world();
    const mine = await w.upload('ayse.apk', AYSE);
    const theirs = await w.upload('bora.apk', BORA);
    const flags = async (who: string): Promise<Record<string, unknown>> =>
      Object.fromEntries(
        (
          (await w.call('GET', '/api/test-apps', web(who))).json().items as Array<{
            id: string;
            canDelete?: boolean;
          }>
        ).map((item) => [item.id, 'canDelete' in item ? item.canDelete : 'absent']),
      );
    expect(await flags(AYSE)).toEqual({ [mine]: true, [theirs]: false });
    expect(await flags(BORA)).toEqual({ [mine]: false, [theirs]: true });
    // An administrator deletes any: no field, as with roles off.
    expect(await flags(ADMIN)).toEqual({ [mine]: 'absent', [theirs]: 'absent' });
  });

  it('without the setting the list carries no such field', async () => {
    const w = await world(false);
    const mine = await w.upload('ayse.apk', AYSE);
    const theirs = await w.upload('bora.apk', BORA);
    for (const who of [AYSE, ADMIN]) {
      const items = (await w.call('GET', '/api/test-apps', web(who))).json().items as object[];
      expect(items).toHaveLength(2);
      expect(items.every((item) => !('canDelete' in item))).toBe(true);
    }
    expect([mine, theirs]).toHaveLength(2);
  });

  it('without the setting anybody deletes anybody’s, as before', async () => {
    const w = await world(false);
    const theirs = await w.upload('bora.apk', BORA);
    expect((await w.call('DELETE', `/api/test-apps/${theirs}`, web(AYSE))).statusCode).toBe(204);
    expect(w.lines.filter((line) => String(line.event ?? '').startsWith('role.'))).toEqual([]);
  });
});
