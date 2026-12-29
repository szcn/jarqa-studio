import { describe, expect, it } from 'vitest';
import { router } from './router';

/**
 * K-371: on a shared installation Studio's MCP server is served under `/mcp` of the same host
 * (the ingress sends `/mcp` and `/mcp/*` to it). No page of the UI may live there.
 */
describe('router', () => {
  it('no page lives under /mcp (that path belongs to the MCP server)', () => {
    const paths = Object.keys(router.routesByPath);
    expect(paths.length).toBeGreaterThan(5);
    expect(paths.filter((path) => path === '/mcp' || path.startsWith('/mcp/'))).toEqual([]);
  });
});
