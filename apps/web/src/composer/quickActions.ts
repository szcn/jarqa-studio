import { DRAFT_MAX_LENGTH } from '@studio/contracts';
import { AppWindow, Bot, Braces, Play, SquarePen, Ticket, type LucideIcon } from 'lucide-react';
import type { MessageKey } from '../i18n';

export const QUICK_ACTION_IDS = ['jira', 'app', 'api', 'skill', 'agent', 'run-skill'] as const;
export type QuickActionId = (typeof QUICK_ACTION_IDS)[number];

export interface QuickAction {
  id: QuickActionId;
  icon: LucideIcon;
  labelKey: MessageKey;
  templateKey: MessageKey;
}

const icons: Record<QuickActionId, LucideIcon> = {
  jira: Ticket,
  app: AppWindow,
  api: Braces,
  skill: SquarePen,
  agent: Bot,
  'run-skill': Play,
};

export const quickActions: readonly QuickAction[] = QUICK_ACTION_IDS.map((id) => ({
  id,
  icon: icons[id],
  labelKey: `quickActions.${id}.label`,
  templateKey: `quickActions.${id}.template`,
}));

/**
 * A placeholder token: angle brackets around a short hint, for example `<JIRA-KAYDI>`. The
 * brackets stay in the text so an unfilled placeholder is impossible to mistake for content.
 */
const PLACEHOLDER = /<[^<>\n]{1,60}>/;

export interface ParsedTemplate {
  text: string;
  /** Range of the placeholder token inside `text`. Collapsed at the end when there is none. */
  start: number;
  end: number;
}

/** Finds the placeholder token in a template. */
export function parseTemplate(template: string): ParsedTemplate {
  const match = PLACEHOLDER.exec(template);
  if (!match) return { text: template, start: template.length, end: template.length };
  return { text: template, start: match.index, end: match.index + match[0].length };
}

/** The first placeholder token still present in `text`, or null when everything is filled in. */
export function findPlaceholder(text: string): string | null {
  return PLACEHOLDER.exec(text)?.[0] ?? null;
}

export interface TemplateInsertion {
  text: string;
  selectionStart: number;
  selectionEnd: number;
}

/**
 * Puts a quick-start template into the composer text.
 * - Empty (or whitespace-only) composer: the template replaces it.
 * - The composer still holds one of `untouched`, a template exactly as it was inserted: the
 *   user is browsing the starters, so the new template replaces the old one.
 * - Otherwise the user has written something of their own: the template is appended as a new
 *   paragraph and nothing is lost.
 * The returned selection covers the placeholder token so that typing replaces it.
 * Returns null when the result would exceed the draft limit.
 */
export function insertTemplate(
  current: string,
  template: string,
  maxLength: number = DRAFT_MAX_LENGTH,
  untouched: readonly string[] = [],
): TemplateInsertion | null {
  const parsed = parseTemplate(template);
  const trimmed = current.trim();
  const replace = trimmed === '' || untouched.some((known) => known.trim() === trimmed);
  const prefix = replace ? '' : `${current.replace(/\s+$/, '')}\n\n`;
  const text = prefix + parsed.text;
  if (text.length > maxLength) return null;
  return {
    text,
    selectionStart: prefix.length + parsed.start,
    selectionEnd: prefix.length + parsed.end,
  };
}
