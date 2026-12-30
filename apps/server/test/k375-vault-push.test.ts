/**
 * K-375: the client side of the administrator key: `scripts/vault-push.ts`'s logic, against a
 * real (in-process) shared installation. A dry run changes nothing; no line it prints carries a
 * value. Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import { parseEntries, parseNames, pushVault, remoteProblem } from '../src/secrets/vault-push.ts';
import { startApp } from './helpers.ts';

const ADMIN = 'sahip@example.test';
const web = { 'x-forwarded-email': ADMIN };
const SECRET = 'parola-7c1e-cok-gizli';

async function world() {
  const { app } = await startApp({
    config: { deployment: 'pod', identityHeader: 'x-forwarded-email', admins: [ADMIN] },
  });
  const environment = async (name: string, kind: string) =>
    (
      await app.inject({
        method: 'POST',
        url: '/api/environments',
        headers: web,
        payload: {
          name,
          baseUrl: 'https://' + name + '.example.test',
          extraOrigins: [],
          kind,
          allowWrites: false,
        },
      })
    ).json().id as string;
  const test = await environment('test-ortami', 'test');
  const live = await environment('canli', 'production');
  const key = (
    await app.inject({
      method: 'POST',
      url: '/api/me/admin-keys',
      headers: web,
      payload: { scope: 'vault:write', days: 7 },
    })
  ).json().key as string;
  // The script's fetch, answered by the app itself.
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const answer = await app.inject({
      method: (init?.method ?? 'GET') as 'GET',
      url: url.pathname,
      headers: init?.headers as Record<string, string>,
      ...(init?.body !== undefined && init.body !== null ? { payload: String(init.body) } : {}),
    });
    return new Response(answer.statusCode === 204 ? null : answer.body, {
      status: answer.statusCode,
    });
  }) as typeof fetch;
  const run = async (
    entries: Record<string, string>,
    flags: {
      write?: boolean;
      overwrite?: boolean;
      onlyNew?: boolean;
      environment?: string;
      key?: string;
    } = {},
  ) => {
    const lines: string[] = [];
    const exit = await pushVault({
      url: new URL('https://studio.example.test'),
      key: flags.key ?? key,
      environment: flags.environment ?? 'test-ortami',
      entries: new Map(Object.entries(entries)),
      write: flags.write ?? false,
      overwrite: flags.overwrite ?? false,
      onlyNew: flags.onlyNew ?? false,
      fetch: fetcher,
      out: (line) => lines.push(line),
    });
    return { exit, text: lines.join('\n') };
  };
  const names = (id = test) => app.studio.execution.secrets!.names(id);
  const values = (id = test) => app.studio.execution.secrets!.values(id);
  return { run, names, values, test, live };
}

describe('K-375: vault-push', () => {
  it('a dry run lists names and writes nothing; no line carries a value', async () => {
    const w = await world();
    const dry = await w.run({ ilan_hesap: SECRET, ilan_hesap_user: 'kisi@example.test' });
    expect(dry.exit).toBe(0);
    expect(dry.text).toContain('ilan_hesap');
    expect(dry.text).toContain('ilan_hesap_user');
    expect(dry.text).toContain('KURU KOŞU');
    expect(dry.text).not.toContain(SECRET);
    expect(dry.text).not.toContain('kisi@example.test');
    expect(await w.names()).toEqual([]);
  });

  it('writes; an existing name is not replaced unless asked', async () => {
    const w = await world();
    const first = await w.run({ ilan_hesap: SECRET }, { write: true });
    expect(first.exit, first.text).toBe(0);
    expect(first.text).not.toContain(SECRET);
    expect((await w.values()).get('ilan_hesap')).toBe(SECRET);

    const again = await w.run(
      { ilan_hesap: 'baska-' + SECRET, yeni_hesap: SECRET },
      { write: true },
    );
    expect(again.exit).toBe(1);
    expect(again.text).toContain('ilan_hesap');
    expect((await w.values()).get('ilan_hesap')).toBe(SECRET);
    expect(await w.names()).toEqual(['ilan_hesap']);

    const onlyNew = await w.run(
      { ilan_hesap: 'baska-' + SECRET, yeni_hesap: SECRET },
      { write: true, onlyNew: true },
    );
    expect(onlyNew.exit, onlyNew.text).toBe(0);
    expect((await w.values()).get('ilan_hesap')).toBe(SECRET);
    expect(await w.names()).toEqual(['ilan_hesap', 'yeni_hesap']);

    const replaced = await w.run(
      { ilan_hesap: 'baska-' + SECRET },
      { write: true, overwrite: true },
    );
    expect(replaced.exit, replaced.text).toBe(0);
    expect((await w.values()).get('ilan_hesap')).toBe('baska-' + SECRET);
    expect(replaced.text).not.toContain(SECRET);
  });

  it('stops before writing: unknown environment, production, wrong key, bad name', async () => {
    const w = await world();
    expect((await w.run({ a: SECRET }, { write: true, environment: 'yok-boyle' })).exit).toBe(1);
    const live = await w.run({ a: SECRET }, { write: true, environment: 'canli' });
    expect(live.exit).toBe(1);
    expect(await w.names(w.live)).toEqual([]);
    const wrong = await w.run({ a: SECRET }, { write: true, key: 'jsa_' + 'A'.repeat(43) });
    expect(wrong.exit).toBe(1);
    expect(wrong.text).not.toContain('jsa_');
    expect((await w.run({ '1kotu': SECRET }, { write: true })).exit).toBe(1);
    expect((await w.run({}, { write: true })).exit).toBe(1);
    // Longer than the server takes: stopped before the first entry is written, not midway.
    expect((await w.run({ iyi: SECRET, uzun: 'x'.repeat(501) }, { write: true })).exit).toBe(1);
    expect(await w.names()).toEqual([]);
  });

  it('reads its files and refuses an address that is not https', () => {
    expect([...parseEntries('# hesaplar\nilan_hesap=a=b c\n\n ilan_user = kisi \r\n')]).toEqual([
      ['ilan_hesap', 'a=b c'],
      ['ilan_user', 'kisi'],
    ]);
    expect(() => parseEntries('satir-esittir-yok')).toThrow();
    expect(() => parseEntries('a=1\na=2')).toThrow();
    // A wrapped value is not a name, and no part of the line is repeated in the error.
    expect(() => parseEntries('p4ss+parca=kalan')).toThrow(/^1\. satır/);
    try {
      parseEntries('iyi=1\np4ss+parca=kalan');
    } catch (error) {
      expect(String(error)).not.toContain('p4ss');
    }
    expect(parseNames('# adlar\nilan_hesap\n\nilan_user\n')).toEqual(['ilan_hesap', 'ilan_user']);
    expect(remoteProblem(new URL('https://studio.example.test'))).toBeNull();
    expect(remoteProblem(new URL('http://127.0.0.1:8919'))).toBeNull();
    expect(remoteProblem(new URL('http://studio.example.test'))).not.toBeNull();
    expect(remoteProblem(new URL('https://kisi:parola@studio.example.test'))).not.toBeNull();
  });
});
