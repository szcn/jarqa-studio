/**
 * K-347: what a specialist's own knowledge search is anchored to. A specialist asks
 * short questions ("yetki matrisi") and then misses the documents the manager found with the work
 * item's key in the question. Studio adds the conversation's Jira key and the record's component
 * (the module's name) to the question itself, unless the question already names them.
 */

export interface SearchAnchor {
  issueKey: string | null;
  /** The module's name: the Jira record's first component; null when unknown or withheld. */
  module: string | null;
}

const ISSUE_KEY = /\b[A-Z][A-Z0-9]{1,9}-\d{1,7}\b/;
const TERM_MAX = 80;

/** The first Jira-style key in a text (the task the run was given). */
export function issueKeyIn(text: string): string | null {
  return ISSUE_KEY.exec(text)?.[0] ?? null;
}

/** The anchor as search terms: one line each, bounded, no duplicates. */
export function anchorTerms(anchor: SearchAnchor): string[] {
  const terms: string[] = [];
  for (const raw of [anchor.issueKey, anchor.module]) {
    const term = (raw ?? '').replace(/\s+/g, ' ').trim().slice(0, TERM_MAX);
    if (term.length >= 2 && !terms.some((t) => same(t, term))) terms.push(term);
  }
  return terms;
}

const fold = (text: string): string => text.toLocaleLowerCase('tr');
const same = (a: string, b: string): boolean => fold(a) === fold(b);

/**
 * The question with the terms it does not already name appended; `added` lists them. The
 * question is never cut: a term that would pass `max` is left out.
 */
export function anchoredQuery(
  query: string,
  terms: readonly string[],
  max = 500,
): { query: string; added: string[] } {
  let out = query.trim();
  const added: string[] = [];
  for (const term of terms) {
    if (fold(out).includes(fold(term))) continue;
    if (out.length + 1 + term.length > max) continue;
    out = `${out} ${term}`;
    added.push(term);
  }
  return { query: out, added };
}

/** The anchor of a conversation from its focused Jira record. */
export function jiraSearchAnchor(
  jira: {
    context(conversationId: string): {
      focus: { connectionId: string; issueKey: string } | null;
      read: { issue: { components: readonly string[] } } | null;
    };
    contentPolicy(connectionId: string): 'external_model_allowed' | 'local_only';
  },
  conversationId: string,
): SearchAnchor | null {
  try {
    const context = jira.context(conversationId);
    if (!context.focus) return null;
    // The component is the record's content: it stays out under a `local_only` connection (K-120).
    const open = jira.contentPolicy(context.focus.connectionId) === 'external_model_allowed';
    return {
      issueKey: context.focus.issueKey,
      module: open ? (context.read?.issue.components[0] ?? null) : null,
    };
  } catch {
    return null;
  }
}
