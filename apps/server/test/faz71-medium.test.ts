/**
 * FAZ 7.1 medium / low server findings (unit level). Integration-level fixes live in
 * `faz71-medium-runs.test.ts`.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import type { ExecutionEvent, ServerMessage } from '@studio/contracts';
import { ClientChannel, serializeMessage } from '../src/events/channel.ts';
import type { ChannelSink } from '../src/events/channel.ts';
import { ReportCache } from '../src/reports/cache.ts';
import { classifyRequest } from '../src/execution/browser/policy.ts';
import { createOriginPolicy, StudioOrigins } from '../src/execution/policy.ts';
import { negotiateEncoding } from '../src/http/compress.ts';
import { precompressDir } from '../src/http/precompress.ts';
import { startApp, tempDir } from './helpers.ts';

function sink(): ChannelSink & { sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    bufferedAmount: () => 0,
    send: (data) => sent.push(data),
    terminate: () => {},
  };
}

describe('I-03: an event is serialised once per publish, not once per client', () => {
  it('every channel writes the same text and JSON.stringify runs once', () => {
    const event = {
      sequence: 1,
      type: 'conversation.created',
      occurredAt: new Date().toISOString(),
      conversationId: '11111111-1111-4111-8111-111111111111',
      payload: { title: 'x' },
    } as unknown as ExecutionEvent;
    const sinks = Array.from({ length: 30 }, sink);
    const channels = sinks.map((s) => new ClientChannel(s, { framesPerSecond: 5 }));
    const spy = vi.spyOn(JSON, 'stringify');
    try {
      for (const channel of channels) channel.send({ kind: 'event', event });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    const expected = JSON.stringify({ kind: 'event', event });
    for (const s of sinks) expect(s.sent).toEqual([expected]);
  });

  it('a broadcast message is serialised once too, and different messages stay different', () => {
    const a: ServerMessage = { kind: 'heartbeat', serverTime: '2026-12-20T00:00:00.000Z' };
    const b: ServerMessage = { kind: 'heartbeat', serverTime: '2026-12-20T00:00:01.000Z' };
    expect(serializeMessage(a)).toBe(JSON.stringify(a));
    expect(serializeMessage(b)).toBe(JSON.stringify(b));
    expect(serializeMessage(a)).toBe(serializeMessage(a));
  });
});

describe('I-01: the report cache is bounded by bytes as well as by count', () => {
  type R = Parameters<ReportCache['set']>[2];
  const report = (size: number): R => ({ size }) as unknown as R;
  const measure = (r: R): number => (r as unknown as { size: number }).size;

  it('evicts least recently used reports until the byte budget holds', () => {
    const cache = new ReportCache({ maxEntries: 10, maxBytes: 100, measure });
    cache.set('a', 'k', report(40));
    cache.set('b', 'k', report(40));
    expect(cache.get('a', 'k')).toBeDefined(); // a is now the most recent
    cache.set('c', 'k', report(40));
    expect(cache.get('b', 'k')).toBeUndefined();
    expect(cache.get('a', 'k')).toBeDefined();
    expect(cache.get('c', 'k')).toBeDefined();
    expect(cache.bytes).toBe(80);
  });

  it('does not keep a report larger than the whole budget', () => {
    const cache = new ReportCache({ maxEntries: 10, maxBytes: 100, measure });
    cache.set('a', 'k', report(30));
    cache.set('big', 'k', report(500));
    expect(cache.get('big', 'k')).toBeUndefined();
    expect(cache.get('a', 'k')).toBeDefined();
    expect(cache.bytes).toBe(30);
  });

  it('counts the export copy and still bounds by count', () => {
    const cache = new ReportCache({ maxEntries: 2, maxBytes: 100, measure });
    cache.set('a', 'k', report(30));
    cache.set('b', 'k', report(30));
    expect(cache.exported('b', 'k', () => report(30))).toBeDefined();
    expect(cache.bytes).toBe(90);
    // Over the byte budget now: the oldest (a) goes, b (just used) stays.
    cache.set('c', 'k', report(20));
    expect(cache.size).toBe(2);
    expect(cache.get('a', 'k')).toBeUndefined();
    expect(cache.bytes).toBe(80);
    // A stale key misses and is replaced on the next set.
    expect(cache.get('b', 'other')).toBeUndefined();
    cache.set('b', 'other', report(10));
    expect(cache.bytes).toBe(30);
  });
});

describe('G-04: static sub-resources follow the environment policy for internal addresses', () => {
  const studio = new StudioOrigins({ ports: [8901], origins: ['http://127.0.0.1:8900'] });
  const policy = createOriginPolicy(
    {
      baseUrl: 'http://127.0.0.1:8890',
      extraOrigins: ['http://127.0.0.1:8891'],
      kind: 'local',
      allowWrites: false,
    },
    studio,
  );
  const verdict = (url: string, resourceType: string): string | null =>
    classifyRequest(policy, { url, method: 'GET', resourceType });
  const STATIC = ['image', 'script', 'stylesheet', 'font', 'media', 'texttrack'];

  it('the target origin and allowed origins still load', () => {
    for (const type of STATIC) {
      expect(verdict('http://127.0.0.1:8890/app.js', type)).toBeNull();
      expect(verdict('http://127.0.0.1:8891/logo.png', type)).toBeNull();
    }
  });

  it('a public CDN still loads (recorded, not blocked)', () => {
    for (const type of STATIC) {
      expect(verdict('https://cdn.example.com/lib.js', type)).toBeNull();
      expect(verdict('https://93.184.216.34/x.png', type)).toBeNull();
    }
  });

  it("Studio's ports, other local ports and link-local / metadata addresses are blocked", () => {
    for (const type of STATIC)
      for (const url of [
        'http://127.0.0.1:8901/api/health',
        'http://localhost:8900/',
        'http://127.0.0.1:8925/x.png',
        'http://[::1]:8892/x.css',
        'http://127.0.0.2:8892/x.css',
        'http://app.localhost:8892/x.js',
        'http://0.0.0.0:22/',
        'http://169.254.169.254/latest/meta-data/',
        'http://2852039166/latest/meta-data/',
        'http://[::ffff:169.254.169.254]/',
        'http://[fe80::1]/x.png',
        'http://100.100.100.200/x',
        'http://metadata.google.internal/computeMetadata/v1/',
      ])
        expect(verdict(url, type), `${type} ${url}`).toBe('origin');
  });

  it('documents and fetches keep the stricter rule', () => {
    expect(verdict('https://cdn.example.com/', 'document')).toBe('origin');
    expect(verdict('https://cdn.example.com/api', 'fetch')).toBe('origin');
  });
});

describe('I-04: compressed responses', () => {
  it('negotiates brotli, then gzip, honouring q=0', () => {
    expect(negotiateEncoding('gzip, deflate, br')).toBe('br');
    expect(negotiateEncoding('gzip')).toBe('gzip');
    expect(negotiateEncoding('br;q=0, gzip;q=0.5')).toBe('gzip');
    expect(negotiateEncoding('*')).toBe('br');
    expect(negotiateEncoding('identity')).toBeNull();
    expect(negotiateEncoding(undefined)).toBeNull();
    expect(negotiateEncoding('br;q=0, gzip;q=0')).toBeNull();
  });

  it('compresses a large JSON response, leaves small ones and clients without support alone', async () => {
    const { app } = await startApp();
    const text = 'Sepet özeti ve ödeme adımı. '.repeat(200);
    expect(
      (await app.inject({ method: 'PUT', url: '/api/drafts/big', payload: { text } })).statusCode,
    ).toBe(200);
    const plain = await app.inject({ method: 'GET', url: '/api/drafts/big' });
    expect(plain.statusCode).toBe(200);
    expect(plain.body.length).toBeGreaterThan(2048);
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.headers.vary).toMatch(/Accept-Encoding/);

    for (const [coding, decode] of [
      ['br', brotliDecompressSync],
      ['gzip', gunzipSync],
    ] as const) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/drafts/big',
        headers: { 'accept-encoding': coding },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-encoding']).toBe(coding);
      expect(res.headers['content-type']).toMatch(/application\/json/);
      expect(res.rawPayload.length).toBeLessThan(plain.rawPayload.length);
      expect(JSON.parse(decode(res.rawPayload).toString('utf8'))).toEqual(plain.json());
    }

    const small = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { 'accept-encoding': 'br' },
    });
    expect(small.headers['content-encoding']).toBeUndefined();
  });

  it('serves the precompressed web build by Accept-Encoding', async () => {
    const webDist = path.join(tempDir(), 'dist');
    mkdirSync(path.join(webDist, 'assets'), { recursive: true });
    writeFileSync(path.join(webDist, 'index.html'), '<!doctype html><title>studio</title>');
    const script = `console.log(${JSON.stringify('x'.repeat(10)).repeat(1)});\n`.repeat(400);
    writeFileSync(path.join(webDist, 'assets', 'app-abc.js'), script);
    writeFileSync(path.join(webDist, 'assets', 'tiny-abc.js'), 'console.log(1)');
    const result = precompressDir(webDist);
    expect(result.files).toBe(1);
    expect(existsSync(path.join(webDist, 'assets', 'app-abc.js.br'))).toBe(true);
    expect(existsSync(path.join(webDist, 'assets', 'app-abc.js.gz'))).toBe(true);
    expect(existsSync(path.join(webDist, 'assets', 'tiny-abc.js.br'))).toBe(false);

    const { app } = await startApp({ config: { webDist } });
    const br = await app.inject({
      method: 'GET',
      url: '/assets/app-abc.js',
      headers: { 'accept-encoding': 'gzip, br' },
    });
    expect(br.statusCode).toBe(200);
    expect(br.headers['content-encoding']).toBe('br');
    expect(br.headers['content-type']).toMatch(/javascript/);
    expect(br.headers['cache-control']).toContain('immutable');
    expect(br.headers.vary).toMatch(/accept-encoding/i);
    expect(brotliDecompressSync(br.rawPayload).toString('utf8')).toBe(script);

    const gz = await app.inject({
      method: 'GET',
      url: '/assets/app-abc.js',
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(gz.rawPayload).toString('utf8')).toBe(script);

    const raw = await app.inject({ method: 'GET', url: '/assets/app-abc.js' });
    expect(raw.headers['content-encoding']).toBeUndefined();
    expect(raw.body).toBe(script);
    expect(readFileSync(path.join(webDist, 'assets', 'app-abc.js'), 'utf8')).toBe(script);
  });
});
