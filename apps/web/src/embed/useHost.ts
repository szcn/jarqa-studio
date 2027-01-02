import { useRouter } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { embedded, hostOriginOf, onHostNavigate, tellHost } from './host';

/** K-437: keeps the application around the frame told of the open page, and opens what it asks. */
export function useHost(path: string, title: string): void {
  const router = useRouter();
  const [host] = useState(() => (embedded ? hostOriginOf(window, window.sessionStorage) : null));
  useEffect(() => tellHost({ path, title }, host), [host, path, title]);
  useEffect(
    () =>
      onHostNavigate(host, (asked) => {
        // The page already open is not written into the browser's history a second time: Back would
        // seem to do nothing.
        if (asked !== router.history.location.href) router.history.push(asked);
      }),
    [host, router],
  );
}
