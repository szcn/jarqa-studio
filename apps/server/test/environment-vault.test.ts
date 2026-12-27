/**
 * K-320 (FAZ 8 S11): the environment's own vault. A value goes in once over the API, never comes
 * back out (names only), never reaches events or SQLite, and every run against the environment
 * starts with it, so an agent uses `{{secret:NAME}}` without asking. Synthetic values only.
 */
import { describe, expect, it } from 'vitest';
import { MemoryJiraSecrets } from '../../../tests/fixtures/jira-mock/secrets.ts';
import { EnvironmentSecrets } from '../src/execution/environment-secrets.ts';
import {
  ENVIRONMENT_VAULT_CONTRIBUTOR_ID,
  environmentVaultContributor,
} from '../src/execution/environment-vault-context.ts';
import type { EnvironmentService } from '../src/execution/environments.ts';
import { CASE, rig } from './execution-fakes.ts';

const VALUE = 'Vault-Synth-91';

async function setup() {
  const store = new MemoryJiraSecrets();
  const r = await rig({ environmentSecrets: store });
  const env = r.execution.environments.list()[0]!;
  return { r, store, env, origin: {} };
}

describe('K-320: environment vault', () => {
  it('stores a value, lists only names, and never echoes it', async () => {
    const { r, store, env, origin } = await setup();
    expect(r.app.studio.agents.context.size).toBe(0);
    const put = await r.app.inject({
      method: 'PUT',
      url: `/api/environments/${env.id}/secrets/portal_admin`,
      headers: origin,
      payload: { value: VALUE },
    });
    expect(put.statusCode).toBe(204);
    expect(put.body).toBe('');
    const list = await r.app.inject({
      method: 'GET',
      url: `/api/environments/${env.id}/secrets`,
      headers: origin,
    });
    expect(list.json()).toEqual({ names: ['portal_admin'] });
    expect(list.body).not.toContain(VALUE);
    // The value is in the secret store only.
    expect([...store.values.values()]).toContain(VALUE);
    expect(JSON.stringify(r.events)).not.toContain(VALUE);
    const sqlite = r.app.studio.database.sqlite;
    for (const { name } of sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as { name: string }[])
      expect(JSON.stringify(sqlite.prepare(`SELECT * FROM "${name}"`).all())).not.toContain(VALUE);
    // The agents now hear about the vault (names only).
    expect(r.app.studio.agents.context.ids()).toContain(ENVIRONMENT_VAULT_CONTRIBUTOR_ID);
  });

  it('the context block names the secrets, the API origins and the sign-in origin (#458)', async () => {
    const secrets = new EnvironmentSecrets(new MemoryJiraSecrets());
    const environment = {
      id: 'e1',
      name: 'Portal test',
      baseUrl: 'https://app.example.test',
      extraOrigins: ['https://sso.example.test', 'https://api.example.test'],
      authOrigins: ['https://sso.example.test'],
    };
    await secrets.set('e1', 'portal_admin', VALUE);
    const contributor = environmentVaultContributor(
      { list: () => [environment] } as unknown as EnvironmentService,
      secrets,
    );
    const [block] = await contributor.contribute(
      {} as Parameters<typeof contributor.contribute>[0],
      new AbortController().signal,
    );
    expect(block?.text).toContain('{{secret:portal_admin}}');
    expect(block?.text).toContain('kimlik `e1`'); // #491: graph data scopes take the id
    expect(block?.text).toContain('ek kökenler (API vb.): https://api.example.test');
    expect(block?.text).toContain('giriş (kimlik sağlayıcı) kökenleri: https://sso.example.test');
    expect(block?.text).not.toContain(VALUE);
  });

  it('K-327: a user name entry is shown in clear, paired with its password reference', async () => {
    const secrets = new EnvironmentSecrets(new MemoryJiraSecrets());
    const environment = {
      id: 'e1',
      name: 'Portal test',
      baseUrl: 'https://app.example.test',
      extraOrigins: [],
      authOrigins: [],
    };
    await secrets.set('e1', 'portal_admin', VALUE);
    await secrets.set('e1', 'portal_admin_user', 'synth.admin@example.test');
    await secrets.set('e1', 'portal_desk_agent', 'Vault-Synth-92');
    await secrets.set('e1', 'portal_desk_agent_user', 'synth.desk');
    await secrets.set('e1', 'api_token', 'Vault-Synth-93');
    const contributor = environmentVaultContributor(
      { list: () => [environment] } as unknown as EnvironmentService,
      secrets,
    );
    const [block] = await contributor.contribute(
      {} as Parameters<typeof contributor.contribute>[0],
      new AbortController().signal,
    );
    const text = block?.text ?? '';
    expect(text).toContain(
      'portal_admin: kullanıcı adı `synth.admin@example.test`, parola `{{secret:portal_admin}}`',
    );
    expect(text).toContain(
      'portal_desk_agent: kullanıcı adı `synth.desk`, parola `{{secret:portal_desk_agent}}`',
    );
    // An unpaired secret is still listed by reference; no password value ever appears.
    expect(text).toContain('`{{secret:api_token}}`');
    for (const value of [VALUE, 'Vault-Synth-92', 'Vault-Synth-93'])
      expect(text).not.toContain(value);
    expect([...(await secrets.publicValues('e1')).keys()]).toEqual([
      'portal_admin_user',
      'portal_desk_agent_user',
    ]);
  });

  it('refuses a bad name and an unknown environment; delete removes the entry', async () => {
    const { r, store, env, origin } = await setup();
    const bad = await r.app.inject({
      method: 'PUT',
      url: `/api/environments/${env.id}/secrets/1bad-name`,
      headers: origin,
      payload: { value: VALUE },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.body).not.toContain(VALUE);
    const unknown = await r.app.inject({
      method: 'PUT',
      url: `/api/environments/00000000-0000-4000-8000-000000000000/secrets/x`,
      headers: origin,
      payload: { value: VALUE },
    });
    expect(unknown.statusCode).toBe(404);
    await r.app.inject({
      method: 'PUT',
      url: `/api/environments/${env.id}/secrets/x`,
      headers: origin,
      payload: { value: VALUE },
    });
    const del = await r.app.inject({
      method: 'DELETE',
      url: `/api/environments/${env.id}/secrets/x`,
      headers: origin,
    });
    expect(del.statusCode).toBe(204);
    expect([...store.values.values()]).not.toContain(VALUE);
    const again = await r.app.inject({
      method: 'DELETE',
      url: `/api/environments/${env.id}/secrets/x`,
      headers: origin,
    });
    expect(again.statusCode).toBe(404);
  });

  it('a run against the environment starts with the vault; recordings keep the reference', async () => {
    const { r, env, origin } = await setup();
    await r.app.inject({
      method: 'PUT',
      url: `/api/environments/${env.id}/secrets/portal_admin`,
      headers: origin,
      payload: { value: VALUE },
    });
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    await r.tools.open(runId, '/login', caller);
    r.browser.onRead = (_target, what, name) =>
      what === 'state' && name === 'type' ? 'password' : 'x';
    const filled = await r.tools.act(
      runId,
      {
        action: 'fill',
        target: { locator: { label: 'Parola' } },
        value: '{{secret:portal_admin}}',
      },
      caller,
    );
    expect(filled.step.action).toMatchObject({ spec: { value: '{{secret:portal_admin}}' } });
    // The browser got the real value; nothing recorded carries it.
    expect(r.browser.sessions[0]?.typed).toEqual([VALUE]);
    expect(JSON.stringify(r.events)).not.toContain(VALUE);
    expect(JSON.stringify(r.execution.runs.detail(runId))).not.toContain(VALUE);
  });

  it('removing the environment removes its vault', async () => {
    const { r, store, env, origin } = await setup();
    await r.app.inject({
      method: 'PUT',
      url: `/api/environments/${env.id}/secrets/portal_admin`,
      headers: origin,
      payload: { value: VALUE },
    });
    const del = await r.app.inject({
      method: 'DELETE',
      url: `/api/environments/${env.id}`,
      headers: origin,
    });
    expect(del.statusCode).toBe(204);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store.values.size).toBe(0);
  });
});
