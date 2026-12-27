/**
 * FAZ 7.3 knowledge ingestion, through the real app and routes, against the in-process fake
 * Hindsight (`knowledge-fakes.ts`, test-only). Synthetic "Favoriler" Markdown documents only.
 */
import { MemoryJiraSecrets } from '../../../tests/fixtures/jira-mock/secrets.ts';
import { chmodSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  KnowledgeDocumentListResponse,
  KnowledgeHealth,
  KnowledgeRunListResponse,
  KnowledgeSource,
  KnowledgeSourceListResponse,
  KnowledgeSyncPlan,
  KnowledgeSyncRun,
} from '@studio/contracts';
import type { ExecutionEvent } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { expectApiError, post } from './chat-helpers.ts';
import { onCleanup, startApp, tempDir, testConfig } from './helpers.ts';
import { MemoryCredentialStore } from './fake-provider.ts';
import { FAKE_KEY, FakeHindsight, FakeProbe } from './knowledge-fakes.ts';

const DOCS: Record<string, string> = {
  'favoriler/kurallar.md': `---
title: Favoriler iş kuralları
domain: favoriler
version: 3
sources:
  - repo: favorites-service
    commit: ab12cd34
---
# Favoriler iş kuralları

- Bir kullanıcı en fazla 500 ilanı favoriye ekleyebilir.
- Favoriye eklenen ilan yayından kalkınca listede "yayında değil" olarak görünür.
`,
  'favoriler/api.md': `# Favoriler API

\`POST /favorites/{advertId}\` ilanı favoriye ekler; ikinci istek 409 döner.
Test hesabı password: S3cr3t-Value-99 ile girilir.
Destek: 0532 123 45 67
`,
  'favoriler/test-senaryolari.md': `---
knowledge_area: qa_standards
---
# Favoriler test senaryoları

1. Giriş yapmamış kullanıcı favori düğmesine basınca giriş sayfasına gider.
2. 501. ilan eklenmek istenince uyarı görünür.
`,
  'favoriler/gecmis-hatalar.md': `# Favoriler geçmiş hataları

FAV-1201: Liste sayfası 200 favoride yavaşladı; sayfalama eklendi (2.4.0).
`,
  'favoriler/mimari.md': `# Favoriler mimarisi

Favoriler servisi PostgreSQL'de saklar, ilan değişikliklerini kuyruktan dinler.
`,
};

const SECRET_ONLY = `# Ortam

password: hunter2-very-secret
token: ghp_${'a'.repeat(36)}
api_key: sk-proj-${'b'.repeat(30)}
`;

interface Ctx {
  app: FastifyInstance;
  hs: FakeHindsight;
  probe: FakeProbe;
  root: string;
  kb: string;
  dataDir: string;
  events: ExecutionEvent[];
}

function writeDocs(dir: string, docs: Record<string, string>): void {
  for (const [rel, text] of Object.entries(docs)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
}

function knowledgeConfig(root: string, extra: Partial<NonNullable<Config['knowledge']>> = {}) {
  return {
    enabled: true,
    url: 'http://127.0.0.1:8928',
    timeoutMs: 2000,
    roots: [root],
    bankPrefix: 'tst',
    concurrency: 1,
    maxDocsPerRun: 50,
    retainTimeoutMs: 60_000,
    profileProbe: 'off' as const,
    ...extra,
  };
}

async function setup(
  options: {
    dataDir?: string;
    hs?: FakeHindsight;
    probe?: FakeProbe;
    root?: string;
    /** K-317: `STUDIO_KNOWLEDGE_CODE_EXTERNAL` (default allow). */
    codeExternal?: boolean;
  } = {},
): Promise<Ctx> {
  const root = options.root ?? tempDir('kb-root-');
  const kb = path.join(root, 'favoriler-kb');
  if (!options.root) writeDocs(kb, DOCS);
  const hs = options.hs ?? new FakeHindsight();
  const probe = options.probe ?? new FakeProbe();
  const { app, dataDir } = await startApp({
    ...(options.dataDir ? { dataDir: options.dataDir } : {}),
    config: {
      knowledge: knowledgeConfig(
        root,
        options.codeExternal !== undefined ? { codeExternal: options.codeExternal } : {},
      ),
    },
    knowledge: {
      apiKey: async () => FAKE_KEY,
      fetch: hs.fetch,
      profileProbe: probe,
      retry: { attempts: 3, baseDelayMs: 0, maxDelayMs: 0 },
      sleep: async () => {},
    },
  });
  const events: ExecutionEvent[] = [];
  const off = app.studio.bus.subscribe((event) => {
    if (event.type.startsWith('knowledge.')) events.push(event);
  });
  onCleanup(off);
  return { app, hs, probe, root, kb, dataDir, events };
}

async function createSource(
  ctx: Ctx,
  extra: Record<string, unknown> = {},
): Promise<KnowledgeSource> {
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

async function preview(ctx: Ctx, id: string, body: object = {}): Promise<KnowledgeSyncPlan> {
  const res = await post(ctx.app, `/api/knowledge/sources/${id}/preview`, body);
  expect(res.statusCode, res.body).toBe(200);
  return KnowledgeSyncPlan.parse(res.json());
}

async function sync(ctx: Ctx, id: string, body: object = {}): Promise<KnowledgeSyncRun> {
  const res = await post(ctx.app, `/api/knowledge/sources/${id}/sync`, body);
  expect(res.statusCode, res.body).toBe(202);
  await ctx.app.studio.knowledge!.engine.settled();
  return getRun(ctx, KnowledgeSyncRun.parse(res.json()).id);
}

async function getRun(ctx: Ctx, id: string): Promise<KnowledgeSyncRun> {
  const res = await ctx.app.inject({ method: 'GET', url: `/api/knowledge/runs/${id}` });
  expect(res.statusCode, res.body).toBe(200);
  return KnowledgeSyncRun.parse(res.json());
}

async function docs(ctx: Ctx, sourceId: string) {
  const res = await ctx.app.inject({
    method: 'GET',
    url: `/api/knowledge/documents?sourceId=${sourceId}&limit=500`,
  });
  expect(res.statusCode, res.body).toBe(200);
  return KnowledgeDocumentListResponse.parse(res.json()).items;
}

const ID = (rel: string): string => `markdown/fav-kb/favoriler/${rel}`;

describe('knowledge: sources and the markdown adapter', () => {
  it('lists adapters (markdown, the two dumps and git), roots and the bank prefix', async () => {
    const ctx = await setup();
    const res = await ctx.app.inject({ method: 'GET', url: '/api/knowledge/sources' });
    const list = KnowledgeSourceListResponse.parse(res.json());
    expect(list.adapters.map((a) => [a.kind, a.available])).toEqual([
      ['jira', true],
      ['confluence', true],
      ['markdown', true],
      ['git', true],
    ]);
    expect(list.bankPrefix).toBe('tst');
    expect(list.roots).toHaveLength(1);
    // No git root configured: none listed (every git source refused, K-200).
    expect(list.gitRoots).toEqual([]);
  });

  it('creates a source; bank = prefix + scope (+ -local); kind/location and policy rules hold', async () => {
    const ctx = await setup();
    const source = await createSource(ctx);
    expect(source.bank).toBe('tst-kb-fav');
    expect(source.status).toBe('never_synced');
    // Collection unique per kind.
    const again = await post(ctx.app, '/api/knowledge/sources', {
      kind: 'markdown',
      name: 'x',
      location: { type: 'directory', path: ctx.kb },
      collection: 'fav-kb',
      scope: 'kb-fav',
      area: 'domain_knowledge',
      contentPolicy: 'external_model_allowed',
    });
    expectApiError(again, 409, 'conflict');
    // Markdown reads a directory, not a dump.
    expectApiError(
      await post(ctx.app, '/api/knowledge/sources', {
        kind: 'markdown',
        name: 'x',
        location: { type: 'dump', path: ctx.kb },
        collection: 'other',
        scope: 'kb-fav',
        area: 'domain_knowledge',
        contentPolicy: 'external_model_allowed',
      }),
      400,
      'knowledge_location_forbidden',
    );
    // Git is code-derived: local_only only; and a git source needs a git root (none here, K-200).
    expectApiError(
      await post(ctx.app, '/api/knowledge/sources', {
        kind: 'git',
        name: 'x',
        location: { type: 'directory', path: ctx.kb },
        collection: 'repo',
        scope: 'repo',
        area: 'architecture',
        contentPolicy: 'external_model_allowed',
      }),
      400,
      'knowledge_profile_refused',
    );
    expectApiError(
      await post(ctx.app, '/api/knowledge/sources', {
        kind: 'git',
        name: 'x',
        location: { type: 'directory', path: ctx.kb },
        collection: 'repo',
        scope: 'repo',
        area: 'architecture',
        contentPolicy: 'local_only',
      }),
      403,
      'knowledge_location_forbidden',
    );
  });

  it('refuses a directory outside the authorised roots (also through a symlink) and a missing one', async () => {
    const ctx = await setup();
    const outside = tempDir('kb-outside-');
    writeDocs(outside, { 'a.md': '# A\n\nmetin' });
    const body = (p: string, collection: string) => ({
      kind: 'markdown',
      name: 'x',
      location: { type: 'directory', path: p },
      collection,
      scope: 'kb-x',
      area: 'domain_knowledge',
      contentPolicy: 'external_model_allowed',
    });
    expectApiError(
      await post(ctx.app, '/api/knowledge/sources', body(outside, 'a')),
      403,
      'knowledge_location_forbidden',
    );
    const link = path.join(ctx.root, 'link-out');
    symlinkSync(outside, link);
    expectApiError(
      await post(ctx.app, '/api/knowledge/sources', body(link, 'b')),
      403,
      'knowledge_location_forbidden',
    );
    expectApiError(
      await post(ctx.app, '/api/knowledge/sources', body(path.join(ctx.root, 'yok'), 'c')),
      502,
      'knowledge_source_unavailable',
    );
  });

  it('preview: recursive discovery, front matter, exclusions, masking counts, estimate; nothing written', async () => {
    const ctx = await setup();
    writeDocs(ctx.kb, {
      '.env': 'TOKEN=x',
      'favoriler/.env.local': 'A=b',
      '.git/config': '[core]',
      'node_modules/pkg/readme.md': '# paket',
      'favoriler/prod-secrets.md': '# gizli',
      'favoriler/password-policy.md': '# Parola politikası\n\nParola en az 12 karakter olmalı.',
      'favoriler/gizli.md': '---\naccess: restricted\n---\n# Kısıtlı\n\niç bilgi',
      'favoriler/bozuk.md': '---\ntitle: [kapanmamış\n---\n# Bozuk',
      'favoriler/bos.md': '---\ntitle: Boş\n---\n',
      'favoriler/ortam.md': SECRET_ONLY,
      'favoriler/notlar.txt': 'markdown değil',
    });
    writeFileSync(path.join(ctx.kb, 'favoriler/ikili.md'), Buffer.from([0x23, 0x00, 0x01, 0x02]));
    writeFileSync(path.join(ctx.kb, 'favoriler/buyuk.md'), `# Büyük\n\n${'x'.repeat(2000)}`);
    symlinkSync(path.join(ctx.kb, 'favoriler/api.md'), path.join(ctx.kb, 'favoriler/link.md'));
    const source = await createSource(ctx, { options: { maxFileBytes: 1024 } });
    const plan = await preview(ctx, source.id);

    expect(ctx.hs.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    expect(plan.bank).toBe('tst-kb-fav');
    expect(plan.counts.new).toBe(6); // 5 Favoriler docs + password-policy.md
    expect(plan.counts.skipped).toMatchObject({
      restricted: 1,
      invalid: 2,
      secret: 1,
      binary: 1,
      too_large: 1,
    });
    expect(plan.totals).toEqual({ changes: 6, documents: 12, skipped: 6 });
    const excluded = Object.fromEntries(plan.excluded.map((e) => [e.path, e.reason]));
    expect(excluded).toMatchObject({
      '.env': 'env',
      '.git': 'git',
      node_modules: 'other',
      'favoriler/.env.local': 'env',
      'favoriler/prod-secrets.md': 'secret',
      'favoriler/link.md': 'outside_allowed',
    });
    expect(excluded['favoriler/password-policy.md']).toBeUndefined();
    const rules = plan.files.find((f) => f.path === 'favoriler/kurallar.md')!;
    expect(rules.frontmatter.find((p) => p.key === 'domain')?.value).toBe('favoriler');
    expect(plan.files.find((f) => f.path === 'favoriler/bozuk.md')?.errors).toEqual([
      'invalid_frontmatter',
    ]);
    // api.md: one password and one phone number found (K-187: counted, not masked by default).
    expect(plan.found.secrets).toBeGreaterThanOrEqual(1);
    expect(plan.found.personal).toBeGreaterThanOrEqual(1);
    expect(plan.maskApplied).toEqual({ secrets: false, personal: false });
    expect(plan.contentInspected).toBe(true);
    // Profile unknown (probe off in this app? no: the fake says subscription, nothing declared).
    expect(plan.estimate.documents).toBe(6);
    expect(plan.estimate.basis).toContain('PERFORMANCE.md');
    expect(plan.blockedBy).toBeNull();
  });
});

describe('knowledge: sync engine', () => {
  it('imports, masks, never re-retains unchanged documents, updates and deletes', async () => {
    const ctx = await setup();
    const source = await createSource(ctx);
    const run = await sync(ctx, source.id);
    expect(run.status).toBe('completed');
    expect(run.progress).toMatchObject({ total: 5, done: 5, retained: 5, failed: 0 });
    const bank = ctx.hs.banks.get('tst-kb-fav')!;
    expect(bank.settings.enable_observations).toBe(true);
    expect(ctx.hs.docIds('tst-kb-fav')).toEqual(
      ['api.md', 'gecmis-hatalar.md', 'kurallar.md', 'mimari.md', 'test-senaryolari.md'].map(ID),
    );
    const rules = bank.docs.get(ID('kurallar.md'))!;
    expect(rules.metadata).toMatchObject({
      source_type: 'markdown',
      source_id: source.id,
      title: 'Favoriler iş kuralları',
      domain: 'favoriler',
      version: '3',
      commit: 'ab12cd34',
      access_scope: 'kb-fav',
      area: 'domain_knowledge',
      content_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(rules.metadata.source_url).toBeUndefined();
    expect(rules.tags).toEqual(['area:domain_knowledge', 'kind:markdown', `source:${source.id}`]);
    expect(rules.text).not.toContain('title:');
    expect(bank.docs.get(ID('test-senaryolari.md'))!.metadata.area).toBe('qa_standards');
    // K-187 (owner): sent as it is by default; found values only counted.
    const api = bank.docs.get(ID('api.md'))!.text;
    expect(api).toContain('S3cr3t-Value-99');
    expect(api).toContain('0532 123 45 67');
    expect(run.progress.found.secrets).toBeGreaterThanOrEqual(1);
    const list = await docs(ctx, source.id);
    expect(list.find((d) => d.documentId === ID('api.md'))).toMatchObject({
      found: { personal: 1 },
      maskApplied: { secrets: false, personal: false },
    });
    expect(JSON.stringify(ctx.events)).not.toContain('S3cr3t');

    // Second run: nothing changed, nothing re-sent.
    const before = ctx.hs.retains().length;
    const again = await sync(ctx, source.id);
    expect(again.counts).toMatchObject({ new: 0, changed: 0, unchanged: 5, deleted: 0 });
    expect(ctx.hs.retains().length).toBe(before);

    // Update one file, delete another.
    writeFileSync(
      path.join(ctx.kb, 'favoriler/mimari.md'),
      '# Favoriler mimarisi\n\nArtık Redis önbelleği de var.\n',
    );
    rmSync(path.join(ctx.kb, 'favoriler/gecmis-hatalar.md'));
    const third = await sync(ctx, source.id);
    expect(third.counts).toMatchObject({ new: 0, changed: 1, unchanged: 3, deleted: 1 });
    expect(ctx.hs.retainedIds().slice(before)).toEqual([ID('mimari.md')]);
    expect(bank.docs.get(ID('mimari.md'))!.text).toContain('Redis');
    expect(bank.docs.has(ID('gecmis-hatalar.md'))).toBe(false);
    expect(
      (await docs(ctx, source.id)).find((d) => d.documentId === ID('gecmis-hatalar.md'))?.status,
    ).toBe('deleted');
    // A touched file with the same output is fetched but not sent again.
    writeFileSync(
      path.join(ctx.kb, 'favoriler/mimari.md'),
      '# Favoriler mimarisi\n\nArtık Redis önbelleği de var.\n\n\n',
    );
    const fourth = await sync(ctx, source.id);
    expect(fourth.progress.unchangedAfterFetch).toBe(1);
    expect(ctx.hs.retains().length).toBe(before + 1);

    // Events: counts and ids only.
    const sync1 = ctx.events.filter((e) => e.type === 'knowledge.sync.changed');
    expect(sync1.length).toBeGreaterThan(0);
    expect(JSON.stringify(sync1)).not.toContain('Favoriler');
    const view = KnowledgeSource.parse(
      (await ctx.app.inject({ method: 'GET', url: `/api/knowledge/sources/${source.id}` })).json(),
    );
    expect(view).toMatchObject({ status: 'ready', documentCount: 4 });
    expect(view.lastSyncAt).not.toBeNull();
  });

  it('secret masking (§11): maskSecrets masks the value, maskPersonalData the personal data; a switch moved re-sends', async () => {
    const ctx = await setup();
    const source = await createSource(ctx, { options: { maskSecrets: true } });
    expect(source.options).toMatchObject({ maskSecrets: true, maskPersonalData: false });
    const run = await sync(ctx, source.id);
    const bank = ctx.hs.banks.get('tst-kb-fav')!;
    let api = bank.docs.get(ID('api.md'))!.text;
    expect(api).not.toContain('S3cr3t-Value-99');
    expect(api).toContain('••••••');
    expect(api).toContain('0532 123 45 67');
    expect(run.progress.found.secrets).toBeGreaterThanOrEqual(1);
    // No log line, event or response carries the secret.
    expect(JSON.stringify(ctx.events)).not.toContain('S3cr3t');
    expect(JSON.stringify(run)).not.toContain('S3cr3t');

    // Personal data on: only api.md has found values, only it is sent again.
    const before = ctx.hs.retains().length;
    await ctx.app.inject({
      method: 'PATCH',
      url: `/api/knowledge/sources/${source.id}`,
      payload: { options: { maskSecrets: true, maskPersonalData: true } },
    });
    const plan = await preview(ctx, source.id);
    expect(plan.counts).toMatchObject({ changed: 1, unchanged: 4 });
    expect(plan.maskApplied).toEqual({ secrets: true, personal: true });
    await sync(ctx, source.id);
    expect(ctx.hs.retainedIds().slice(before)).toEqual([ID('api.md')]);
    api = bank.docs.get(ID('api.md'))!.text;
    expect(api).not.toContain('0532 123 45 67');
    expect(api).toContain('[maskeli:telefon]');
    expect(
      (await docs(ctx, source.id)).find((d) => d.documentId === ID('api.md'))?.maskApplied,
    ).toEqual({ secrets: true, personal: true });

    // Both off again (the default): the original text goes back.
    await ctx.app.inject({
      method: 'PATCH',
      url: `/api/knowledge/sources/${source.id}`,
      payload: { options: { maskSecrets: false, maskPersonalData: false } },
    });
    await sync(ctx, source.id);
    expect(bank.docs.get(ID('api.md'))!.text).toContain('S3cr3t-Value-99');
  });

  it('a document that becomes mostly secret or restricted leaves the bank (revocation)', async () => {
    const ctx = await setup();
    const source = await createSource(ctx);
    await sync(ctx, source.id);
    writeFileSync(path.join(ctx.kb, 'favoriler/api.md'), SECRET_ONLY);
    writeFileSync(
      path.join(ctx.kb, 'favoriler/mimari.md'),
      '---\naccess: restricted\n---\n# Favoriler mimarisi\n\ngizli ayrıntı\n',
    );
    const run = await sync(ctx, source.id);
    expect(run.status).toBe('completed');
    expect(ctx.hs.docIds('tst-kb-fav')).not.toContain(ID('api.md'));
    expect(ctx.hs.docIds('tst-kb-fav')).not.toContain(ID('mimari.md'));
    const list = await docs(ctx, source.id);
    expect(list.find((d) => d.documentId === ID('api.md'))).toMatchObject({
      status: 'skipped',
      skipReason: 'secret',
      bank: null,
    });
    expect(list.find((d) => d.documentId === ID('mimari.md'))?.skipReason).toBe('restricted');
    // Nothing of the secret file reached the bank at any point.
    expect(JSON.stringify(ctx.hs.retains())).not.toContain('hunter2');
  });

  it('an unreadable source deletes nothing; the attempt is in the history', async () => {
    const ctx = await setup();
    const source = await createSource(ctx);
    await sync(ctx, source.id);
    renameSync(ctx.kb, `${ctx.kb}-gone`);
    const res = await post(ctx.app, `/api/knowledge/sources/${source.id}/sync`, {});
    expectApiError(res, 502, 'knowledge_source_unavailable');
    const previewRes = await post(ctx.app, `/api/knowledge/sources/${source.id}/preview`, {});
    expectApiError(previewRes, 502, 'knowledge_source_unavailable');
    expect(ctx.hs.docIds('tst-kb-fav')).toHaveLength(5);
    const history = KnowledgeRunListResponse.parse(
      (
        await ctx.app.inject({ method: 'GET', url: `/api/knowledge/runs?sourceId=${source.id}` })
      ).json(),
    );
    expect(history.items[0]).toMatchObject({ status: 'failed', failure: 'source_unreachable' });
    expect(history.items).toHaveLength(2);
    renameSync(`${ctx.kb}-gone`, ctx.kb);
  });

  it('a partly unreadable directory (incomplete enumeration) deletes nothing', async () => {
    const ctx = await setup();
    writeDocs(ctx.kb, { 'alt/ek.md': '# Ek\n\nek bilgi' });
    const source = await createSource(ctx);
    await sync(ctx, source.id);
    expect(ctx.hs.docIds('tst-kb-fav')).toHaveLength(6);
    chmodSync(path.join(ctx.kb, 'alt'), 0o000);
    try {
      const plan = await preview(ctx, source.id);
      expect(plan.counts.deleted).toBe(0);
      const run = await sync(ctx, source.id);
      expect(run.counts.deleted).toBe(0);
      expect(ctx.hs.docIds('tst-kb-fav')).toHaveLength(6);
    } finally {
      chmodSync(path.join(ctx.kb, 'alt'), 0o755);
    }
  });

  it('mass-delete guard: most documents missing at once is held unless allowed', async () => {
    const ctx = await setup();
    writeDocs(
      ctx.kb,
      Object.fromEntries(
        Array.from({ length: 5 }, (_, i) => [`ek/d${i}.md`, `# Ek ${i}\n\nmetin ${i}`]),
      ),
    );
    const source = await createSource(ctx);
    await sync(ctx, source.id);
    expect(ctx.hs.docIds('tst-kb-fav')).toHaveLength(10);
    rmSync(path.join(ctx.kb, 'ek'), { recursive: true });
    rmSync(path.join(ctx.kb, 'favoriler/mimari.md'));
    rmSync(path.join(ctx.kb, 'favoriler/api.md'));
    const held = await sync(ctx, source.id);
    expect(held.counts).toMatchObject({ deleted: 0, deleteHeld: 7 });
    expect(ctx.hs.docIds('tst-kb-fav')).toHaveLength(10);
    const allowed = await sync(ctx, source.id, { allowMassDelete: true });
    expect(allowed.counts.deleted).toBe(7);
    expect(ctx.hs.docIds('tst-kb-fav')).toHaveLength(3);
  });

  it('resource limit: maxDocs per run, the rest deferred to the next run', async () => {
    const ctx = await setup();
    const source = await createSource(ctx);
    const plan = await preview(ctx, source.id, { maxDocs: 2 });
    expect(plan.counts).toMatchObject({ new: 2, deferred: 3 });
    expect(plan.items.filter((i) => i.deferred)).toHaveLength(3);
    const first = await sync(ctx, source.id, { maxDocs: 2 });
    expect(first.progress.retained).toBe(2);
    const second = await sync(ctx, source.id, { maxDocs: 2 });
    expect(second.counts).toMatchObject({ new: 2, unchanged: 2, deferred: 1 });
    const third = await sync(ctx, source.id, { maxDocs: 2 });
    expect(third.counts).toMatchObject({ new: 1, unchanged: 4, deferred: 0 });
    // Duplicate prevention: each document was sent exactly once.
    const ids = ctx.hs.retainedIds();
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('retries transient errors; three documents failing in a row stop the run; resume finishes it without duplicates', async () => {
    const ctx = await setup();
    const source = await createSource(ctx);
    // First document: two 503s then success (retried). Then the service goes away.
    ctx.hs.fail('retain', { status: 503 }, 2);
    const first = await (async () => {
      const res = await post(ctx.app, `/api/knowledge/sources/${source.id}/sync`, {});
      expect(res.statusCode).toBe(202);
      return KnowledgeSyncRun.parse(res.json());
    })();
    await ctx.app.studio.knowledge!.engine.settled();
    let run = await getRun(ctx, first.id);
    expect(run.status).toBe('completed');
    expect(run.progress.retries).toBe(2);

    // A fresh source state: change every doc, then fail for good after one success.
    for (const rel of Object.keys(DOCS))
      writeFileSync(path.join(ctx.kb, rel), `${DOCS[rel]}\nek satır\n`);
    ctx.hs.fail('retain', 'network', 3 * 3);
    const second = KnowledgeSyncRun.parse(
      (await post(ctx.app, `/api/knowledge/sources/${source.id}/sync`, {})).json(),
    );
    await ctx.app.studio.knowledge!.engine.settled();
    run = await getRun(ctx, second.id);
    expect(run.status).toBe('failed');
    expect(run.failure).toBe('knowledge_unavailable');
    expect(run.progress.failed).toBe(3);
    expect(run.resumable).toBe(true);
    expect(run.errors.every((e) => Object.keys(e).sort().join() === 'at,code,documentId')).toBe(
      true,
    );
    expect(JSON.stringify(run)).not.toContain('Favoriler');
    // The documents still hold their earlier copy in the bank.
    expect(ctx.hs.docIds('tst-kb-fav')).toHaveLength(5);

    const resumed = await post(ctx.app, `/api/knowledge/runs/${second.id}/resume`, {});
    expect(resumed.statusCode, resumed.body).toBe(202);
    await ctx.app.studio.knowledge!.engine.settled();
    run = await getRun(ctx, second.id);
    expect(run).toMatchObject({ status: 'completed', attempt: 2, resumable: false });
    expect(run.progress).toMatchObject({ done: 5, retained: 5, failed: 0 });
    for (const id of Object.keys(DOCS).map((rel) => `markdown/fav-kb/${rel}`))
      expect(ctx.hs.banks.get('tst-kb-fav')!.docs.get(id)!.text).toContain('ek satır');
  });

  it('cancel stops after the document in flight; resume continues from the checkpoint', async () => {
    const ctx = await setup();
    const source = await createSource(ctx);
    ctx.hs.hold();
    const started = KnowledgeSyncRun.parse(
      (await post(ctx.app, `/api/knowledge/sources/${source.id}/sync`, {})).json(),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ctx.hs.retains()).toHaveLength(1);
    // Busy: a second run and a source change are refused meanwhile.
    expectApiError(
      await post(ctx.app, `/api/knowledge/sources/${source.id}/sync`, {}),
      409,
      'knowledge_run_active',
    );
    const cancelled = await post(ctx.app, `/api/knowledge/runs/${started.id}/cancel`, {});
    expect(KnowledgeSyncRun.parse(cancelled.json()).status).toBe('cancelling');
    ctx.hs.release();
    await ctx.app.studio.knowledge!.engine.settled();
    let run = await getRun(ctx, started.id);
    expect(run).toMatchObject({ status: 'cancelled', resumable: true });
    expect(run.progress.done).toBe(1);
    expect(run.checkpoint).toBe(ID('api.md'));
    await post(ctx.app, `/api/knowledge/runs/${started.id}/resume`, {});
    await ctx.app.studio.knowledge!.engine.settled();
    run = await getRun(ctx, started.id);
    expect(run).toMatchObject({ status: 'completed', attempt: 2 });
    expect(ctx.hs.retainedIds()).toHaveLength(5);
  });

  it('a run cut by a shutdown is interrupted; a new process resumes it', async () => {
    const root = tempDir('kb-root-');
    writeDocs(path.join(root, 'favoriler-kb'), DOCS);
    const dataDir = tempDir();
    const hs = new FakeHindsight();
    const make = async () =>
      buildApp({
        config: testConfig(dataDir, { knowledge: knowledgeConfig(root) }),
        providers: [],
        credentials: new MemoryCredentialStore(),
        environmentSecrets: new MemoryJiraSecrets(),
        shutdownGraceMs: 500,
        knowledge: {
          apiKey: async () => FAKE_KEY,
          fetch: hs.fetch,
          profileProbe: new FakeProbe(),
          retry: { attempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
          sleep: async () => {},
        },
      });
    const first = await make();
    await first.ready();
    const ctx = { app: first } as Ctx;
    const source = KnowledgeSource.parse(
      (
        await post(first, '/api/knowledge/sources', {
          kind: 'markdown',
          name: 'Favoriler KB',
          location: { type: 'directory', path: path.join(root, 'favoriler-kb') },
          collection: 'fav-kb',
          scope: 'kb-fav',
          area: 'domain_knowledge',
          contentPolicy: 'external_model_allowed',
        })
      ).json(),
    );
    hs.fail('retain', 'hang', 1);
    const started = KnowledgeSyncRun.parse(
      (await post(first, `/api/knowledge/sources/${source.id}/sync`, {})).json(),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    await first.close();

    const second = await make();
    onCleanup(() => second.close());
    await second.ready();
    ctx.app = second;
    let run = await getRun(ctx, started.id);
    expect(run).toMatchObject({ status: 'interrupted', resumable: true });
    await post(second, `/api/knowledge/runs/${started.id}/resume`, {});
    await second.studio.knowledge!.engine.settled();
    run = await getRun(ctx, started.id);
    expect(run.status).toBe('completed');
    expect(hs.docIds('tst-kb-fav')).toHaveLength(5);
  });
});

describe('knowledge: access scope, revocation and the profile guard', () => {
  it('changing the scope moves the documents to the new bank; deleting the source purges them', async () => {
    const ctx = await setup();
    const source = await createSource(ctx);
    await sync(ctx, source.id);
    const patched = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/knowledge/sources/${source.id}`,
      payload: { scope: 'kb-fav-ekip' },
    });
    expect(KnowledgeSource.parse(patched.json()).bank).toBe('tst-kb-fav-ekip');
    const plan = await preview(ctx, source.id);
    expect(plan.counts).toMatchObject({ changed: 5, unchanged: 0 });
    await sync(ctx, source.id);
    expect(ctx.hs.docIds('tst-kb-fav')).toEqual([]);
    expect(ctx.hs.docIds('tst-kb-fav-ekip')).toHaveLength(5);

    const removed = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/knowledge/sources/${source.id}`,
    });
    expect(removed.statusCode, removed.body).toBe(202);
    await ctx.app.studio.knowledge!.engine.settled();
    expect(ctx.hs.docIds('tst-kb-fav-ekip')).toEqual([]);
    expect(
      (await ctx.app.inject({ method: 'GET', url: `/api/knowledge/sources/${source.id}` }))
        .statusCode,
    ).toBe(404);
    expect(ctx.events.some((e) => e.type === 'knowledge.source.changed' && e.payload.deleted)).toBe(
      true,
    );
  });

  it('a purge that cannot reach Hindsight keeps the source "deleting" and resumable', async () => {
    const ctx = await setup();
    const source = await createSource(ctx);
    await sync(ctx, source.id);
    ctx.hs.fail('delete', { status: 503 }, 100);
    const removed = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/knowledge/sources/${source.id}`,
    });
    const purge = KnowledgeSyncRun.parse((removed.json() as { run: unknown }).run);
    await ctx.app.studio.knowledge!.engine.settled();
    const view = KnowledgeSource.parse(
      (await ctx.app.inject({ method: 'GET', url: `/api/knowledge/sources/${source.id}` })).json(),
    );
    expect(view).toMatchObject({ state: 'deleting', status: 'access_revoked' });
    expect((await getRun(ctx, purge.id)).status).toBe('failed');
    expectApiError(
      await post(ctx.app, `/api/knowledge/sources/${source.id}/sync`, {}),
      409,
      'conflict',
    );
    ctx.hs.failures.length = 0;
    await post(ctx.app, `/api/knowledge/runs/${purge.id}/resume`, {});
    await ctx.app.studio.knowledge!.engine.settled();
    expect(ctx.hs.docIds('tst-kb-fav')).toEqual([]);
    expect(
      (await ctx.app.inject({ method: 'GET', url: `/api/knowledge/sources/${source.id}` }))
        .statusCode,
    ).toBe(404);
  });

  it('K-317: with code allowed to go to Claude (default), local_only content syncs on the subscription profile, still in its -local bank without observations', async () => {
    const ctx = await setup();
    const source = await createSource(ctx, { contentPolicy: 'local_only', scope: 'kb-kod' });
    ctx.probe.observed = 'subscription';
    await ctx.app.inject({
      method: 'PUT',
      url: '/api/knowledge/profile',
      payload: { declared: 'subscription' },
    });
    expect((await preview(ctx, source.id)).blockedBy).toBeNull();
    const run = await sync(ctx, source.id);
    expect(run).toMatchObject({ status: 'completed', failure: null, profile: 'subscription' });
    expect(ctx.hs.retains()).toHaveLength(5);
    expect(ctx.hs.banks.get('tst-kb-kod-local')!.settings.enable_observations).toBe(false);
    const health = KnowledgeHealth.parse(
      (await ctx.app.inject({ method: 'GET', url: '/api/knowledge/health' })).json(),
    );
    expect(health).toMatchObject({
      status: 'ok',
      profile: { active: 'subscription', verified: true },
      codePolicy: { external: true, generator: 'claude', model: 'sonnet' },
    });
  });

  it('local_only (code-derived) content needs a verified local profile, checked again before each retain (deny)', async () => {
    const ctx = await setup({ codeExternal: false });
    const source = await createSource(ctx, { contentPolicy: 'local_only', scope: 'kb-kod' });
    expect(source.bank).toBe('tst-kb-kod-local');
    // Observed subscription: refused, nothing sent.
    ctx.probe.observed = 'subscription';
    expectApiError(
      await post(ctx.app, `/api/knowledge/sources/${source.id}/sync`, {}),
      409,
      'knowledge_profile_refused',
    );
    expect((await preview(ctx, source.id)).blockedBy).toBe('profile_not_local');
    // Observed local but nothing declared: not verified, still refused.
    ctx.probe.observed = 'local';
    expectApiError(
      await post(ctx.app, `/api/knowledge/sources/${source.id}/sync`, {}),
      409,
      'knowledge_profile_refused',
    );
    const declared = await ctx.app.inject({
      method: 'PUT',
      url: '/api/knowledge/profile',
      payload: { declared: 'local' },
    });
    expect(declared.json()).toMatchObject({ active: 'local', verified: true, mismatch: false });
    // Switched to subscription after two documents: the run stops before the third retain.
    ctx.probe.switchAfter = { calls: ctx.probe.calls + 3, to: 'subscription' };
    const run = await sync(ctx, source.id);
    expect(run).toMatchObject({ status: 'failed', failure: 'profile_not_local' });
    expect(ctx.hs.retains()).toHaveLength(2);
    // The local bank keeps no background LLM work (observations off).
    expect(ctx.hs.banks.get('tst-kb-kod-local')!.settings.enable_observations).toBe(false);
    expect(run.resumable).toBe(true);
    expectApiError(
      await post(ctx.app, `/api/knowledge/runs/${run.id}/resume`, {}),
      409,
      'knowledge_profile_refused',
    );
    const health = KnowledgeHealth.parse(
      (await ctx.app.inject({ method: 'GET', url: '/api/knowledge/health' })).json(),
    );
    expect(health).toMatchObject({ status: 'degraded', reachable: true, version: '1.3.3' });
    expect(health.profile).toMatchObject({
      declared: 'local',
      observed: 'subscription',
      mismatch: true,
    });
  });

  it('the user removes one document: out of the bank and not re-added; include brings it back', async () => {
    const ctx = await setup();
    const source = await createSource(ctx);
    await sync(ctx, source.id);
    const ref = { sourceId: source.id, documentId: ID('mimari.md') };
    const content = await ctx.app.inject({
      method: 'GET',
      url: `/api/knowledge/documents/content?sourceId=${source.id}&documentId=${encodeURIComponent(ref.documentId)}`,
    });
    expect(content.json()).toMatchObject({ documentId: ref.documentId, truncated: false });
    expect((content.json() as { text: string }).text).toContain('PostgreSQL');
    const removed = await post(ctx.app, '/api/knowledge/documents/delete', ref);
    expect(removed.json()).toMatchObject({
      status: 'skipped',
      skipReason: 'user_excluded',
      bank: null,
    });
    expect(ctx.hs.docIds('tst-kb-fav')).not.toContain(ref.documentId);
    const again = await sync(ctx, source.id);
    expect(again.counts.skipped.user_excluded).toBe(1);
    expect(ctx.hs.docIds('tst-kb-fav')).not.toContain(ref.documentId);
    await post(ctx.app, '/api/knowledge/documents/include', ref);
    const back = await sync(ctx, source.id);
    expect(back.counts.new).toBe(1);
    expect(ctx.hs.docIds('tst-kb-fav')).toContain(ref.documentId);
  });

  it('health: ok when reachable and verified, down when not; the API key is never in a response', async () => {
    const ctx = await setup();
    ctx.probe.observed = 'subscription';
    await ctx.app.inject({
      method: 'PUT',
      url: '/api/knowledge/profile',
      payload: { declared: 'subscription' },
    });
    let health = KnowledgeHealth.parse(
      (await ctx.app.inject({ method: 'GET', url: '/api/knowledge/health' })).json(),
    );
    expect(health).toMatchObject({
      enabled: true,
      status: 'ok',
      profile: { active: 'subscription', verified: true },
    });
    ctx.hs.healthy = false;
    health = KnowledgeHealth.parse(
      (await ctx.app.inject({ method: 'GET', url: '/api/knowledge/health' })).json(),
    );
    expect(health).toMatchObject({ status: 'down', reachable: false });
    expect(JSON.stringify(health)).not.toContain(FAKE_KEY);
  });
});

describe('knowledge: switched off', () => {
  it('only health answers (enabled: false); everything else is knowledge_disabled', async () => {
    const { app } = await startApp();
    const health = KnowledgeHealth.parse(
      (await app.inject({ method: 'GET', url: '/api/knowledge/health' })).json(),
    );
    expect(health).toMatchObject({ enabled: false, status: 'unknown' });
    expectApiError(
      await app.inject({ method: 'GET', url: '/api/knowledge/sources' }),
      409,
      'knowledge_disabled',
    );
    expect(app.studio.knowledge).toBeNull();
  });
});
