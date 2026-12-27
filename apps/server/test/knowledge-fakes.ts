/**
 * TEST ONLY: a small in-process fake of the Hindsight 1.3.3 HTTP API (the endpoints Studio uses),
 * served through an injected `fetch`. No port, no network. Records every call so tests can tell
 * what was (and was not) sent.
 */
import type { KnowledgeLlmProfile } from '@studio/contracts';
import type { FetchLike } from '../src/knowledge/hindsight.ts';
import type { ProfileProbe } from '../src/knowledge/profile.ts';

export const FAKE_KEY = 'test-knowledge-key-0123456789';

export interface FakeDoc {
  id: string;
  text: string;
  context: string | null;
  metadata: Record<string, string>;
  tags: string[];
  timestamp: string | null;
}

export interface FakeCall {
  method: string;
  path: string;
  body: unknown;
}

type Failure = { status: number } | 'network' | 'hang';
type Op = 'retain' | 'delete' | 'bank' | 'recall' | 'reflect';

export class FakeHindsight {
  readonly banks = new Map<
    string,
    { settings: Record<string, unknown>; docs: Map<string, FakeDoc> }
  >();
  readonly calls: FakeCall[] = [];
  /** Failures for the next matching calls (`retain`, `delete`, `any`). */
  readonly failures: {
    op: Op | 'any';
    failure: Failure;
    times: number;
    bank?: string;
  }[] = [];
  /** FAZ 7.4: observations per bank (consolidated facts over several documents' facts). */
  readonly observations = new Map<string, { id: string; text: string; sources: string[] }[]>();
  /** FAZ 7.4: banks listed by `GET /banks` that this fake does not hold (another instance's). */
  readonly extraBanks: string[] = [];
  /** FAZ 7.4: recalls wait this long (ms) before answering, unless aborted. */
  recallDelayMs = 0;
  /** Recalls being answered now, and the most seen at once (the gateway's gate). */
  recallsInFlight = 0;
  maxRecallsInFlight = 0;
  /** FAZ 7.4: what reflect answers (its facts are the bank's documents matching the query). */
  reflectText = 'Sentez yanıtı (sahte).';
  /** Retains wait for this before answering (cancel/interrupt tests). */
  gate: Promise<void> | null = null;
  healthy = true;
  /** Nothing answers (connection refused), like an unreachable address (FAZ 8 S8, K-276). */
  down = false;
  #released: (() => void) | null = null;

  hold(): void {
    this.gate = new Promise((resolve) => (this.#released = resolve));
  }

  release(): void {
    this.#released?.();
    this.gate = null;
  }

  fail(op: Op | 'any', failure: Failure, times = 1, bank?: string): void {
    this.failures.push({ op, failure, times, ...(bank ? { bank } : {}) });
  }

  recalls(bank?: string): FakeCall[] {
    return this.calls.filter(
      (c) =>
        c.method === 'POST' &&
        c.path.endsWith('/memories/recall') &&
        (bank === undefined || c.path.includes(`/banks/${encodeURIComponent(bank)}/`)),
    );
  }

  retains(): FakeCall[] {
    return this.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/memories'));
  }

  retainedIds(): string[] {
    return this.retains().flatMap((c) =>
      ((c.body as { items: { document_id: string }[] }).items ?? []).map((i) => i.document_id),
    );
  }

  docIds(bank: string): string[] {
    return [...(this.banks.get(bank)?.docs.keys() ?? [])].sort();
  }

  #failure(op: Op, bank: string): Failure | null {
    const index = this.failures.findIndex(
      (f) => (f.op === op || f.op === 'any') && (f.bank === undefined || f.bank === bank),
    );
    if (index < 0) return null;
    const entry = this.failures[index]!;
    entry.times -= 1;
    if (entry.times <= 0) this.failures.splice(index, 1);
    return entry.failure;
  }

  readonly fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    const path = decodeURIComponent(url.pathname);
    this.calls.push({ method, path: url.pathname, body });
    const json = (status: number, value: unknown): Response =>
      new Response(JSON.stringify(value), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    const signal = init.signal;
    const aborted = (): never => {
      throw new DOMException('aborted', 'AbortError');
    };
    if (signal?.aborted) aborted();
    if (this.down) throw new TypeError('fetch failed');

    if (path === '/health')
      return this.healthy ? json(200, { status: 'healthy' }) : json(503, { status: 'unhealthy' });
    if (path === '/version') return json(200, { api_version: '1.3.3', features: {} });
    const auth = (init.headers as Record<string, string> | undefined)?.authorization;
    if (auth !== `Bearer ${FAKE_KEY}`) return json(401, { detail: 'unauthorized' });

    if (url.pathname === '/v1/default/banks' && method === 'GET')
      return json(200, {
        banks: [...this.banks.keys(), ...this.extraBanks].map((bank_id) => ({ bank_id })),
      });
    const m = /^\/v1\/default\/banks\/([^/]+)(\/.*)?$/.exec(url.pathname);
    if (!m) return json(404, { detail: 'not found' });
    const bankId = decodeURIComponent(m[1]!);
    const rest = m[2] ?? '';
    const bank = this.banks.get(bankId);
    const op: Op | null =
      rest === '/memories' && method === 'POST'
        ? 'retain'
        : rest.startsWith('/documents/') && method === 'DELETE'
          ? 'delete'
          : rest === '' && method === 'PUT'
            ? 'bank'
            : rest === '/memories/recall' && method === 'POST'
              ? 'recall'
              : rest === '/reflect' && method === 'POST'
                ? 'reflect'
                : null;
    if (op) {
      const failure = this.#failure(op, bankId);
      if (failure === 'network') throw new TypeError('fetch failed');
      if (failure === 'hang')
        await new Promise((_, reject) =>
          signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          ),
        );
      if (failure && failure !== 'hang')
        return json(failure.status, { detail: 'failure with document text Favoriler' });
    }

    if (rest === '' && method === 'PUT') {
      const settings = (body ?? {}) as Record<string, unknown>;
      if (bank) bank.settings = { ...bank.settings, ...settings };
      else this.banks.set(bankId, { settings, docs: new Map() });
      return json(200, { bank_id: bankId });
    }
    if (rest === '' && method === 'DELETE') {
      if (!bank) return json(404, { detail: 'Bank not found' });
      this.banks.delete(bankId);
      return json(200, { success: true });
    }
    if (rest === '/memories' && method === 'POST') {
      if (this.gate) {
        const gate = this.gate;
        await Promise.race([
          gate,
          new Promise((_, reject) =>
            signal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError')),
            ),
          ),
        ]);
      }
      if (!bank) return json(404, { detail: 'Bank not found' });
      const items = (body as { items: Record<string, unknown>[] }).items;
      for (const item of items) {
        const id = item.document_id as string;
        bank.docs.set(id, {
          id,
          text: item.content as string,
          context: (item.context as string | undefined) ?? null,
          metadata: (item.metadata as Record<string, string>) ?? {},
          tags: (item.tags as string[]) ?? [],
          timestamp: (item.timestamp as string | undefined) ?? null,
        });
      }
      return json(200, { success: true, bank_id: bankId, items_count: items.length, async: false });
    }
    const doc = /^\/documents\/(.+)$/.exec(rest);
    if (doc && method === 'DELETE') {
      const id = decodeURIComponent(doc[1]!);
      if (!bank?.docs.has(id)) return json(404, { detail: 'Document not found' });
      bank.docs.delete(id);
      return json(200, { success: true, document_id: id, memory_units_deleted: 1, message: 'x' });
    }
    if (doc && method === 'GET') {
      const id = decodeURIComponent(doc[1]!);
      const found = bank?.docs.get(id);
      if (!found) return json(404, { detail: 'Document not found' });
      return json(200, {
        id,
        bank_id: bankId,
        original_text: found.text,
        document_metadata: found.metadata,
        tags: found.tags,
        content_hash: null,
        created_at: 'x',
        updated_at: 'x',
        memory_unit_count: 1,
      });
    }
    if (rest === '/documents' && method === 'GET') {
      if (!bank) return json(404, { detail: 'Bank not found' });
      const items = [...bank.docs.values()].map((d) => ({
        id: d.id,
        content_hash: null,
        updated_at: 'x',
        document_metadata: d.metadata,
        tags: d.tags,
        memory_unit_count: 1,
      }));
      return json(200, { items, total: items.length, limit: 100, offset: 0 });
    }
    if (rest === '/memories/recall' && method === 'POST') {
      if (this.recallDelayMs > 0) {
        this.recallsInFlight += 1;
        this.maxRecallsInFlight = Math.max(this.maxRecallsInFlight, this.recallsInFlight);
        try {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, this.recallDelayMs);
            signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(new DOMException('aborted', 'AbortError'));
            });
          });
        } finally {
          this.recallsInFlight -= 1;
        }
      }
      if (!bank) return json(404, { detail: 'Bank not found' });
      const request = body as { query: string; tags?: string[] };
      const matching = this.#matching(bankId, request.query, request.tags);
      const results: Record<string, unknown>[] = matching.map((d, i) => ({
        id: `f-${d.id}`,
        text: d.text.slice(0, 400),
        type: 'world',
        document_id: d.id,
        chunk_id: `${bankId}_${d.id}_0`,
        metadata: d.metadata,
        tags: d.tags,
        scores: { final: 0.9 - i * 0.01 },
      }));
      const sourceFacts: Record<string, unknown> = {};
      const words = this.#words(request.query);
      for (const obs of this.observations.get(bankId) ?? []) {
        if (!words.some((w) => obs.text.toLocaleLowerCase('tr').includes(w))) continue;
        results.push({
          id: obs.id,
          text: obs.text,
          type: 'observation',
          document_id: null,
          source_fact_ids: obs.sources.map((docId) => `sf-${docId}`),
          scores: { final: 0.95 },
        });
        for (const docId of obs.sources) {
          const d = bank.docs.get(docId);
          sourceFacts[`sf-${docId}`] = {
            id: `sf-${docId}`,
            text: d?.text.slice(0, 200) ?? '',
            type: 'world',
            document_id: docId,
            metadata: d?.metadata ?? {},
            tags: d?.tags ?? [],
          };
        }
      }
      return json(200, { results, source_facts: sourceFacts });
    }
    if (rest === '/reflect' && method === 'POST') {
      if (!bank) return json(404, { detail: 'Bank not found' });
      const matching = this.#matching(bankId, (body as { query: string }).query);
      return json(200, {
        text: this.reflectText,
        abstained: matching.length === 0,
        based_on: {
          memories: matching.map((d) => ({
            id: `f-${d.id}`,
            text: d.text.slice(0, 200),
            type: 'world',
            document_id: d.id,
            metadata: d.metadata,
          })),
        },
      });
    }
    return json(404, { detail: 'not found' });
  };

  #words(query: string): string[] {
    return String(query)
      .toLocaleLowerCase('tr')
      .split(/\s+/)
      .filter((w) => w.length > 3);
  }

  #matching(bankId: string, query: string, tags?: string[]): FakeDoc[] {
    const words = this.#words(query);
    return [...(this.banks.get(bankId)?.docs.values() ?? [])].filter(
      (d) =>
        words.some((w) => d.text.toLocaleLowerCase('tr').includes(w)) &&
        (!tags || tags.length === 0 || tags.some((t) => d.tags.includes(t))),
    );
  }
}

export class FakeProbe implements ProfileProbe {
  observed: KnowledgeLlmProfile = 'subscription';
  calls = 0;
  /** Switches the profile after this many observations (mid-run switch). */
  switchAfter: { calls: number; to: KnowledgeLlmProfile } | null = null;

  async observe(): Promise<KnowledgeLlmProfile> {
    this.calls += 1;
    if (this.switchAfter && this.calls > this.switchAfter.calls)
      this.observed = this.switchAfter.to;
    return this.observed;
  }
}
