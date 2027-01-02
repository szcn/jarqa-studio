/**
 * K-469 (son inceleme, dış kapı + MCP). 3: birleşik raporun genel kararı raporun karar kümesini
 * (`verdict`) tanır. 4: başlığa yazılamayan kimlikle gelen kişiye araç "Studio'ya ulaşılamadı" demez,
 * nedeni söyler. Sahte Studio; bütün değerler sentetiktir.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { overallVerdict, type Json } from '../src/findings.js';

describe('K-469: birleşik raporun genel kararı', () => {
  const one = (result: string) => overallVerdict([{ result, final: true }]);

  it('teknik hatayla biten koşu başarısızdır (tek koşudaki tonla aynı)', () => {
    expect(one('technical_error')).toBe('failed');
    expect(
      overallVerdict([
        { result: 'passed', final: true },
        { result: 'technical_error', final: true },
      ]),
    ).toBe('failed');
  });

  it('iptal ve test yok uyarıdır; geçti de kaldı da denmez', () => {
    for (const result of ['cancelled', 'no_tests', 'blocked', 'inconclusive'])
      expect(one(result), result).toBe('unverified');
    expect(one('passed')).toBe('passed');
    expect(one('failed')).toBe('failed');
  });
});

describe('K-469: başlığa yazılamayan kimlik', () => {
  const TOKEN = 'test-ana-belirtec-0123456789abcdef';
  const SECRET = 'test-ortak-sir-0123456789abcdef';
  const KEY = 'jsa_' + 'S'.repeat(43);
  let identity = '';
  let seen: string[] = [];
  const servers: Server[] = [];
  let base = '';

  const listen = async (server: Server): Promise<string> => {
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  beforeAll(async () => {
    const studio = createServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://x').pathname;
      seen.push(p);
      const json = (body: unknown, status = 200) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (p === '/api/external/person') return json({ identity, name: 'Kişi' });
      if (p === '/api/me')
        return json({
          identity: { present: true },
          provider: { account: { state: 'connected', expiresAt: '2027-12-27T00:00:00.000Z' } },
        });
      if (p === '/api/environments') return json({ items: [] });
      json({ error: { message: 'yok' } }, 404);
    });
    base = await listen(
      createServer(
        createApp({
          studioBase: await listen(studio),
          token: TOKEN,
          timeoutMs: 5000,
          publicBase: 'https://studio.ornek.invalid/mcp',
          basePath: '/mcp',
          linkTtlSec: 3600,
          mediaTtlSec: 3600,
          studioPublicUrl: 'https://studio.ornek.invalid',
          identitySecret: SECRET,
        }),
      ),
    );
  });
  afterAll(async () => {
    for (const server of servers) await new Promise((r) => server.close(r));
  });
  beforeEach(() => {
    seen = [];
  });

  async function rpc(method: string, params: Json): Promise<{ status: number; body: Json }> {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${KEY}`,
        'x-studio-person': 'ayse@example.test',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params }),
    });
    const raw = await res.text();
    const line = /^data: (.*)$/m.exec(raw);
    return { status: res.status, body: JSON.parse(line ? line[1]! : raw) as Json };
  }

  it('araç nedeni söyler; Studio’ya o kişi adına istek gitmez', async () => {
    identity = 'ayşe@example.test';
    for (const name of ['list_environments', 'connect_claude_account']) {
      const { status, body } = await rpc('tools/call', { name, arguments: {} });
      expect(status, name).toBe(200);
      const text = String(body.result.content[0].text);
      expect(body.result.isError, name).toBe(true);
      expect(text, name).not.toMatch(/ulaşılamadı/i);
      expect(text, name).toContain('e-posta');
      expect(body.result.structuredContent, name).toMatchObject({ code: 'person_unusable' });
    }
    expect(seen.filter((p) => p !== '/api/external/person')).toEqual([]);
    // Kişi gerektirmeyen istek yine yanıtlanır: araçlar herkese aynıdır.
    expect((await rpc('tools/list', {})).body.result.tools.length).toBeGreaterThan(0);
  });

  it('başlığa yazılabilen kimlik eskisi gibi çalışır', async () => {
    identity = 'ayse@example.test';
    const { body } = await rpc('tools/call', { name: 'list_environments', arguments: {} });
    expect(body.result.isError, String(body.result.content[0].text)).not.toBe(true);
    expect(seen).toContain('/api/environments');
  });
});
