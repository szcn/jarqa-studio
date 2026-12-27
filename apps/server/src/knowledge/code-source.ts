/**
 * K-350: the two sources of code knowledge and the switch between them
 * (`STUDIO_KNOWLEDGE_CODE_SOURCE=studio|kb|both`, default `studio`).
 *
 * - `studio`: the code documents Studio writes from a repository (`git` sources; document ids
 *   `git/…`), and the banks named in `STUDIO_KNOWLEDGE_CODE_BANKS`.
 * - `kb`: knowledge cards generated from code elsewhere (a `markdown` source in card mode writes
 *   `code_source: kb` into each document's metadata), and the banks named in
 *   `STUDIO_KNOWLEDGE_KB_BANKS`.
 *
 * The switch decides what is READ, never what is stored: both sources may be ingested and stay in
 * their banks; a source switched off is not asked (a bank that is wholly that source) and its
 * documents are dropped from an answer (a mixed bank), counted as `code_source_off`. Knowledge that
 * is not code knowledge (Jira, Confluence, plain Markdown) is never touched by the switch.
 *
 * Pure and dependency-free (contracts only).
 */
import type {
  KnowledgeCodeSource,
  KnowledgeCodeSourceMode,
  KnowledgeSourceKind,
} from '@studio/contracts';

export interface CodeSourceConfig {
  mode: KnowledgeCodeSourceMode;
  /** `STUDIO_KNOWLEDGE_KB_BANKS`: bank ids or `prefix*` patterns that hold knowledge cards. */
  kbBanks: readonly string[];
  /** `STUDIO_KNOWLEDGE_CODE_BANKS`: bank ids or `prefix*` patterns that hold Studio's code documents. */
  codeBanks: readonly string[];
}

export const DEFAULT_CODE_SOURCE: CodeSourceConfig = { mode: 'studio', kbBanks: [], codeBanks: [] };

/** The metadata key and value a card document carries. */
export const CARD_SOURCE_KEY = 'code_source';
export const CARD_SOURCE_VALUE = 'kb';

/** Does a bank id match one of the ids / `prefix*` patterns? */
export function bankMatches(bank: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => (p.endsWith('*') ? bank.startsWith(p.slice(0, -1)) : bank === p));
}

/** Is a source of code knowledge read under this mode? */
export const codeSourceOn = (mode: KnowledgeCodeSourceMode, source: KnowledgeCodeSource): boolean =>
  mode === 'both' || mode === source;

/**
 * The code source a whole bank is, or null (not a code bank, or a mixed one). By name first (the
 * two lists; the card list wins), else by what writes to it: only card sources → `kb`, only
 * `git` sources → `studio`.
 */
export function codeSourceOfBank(
  bank: string,
  rows: readonly { kind: KnowledgeSourceKind; options: { cards?: boolean | undefined } }[],
  config: Pick<CodeSourceConfig, 'kbBanks' | 'codeBanks'>,
): KnowledgeCodeSource | null {
  if (bankMatches(bank, config.kbBanks)) return 'kb';
  if (bankMatches(bank, config.codeBanks)) return 'studio';
  if (rows.length === 0) return null;
  if (rows.every((r) => r.kind === 'markdown' && r.options.cards === true)) return 'kb';
  if (rows.every((r) => r.kind === 'git')) return 'studio';
  return null;
}

/**
 * The code source of one document, or null when it is not code knowledge: its own metadata first
 * (a card says so; a `git` document is Studio's), else its bank's.
 */
export function codeSourceOfDocument(input: {
  sourceType: KnowledgeSourceKind | null;
  documentId: string;
  metadata: Readonly<Record<string, string | undefined>>;
  bank: KnowledgeCodeSource | null | undefined;
}): KnowledgeCodeSource | null {
  if (input.metadata[CARD_SOURCE_KEY] === CARD_SOURCE_VALUE) return 'kb';
  if (input.sourceType === 'git' || input.documentId.startsWith('git/')) return 'studio';
  return input.bank ?? null;
}

/** How the model reads the source of a code document (prompt text). */
export const CODE_SOURCE_TEXT: Record<KnowledgeCodeSource, string> = {
  studio: 'kod: Studio belgesi',
  kb: 'kod: bilgi kartı',
};
