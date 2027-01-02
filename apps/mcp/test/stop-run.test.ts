/** stop_run: konuşmanın süren yanıtını durdurur; koşu kimliğinden konuşmayı bulur. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { Json } from '../src/findings.js';

const TOKEN = 'test-ana-belirtec-0123456789abcdef';
const cancelled: string[] = [];
let studio: Server;
let mcp: Server;
let base = '';

beforeAll(async () => {
  studio = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/api/test-runs/r1') return json({ id: 'r1', conversationId: 'c1' });
    if (url.pathname === '/api/test-runs' && url.searchParams.get('conversationId') === 'c1')
      return json({
        items: [
          {
            id: 'r1',
            state: 'cancelled',
            result: 'passed',
            verdict: 'cancelled',
            verdictLabel: 'İptal edildi',
          },
        ],
      });
    if (url.pathname === '/api/conversations/c1/cancel' && req.method === 'POST') {
      cancelled.push('c1');
      return json({ conversation: { id: 'c1' }, cancelled: true });
    }
    json({ error: { message: 'Konuşma bulunamadı' } }, 404);
  });
  await new Promise<void>((r) => studio.listen(0, '127.0.0.1', r));
  mcp = createServer(
    createApp({
      studioBase: `http://127.0.0.1:${(studio.address() as AddressInfo).port}`,
      token: TOKEN,
      timeoutMs: 5000,
      publicBase: 'https://rapor.ornek.invalid',
      linkTtlSec: 3600,
      mediaTtlSec: 3600,
    }),
  );
  await new Promise<void>((r) => mcp.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => mcp.close(r));
  await new Promise((r) => studio.close(r));
});

async function call(args: object): Promise<Json> {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'stop_run', arguments: args },
    }),
  });
  const raw = await res.text();
  const line = /^data: (.*)$/m.exec(raw);
  return JSON.parse(line ? line[1]! : raw).result;
}

describe('stop_run', () => {
  it('koşu kimliğinden konuşmayı bulur, iptal eder ve koşu durumunu döner', async () => {
    const result = await call({ runId: 'r1' });
    expect(result.isError).toBeFalsy();
    const body = JSON.parse(result.content[0].text);
    expect(body).toMatchObject({
      conversationId: 'c1',
      stopped: true,
      responseWasActive: true,
    });
    // K-453: ajanın beyanı (`result`) değil, raporun kararı.
    expect(body.runs).toEqual([
      { runId: 'r1', state: 'cancelled', verdict: 'cancelled', verdictLabel: 'İptal edildi' },
    ]);
    expect(cancelled).toEqual(['c1']);
  });

  it('kimlik verilmezse ya da konuşma yoksa temiz bir araç hatası döner', async () => {
    expect((await call({})).isError).toBe(true);
    expect((await call({ conversationId: 'yok' })).isError).toBe(true);
  });
});
