import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { KeychainJiraSecrets } from '../src/jira/credentials.ts';
import {
  EncryptedFileBackend,
  SecretKeyError,
  secretStoreFile,
  takeSecretKey,
} from '../src/secrets/backend.ts';

const dirs: string[] = [];
const dir = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), 'k342-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const KEY = Buffer.alloc(32, 7);
const VALUE = 'Parola-ğüş-1234567890';

describe('K-342: encrypted file secret backend', () => {
  it('keeps a value across restarts and never writes it in clear', async () => {
    const file = secretStoreFile(dir());
    const first = new EncryptedFileBackend({ file, key: KEY });
    await first.entry('env-e1-s-password').set(VALUE);
    expect(await first.entry('env-e1-s-password').has()).toBe(true);

    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain(VALUE);
    expect(raw).not.toContain(Buffer.from(VALUE).toString('base64url'));
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const second = new EncryptedFileBackend({ file, key: KEY });
    expect(await second.entry('env-e1-s-password').get()).toBe(VALUE);
    await second.entry('env-e1-s-password').delete();
    expect(
      await new EncryptedFileBackend({ file, key: KEY }).entry('env-e1-s-password').get(),
    ).toBe(null);
  });

  it('refuses to start with another key and leaves the file as it was', async () => {
    const file = secretStoreFile(dir());
    await new EncryptedFileBackend({ file, key: KEY }).entry('a').set(VALUE);
    const before = readFileSync(file, 'utf8');
    expect(() => new EncryptedFileBackend({ file, key: Buffer.alloc(32, 8) })).toThrow(
      SecretKeyError,
    );
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('an entry moved under another name does not open', async () => {
    const file = secretStoreFile(dir());
    const backend = new EncryptedFileBackend({ file, key: KEY });
    await backend.entry('a').set(VALUE);
    const body = JSON.parse(readFileSync(file, 'utf8')) as { entries: Record<string, string> };
    body.entries.b = body.entries.a!;
    writeFileSync(file, JSON.stringify(body));
    const reopened = new EncryptedFileBackend({ file, key: KEY });
    expect(await reopened.entry('a').get()).toBe(VALUE);
    expect(await reopened.entry('b').get()).toBe(null);
  });

  it('rejects unsafe account names', () => {
    const backend = new EncryptedFileBackend({ file: secretStoreFile(dir()), key: KEY });
    expect(() => backend.entry('../x')).toThrow();
    expect(() => backend.entry('.key-check')).toThrow();
  });

  it('carries the chunked keyed store (long values, #496)', async () => {
    const backend = new EncryptedFileBackend({ file: secretStoreFile(dir()), key: KEY });
    const keyed = new KeychainJiraSecrets((account) => backend.entry(account));
    expect(keyed.available).toBe(true);
    const long = 'x'.repeat(1500);
    await keyed.set('mcp-c1-s-token', long);
    expect(await keyed.get('mcp-c1-s-token')).toBe(long);
    await keyed.delete('mcp-c1-s-token');
    expect(await keyed.get('mcp-c1-s-token')).toBe(null);
  });

  it('takes the key from the environment once and removes it', () => {
    const env: NodeJS.ProcessEnv = { STUDIO_SECRET_KEY: 'ab'.repeat(32) };
    expect(takeSecretKey(env)).toEqual(Buffer.alloc(32, 0xab));
    expect(env.STUDIO_SECRET_KEY).toBeUndefined();
    expect(takeSecretKey({ STUDIO_SECRET_KEY: KEY.toString('base64') })).toEqual(KEY);
    expect(() => takeSecretKey({})).toThrow(SecretKeyError);
    expect(() => takeSecretKey({ STUDIO_SECRET_KEY: 'short' })).toThrow(SecretKeyError);
  });

  it('configuration: keychain by default, file on request', () => {
    expect(loadConfig({}).secretStore).toBeUndefined();
    expect(loadConfig({ STUDIO_SECRET_STORE: 'file' }).secretStore).toBe('file');
  });
});

describe('K-342: bin/hindsight-ara without a keychain', () => {
  it('asks Studio with the run token and never mentions the keychain', async () => {
    const { hindsightHelper, SKILL_KNOWLEDGE_PATH, SKILL_TOKEN_HEADER } =
      await import('../src/agents/skill-workspace.ts');
    const local = hindsightHelper('http://127.0.0.1:8929', 'jqs');
    expect(local).toContain('find-generic-password');
    const proxied = hindsightHelper('http://127.0.0.1:8929', 'jqs', {
      url: 'http://127.0.0.1:8901',
      token: 'tok-123',
    });
    expect(proxied).not.toContain('find-generic-password');
    expect(proxied).not.toContain('execFileSync(');
    expect(proxied).not.toContain('key()');
    expect(proxied).not.toContain('8929');
    expect(proxied).toContain(`"http://127.0.0.1:8901${SKILL_KNOWLEDGE_PATH}"`);
    expect(proxied).toContain(`"${SKILL_TOKEN_HEADER}": TOKEN`);
    expect(proxied).toContain('const TOKEN = "tok-123";');
    // Still a script Node accepts.
    const { Script } = await import('node:vm');
    expect(() => new Script(proxied.replace(/^#!.*\n/, ''))).not.toThrow();
  });

  it('the route answers only a live run token, and forwards with the stored key', async () => {
    const { createServer } = await import('node:http');
    const { default: Fastify } = await import('fastify');
    const { registerSkillKnowledgeRoutes } = await import('../src/routes/skill-knowledge.ts');
    const { errorHandler } = await import('../src/errors.ts');
    const seen: { url: string; auth: string | undefined; body: string }[] = [];
    const upstream = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        seen.push({ url: req.url ?? '', auth: req.headers.authorization, body });
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify(
            req.method === 'GET' ? { banks: [{ bank_id: 'jqs-a' }] } : { results: [] },
          ),
        );
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const address = upstream.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const app = Fastify();
    app.setErrorHandler(errorHandler);
    registerSkillKnowledgeRoutes(app, {
      origin: `http://127.0.0.1:${port}`,
      apiKey: async () => 'synthetic-knowledge-key',
      tokenLive: (token) => token === 'live',
    });
    try {
      const base = '/api/skill-mode/knowledge/v1/default/banks';
      expect((await app.inject({ method: 'GET', url: base })).statusCode).toBe(403);
      expect(
        (await app.inject({ method: 'GET', url: base, headers: { 'x-studio-skill-token': 'old' } }))
          .statusCode,
      ).toBe(403);
      const banks = await app.inject({
        method: 'GET',
        url: base,
        headers: { 'x-studio-skill-token': 'live' },
      });
      expect(banks.json()).toEqual({ banks: [{ bank_id: 'jqs-a' }] });
      expect(banks.body).not.toContain('synthetic-knowledge-key');
      const recall = await app.inject({
        method: 'POST',
        url: `${base}/jqs-a/memories/recall`,
        headers: { 'x-studio-skill-token': 'live', 'content-type': 'application/json' },
        payload: { query: 'ilan', budget: 'mid', max_tokens: 2048 },
      });
      expect(recall.statusCode).toBe(200);
      expect(seen.map((s) => s.url)).toEqual([
        '/v1/default/banks?limit=500',
        '/v1/default/banks/jqs-a/memories/recall',
      ]);
      expect(seen.every((s) => s.auth === 'Bearer synthetic-knowledge-key')).toBe(true);
      // Nothing but the helper's two calls exists.
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `${base}/jqs-a/memories`,
            headers: { 'x-studio-skill-token': 'live', 'content-type': 'application/json' },
            payload: { items: [] },
          })
        ).statusCode,
      ).toBe(404);
    } finally {
      await app.close();
      await new Promise((resolve) => upstream.close(resolve));
    }
  });
});
