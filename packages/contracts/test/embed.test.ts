import { describe, expect, it } from 'vitest';
import { EmbedNavigateMessage, EmbedRouteMessage } from '../src/index.ts';

describe('K-437: messages between Studio in a frame and the application around it', () => {
  it('a path is one of Studio’s own, never an address elsewhere', () => {
    for (const path of ['/', '/runs', '/c/00000000-0000-4000-8000-000000000001?tab=2#x'])
      expect(EmbedNavigateMessage.safeParse({ type: 'studio:navigate', path }).success, path).toBe(
        true,
      );
    for (const path of [
      '',
      'runs',
      '//kotu.example.test',
      '/\\kotu.example.test',
      'https://kotu.example.test/',
      'javascript:alert(1)',
      '/a\nb',
      '/a\\b',
      '/' + 'x'.repeat(2000),
    ])
      expect(EmbedNavigateMessage.safeParse({ type: 'studio:navigate', path }).success, path).toBe(
        false,
      );
  });

  it('K-469: a path with a dot segment is refused, percent-coded too', () => {
    const ok = (path: string): boolean =>
      EmbedNavigateMessage.safeParse({ type: 'studio:navigate', path }).success &&
      EmbedRouteMessage.safeParse({ type: 'studio:route', path, title: 'x' }).success;
    for (const path of [
      '/..',
      '/.',
      '/../api/health',
      '/c/../api/health',
      '/runs/./x',
      '/runs/..',
      '/runs/..?x=1',
      '/runs/..#x',
      '/%2e%2e/api/health',
      '/c/%2E%2E/api',
      '/c/.%2e/api',
      '/c/%2e./api',
      '/c/%2e/api',
    ])
      expect(ok(path), path).toBe(false);
    // A dot inside a name, and dots in the query or the fragment, are not a way up.
    for (const path of ['/a.b', '/.well-known/x', '/runs/...', '/chats?q=../x', '/runs#../x'])
      expect(ok(path), path).toBe(true);
  });

  it('the two messages are not mixed up', () => {
    const route = { type: 'studio:route', path: '/runs', title: 'Koşular' };
    expect(EmbedRouteMessage.parse(route)).toEqual(route);
    expect(EmbedNavigateMessage.safeParse(route).success).toBe(false);
    expect(EmbedRouteMessage.safeParse({ type: 'studio:route', path: '/runs' }).success).toBe(
      false,
    );
  });
});
