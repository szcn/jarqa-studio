import { useEffect } from 'react';
import { create } from 'zustand';

/**
 * B71-16: the name of the thing a detail page shows (an agent, a skill, a run), for the
 * document title: "<name> · <page> · JARQA Studio". Set by the page while it is on screen.
 */
export const useItemTitle = create<{ item: string | null }>(() => ({ item: null }));

export function useDocumentItem(name: string | null | undefined): void {
  const value = name?.trim() ? name.trim() : null;
  useEffect(() => {
    useItemTitle.setState({ item: value });
    return () => useItemTitle.setState({ item: null });
  }, [value]);
}
