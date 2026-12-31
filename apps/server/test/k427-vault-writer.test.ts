/**
 * K-427 (#460): where a shared installation names administrators, only they write to an
 * environment's vault or delete from it. Everybody else sees the names, and their runs use the
 * entries. An installation without administrators and a local one work as before. Synthetic data.
 */
import { describe, expect, it } from 'vitest';
import { mayWriteVault } from '../src/identity/actor.ts';
import { startApp } from './helpers.ts';

const ADMIN = 'sahip@example.test';
const AYSE = 'ayse@example.test';
const VALUE = 'uydurma-parola-7c21';
const SECRET = 'kume-mcp-ortak-sirri-0123456789';
const web = (who: string) => ({ 'x-forwarded-email': who });

async function world(admins?: string[], pod = true) {
  const { app } = await startApp({
    config: pod
      ? {
          deployment: 'pod',
          identityHeader: 'x-forwarded-email',
          delegateSecret: SECRET,
          ...(admins !== undefined ? { admins } : {}),
        }
      : {},
  });
  const call = (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    headers: Record<string, string> = {},
    payload?: object,
  ) => app.inject({ method, url, headers, ...(payload !== undefined ? { payload } : {}) });
  const made = await call('POST', '/api/environments', pod ? web(ADMIN) : {}, {
    name: 'Test sitesi',
    baseUrl: 'https://site.example.test',
    extraOrigins: [],
    kind: 'test',
    allowWrites: false,
  });
  expect(made.statusCode, made.body).toBe(201);
  return { app, call, vault: `/api/environments/${made.json().id as string}/secrets` };
}

describe('K-427: who writes to an environment vault', () => {
  it('an administrator does; anybody else is refused, and nothing changes', async () => {
    const { app, call, vault } = await world([ADMIN]);
    expect((await call('PUT', `${vault}/uye_a`, web(ADMIN), { value: VALUE })).statusCode).toBe(
      204,
    );

    const written = await call('PUT', `${vault}/uye_a`, web(AYSE), { value: 'baska-deger-55' });
    expect(written.statusCode).toBe(403);
    expect(written.json().error.message).toBe('Ortam kasasına yalnız yönetici yazar.');
    expect(written.body).not.toContain('baska-deger-55');
    expect((await call('PUT', `${vault}/yeni`, web(AYSE), { value: VALUE })).statusCode).toBe(403);
    expect((await call('DELETE', `${vault}/uye_a`, web(AYSE))).statusCode).toBe(403);
    // Said the same for an entry that is not there: a refusal tells nothing about the vault.
    expect((await call('DELETE', `${vault}/yok`, web(AYSE))).statusCode).toBe(403);

    // The names stay readable, and the value a run gets is the administrator's.
    const names = await call('GET', vault, web(AYSE));
    expect(names.json()).toEqual({ names: ['uye_a'] });
    const id = vault.split('/')[3]!;
    expect((await app.studio.execution.secrets!.values(id)).get('uye_a')).toBe(VALUE);

    expect((await call('DELETE', `${vault}/uye_a`, web(ADMIN))).statusCode).toBe(204);
  });

  it('the same administrator through the MCP server is not one', async () => {
    const { call, vault } = await world([ADMIN]);
    const viaMcp = { 'x-studio-delegate-secret': SECRET, 'x-studio-delegate-user': ADMIN };
    expect((await call('PUT', `${vault}/uye_a`, viaMcp, { value: VALUE })).statusCode).toBe(403);
    expect((await call('GET', vault, web(ADMIN))).json()).toEqual({ names: [] });
  });

  it('no administrator is named, or the installation is local: as before', async () => {
    const shared = await world();
    expect(
      (await shared.call('PUT', `${shared.vault}/uye_a`, web(AYSE), { value: VALUE })).statusCode,
    ).toBe(204);
    const local = await world(undefined, false);
    expect((await local.call('PUT', `${local.vault}/uye_a`, {}, { value: VALUE })).statusCode).toBe(
      204,
    );
    expect((await local.call('DELETE', `${local.vault}/uye_a`)).statusCode).toBe(204);
  });

  it('the page is told who may not, and nothing else about the person', async () => {
    const { call } = await world([ADMIN]);
    const ayse = (await call('GET', '/api/me', web(AYSE))).json();
    expect(ayse.capabilities.vaultWrite).toBe(false);
    expect(Object.keys(ayse.identity.user).sort()).toEqual(['id', 'name']);
    const admin = (await call('GET', '/api/me', web(ADMIN))).json();
    expect(admin.capabilities).not.toHaveProperty('vaultWrite');
    expect(Object.keys(admin.identity.user).sort()).toEqual(['admin', 'id', 'name']);
    const local = await world(undefined, false);
    expect((await local.call('GET', '/api/me')).json().capabilities).not.toHaveProperty(
      'vaultWrite',
    );
  });

  it('the rule itself', () => {
    const person = { id: 'u-1', name: 'Kişi' };
    expect(mayWriteVault(null)).toBe(true);
    expect(mayWriteVault(person)).toBe(true);
    expect(mayWriteVault({ ...person, admin: true })).toBe(true);
    expect(mayWriteVault({ ...person, vaultReadOnly: true })).toBe(false);
    expect(mayWriteVault({ ...person, restricted: true })).toBe(false);
  });
});
