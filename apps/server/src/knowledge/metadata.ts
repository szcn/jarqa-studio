/**
 * What goes to Hindsight with a document (7.3 §7, K-181): `snake_case` string metadata, tags and a
 * one-line context. `source_url` is NOT among them (K-127: no host name where a model may read
 * it); it stays in Studio's state table and is resolved from the document id.
 */
import { knowledgeBankId } from '@studio/contracts';
import type {
  KnowledgeLogicalArea,
  KnowledgeSourceKind,
  SourceContentPolicy,
} from '@studio/contracts';
import { sha256 } from './adapter.ts';
import type { FetchedMeta } from './adapter.ts';
import type { SourceRow } from './store.ts';

export const bankOf = (
  prefix: string,
  source: Pick<SourceRow, 'scope' | 'contentPolicy'>,
): string => knowledgeBankId(prefix, source.scope, source.contentPolicy);

/** The metadata map, without `content_hash` (it is computed over this map and the text). */
export function hindsightMetadata(input: {
  documentId: string;
  sourceId: string;
  kind: KnowledgeSourceKind;
  meta: FetchedMeta;
  area: KnowledgeLogicalArea;
  scope: string;
  policy: SourceContentPolicy;
}): Record<string, string> {
  const out: Record<string, string> = {
    source_type: input.kind,
    source_id: input.sourceId,
    document_id: input.documentId,
    title: input.meta.title,
    area: input.area,
    access_scope: input.scope,
    content_policy: input.policy,
  };
  const optional: [string, string | null][] = [
    ['project', input.meta.project],
    ['domain', input.meta.domain],
    ['version', input.meta.version],
    ['commit', input.meta.commit],
    ['updated_at', input.meta.updatedAt],
  ];
  for (const [key, value] of optional) if (value !== null && value !== '') out[key] = value;
  for (const [key, value] of Object.entries(input.meta.extra ?? {}).slice(0, EXTRA_MAX)) {
    if (!EXTRA_KEY.test(key) || key in out || key === 'content_hash' || key === 'source_url')
      continue;
    if (value === undefined) continue;
    const trimmed = value.trim();
    if (trimmed !== '') out[key] = trimmed.slice(0, EXTRA_VALUE_MAX);
  }
  return out;
}

const EXTRA_KEY = /^[a-z][a-z0-9_]{0,39}$/;
const EXTRA_MAX = 24;
const EXTRA_VALUE_MAX = 1000;

/**
 * sha256 over the masked text and the metadata (sorted keys): any change re-retains. `updated_at`
 * is left out: for a file without a date in its front matter it is the modification time, which
 * moves on a mere touch; the content and the other metadata decide.
 */
export function retainedHash(text: string, metadata: Record<string, string>): string {
  const sorted = Object.keys(metadata)
    .filter((key) => key !== 'updated_at')
    .sort()
    .map((key) => [key, metadata[key]]);
  return sha256(`${JSON.stringify(sorted)}\n${text}`);
}

export const tagsOf = (kind: KnowledgeSourceKind, sourceId: string, area: KnowledgeLogicalArea) => [
  `area:${area}`,
  `kind:${kind}`,
  `source:${sourceId}`,
];

/** One context line: kind and title. Never a host name or path outside the collection. */
export const contextOf = (kind: KnowledgeSourceKind, title: string): string =>
  `${kind} · ${title}`.slice(0, 300);
