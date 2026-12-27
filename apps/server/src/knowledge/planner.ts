/**
 * Diff and plan (7.3 §8): the source's enumeration against Studio's per-document state.
 *
 * - new: never in a bank; changed: the source hash moved, the target bank changed (scope or
 *   policy edited: the document moves), a masking switch moved for a document with found values
 *   (K-187), or the last attempt failed; unchanged: same hash, same bank (never re-retained).
 * - deleted: in a bank but not in a COMPLETE enumeration. An incomplete enumeration deletes
 *   nothing; an unreadable source throws before this (never "all deleted").
 * - revocation: an item the source now marks restricted / excluded, or the user excluded, is
 *   removed from its bank.
 * - mass-delete guard (K-185): more than 5 documents and over half of what is in the bank
 *   missing at once is held unless the run explicitly allows it.
 * - filter (K-205): items the source's filter leaves out are never "deleted at the source"; a
 *   copy already in a bank (the filter was narrowed) is held (`deleteHeld`) unless the run
 *   allows it (`allowMassDelete`); a restricted one is revoked as always.
 * - duplicate prevention: a document id another source already holds in the same bank is skipped.
 * - resource limit: at most `maxDocs` retains per run (deletes are cheap and not capped); the rest
 *   is deferred to the next run.
 */
import type {
  KnowledgeExcludedFile,
  KnowledgeFilePreview,
  KnowledgePlanCounts,
  KnowledgePlanItem,
  KnowledgeSkipCounts,
  KnowledgeSkipReason,
} from '@studio/contracts';
import type { SourceAdapter, SourceEntry } from './adapter.ts';
import { chunksOf } from './estimate.ts';
import { prepareForKnowledge, switchesOf } from './mask.ts';
import type { DocRow, ItemRow, KnowledgeStore, SourceRow } from './store.ts';

export const MASS_DELETE_MIN = 5;
const PLAN_ITEMS_MAX = 500;
const FILES_MAX = 500;

export type WorkItem = Omit<ItemRow, 'runId'>;

export interface PlanResult {
  counts: KnowledgePlanCounts;
  work: WorkItem[];
  items: KnowledgePlanItem[];
  itemsTruncated: boolean;
  /** Documents seen in the source (skipped included). */
  documents: number;
  /** Retains in this run (after content inspection, when done). */
  retains: number;
  files: KnowledgeFilePreview[];
  excluded: KnowledgeExcludedFile[];
  found: { secrets: number; personal: number };
  /** Markdown `stripCodeBlocks` (K-216): code blocks removed in the inspected documents. */
  codeBlocksStripped: number;
  /** Hindsight chunks of the retains whose text was read (K-199); null when not inspected. */
  chunks: number | null;
  contentInspected: boolean;
  complete: boolean;
}

export function emptySkips(): KnowledgeSkipCounts {
  return {
    restricted: 0,
    secret: 0,
    excluded: 0,
    user_excluded: 0,
    binary: 0,
    too_large: 0,
    invalid: 0,
    duplicate: 0,
  };
}

export function emptyCounts(): KnowledgePlanCounts {
  return {
    new: 0,
    changed: 0,
    unchanged: 0,
    deleted: 0,
    skipped: emptySkips(),
    deferred: 0,
    deleteHeld: 0,
    filteredOut: 0,
  };
}

const sumSkips = (skips: KnowledgeSkipCounts): number =>
  Object.values(skips).reduce((a, b) => a + b, 0);

export const skippedTotal = sumSkips;

export interface PlanInput {
  source: SourceRow;
  bank: string;
  adapter: SourceAdapter;
  store: KnowledgeStore;
  maxDocs: number;
  allowMassDelete: boolean;
  /** Preview: fetch and mask the documents to be retained (local adapters only). */
  inspect: boolean;
  /** Hindsight `retain_chunk_size` (characters) for the estimate (K-199, K-206). */
  chunkChars: number;
  signal: AbortSignal;
}

export async function planSync(input: PlanInput): Promise<PlanResult> {
  const { source, bank, adapter, store } = input;
  const switches = switchesOf(source.options);
  // A masking switch turned on or off: documents with found values are sent again (K-187).
  const maskMoved = (row: DocRow): boolean =>
    (row.foundSecrets > 0 && row.maskApplied.secrets !== switches.secrets) ||
    (row.foundPersonal > 0 && row.maskApplied.personal !== switches.personal);
  // Throws SourceError when the source cannot be read: nothing below runs, nothing is deleted.
  const enumeration = await adapter.enumerate(source, input.signal);
  const state = new Map<string, DocRow>(store.docs(source.id).map((row) => [row.documentId, row]));
  const counts = emptyCounts();
  const items: KnowledgePlanItem[] = [];
  const files: KnowledgeFilePreview[] = [];
  let itemsTruncated = false;
  const note = (item: KnowledgePlanItem): void => {
    if (items.length < PLAN_ITEMS_MAX) items.push(item);
    else itemsTruncated = true;
  };
  const deletes: WorkItem[] = [];
  /** Skips the run records (and revocations): processed first, counted as skipped. */
  const skips: WorkItem[] = [];
  const candidates: { entry: SourceEntry; action: 'new' | 'changed' }[] = [];
  const seen = new Set<string>();
  const skip = (
    entry: SourceEntry,
    reason: KnowledgeSkipReason,
    row: DocRow | undefined,
    record = false,
  ): void => {
    counts.skipped[reason] += 1;
    note({
      documentId: entry.documentId,
      title: entry.title ?? row?.title ?? null,
      action: 'skip',
      skipReason: reason,
      deferred: false,
    });
    // Already recorded as this skip, unchanged since: nothing for the run (as a Markdown file
    // skipped at fetch time is not fetched again while its hash stays).
    const recorded =
      row !== undefined &&
      row.status === 'skipped' &&
      row.bank === null &&
      row.skipReason === reason &&
      row.sourceHash === entry.sourceHash;
    // Revocation: an earlier copy leaves its bank. A skip the adapter saw while listing
    // (restricted Jira/Confluence record, too large or binary file) is also recorded by the run:
    // a document row and a `skipped` count, like a skip found at fetch time (K-213).
    if (row?.bank || (record && !recorded))
      skips.push({
        seq: 0,
        documentId: entry.documentId,
        action: 'delete',
        entry: { ...entry, skip: reason },
        status: 'pending',
        attempts: 0,
        errorCode: null,
      });
  };

  for (const entry of enumeration.entries) {
    if (seen.has(entry.documentId)) continue;
    seen.add(entry.documentId);
    const row = state.get(entry.documentId);
    if (entry.skip) {
      skip(entry, entry.skip, row, true);
      // The file list is for directory sources (a dump's locator is not a path).
      if (
        input.inspect &&
        adapter.fetchCost === 'local' &&
        adapter.locations.includes('directory') &&
        files.length < FILES_MAX
      )
        files.push({ path: entry.locator, frontmatter: [], errors: [entry.skip] });
      continue;
    }
    if (row?.userExcluded) {
      skip(entry, 'user_excluded', row);
      continue;
    }
    if (store.holder(bank, entry.documentId, source.id) !== null) {
      // This source's own copy in ANOTHER bank (scope or policy moved) leaves it; a copy in the
      // same bank is the very document the other source holds and is not touched.
      skip(entry, 'duplicate', row?.bank && row.bank !== bank ? row : undefined);
      continue;
    }
    // Skipped earlier for its content (secret, invalid, restricted) and not changed since. A
    // duplicate is not about the content: it is checked again above on every plan.
    if (
      row &&
      row.status === 'skipped' &&
      row.bank === null &&
      row.sourceHash === entry.sourceHash &&
      row.skipReason &&
      row.skipReason !== 'duplicate'
    ) {
      counts.skipped[row.skipReason] += 1;
      note({
        documentId: entry.documentId,
        title: row.title,
        action: 'skip',
        skipReason: row.skipReason,
        deferred: false,
      });
      continue;
    }
    const inBank = (row?.bank ?? null) !== null && row?.status === 'synced';
    if (!row || row.bank === null) candidates.push({ entry, action: 'new' });
    else if (!inBank || row.bank !== bank || row.sourceHash !== entry.sourceHash || maskMoved(row))
      candidates.push({ entry, action: 'changed' });
    else {
      counts.unchanged += 1;
      note({
        documentId: entry.documentId,
        title: row.title,
        action: 'unchanged',
        skipReason: null,
        deferred: false,
      });
    }
  }

  // K-205: outside the source's filter. Not deleted for being absent; an earlier copy (the
  // filter was narrowed) leaves only when the run confirms; a restricted one always leaves.
  const outside = new Set<string>();
  for (const entry of enumeration.outside ?? []) {
    if (seen.has(entry.documentId) || outside.has(entry.documentId)) continue;
    outside.add(entry.documentId);
    counts.filteredOut += 1;
    const row = state.get(entry.documentId);
    if (!row?.bank) continue;
    if (entry.skip) skip(entry, entry.skip, row);
    else if (!input.allowMassDelete) counts.deleteHeld += 1;
    else {
      deletes.push({
        seq: 0,
        documentId: entry.documentId,
        action: 'delete',
        entry: null,
        status: 'pending',
        attempts: 0,
        errorCode: null,
      });
      note({
        documentId: entry.documentId,
        title: row.title,
        action: 'delete',
        skipReason: null,
        deferred: false,
      });
    }
  }

  // Deleted at the source: only on a complete enumeration.
  const missing: DocRow[] = enumeration.complete
    ? [...state.values()].filter(
        (row) => row.bank !== null && !seen.has(row.documentId) && !outside.has(row.documentId),
      )
    : [];
  const inBank = [...state.values()].filter((row) => row.bank !== null).length;
  const held =
    !input.allowMassDelete && missing.length > MASS_DELETE_MIN && missing.length * 2 > inBank;
  if (held) counts.deleteHeld += missing.length;
  else
    for (const row of missing) {
      deletes.push({
        seq: 0,
        documentId: row.documentId,
        action: 'delete',
        entry: null,
        status: 'pending',
        attempts: 0,
        errorCode: null,
      });
      note({
        documentId: row.documentId,
        title: row.title,
        action: 'delete',
        skipReason: null,
        deferred: false,
      });
    }
  counts.deleted = deletes.length;

  // Resource limit: the first maxDocs retains; the rest wait for the next run.
  const taken = candidates.slice(0, input.maxDocs);
  const deferred = candidates.slice(input.maxDocs);
  counts.deferred = deferred.length;
  // K-182: a document whose bank changed (scope or policy edited) leaves the old bank in THIS
  // run even when its retain waits for a later one: the old scope must not keep reading it.
  // Deletes are cheap and not capped; it is written to the new bank when its turn comes.
  for (const { entry } of deferred) {
    const row = state.get(entry.documentId);
    if (row?.bank && row.bank !== bank)
      deletes.push({
        seq: 0,
        documentId: entry.documentId,
        action: 'delete',
        entry: null,
        status: 'pending',
        attempts: 0,
        errorCode: null,
      });
  }
  counts.deleted = deletes.length;
  let found = { secrets: 0, personal: 0 };
  let chunks = 0;
  let codeBlocksStripped = 0;
  const retains: WorkItem[] = [];
  const inspect = input.inspect && adapter.fetchCost === 'local';
  for (const { entry, action } of taken) {
    // A derived document (Git, local model) is produced only by a sync run, never to preview.
    if (inspect && !entry.derived) {
      const fetched = await adapter.fetch(source, entry, input.signal).catch(() => null);
      if (fetched?.preview && files.length < FILES_MAX) files.push(fetched.preview);
      if (fetched && !fetched.ok) {
        counts.skipped[fetched.skip] += 1;
        note({
          documentId: entry.documentId,
          title: entry.title,
          action: 'skip',
          skipReason: fetched.skip,
          deferred: false,
        });
        continue;
      }
      if (fetched?.ok) {
        const result = prepareForKnowledge(fetched.markdown, switches);
        found = {
          secrets: found.secrets + result.found.secrets,
          personal: found.personal + result.found.personal,
        };
        if (result.secretHeavy) {
          counts.skipped.secret += 1;
          note({
            documentId: entry.documentId,
            title: fetched.meta.title,
            action: 'skip',
            skipReason: 'secret',
            deferred: false,
          });
          continue;
        }
        chunks += chunksOf(result.text.length, input.chunkChars);
        codeBlocksStripped += fetched.codeBlocksStripped ?? 0;
        entry.title = fetched.meta.title;
      } else chunks += 1;
    }
    counts[action] += 1;
    note({
      documentId: entry.documentId,
      title: entry.title,
      action,
      skipReason: null,
      deferred: false,
    });
    retains.push({
      seq: 0,
      documentId: entry.documentId,
      action: 'retain',
      entry,
      status: 'pending',
      attempts: 0,
      errorCode: null,
    });
  }
  for (const { entry, action } of deferred)
    note({
      documentId: entry.documentId,
      title: entry.title,
      action,
      skipReason: null,
      deferred: true,
    });

  // Revocations and recorded skips, then deletes, before retains.
  const work = [...skips, ...deletes, ...retains].map((item, index) => ({
    ...item,
    seq: index + 1,
  }));
  return {
    counts,
    work,
    items,
    itemsTruncated,
    documents: seen.size,
    retains: retains.length,
    files,
    excluded: enumeration.excluded ?? [],
    found,
    codeBlocksStripped,
    chunks: inspect ? chunks : null,
    contentInspected: inspect,
    complete: enumeration.complete,
  };
}
