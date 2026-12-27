/**
 * Cost estimate shown before an import (7.3 §10). Every number comes from the FAZ 7.2
 * measurements in the local Hindsight setup (2026-12-20, synthetic documents
 * of ~460 characters, 50-document runs, consolidation included); none is invented. Longer
 * documents cost more: the estimate is a lower bound for them, and says what it is based on.
 */
import type { KnowledgeCost, KnowledgeCostEstimate, KnowledgeLlmProfile } from '@studio/contracts';

export const MEASURED = {
  /** Bridge calls per document, retain + consolidation (§3: 1.66–1.70). */
  subscriptionCallsPerDoc: 1.7,
  /** Synchronous retain per document on the subscription profile (§3: 3.9–4.1 s). */
  subscriptionSecondsPerDoc: 4,
  /** Bridge daily call cap (`KB_BRIDGE_DAILY_CAP`, README "Kaynak sınırları"). */
  subscriptionDailyCap: 300,
  /**
   * Local profile, `gemma3:12b` (the default since §7): synchronous retain per document at 10
   * documents, 64.2 s on average. It grows with the bank, and the consolidation queue that follows
   * the retains adds more (973 s to drain 10 documents).
   */
  localSecondsPerDoc: 64.2,
  basis:
    'PERFORMANCE.md §3, §7 (2026-12-20): abonelik ~4 sn, 1,7 çağrı; yerel gemma3:12b 64 sn (10 belgede; banka büyüdükçe artar, birleştirme hariç); tek parçalı ~460 karakterlik belge başına.',
} as const;

/**
 * K-206: Hindsight's `retain_chunk_size` (`HINDSIGHT_API_RETAIN_CHUNK_SIZE` in
 * the local Hindsight setup, raised from 3000 to 12 000 for long Jira and Confluence documents).
 * Studio reads the same number from `STUDIO_KNOWLEDGE_CHUNK_CHARS`.
 */
export const DEFAULT_CHUNK_CHARS = 12_000;

const round1 = (minutes: number): number => Math.round(minutes * 10) / 10;

/** Hindsight chunks of one document's text (at least 1). */
export const chunksOf = (chars: number, chunkChars: number = DEFAULT_CHUNK_CHARS): number =>
  Math.max(1, Math.ceil(chars / chunkChars));

/**
 * `chunks` (K-199): the summed chunks of the documents whose text the preview read (dump and
 * directory sources). The measurements are per single-chunk document, so calls and time scale
 * per chunk; a long Confluence page or Jira issue costs several. Without it, per document.
 */
export function estimateCost(
  profile: KnowledgeLlmProfile,
  documents: number,
  chunks: number | null = null,
  chunkChars: number = DEFAULT_CHUNK_CHARS,
): KnowledgeCostEstimate {
  const subscription = profile !== 'local';
  const local = profile !== 'subscription';
  const units = chunks ?? documents;
  const localMinutes = round1((units * MEASURED.localSecondsPerDoc) / 60);
  const subscriptionMinutes = round1((units * MEASURED.subscriptionSecondsPerDoc) / 60);
  return {
    profile,
    documents,
    chunks,
    subscriptionCalls: subscription ? Math.ceil(units * MEASURED.subscriptionCallsPerDoc) : null,
    subscriptionDailyCap: subscription ? MEASURED.subscriptionDailyCap : null,
    localMinutes: local ? localMinutes : null,
    // Unknown profile: the slower one, so nobody is surprised.
    wallMinutes: profile === 'subscription' ? subscriptionMinutes : localMinutes,
    basis:
      chunks === null ? MEASURED.basis : `${MEASURED.basis} Parça (${chunkChars} karakter) başına.`,
  };
}

/** The UI's short form: calls on the subscription, time on the local profile; else null. */
export function shortCost(estimate: KnowledgeCostEstimate): KnowledgeCost {
  if (estimate.documents === 0) return null;
  if (estimate.profile === 'subscription' && estimate.subscriptionCalls !== null)
    return { kind: 'subscription', calls: estimate.subscriptionCalls };
  if (estimate.profile === 'local' && estimate.localMinutes !== null)
    return { kind: 'local', durationMs: Math.round(estimate.localMinutes * 60_000) };
  return null;
}
