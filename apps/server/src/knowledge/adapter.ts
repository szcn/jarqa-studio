/**
 * The source adapter seam (FAZ 7.3; `docs/KNOWLEDGE.md`, "Yeni bir kaynak bağdaştırıcısı nasıl
 * takılır").
 *
 * An adapter knows ONE source kind. It does two things, both read-only towards the source:
 *
 * 1. `enumerate`: list every item with a stable document id, its update time and a cheap content
 *    hash, WITHOUT the content. Items it must not ingest are listed too, as `skip` (with the
 *    reason), so the engine can remove what was ingested before (revocation).
 * 2. `fetch`: one item's content as Markdown (unmasked: the engine detects and masks, K-187) plus its
 *    metadata, or a late skip (restricted, invalid …).
 *
 * Failure rule (7.3 §8): when the source cannot be read, the adapter THROWS a `SourceError`
 * (`source_unreachable`, `source_forbidden`, `source_invalid`). It never returns an empty list for
 * an unreadable source, and it sets `complete: false` when it could list only part of it. The
 * engine deletes documents only on a complete enumeration; anything else is "unknown", never
 * "deleted".
 */
import { createHash } from 'node:crypto';
import type {
  KnowledgeErrorCode,
  KnowledgeExcludedFile,
  KnowledgeFilePreview,
  KnowledgeLogicalArea,
  KnowledgeSkipReason,
  KnowledgeSource,
  KnowledgeSourceKind,
} from '@studio/contracts';

/** What an adapter sees of a source: its configuration, never Studio's run state. */
export type AdapterSource = Pick<
  KnowledgeSource,
  | 'id'
  | 'kind'
  | 'name'
  | 'location'
  | 'collection'
  | 'scope'
  | 'area'
  | 'contentPolicy'
  | 'options'
>;

/** One item of an enumeration. Serialisable: stored as the run's checkpoint entry. */
export interface SourceEntry {
  /** Stable document id (`jira/<site>/<id>`, `markdown/<collection>/<path>` …, K-181). */
  documentId: string;
  /** Adapter-private locator `fetch` needs (relative path, line offset …). Never content. */
  locator: string;
  /** The source's own update time (ISO), when known. */
  updatedAt: string | null;
  /** sha256 of the raw item as read (cheap change detection). */
  sourceHash: string;
  title: string | null;
  /** Not to be ingested; listed so earlier copies are removed. */
  skip?: KnowledgeSkipReason;
  /**
   * The content is PRODUCED at fetch time (Git: written by the local model, K-202). The preview
   * never fetches it (no model call to look); only a sync run does.
   */
  derived?: boolean;
}

export interface Enumeration {
  entries: SourceEntry[];
  /** False: the adapter listed only part of the source; nothing may be deleted. */
  complete: boolean;
  /** Directory sources: files left out, for the preview (path + reason group). */
  excluded?: KnowledgeExcludedFile[];
  /**
   * K-205: items the source has but the source's filter leaves out. They are not "deleted"
   * (absent from `entries` only because of the filter); a copy already in a bank is held unless
   * the run confirms, except a restricted one (`skip`), which is always revoked.
   */
  outside?: SourceEntry[];
}

export interface FetchedMeta {
  title: string;
  sourceUrl: string | null;
  project: string | null;
  domain: string | null;
  version: string | null;
  commit: string | null;
  updatedAt: string | null;
  /** The document's own area (front matter, issue type); else the source's area. */
  area: KnowledgeLogicalArea | null;
  /**
   * Source-specific metadata for Hindsight (`snake_case` key → short string). Jira/Confluence:
   * issue type, status, labels, linked issues, space, breadcrumb …; Git (7.3 §5): `repository`,
   * `source_files`, `source_refs`, `generated_at`, `generator`, `verification_status`; a Git
   * change document (K-215) also `jira_key`, `services`, `commit_count`. Never a URL
   * or host name (K-127, K-181); a key the base map already has is ignored.
   */
  extra?: Readonly<Record<string, string | undefined>>;
}

export type FetchResult =
  | {
      ok: true;
      /** Markdown as the source has it. The engine counts secrets and masks per source (K-187). */
      markdown: string;
      meta: FetchedMeta;
      /** Directory sources: what the preview shows about the file. */
      preview?: KnowledgeFilePreview;
      /** Markdown `stripCodeBlocks` (K-216): code blocks replaced by a placeholder. */
      codeBlocksStripped?: number;
    }
  | { ok: false; skip: KnowledgeSkipReason; preview?: KnowledgeFilePreview };

/** Thrown when the SOURCE (not one item) cannot be read. Never means "deleted". */
export class SourceError extends Error {
  override name = 'SourceError';
  readonly code: Extract<
    KnowledgeErrorCode,
    | 'source_unreachable'
    | 'source_forbidden'
    | 'source_invalid'
    | 'item_unreadable'
    // K-183: a local-model step (code-derived document) refused: profile not verified local.
    | 'profile_not_local'
  >;

  constructor(code: SourceError['code'], message?: string) {
    super(message ?? code);
    this.code = code;
  }
}

export interface SourceAdapter {
  readonly kind: KnowledgeSourceKind;
  /** Location types this adapter reads (`KNOWLEDGE_LOCATIONS`). */
  readonly locations: readonly KnowledgeSource['location']['type'][];
  /**
   * `local`: fetching is a local file read, so the preview may inspect every document's content.
   * `remote`: the preview counts only.
   */
  readonly fetchCost: 'local' | 'remote';
  /**
   * Before a source is created or its location changed: throws `SourceError('source_forbidden')`
   * when the location is outside what Studio may read (authorised roots, registered connection).
   */
  validate(source: AdapterSource): Promise<void>;
  enumerate(source: AdapterSource, signal: AbortSignal): Promise<Enumeration>;
  /** Throws `SourceError('item_unreadable')` for an item that cannot be read this time. */
  fetch(source: AdapterSource, entry: SourceEntry, signal: AbortSignal): Promise<FetchResult>;
}

export const sha256 = (data: string | Uint8Array): string =>
  createHash('sha256').update(data).digest('hex');

/**
 * K-181: the `<site>` of a Jira/Confluence document id. Not a host name (K-127): `s` + the first
 * 8 hex digits of sha256 of the lower-cased origin (scheme + host + port).
 */
export function knowledgeSiteId(siteUrl: string): string {
  const origin = new URL(siteUrl).origin.toLowerCase();
  return `s${sha256(origin).slice(0, 8)}`;
}

/** Registry: one adapter per kind. A kind without one is "henüz yok" (no fake adapter). */
export class AdapterRegistry {
  readonly #adapters = new Map<KnowledgeSourceKind, SourceAdapter>();

  constructor(adapters: readonly SourceAdapter[]) {
    for (const adapter of adapters) {
      if (this.#adapters.has(adapter.kind))
        throw new Error(`two knowledge adapters for ${adapter.kind}`);
      this.#adapters.set(adapter.kind, adapter);
    }
  }

  get(kind: KnowledgeSourceKind): SourceAdapter | undefined {
    return this.#adapters.get(kind);
  }

  kinds(): KnowledgeSourceKind[] {
    return [...this.#adapters.keys()];
  }
}
