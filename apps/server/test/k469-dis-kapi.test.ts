/**
 * K-469 (final review, outer door 1): which headers an answer carries is decided by the ROUTE that
 * answers, not by how the address was spelled. A percent-coded path reaches the same route, so it
 * must get the same headers: never framed (K-437), never cached.
 */
import { describe, expect, it } from 'vitest';
import { startApp } from './helpers.ts';

const HOST = 'https://asistan.example.test';

describe('K-469: headers follow the route that answers, not the spelling of the address', () => {
  it('a percent-coded /api path is an API answer: not framed, not cached', async () => {
    const { app } = await startApp({ config: { embedOrigins: [HOST] } });
    const plain = await app.inject({ method: 'GET', url: '/api/health' });
    for (const url of ['/%61pi/health', '/%61%70%69/health', '/api/%68ealth']) {
      const coded = await app.inject({ method: 'GET', url });
      // The API route answered.
      expect(coded.statusCode, url).toBe(200);
      expect(coded.json(), url).toMatchObject({ status: 'ok' });
      expect(coded.headers['x-frame-options'], url).toBe('DENY');
      expect(coded.headers['content-security-policy'], url).toBe(
        plain.headers['content-security-policy'],
      );
      expect(String(coded.headers['content-security-policy']), url).toContain(
        "frame-ancestors 'none'",
      );
      expect(coded.headers['cache-control'], url).toBe('no-store');
      expect(coded.headers['x-studio-boot-id'], url).toBe(plain.headers['x-studio-boot-id']);
      expect(coded.headers['x-studio-sequence'], url).toBeDefined();
    }
  });

  it('no-store does not depend on the embed setting', async () => {
    const { app } = await startApp();
    const coded = await app.inject({ method: 'GET', url: '/%61pi/health' });
    expect(coded.statusCode).toBe(200);
    expect(coded.headers['cache-control']).toBe('no-store');
    expect(coded.headers['x-studio-boot-id']).toBeDefined();
  });

  it('the page itself may still be framed by the named application', async () => {
    const { app } = await startApp({ config: { embedOrigins: [HOST] } });
    for (const url of ['/', '/runs', '/%72uns']) {
      const page = await app.inject({ method: 'GET', url });
      expect(page.headers['x-frame-options'], url).toBeUndefined();
      expect(String(page.headers['content-security-policy']), url).toContain(
        'frame-ancestors ' + HOST,
      );
    }
  });
});
