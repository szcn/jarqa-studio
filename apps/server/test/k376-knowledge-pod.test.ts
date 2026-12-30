/**
 * K-376: on a shared installation the knowledge service is another workload of the cluster. Its
 * key comes from the environment (the cluster's secret) and its address may be a service name
 * inside the cluster. Locally both rules stay as they were: keychain only, loopback only.
 */
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.ts';
import { HindsightClient, KnowledgeServiceError } from '../src/knowledge/hindsight.ts';
import { knowledgeKeyEntry } from '../src/knowledge/index.ts';
import { claudeEnvironment } from '../src/providers/claude-code.ts';

const KEY = 'kume-bilgi-anahtari-0123456789';
const POD = { STUDIO_DEPLOYMENT: 'pod' };
const withUrl = (url: string, pod = true) =>
  loadConfig({ ...(pod ? POD : {}), STUDIO_KNOWLEDGE_ENABLED: '1', STUDIO_KNOWLEDGE_URL: url });

describe('K-376: the key from the environment (pod only)', () => {
  it('locally the variable is still refused', () => {
    expect(() => loadConfig({ STUDIO_KNOWLEDGE_API_KEY: KEY })).toThrow(ConfigError);
  });

  it('in a pod it is taken, trimmed, and removed from the environment it came from', () => {
    const env: Record<string, string | undefined> = {
      ...POD,
      STUDIO_KNOWLEDGE_API_KEY: '  ' + KEY + ' \n',
    };
    const config = loadConfig(env);
    expect(config.knowledgeApiKey).toBe(KEY);
    // What a child process would inherit no longer has it.
    expect('STUDIO_KNOWLEDGE_API_KEY' in env).toBe(false);
    // And a dump of the configuration does not carry it.
    expect(JSON.stringify(config)).not.toContain(KEY);
    expect(Object.keys(config)).not.toContain('knowledgeApiKey');
  });

  it('a key that is too short (or empty) stops the start, and the message does not repeat it', () => {
    // (An empty value counts as unset, as for every variable.)
    expect(loadConfig({ ...POD, STUDIO_KNOWLEDGE_API_KEY: '   ' }).knowledgeApiKey).toBeUndefined();
    for (const bad of ['kisa-anahtar']) {
      let message = '';
      try {
        loadConfig({ ...POD, STUDIO_KNOWLEDGE_API_KEY: bad });
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        message = String(error);
      }
      expect(message).toContain('STUDIO_KNOWLEDGE_API_KEY');
      if (bad.trim() !== '') expect(message).not.toContain(bad.trim());
    }
  });

  it('without the variable nothing changes: the key is read from the vault', () => {
    expect(loadConfig(POD).knowledgeApiKey).toBeUndefined();
  });

  it('the environment key comes before the vault entry; the vault entry is still the fallback', async () => {
    const vault = { get: async () => 'kasadaki-anahtar-0123456789' };
    expect(await knowledgeKeyEntry(KEY, vault).get()).toBe(KEY);
    expect(await knowledgeKeyEntry(undefined, vault).get()).toBe('kasadaki-anahtar-0123456789');
  });

  it('it never reaches what an agent, a skill script or an MCP child is started with', () => {
    const child = claudeEnvironment(
      { PATH: '/bin', STUDIO_KNOWLEDGE_API_KEY: KEY, STUDIO_SECRET_KEY: 'x' },
      '0',
    );
    expect(JSON.stringify(child)).not.toContain(KEY);
    expect(child.PATH).toBe('/bin');
  });
});

describe('K-376: what the service is asked with', () => {
  const client = (key: string | undefined, seen: string[], status = 200) =>
    new HindsightClient({
      url: 'http://hindsight:8888',
      clusterInternal: true,
      apiKey: () =>
        knowledgeKeyEntry(key, { get: async () => 'kasadaki-anahtar-0123456789' }).get(),
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        seen.push(String(input) + ' ' + String(new Headers(init?.headers).get('authorization')));
        return new Response(status === 200 ? '{"banks":[]}' : '{"detail":"no"}', { status });
      }) as typeof fetch,
    });

  it('the environment key is the bearer of a request to the service name; else the vault key', async () => {
    const seen: string[] = [];
    await client(KEY, seen).listBanks();
    expect(seen).toEqual(['http://hindsight:8888/v1/default/banks?limit=500 Bearer ' + KEY]);
    const fromVault: string[] = [];
    await client(undefined, fromVault).listBanks();
    expect(fromVault[0]).toContain('Bearer kasadaki-anahtar-0123456789');
  });

  it('the client itself keeps the rule: a service name only on a shared installation', () => {
    const make = (url: string, clusterInternal: boolean) =>
      new HindsightClient({ url, clusterInternal, apiKey: async () => KEY });
    expect(() => make('http://hindsight:8888', false)).toThrow();
    expect(() => make('http://bilgi.example.test', true)).toThrow();
    expect(() => make('http://10.0.0.5:8888', true)).toThrow();
    expect(() => make('https://bilgi.example.test', true)).not.toThrow();
    expect(() => make('http://127.0.0.1:8928', false)).not.toThrow();
  });

  it('a key the service refuses is named as that, without the key', async () => {
    const seen: string[] = [];
    const error = await client(KEY, seen, 401)
      .listBanks()
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(KnowledgeServiceError);
    expect((error as KnowledgeServiceError).code).toBe('knowledge_auth');
    expect(String(error) + JSON.stringify(error)).not.toContain(KEY);
    // Asked twice: a rotated key is read again once, then the refusal stands.
    expect(seen).toHaveLength(2);
  });
});

describe('K-376: the address', () => {
  it('locally: loopback only, as before', () => {
    expect(withUrl('http://127.0.0.1:8928', false).knowledge?.url).toBe('http://127.0.0.1:8928');
    for (const bad of [
      'http://hindsight:8888',
      'http://hindsight.studio.svc:8888',
      'https://bilgi.example.test',
    ])
      expect(() => withUrl(bad, false), bad).toThrow(ConfigError);
  });

  it('in a pod: plain http to the loopback, a dotless service name, or a cluster-internal name', () => {
    for (const ok of [
      'http://127.0.0.1:8928',
      'http://localhost:8928',
      'http://hindsight:8888',
      'http://hindsight.studio.svc:8888',
      'http://hindsight.studio.svc.cluster.local:8888',
      'https://bilgi.example.test',
      'https://10.0.0.5:8443',
    ])
      expect(withUrl(ok).knowledge?.url, ok).toBe(ok);
  });

  it('in a pod: any other name or address only over https; nothing but an origin', () => {
    for (const bad of [
      'http://bilgi.example.test',
      'http://bilgi.example.test:8888',
      'http://10.0.0.5:8888',
      'http://[fd00::1]:8888',
      'http://hindsight.svc.example.test:8888',
      'http://hindsight.studio.svc.cluster.local.example.test',
      'http://svc.cluster.local.',
      'http://kisi:parola@hindsight:8888',
      'http://hindsight:8888/v1',
      'http://hindsight:8888/?a=1',
      'ftp://hindsight:8888',
      'hindsight:8888',
    ])
      expect(() => withUrl(bad), bad).toThrow(ConfigError);
  });
});
