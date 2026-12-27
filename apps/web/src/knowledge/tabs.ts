/**
 * FAZ 7.4 (first step): the /knowledge sections. The address carries the section as `?tab=`
 * (the overview has none), so a reload or a shared link opens the same section.
 */
export const KNOWLEDGE_TABS = [
  'overview',
  'sources',
  'documents',
  'history',
  'explorer',
  'settings',
] as const;
export type KnowledgeTab = (typeof KNOWLEDGE_TABS)[number];

export const DEFAULT_KNOWLEDGE_TAB: KnowledgeTab = 'overview';

/** The section named by a `?tab=` value; anything else (absent, unknown) is the overview. */
export function knowledgeTabOf(value: unknown): KnowledgeTab {
  return KNOWLEDGE_TABS.find((tab) => tab === value) ?? DEFAULT_KNOWLEDGE_TAB;
}

/** The search part of the address for a section: the overview is the bare `/knowledge`. */
export const knowledgeTabSearch = (tab: KnowledgeTab): { tab?: KnowledgeTab } =>
  tab === DEFAULT_KNOWLEDGE_TAB ? {} : { tab };
