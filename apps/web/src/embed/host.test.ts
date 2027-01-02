import { afterEach, describe, expect, it, vi } from 'vitest';
import { hostOriginOf, onHostNavigate, tellHost } from './host';

const HOST = 'https://asistan.example.test';
const STUDIO = 'https://studio.example.test';

function memory(): Pick<Storage, 'getItem' | 'setItem'> {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
  };
}
const view = (referrer: string, ancestors?: string[]) => ({
  location: { origin: STUDIO, ...(ancestors ? { ancestorOrigins: ancestors } : {}) },
  document: { referrer },
});

afterEach(() => vi.restoreAllMocks());

describe('K-437: the application around the frame', () => {
  it('is what the browser says; else the first referrer, kept for the later loads', () => {
    expect(hostOriginOf(view('', [HOST, 'https://ust.example.test']), memory())).toBe(HOST);
    const storage = memory();
    expect(hostOriginOf(view(`${HOST}/menu?x=1`), storage)).toBe(HOST);
    // After a sign-in the page is reached from Studio itself or from nowhere.
    expect(hostOriginOf(view(''), storage)).toBe(HOST);
    expect(hostOriginOf(view(`${STUDIO}/runs`), storage)).toBe(HOST);
  });

  it('is unknown when nothing says it, and then nothing is sent or listened to', () => {
    expect(hostOriginOf(view(''), memory())).toBeNull();
    expect(hostOriginOf(view(`${STUDIO}/runs`), memory())).toBeNull();
    expect(hostOriginOf(view('', ['null']), memory())).toBeNull();
    const blocked = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => undefined,
    };
    expect(hostOriginOf(view(HOST), blocked)).toBeNull();
    const post = vi.spyOn(window.parent, 'postMessage').mockImplementation(() => undefined);
    const listen = vi.spyOn(window, 'addEventListener');
    tellHost({ path: '/runs', title: 'Koşular' }, null);
    onHostNavigate(null, () => undefined)();
    expect(post).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
  });

  it('is told the open page, at its own address only', () => {
    const post = vi.spyOn(window.parent, 'postMessage').mockImplementation(() => undefined);
    tellHost({ path: '/runs', title: 'Koşular' }, HOST);
    expect(post.mock.calls).toEqual([
      [{ type: 'studio:route', path: '/runs', title: 'Koşular' }, HOST],
    ]);
  });

  it('is never told what was searched for: the `q` of an address stays in Studio, the filters go', () => {
    const post = vi.spyOn(window.parent, 'postMessage').mockImplementation(() => {});
    const sent = (path: string) => {
      post.mockClear();
      tellHost({ path, title: 'Tüm sohbetler' }, HOST);
      return (post.mock.calls[0]![0] as { path: string }).path;
    };
    expect(sent('/chats?q=gizli+m%C3%BC%C5%9Fteri&status=failed&owner=me')).toBe(
      '/chats?status=failed&owner=me',
    );
    expect(sent('/chats?status=failed&q=gizli')).toBe('/chats?status=failed');
    expect(sent('/chats?q=gizli')).toBe('/chats');
    expect(sent('/chats?q=gizli#alt')).toBe('/chats#alt');
    // Nothing to take out: the address goes as it is.
    expect(sent('/chats?status=failed&archived=true')).toBe('/chats?status=failed&archived=true');
    expect(sent('/c/abc')).toBe('/c/abc');
  });

  it('may open one of Studio’s pages; nobody else may, and nothing but a path of Studio', () => {
    const opened: string[] = [];
    const stop = onHostNavigate(HOST, (path) => opened.push(path));
    const send = (data: unknown, origin = HOST, source: Window | null = window.parent) =>
      window.dispatchEvent(new MessageEvent('message', { data, origin, source }));
    send({ type: 'studio:navigate', path: '/runs' });
    send({ type: 'studio:navigate', path: '/reports' }, 'https://kotu.example.test');
    send({ type: 'studio:navigate', path: '/reports' }, HOST, null);
    send({ type: 'studio:navigate', path: 'https://kotu.example.test/' });
    send({ type: 'studio:navigate', path: '//kotu.example.test/' });
    send({ type: 'studio:route', path: '/reports', title: 'x' });
    send('studio:navigate');
    send(null);
    stop();
    send({ type: 'studio:navigate', path: '/settings' });
    expect(opened).toEqual(['/runs']);
  });
});
