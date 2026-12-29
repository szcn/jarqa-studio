/**
 * FAZ 7.3 knowledge, gaps and QA (K-210 – K-214): events a second tab needs, the final run event
 * after the state is final, `blockedBy` reasons, `PATCH` (name, enable, scope, policy) and the
 * bank moves of K-182, the `-local` scope collision, and a symbolic-link escape at fetch time.
 * Synthetic "Favoriler" Markdown documents and the in-process fake Hindsight only.
 */
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  KNOWLEDGE_SCOPE_PATTERN,
  KnowledgeBlockedReason,
  KnowledgeDocumentListResponse,
  KnowledgeSource,
  KnowledgeSyncPlan,
  KnowledgeSyncRun,
} from '@studio/contracts';
import type { ExecutionEvent } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { SourceError } from '../src/knowledge/adapter.ts';
import type { AdapterSource } from '../src/knowledge/adapter.ts';
import { MarkdownAdapter } from '../src/knowledge/markdown.ts';
import { expectApiError, post } from './chat-helpers.ts';
import { onCleanup, startApp, tempDir } from './helpers.ts';
import { FAKE_KEY, FakeHindsight, FakeProbe } from './knowledge-fakes.ts';

const DOCS: Record<string, string> = {
  'favoriler/kurallar.md': '# Favoriler iş kuralları\n\nEn fazla 500 favori.\n',
  'favoriler/api.md': '# Favoriler API\n\n`POST /favorites/{advertId}` ikinci istekte 409.\n',
  'favoriler/test.md': '# Favoriler test senaryoları\n\nGiriş yoksa giriş sayfası.\n',
  'favoriler/hatalar.md': '# Favoriler geçmiş hataları\n\nFAV-1201 sayfalama.\n',
  'favoriler/mimari.md': '# Favoriler mimarisi\n\nPostgreSQL ve kuyruk.\n',
};

interface Ctx {
  app: FastifyInstance;
  hs: FakeHindsight;
  probe: FakeProbe;
  root: string;
  kb: string;
  events: ExecutionEvent[];
}

function writeDocs(dir: string, docs: Record<string, string>): void {
  for (const [rel, text] of Object.entries(docs)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
}

async function setup(
  options: { maxDocsPerRun?: number; codeExternal?: boolean } = {},
): Promise<Ctx> {
  const root = tempDir('kb-qa-');
  const kb = path.join(root, 'favoriler-kb');
  writeDocs(kb, DOCS);
  const hs = new FakeHindsight();
  const probe = new FakeProbe();
  const { app } = await startApp({
    config: {
      knowledge: {
        enabled: true,
        url: 'http://127.0.0.1:8928',
        timeoutMs: 2000,
        roots: [root],
        bankPrefix: 'tst',
        concurrency: 1,
        maxDocsPerRun: options.maxDocsPerRun ?? 50,
        retainTimeoutMs: 60_000,
        profileProbe: 'off',
        ...(options.codeExternal !== undefined ? { codeExternal: options.codeExternal } : {}),
      },
    },
    knowledge: {
      apiKey: async () => FAKE_KEY,
      fetch: hs.fetch,
      profileProbe: probe,
      retry: { attempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
      sleep: async () => {},
    },
  });
  const events: ExecutionEvent[] = [];
  onCleanup(
    app.studio.bus.subscribe((event) => {
      if (event.type.startsWith('knowledge.')) events.push(event);
    }),
  );
  return { app, hs, probe, root, kb, events };
}

async function createSource(ctx: Ctx, extra: Record<string, unknown> = {}) {
  const res = await post(ctx.app, '/api/knowledge/sources', {
    kind: 'markdown',
    name: 'Favoriler KB',
    location: { type: 'directory', path: ctx.kb },
    collection: 'fav-kb',
    scope: 'kb-fav',
    area: 'domain_knowledge',
    contentPolicy: 'external_model_allowed',
    ...extra,
  });
  expect(res.statusCode, res.body).toBe(201);
  return KnowledgeSource.parse(res.json());
}

const patch = (ctx: Ctx, id: string, payload: object) =>
  ctx.app.inject({ method: 'PATCH', url: `/api/knowledge/sources/${id}`, payload });

async function preview(ctx: Ctx, id: string): Promise<KnowledgeSyncPlan> {
  const res = await post(ctx.app, `/api/knowledge/sources/${id}/preview`, {});
  expect(res.statusCode, res.body).toBe(200);
  return KnowledgeSyncPlan.parse(res.json());
}

async function getRun(ctx: Ctx, id: string): Promise<KnowledgeSyncRun> {
  const res = await ctx.app.inject({ method: 'GET', url: `/api/knowledge/runs/${id}` });
  expect(res.statusCode, res.body).toBe(200);
  return KnowledgeSyncRun.parse(res.json());
}

async function sync(ctx: Ctx, id: string, body: object = {}): Promise<KnowledgeSyncRun> {
  const res = await post(ctx.app, `/api/knowledge/sources/${id}/sync`, body);
  expect(res.statusCode, res.body).toBe(202);
  await ctx.app.studio.knowledge!.engine.settled();
  return getRun(ctx, KnowledgeSyncRun.parse(res.json()).id);
}

async function docs(ctx: Ctx, sourceId: string) {
  const res = await ctx.app.inject({
    method: 'GET',
    url: `/api/knowledge/documents?sourceId=${sourceId}&limit=500`,
  });
  return KnowledgeDocumentListResponse.parse(res.json()).items;
}

const ID = (rel: string): string => `markdown/fav-kb/favoriler/${rel}`;

describe('knowledge events for a second tab (gap 2)', () => {
  it('document delete and include publish knowledge.source.changed; a profile change publishes knowledge.profile.changed', async () => {
    const ctx = await setup();
    const source = await createSource(ctx);
    await sync(ctx, source.id);
    const ref = { sourceId: source.id, documentId: ID('mimari.md') };

    ctx.events.length = 0;
    expect((await post(ctx.app, '/api/knowledge/documents/delete', ref)).statusCode).toBe(200);
    expect(ctx.events.map((e) => [e.type, e.payload])).toEqual([
      ['knowledge.source.changed', { sourceId: source.id, deleted: false }],
    ]);

    ctx.events.length = 0;
    expect((await post(ctx.app, '/api/knowledge/documents/include', ref)).statusCode).toBe(200);
    expect(ctx.events.map((e) => [e.type, e.payload])).toEqual([
      ['knowledge.source.changed', { sourceId: source.id, deleted: false }],
    ]);

    ctx.events.length = 0;
    const declared = await ctx.app.inject({
      method: 'PUT',
      url: '/api/knowledge/profile',
      payload: { declared: 'local' },
    });
    expect(declared.statusCode).toBe(200);
    expect(ctx.events.map((e) => [e.type, e.payload])).toEqual([['knowledge.profile.changed', {}]]);
    // Ids and counts only: no title, path or text in any knowledge event.
    expect(JSON.stringify(ctx.events)).not.toMatch(/Favoriler|mimari|PostgreSQL/);
  });
});

describe('the final run event goes out after the state is final (gap 3)', () => {
  it('on the final knowledge.sync.changed the engine is free and GET shows the final status and resumable', async () => {
    const ctx = await setup();
    const source = await createSource(ctx);
    const seen: { status: string; active: unknown; view: KnowledgeSyncRun }[] = [];
    onCleanup(
      ctx.app.studio.bus.subscribe((event) => {
        if (event.type !== 'knowledge.sync.changed') return;
        const { status, runId } = event.payload;
        if (status === 'running' || status === 'cancelling') return;
        seen.push({
          status,
          active: ctx.app.studio.knowledge!.engine.activeRun,
          view: ctx.app.studio.knowledge!.service.getRun(runId),
        });
      }),
    );

    // Cancelled with work left: resumable must already be true on the event.
    ctx.hs.hold();
    const started = KnowledgeSyncRun.parse(
      (await post(ctx.app, `/api/knowledge/sources/${source.id}/sync`, {})).json(),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    await post(ctx.app, `/api/knowledge/runs/${started.id}/cancel`, {});
    ctx.hs.release();
    await ctx.app.studio.knowledge!.engine.settled();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ status: 'cancelled', active: null });
    expect(seen[0]!.view).toMatchObject({ status: 'cancelled', resumable: true });
    expect(seen[0]!.view.finishedAt).not.toBeNull();

    // Completed: final status on the event, nothing to resume.
    await post(ctx.app, `/api/knowledge/runs/${started.id}/resume`, {});
    await ctx.app.studio.knowledge!.engine.settled();
    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatchObject({ status: 'completed', active: null });
    expect(seen[1]!.view).toMatchObject({ status: 'completed', resumable: false });

    // Failed (Hindsight down for good): resumable on the event.
    for (const n of [1, 2, 3])
      writeFileSync(path.join(ctx.kb, `favoriler/yeni-${n}.md`), `# Yeni ${n}\n\nyeni metin\n`);
    ctx.hs.fail('retain', { status: 503 }, 100);
    await sync(ctx, source.id);
    expect(seen[2]).toMatchObject({ status: 'failed', active: null });
    expect(seen[2]!.view).toMatchObject({ failure: 'knowledge_unavailable', resumable: true });
    ctx.hs.failures.length = 0;

    // Purge: the sync event (completed) comes first, then the source's `deleted` event, and the
    // source is gone by then.
    ctx.events.length = 0;
    await ctx.app.inject({ method: 'DELETE', url: `/api/knowledge/sources/${source.id}` });
    await ctx.app.studio.knowledge!.engine.settled();
    const tail = ctx.events.slice(-2).map((e) => e.type);
    expect(tail).toEqual(['knowledge.sync.changed', 'knowledge.source.changed']);
    expect(ctx.events.at(-1)!.payload).toEqual({ sourceId: source.id, deleted: true });
    expect(ctx.app.studio.knowledge!.service.store.source(source.id)).toBeUndefined();
  });
});

describe('blockedBy reasons are in the contract (gap 5)', () => {
  it('names exactly the reasons the server gives', async () => {
    expect(KnowledgeBlockedReason.options).toEqual([
      'source_deleting',
      'source_disabled',
      'run_active',
      'profile_not_local',
    ]);
    // `profile_not_local` exists only under K-183 (`STUDIO_KNOWLEDGE_CODE_EXTERNAL=deny`).
    const ctx = await setup({ codeExternal: false });
    const a = await createSource(ctx);
    const b = await createSource(ctx, { collection: 'fav-kb-2', scope: 'kb-fav-2' });
    await sync(ctx, a.id);

    expect((await patch(ctx, b.id, { enabled: false })).statusCode).toBe(200);
    expect((await preview(ctx, b.id)).blockedBy).toBe('source_disabled');
    expect((await patch(ctx, b.id, { enabled: true })).statusCode).toBe(200);
    expect((await preview(ctx, b.id)).blockedBy).toBeNull();

    // Another source's run is active.
    ctx.hs.hold();
    await post(ctx.app, `/api/knowledge/sources/${b.id}/sync`, {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await preview(ctx, a.id)).blockedBy).toBe('run_active');
    ctx.hs.release();
    await ctx.app.studio.knowledge!.engine.settled();

    // A purge that failed leaves the source deleting.
    ctx.hs.fail('delete', { status: 503 }, 100);
    await ctx.app.inject({ method: 'DELETE', url: `/api/knowledge/sources/${a.id}` });
    await ctx.app.studio.knowledge!.engine.settled();
    expect((await preview(ctx, a.id)).blockedBy).toBe('source_deleting');
    ctx.hs.failures.length = 0;

    // A local_only source without a verified local profile.
    const c = await createSource(ctx, {
      collection: 'fav-kb-3',
      scope: 'kb-fav-3',
      contentPolicy: 'local_only',
    });
    expect((await preview(ctx, c.id)).blockedBy).toBe('profile_not_local');
  });
});

describe('PATCH a source: name, enable, scope, policy (gap 6, K-182, K-183)', () => {
  it('a rename changes nothing in the banks; it is announced; a deleting source refuses changes', async () => {
    const ctx = await setup();
    const source = await createSource(ctx);
    await sync(ctx, source.id);
    ctx.events.length = 0;
    const renamed = await patch(ctx, source.id, { name: '  Favoriler bilgi tabanı  ' });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(KnowledgeSource.parse(renamed.json())).toMatchObject({
      name: 'Favoriler bilgi tabanı',
      bank: 'tst-kb-fav',
      documentCount: 5,
    });
    expect(ctx.events.map((e) => e.type)).toEqual(['knowledge.source.changed']);
    const plan = await preview(ctx, source.id);
    expect(plan.counts).toMatchObject({ new: 0, changed: 0, unchanged: 5, deleted: 0 });
    // Kind and collection are not editable (document ids come from them).
    expectApiError(await patch(ctx, source.id, { collection: 'other' }), 400, 'validation_failed');
    expectApiError(await patch(ctx, source.id, {}), 400, 'validation_failed');

    ctx.hs.fail('delete', { status: 503 }, 100);
    await ctx.app.inject({ method: 'DELETE', url: `/api/knowledge/sources/${source.id}` });
    await ctx.app.studio.knowledge!.engine.settled();
    expectApiError(await patch(ctx, source.id, { name: 'x' }), 409, 'conflict');
    expectApiError(await patch(ctx, source.id, { enabled: false }), 409, 'conflict');
  });

  it('switched off: no sync and no resume of an unfinished sync run (resumable false); on again: resumable', async () => {
    const ctx = await setup();
    const source = await createSource(ctx);
    ctx.hs.fail('retain', { status: 503 }, 100);
    const failed = await sync(ctx, source.id);
    expect(failed).toMatchObject({ status: 'failed', resumable: true });
    ctx.hs.failures.length = 0;
    const attempts = ctx.hs.retains().length;

    const off = await patch(ctx, source.id, { enabled: false });
    expect(KnowledgeSource.parse(off.json())).toMatchObject({
      enabled: false,
      status: 'access_revoked',
    });
    expectApiError(
      await post(ctx.app, `/api/knowledge/sources/${source.id}/sync`, {}),
      409,
      'conflict',
    );
    expect((await getRun(ctx, failed.id)).resumable).toBe(false);
    expectApiError(
      await post(ctx.app, `/api/knowledge/runs/${failed.id}/resume`, {}),
      409,
      'conflict',
    );
    expect(ctx.hs.retains()).toHaveLength(attempts);
    expect(ctx.hs.docIds('tst-kb-fav')).toEqual([]);

    await patch(ctx, source.id, { enabled: true });
    expect((await getRun(ctx, failed.id)).resumable).toBe(true);
    expect((await post(ctx.app, `/api/knowledge/runs/${failed.id}/resume`, {})).statusCode).toBe(
      202,
    );
    await ctx.app.studio.knowledge!.engine.settled();
    expect(ctx.hs.docIds('tst-kb-fav')).toHaveLength(5);
  });

  it('a policy change to local_only moves the documents to the -local bank only under a verified local profile, also on resume (deny)', async () => {
    const ctx = await setup({ codeExternal: false });
    const source = await createSource(ctx);
    await sync(ctx, source.id);
    expect(ctx.hs.docIds('tst-kb-fav')).toHaveLength(5);

    const moved = await patch(ctx, source.id, { contentPolicy: 'local_only' });
    expect(KnowledgeSource.parse(moved.json()).bank).toBe('tst-kb-fav-local');
    // Subscription profile: refused, nothing moved or sent.
    ctx.probe.observed = 'subscription';
    expect((await preview(ctx, source.id)).blockedBy).toBe('profile_not_local');
    expectApiError(
      await post(ctx.app, `/api/knowledge/sources/${source.id}/sync`, {}),
      409,
      'knowledge_profile_refused',
    );
    const retainsBefore = ctx.hs.retains().length;

    // Verified local: the run starts, the profile flips after the first retain; the run stops.
    ctx.probe.observed = 'local';
    await ctx.app.inject({
      method: 'PUT',
      url: '/api/knowledge/profile',
      payload: { declared: 'local' },
    });
    ctx.probe.switchAfter = { calls: ctx.probe.calls + 2, to: 'subscription' };
    const run = await sync(ctx, source.id);
    expect(run).toMatchObject({ status: 'failed', failure: 'profile_not_local', resumable: true });
    expect(ctx.hs.retains().length - retainsBefore).toBe(1);
    // Every retain since the move went to the local bank, and that bank keeps observations off.
    for (const call of ctx.hs.retains().slice(retainsBefore))
      expect(call.path).toContain('/banks/tst-kb-fav-local/');
    expect(ctx.hs.banks.get('tst-kb-fav-local')!.settings.enable_observations).toBe(false);

    // Resume is refused while the profile is not verified local.
    expectApiError(
      await post(ctx.app, `/api/knowledge/runs/${run.id}/resume`, {}),
      409,
      'knowledge_profile_refused',
    );
    ctx.probe.switchAfter = null;
    ctx.probe.observed = 'local';
    expect((await post(ctx.app, `/api/knowledge/runs/${run.id}/resume`, {})).statusCode).toBe(202);
    await ctx.app.studio.knowledge!.engine.settled();
    expect(ctx.hs.docIds('tst-kb-fav')).toEqual([]);
    expect(ctx.hs.docIds('tst-kb-fav-local')).toHaveLength(5);
    for (const doc of await docs(ctx, source.id))
      expect(doc).toMatchObject({ bank: 'tst-kb-fav-local', status: 'synced' });
  });

  it('a scope move empties the old bank in the first run even when retains are deferred (maxDocs)', async () => {
    const ctx = await setup({ maxDocsPerRun: 2 });
    const source = await createSource(ctx);
    await sync(ctx, source.id, { maxDocs: 10 });
    expect(ctx.hs.docIds('tst-kb-fav')).toHaveLength(5);

    await patch(ctx, source.id, { scope: 'kb-fav-ekip' });
    const plan = await preview(ctx, source.id);
    expect(plan.counts).toMatchObject({ changed: 2, deferred: 3, deleted: 3 });
    const first = await sync(ctx, source.id);
    expect(first.status).toBe('completed');
    // Nothing is left for the old scope to read; two are in the new bank already.
    expect(ctx.hs.docIds('tst-kb-fav')).toEqual([]);
    expect(ctx.hs.docIds('tst-kb-fav-ekip')).toHaveLength(2);
    const waiting = (await docs(ctx, source.id)).filter((d) => d.bank === null);
    expect(waiting).toHaveLength(3);
    for (const doc of waiting) expect(doc.status).toBe('deleted');

    await sync(ctx, source.id);
    await sync(ctx, source.id);
    expect(ctx.hs.docIds('tst-kb-fav-ekip')).toHaveLength(5);
    expect((await preview(ctx, source.id)).counts).toMatchObject({ unchanged: 5, deleted: 0 });
  });

  it('a scope may not end in -local: its bank would be another scope’s local_only bank (K-210)', async () => {
    expect(KNOWLEDGE_SCOPE_PATTERN.test('kb-fav')).toBe(true);
    expect(KNOWLEDGE_SCOPE_PATTERN.test('kb-fav-local')).toBe(false);
    expect(KNOWLEDGE_SCOPE_PATTERN.test('local')).toBe(true);
    expect(KNOWLEDGE_SCOPE_PATTERN.test('kb-localx')).toBe(true);
    const ctx = await setup();
    const local = await createSource(ctx, { contentPolicy: 'local_only' });
    expect(local.bank).toBe('tst-kb-fav-local');
    const res = await post(ctx.app, '/api/knowledge/sources', {
      kind: 'markdown',
      name: 'x',
      location: { type: 'directory', path: ctx.kb },
      collection: 'fav-kb-2',
      scope: 'kb-fav-local',
      area: 'domain_knowledge',
      contentPolicy: 'external_model_allowed',
    });
    expectApiError(res, 400, 'validation_failed');
    expectApiError(await patch(ctx, local.id, { scope: 'kb-x-local' }), 400, 'validation_failed');
  });
});

describe('K-183 guard on a retried retain (QA)', () => {
  it('a retry after a backoff checks the profile again: switched meanwhile, the retry is not sent (deny)', async () => {
    const ctx = await setup({ codeExternal: false });
    ctx.probe.observed = 'local';
    await ctx.app.inject({
      method: 'PUT',
      url: '/api/knowledge/profile',
      payload: { declared: 'local' },
    });
    const source = await createSource(ctx, { contentPolicy: 'local_only' });
    ctx.hs.fail('retain', { status: 503 }, 1);
    // Observations: the start (1), the first attempt (2); the retry's check sees subscription.
    ctx.probe.switchAfter = { calls: ctx.probe.calls + 2, to: 'subscription' };
    const run = await sync(ctx, source.id);
    expect(run).toMatchObject({ status: 'failed', failure: 'profile_not_local', resumable: true });
    expect(ctx.hs.retains()).toHaveLength(1);
    expect(ctx.hs.docIds('tst-kb-fav-local')).toEqual([]);
  });
});

describe('markdown fetch never leaves the source directory (QA)', () => {
  it('a directory replaced by a symbolic link after the walk, or a symlinked file, is not read', async () => {
    const root = tempDir('kb-qa-link-');
    const dir = path.join(root, 'kb');
    writeDocs(dir, { 'alt/a.md': '# A\n\niç metin\n', 'b.md': '# B\n\nmetin\n' });
    const outside = tempDir('kb-qa-out-');
    writeDocs(outside, { 'a.md': '# Dışarı\n\nDIŞARIDAKİ GİZLİ METİN\n', 'c.md': '# C\n\nc\n' });
    const adapter = new MarkdownAdapter({ roots: [root] });
    const source: AdapterSource = {
      id: '00000000-0000-4000-8000-000000000001',
      kind: 'markdown',
      name: 'x',
      location: { type: 'directory', path: dir },
      collection: 'kb',
      scope: 'kb',
      area: 'domain_knowledge',
      contentPolicy: 'external_model_allowed',
      options: {
        include: [],
        exclude: [],
        maxFileBytes: 96_000,
        stripCodeBlocks: false,
        cards: false,
        maskSecrets: false,
        maskPersonalData: false,
        codeDocs: 'auto',
        codeInclude: [],
        codeDetail: false,
      },
    };
    const signal = new AbortController().signal;
    const listed = await adapter.enumerate(source, signal);
    const entry = listed.entries.find((e) => e.locator === 'alt/a.md')!;
    expect((await adapter.fetch(source, entry)).ok).toBe(true);

    // The walk saw a directory; now it is a link to outside the root.
    renameSync(path.join(dir, 'alt'), path.join(dir, 'alt-old'));
    symlinkSync(outside, path.join(dir, 'alt'));
    await expect(adapter.fetch(source, entry)).rejects.toBeInstanceOf(SourceError);
    await expect(adapter.fetch(source, entry)).rejects.toMatchObject({
      code: 'item_unreadable',
    });
    // A file that became a link (even inside the root) is not followed.
    symlinkSync(path.join(dir, 'b.md'), path.join(dir, 'c.md'));
    await expect(
      adapter.fetch(source, { ...entry, documentId: 'markdown/kb/c.md', locator: 'c.md' }),
    ).rejects.toMatchObject({ code: 'item_unreadable' });
    // A locator that climbs out is refused before any read.
    await expect(
      adapter.fetch(source, { ...entry, locator: '../kb-qa-out/a.md' }),
    ).rejects.toMatchObject({ code: 'item_unreadable' });
  });
});
