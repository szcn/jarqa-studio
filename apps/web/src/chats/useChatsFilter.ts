import { useNavigate, useRouterState } from '@tanstack/react-router';
import { useCallback, useMemo } from 'react';
import { chatsFilterKey, parseChatsSearch, toChatsSearch, type ChatsFilter } from './model';

/**
 * The filter of `/chats`, read from and written to the address (`q`, `scope`, `status`,
 * `archived`): a reload keeps it and back / forward step through it. `replace` is for a value
 * that is still being typed (one history entry per search, not per letter).
 */
export function useChatsFilter() {
  const search: Record<string, unknown> = useRouterState({
    select: (state) => state.location.search as Record<string, unknown>,
  });
  const key = chatsFilterKey(parseChatsSearch(search));
  // Keyed by content: the router may hand out a new object for the same address.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const filter = useMemo(() => parseChatsSearch(search), [key]);
  const navigate = useNavigate();
  const setFilter = useCallback(
    (next: ChatsFilter, options: { replace?: boolean } = {}) =>
      void navigate({
        to: '/chats',
        search: toChatsSearch(next) as never,
        replace: options.replace ?? false,
      }),
    [navigate],
  );
  return { filter, setFilter };
}
