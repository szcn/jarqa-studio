import { EmbedNavigateMessage } from '@studio/contracts';
import type { EmbedRouteMessage } from '@studio/contracts';

/**
 * K-437: Studio shown inside another application of the company, in a frame. Which applications may
 * do that is the server's word (`frame-ancestors`, `STUDIO_EMBED_ORIGINS`), so being in a frame at
 * all means being in one of theirs. There the frame has no room for a second navigation column:
 * the shell uses its narrow layout at every width (the menu button opens the same navigation).
 */
export const embedded: boolean = typeof window !== 'undefined' && window.parent !== window;

const MARK = 'studio.embed.host';

/**
 * The address of the application around the frame: from the browser, or from the page's referrer
 * on the first load (kept for this frame's later loads, which come from Studio itself or from the
 * sign-in). Null when neither says it: then nothing is sent and nothing is listened to.
 */
export function hostOriginOf(
  view: { location: Pick<Location, 'origin'>; document: Pick<Document, 'referrer'> },
  storage: Pick<Storage, 'getItem' | 'setItem'>,
): string | null {
  const listed = (view.location as { ancestorOrigins?: ArrayLike<string> }).ancestorOrigins?.[0];
  if (listed !== undefined && listed !== '' && listed !== 'null') return listed;
  try {
    const kept = storage.getItem(MARK);
    if (kept !== null) return kept;
    const referrer = new URL(view.document.referrer).origin;
    if (referrer === view.location.origin) return null;
    storage.setItem(MARK, referrer);
    return referrer;
  } catch {
    return null;
  }
}

/**
 * The address as the application around the frame is told it: without what the person searched
 * for (`q`). The words somebody types into a search box are theirs and stay in Studio; the
 * filters (status, owner, …) go, so the other application's address still opens the same list.
 */
export function hostPath(path: string): string {
  const hashAt = path.indexOf('#');
  const hash = hashAt === -1 ? '' : path.slice(hashAt);
  const address = hashAt === -1 ? path : path.slice(0, hashAt);
  const queryAt = address.indexOf('?');
  if (queryAt === -1) return path;
  const kept = address
    .slice(queryAt + 1)
    .split('&')
    .filter((pair) => pair !== '' && parameterName(pair) !== 'q');
  return `${address.slice(0, queryAt)}${kept.length > 0 ? `?${kept.join('&')}` : ''}${hash}`;
}

function parameterName(pair: string): string {
  const name = pair.split('=')[0]!.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/** Tells the application around the frame which page is open, for its own address and title. */
export function tellHost(route: Omit<EmbedRouteMessage, 'type'>, host: string | null): void {
  if (host === null) return;
  const message: EmbedRouteMessage = {
    type: 'studio:route',
    path: hostPath(route.path).slice(0, 2000),
    title: route.title.slice(0, 300),
  };
  window.parent.postMessage(message, host);
}

/** Opens the page the application around the frame asks for: one of Studio's own, nothing else. */
export function onHostNavigate(host: string | null, open: (path: string) => void): () => void {
  if (host === null) return () => undefined;
  const listen = (event: MessageEvent) => {
    if (event.source !== window.parent || event.origin !== host) return;
    const message = EmbedNavigateMessage.safeParse(event.data);
    if (message.success) open(message.data.path);
  };
  window.addEventListener('message', listen);
  return () => window.removeEventListener('message', listen);
}
