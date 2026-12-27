import type { RunReport } from '@studio/contracts';

/** Finished runs whose built report is kept in memory. */
export const REPORT_CACHE_MAX_ENTRIES = 24;
/** Estimated size of every kept report and export copy together (I-01). */
export const REPORT_CACHE_MAX_BYTES = 64 * 1024 * 1024;

interface Entry {
  key: string;
  report: RunReport;
  exported: RunReport | null;
  bytes: number;
}

/** Size estimate of a report tree: the length of its JSON text (about its UTF-8 bytes). */
export const reportBytes = (report: RunReport): number => JSON.stringify(report).length;

/**
 * Built reports, least recently used first out, bounded by count AND by estimated bytes (I-01):
 * a run with thousands of evidence records no longer keeps hundreds of MB alive. A report larger
 * than the whole budget is not kept (it is built again on every read).
 */
export class ReportCache {
  readonly #entries = new Map<string, Entry>();
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  readonly #measure: (report: RunReport) => number;
  #bytes = 0;

  constructor(
    options: {
      maxEntries?: number;
      maxBytes?: number;
      measure?: (report: RunReport) => number;
    } = {},
  ) {
    this.#measure = options.measure ?? reportBytes;
    this.#maxEntries = options.maxEntries ?? REPORT_CACHE_MAX_ENTRIES;
    this.#maxBytes = options.maxBytes ?? REPORT_CACHE_MAX_BYTES;
  }

  get size(): number {
    return this.#entries.size;
  }

  get bytes(): number {
    return this.#bytes;
  }

  /** The kept report when its key still matches; refreshes its place in the LRU order. */
  get(runId: string, key: string): RunReport | undefined {
    const hit = this.#entries.get(runId);
    if (!hit || hit.key !== key) return undefined;
    this.#entries.delete(runId);
    this.#entries.set(runId, hit);
    return hit.report;
  }

  set(runId: string, key: string, report: RunReport): void {
    this.delete(runId);
    const bytes = this.#measure(report);
    if (bytes > this.#maxBytes) return;
    this.#entries.set(runId, { key, report, exported: null, bytes });
    this.#bytes += bytes;
    this.#evict();
  }

  /** The export copy of a kept report, built by `build` once and kept with it. */
  exported(runId: string, key: string, build: () => RunReport): RunReport | undefined {
    const entry = this.#entries.get(runId);
    if (!entry || entry.key !== key) return undefined;
    if (entry.exported === null) {
      const exported = build();
      const bytes = this.#measure(exported);
      entry.exported = exported;
      entry.bytes += bytes;
      this.#bytes += bytes;
      this.#evict(runId);
      // Evicted itself (alone over budget): the copy is still returned, just not kept.
    }
    return entry.exported;
  }

  delete(runId: string): void {
    const entry = this.#entries.get(runId);
    if (!entry) return;
    this.#entries.delete(runId);
    this.#bytes -= entry.bytes;
  }

  clear(): void {
    this.#entries.clear();
    this.#bytes = 0;
  }

  /** Oldest out until both bounds hold; `keep` goes last (it was just used). */
  #evict(keep?: string): void {
    for (const runId of [...this.#entries.keys()]) {
      if (this.#entries.size <= this.#maxEntries && this.#bytes <= this.#maxBytes) return;
      if (runId !== keep) this.delete(runId);
    }
    if (this.#bytes > this.#maxBytes && keep !== undefined) this.delete(keep);
  }
}
