/**
 * K-437: Studio's pages inside another application of the company. Who may show them is an exact
 * list (`STUDIO_EMBED_ORIGINS`); without it nobody may, as before. The API is never
 * framed.
 */
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { startApp, tempDir } from './helpers.ts';

const HOST = 'https://asistan.example.test';

const headersOf = async (embedOrigins: string[] | undefined, url: string) => {
  const { app } = await startApp({ config: embedOrigins ? { embedOrigins } : {} });
  const { headers } = await app.inject({ method: 'GET', url });
  return {
    frame: String(headers['x-frame-options'] ?? ''),
    csp: String(headers['content-security-policy']),
  };
};

describe('K-437: who may show Studio in a frame', () => {
  it('nobody, unless the installation names them', async () => {
    for (const url of ['/', '/runs', '/api/health']) {
      const { frame, csp } = await headersOf(undefined, url);
      expect(frame, url).toBe('DENY');
      expect(csp, url).toContain("frame-ancestors 'none'");
    }
  });

  it('the named applications, and only the page; the rest of the policy stays', async () => {
    const plain = await headersOf(undefined, '/runs');
    for (const url of ['/', '/runs', '/c/1?x=1']) {
      const { frame, csp } = await headersOf([HOST, 'http://127.0.0.1:8897'], url);
      expect(frame, url).toBe('');
      expect(csp, url).toBe(
        plain.csp.replace(
          "frame-ancestors 'none'",
          `frame-ancestors ${HOST} http://127.0.0.1:8897`,
        ),
      );
    }
    for (const url of ['/api/health', '/api/nope']) {
      const { frame, csp } = await headersOf([HOST], url);
      expect(frame, url).toBe('DENY');
      expect(csp, url).toContain("frame-ancestors 'none'");
    }
  });
});

describe('K-437: STUDIO_EMBED_ORIGINS', () => {
  const load = (value?: string) =>
    loadConfig({
      STUDIO_DATA_DIR: tempDir(),
      ...(value !== undefined ? { STUDIO_EMBED_ORIGINS: value } : {}),
    }).embedOrigins;

  it('exact addresses, once each; empty is not given', () => {
    expect(load()).toBeUndefined();
    expect(load('')).toBeUndefined();
    expect(load(` ${HOST} , ${HOST},http://localhost:8897`)).toEqual([
      HOST,
      'http://localhost:8897',
    ]);
  });

  it('refuses to start with anything that would let in somebody else', () => {
    for (const bad of [
      '*',
      'https://*.example.test',
      `${HOST}/`,
      `${HOST}/menu`,
      'asistan.example.test',
      'http://asistan.example.test',
      "'self'",
      `${HOST}; script-src *`,
    ])
      expect(() => load(bad), bad).toThrow(/STUDIO_EMBED_ORIGINS/);
  });
});
