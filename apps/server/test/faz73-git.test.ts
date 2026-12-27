/**
 * FAZ 7.3 Git knowledge through the real app and routes (K-200 – K-204): a SYNTHETIC repository
 * (`git-fixture.ts`), the in-process fake Hindsight (`knowledge-fakes.ts`) and a stub local model
 * (test only). Proves: preview without generation, ingest with provenance, exclusions, no raw code,
 * the generation cache across syncs, and the K-183 refusal of both ingest and generation on a
 * subscription profile (`STUDIO_KNOWLEDGE_CODE_EXTERNAL=deny`). K-317 (`allow`, the default): the
 * subscription profile ingests and generates, Claude writes through a scripted `claude-local`
 * provider, the masking stays and documents the local model already wrote stay `unchanged`.
 */
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  KnowledgeDocumentListResponse,
  KnowledgeSource,
  KnowledgeSourceListResponse,
  KnowledgeSyncPlan,
  KnowledgeSyncRun,
} from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import type { CodeModel } from '../src/knowledge/codegen.ts';
import type { TurnInput } from '../src/providers/types.ts';
import { expectApiError, post } from './chat-helpers.ts';
import { ScriptedProvider } from './fake-provider.ts';
import { commitAll, FIXTURE_SECRET, makeRepo, writeFiles } from './git-fixture.ts';
import { startApp, tempDir } from './helpers.ts';
import { FAKE_KEY, FakeHindsight, FakeProbe } from './knowledge-fakes.ts';

class StubModel implements CodeModel {
  readonly model = 'stub-model';
  readonly label = 'stub-model (test)';
  calls = 0;
  /** The local model (Ollama) is down: every call fails. */
  down = false;
  async generate(input: { system: string; prompt: string }): Promise<string> {
    this.calls += 1;
    if (this.down) throw new Error('connect ECONNREFUSED 127.0.0.1:11434');
    const ref = /^--- ([^:]+):(\d+)-(\d+) ---$/m.exec(input.prompt);
    const doc = /^Document: (.+)$/m.exec(input.prompt)?.[1] ?? '?';
    return `## ${doc}\n\nKullanıcı en fazla 500 favori ekleyebilir; 501. favori 422 döner (${ref?.[1]}:${ref?.[2]}).\n`;
  }
}

interface Ctx {
  app: FastifyInstance;
  hs: FakeHindsight;
  probe: FakeProbe;
  model: StubModel;
  root: string;
  repo: string;
  dataDir: string;
}

async function setup(
  options: {
    observed?: 'local' | 'subscription';
    declare?: boolean | 'local' | 'subscription';
    /** K-317: `STUDIO_KNOWLEDGE_CODE_EXTERNAL` (default allow). */
    codeExternal?: boolean;
    /** K-317: code documents by Claude through this provider (no stub model). */
    claude?: ScriptedProvider;
    dataDir?: string;
    /** A second app on the same repository (and data dir). */
    reuse?: { root: string; repo: string };
  } = {},
): Promise<Ctx> {
  const root = options.reuse?.root ?? tempDir('git-roots-');
  const repo = options.reuse?.repo ?? path.join(root, 'favorites-service');
  if (!options.reuse) makeRepo(repo);
  const hs = new FakeHindsight();
  const probe = new FakeProbe();
  probe.observed = options.observed ?? 'local';
  const model = new StubModel();
  const { app, dataDir } = await startApp({
    config: {
      knowledge: {
        enabled: true,
        url: 'http://127.0.0.1:8928',
        timeoutMs: 2000,
        roots: [tempDir('md-root-')],
        gitRoots: [root],
        bankPrefix: 'tst',
        concurrency: 1,
        maxDocsPerRun: 50,
        retainTimeoutMs: 60_000,
        profileProbe: 'off' as const,
        // The local model's id is the stub's: K-317 reuses what it wrote.
        codegen: { url: 'http://127.0.0.1:11434', model: 'stub-model', timeoutMs: 60_000 },
        ...(options.codeExternal !== undefined ? { codeExternal: options.codeExternal } : {}),
        ...(options.claude
          ? { codeGenerator: { backend: 'claude' as const, claudeModel: 'sonnet' } }
          : {}),
      },
    },
    ...(options.dataDir ? { dataDir: options.dataDir } : {}),
    ...(options.claude ? { providers: [options.claude] } : {}),
    knowledge: {
      apiKey: async () => FAKE_KEY,
      fetch: hs.fetch,
      profileProbe: probe,
      ...(options.claude ? {} : { codeModel: model }),
      retry: { attempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
      sleep: async () => {},
    },
  });
  if (options.declare !== false) {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/knowledge/profile',
      payload: { declared: options.declare === 'subscription' ? 'subscription' : 'local' },
    });
    expect(res.statusCode, res.body).toBe(200);
  }
  return { app, hs, probe, model, root, repo, dataDir };
}

async function createGit(ctx: Ctx, extra: Record<string, unknown> = {}): Promise<KnowledgeSource> {
  const res = await post(ctx.app, '/api/knowledge/sources', {
    kind: 'git',
    name: 'Favoriler servisi kodu',
    location: { type: 'directory', path: ctx.repo },
    collection: 'favorites-service',
    scope: 'git-fav',
    area: 'domain_knowledge',
    contentPolicy: 'local_only',
    options: { codeDocs: 'always' },
    ...extra,
  });
  expect(res.statusCode, res.body).toBe(201);
  return KnowledgeSource.parse(res.json());
}

async function preview(ctx: Ctx, id: string): Promise<KnowledgeSyncPlan> {
  const res = await post(ctx.app, `/api/knowledge/sources/${id}/preview`, {});
  expect(res.statusCode, res.body).toBe(200);
  return KnowledgeSyncPlan.parse(res.json());
}

async function sync(ctx: Ctx, id: string): Promise<KnowledgeSyncRun> {
  const res = await post(ctx.app, `/api/knowledge/sources/${id}/sync`, {});
  expect(res.statusCode, res.body).toBe(202);
  await ctx.app.studio.knowledge!.engine.settled();
  const run = await ctx.app.inject({
    method: 'GET',
    url: `/api/knowledge/runs/${KnowledgeSyncRun.parse(res.json()).id}`,
  });
  return KnowledgeSyncRun.parse(run.json());
}

const BANK = 'tst-git-fav-local';
const GEN = (kind: string) =>
  `git/favorites-service/company-knowledge/services/favorites-service/${kind}.md`;

describe('git source through the routes', () => {
  it('is available, lists its own roots and refuses what K-183/K-200 refuse', async () => {
    const ctx = await setup();
    const list = KnowledgeSourceListResponse.parse(
      (await ctx.app.inject({ method: 'GET', url: '/api/knowledge/sources' })).json(),
    );
    expect(list.adapters.find((a) => a.kind === 'git')).toEqual({
      kind: 'git',
      available: true,
      locations: ['directory'],
    });
    expect(list.gitRoots).toHaveLength(1);
    expectApiError(
      await post(ctx.app, '/api/knowledge/sources', {
        kind: 'git',
        name: 'x',
        location: { type: 'directory', path: ctx.repo },
        collection: 'x',
        scope: 'x1',
        area: 'architecture',
        contentPolicy: 'external_model_allowed',
      }),
      400,
      'knowledge_profile_refused',
    );
    const outside = path.join(tempDir('not-a-git-root-'), 'r');
    makeRepo(outside, { 'README.md': '# r\n' });
    expectApiError(
      await post(ctx.app, '/api/knowledge/sources', {
        kind: 'git',
        name: 'x',
        location: { type: 'directory', path: outside },
        collection: 'x',
        scope: 'x1',
        area: 'architecture',
        contentPolicy: 'local_only',
      }),
      403,
      'knowledge_location_forbidden',
    );
  });

  it('preview: counts, exclusions and direct-document inspection, but no generation', async () => {
    const ctx = await setup();
    const source = await createGit(ctx);
    expect(source.bank).toBe(BANK);
    const plan = await preview(ctx, source.id);
    expect(plan.blockedBy).toBeNull();
    expect(plan.contentPolicy).toBe('local_only');
    // 5 direct (1 restricted at fetch) + 7 code-derived.
    expect(plan.counts).toMatchObject({ new: 11, changed: 0, deleted: 0 });
    expect(plan.counts.skipped.restricted).toBe(1);
    expect(plan.items.filter((i) => i.documentId.includes('company-knowledge'))).toHaveLength(7);
    expect(plan.files.map((f) => f.path)).toEqual(
      expect.arrayContaining([
        'README.md',
        'docs/architecture.md',
        'openapi.yaml',
        'tests/favorites.feature',
      ]),
    );
    expect(plan.excluded).toEqual(
      expect.arrayContaining([
        { path: '.env', reason: 'env' },
        { path: 'keys/jwt-signing.pem', reason: 'secret' },
        { path: 'node_modules', reason: 'other' },
        { path: 'dist', reason: 'other' },
      ]),
    );
    expect(plan.roots).toHaveLength(1);
    expect(ctx.model.calls).toBe(0);
    expect(ctx.hs.retains()).toHaveLength(0);
  });

  it('sync: direct + generated documents with provenance; no secret, no raw code; the cache holds across syncs', async () => {
    const ctx = await setup();
    const source = await createGit(ctx);
    const run = await sync(ctx, source.id);
    expect(run).toMatchObject({ status: 'completed', failure: null });
    expect(run.progress).toMatchObject({ retained: 11, failed: 0 });
    // Six model calls: the fixture has no HTTP route, so api-contracts says "Kodda görülmedi"
    // without asking the model.
    expect(ctx.model.calls).toBe(6);
    const ids = ctx.hs.docIds(BANK);
    expect(ids).toHaveLength(11);
    expect(ids).toContain(GEN('business-rules'));
    expect(ids).toContain('git/favorites-service/openapi.yaml');
    expect(ids).not.toContain('git/favorites-service/docs/internal.md');
    expect(
      ids.some((id) => /\.(?:ts|env|pem|yaml)$/.test(id) && !id.endsWith('openapi.yaml')),
    ).toBe(false);
    const bank = ctx.hs.banks.get(BANK)!;
    expect(bank.settings.enable_observations).toBe(false);
    for (const doc of bank.docs.values()) {
      expect(doc.text).toContain('## Kaynak bilgisi');
      expect(doc.text).not.toContain(FIXTURE_SECRET);
      expect(doc.metadata).toMatchObject({
        source_type: 'git',
        content_policy: 'local_only',
        repository: 'favorites-service',
      });
      expect(doc.metadata.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(doc.metadata.source_refs).toBeTruthy();
      expect(doc.metadata.generated_at).toBeTruthy();
    }
    expect(bank.docs.get(GEN('business-rules'))!.metadata).toMatchObject({
      verification_status: 'unverified',
      area: 'business_rules',
      generator: 'stub-model (test)',
    });
    expect(bank.docs.get('git/favorites-service/openapi.yaml')!.metadata).toMatchObject({
      verification_status: 'source',
      area: 'architecture',
    });
    expect(bank.docs.get('git/favorites-service/openapi.yaml')!.text).toContain(
      '### POST /favorites/{advertId}',
    );
    expect(bank.docs.get('git/favorites-service/openapi.yaml')!.text).not.toContain(
      'internal.example.test',
    );

    const docs = KnowledgeDocumentListResponse.parse(
      (
        await ctx.app.inject({
          method: 'GET',
          url: `/api/knowledge/documents?sourceId=${source.id}&limit=500`,
        })
      ).json(),
    ).items;
    expect(docs.find((d) => d.documentId === GEN('overview'))).toMatchObject({
      status: 'synced',
      sourceType: 'git',
      area: 'architecture',
      bank: BANK,
    });

    // Nothing changed: nothing sent, nothing generated.
    const again = await sync(ctx, source.id);
    expect(again.progress.retained).toBe(0);
    expect(ctx.model.calls).toBe(6);

    // A documentation-only commit: one new document, no generation.
    writeFiles(ctx.repo, { 'docs/runbook.md': '# Runbook\n\nYeniden başlatma adımları.\n' });
    commitAll(ctx.repo, 'runbook');
    const docsOnly = await sync(ctx, source.id);
    expect(docsOnly.counts).toMatchObject({ new: 1, changed: 0 });
    expect(ctx.model.calls).toBe(6);

    // Code changed: the service's seven documents are regenerated and replaced.
    writeFiles(ctx.repo, {
      'src/domain/errors.ts':
        'export class FavoriteLimitExceeded extends Error {\n  status = 429;\n}\n',
    });
    commitAll(ctx.repo, 'kod');
    const code = await sync(ctx, source.id);
    expect(code.counts).toMatchObject({ new: 0, changed: 7 });
    expect(ctx.model.calls).toBe(12);
    expect(ctx.hs.banks.get(BANK)!.docs.get(GEN('api-contracts'))!.text).toContain(
      'Kodda görülmedi',
    );
    expect(ctx.hs.docIds(BANK)).toHaveLength(12);

    // The cache is Studio's storage, not the repository.
    const { readdirSync } = await import('node:fs');
    expect(
      readdirSync(path.join(ctx.dataDir, 'knowledge', 'codegen')).filter((f) =>
        f.endsWith('.json'),
      ),
    ).toHaveLength(14);

    // Removing the source purges the bank.
    expect(
      (await ctx.app.inject({ method: 'DELETE', url: `/api/knowledge/sources/${source.id}` }))
        .statusCode,
    ).toBe(202);
    await ctx.app.studio.knowledge!.engine.settled();
    expect(ctx.hs.docIds(BANK)).toEqual([]);
  });

  it('K-183 (deny): a subscription profile refuses ingest AND generation (nothing sent, the model never called)', async () => {
    const ctx = await setup({ observed: 'subscription', declare: false, codeExternal: false });
    await ctx.app.inject({
      method: 'PUT',
      url: '/api/knowledge/profile',
      payload: { declared: 'subscription' },
    });
    const source = await createGit(ctx);
    expect((await preview(ctx, source.id)).blockedBy).toBe('profile_not_local');
    expectApiError(
      await post(ctx.app, `/api/knowledge/sources/${source.id}/sync`, {}),
      409,
      'knowledge_profile_refused',
    );
    expect(ctx.model.calls).toBe(0);
    expect(ctx.hs.retains()).toHaveLength(0);
    expect(ctx.hs.banks.size).toBe(0);
  });

  it('the local model down: generated documents fail (nothing half-written sent), direct ones go in; the next sync generates them', async () => {
    const ctx = await setup();
    const source = await createGit(ctx);
    ctx.model.down = true;
    const run = await sync(ctx, source.id);
    // Six model calls fail; api-contracts needs no call ("Kodda görülmedi"). Not resumable: a
    // completed run; the failed documents are planned again by the next sync.
    expect(run).toMatchObject({ status: 'completed', failure: null, resumable: false });
    expect(run.progress).toMatchObject({ retained: 5, failed: 6 });
    expect(run.errors.map((e) => e.code)).toEqual(Array(6).fill('item_unreadable'));
    expect(JSON.stringify(run)).not.toContain('ECONNREFUSED');
    const ids = ctx.hs.docIds(BANK);
    expect(ids.filter((id) => id.includes('company-knowledge'))).toEqual([GEN('api-contracts')]);
    // Nothing was cached for a failed generation.
    const { existsSync, readdirSync } = await import('node:fs');
    const cacheDir = path.join(ctx.dataDir, 'knowledge', 'codegen');
    expect(existsSync(cacheDir) ? readdirSync(cacheDir).length : 0).toBe(1);

    ctx.model.down = false;
    const again = await sync(ctx, source.id);
    expect(again.counts).toMatchObject({ new: 6, changed: 0 });
    expect(again.progress).toMatchObject({ retained: 6, failed: 0 });
    expect(ctx.hs.docIds(BANK)).toHaveLength(11);
  });

  it('PATCH cannot turn a git source to external_model_allowed (K-183)', async () => {
    const ctx = await setup();
    const source = await createGit(ctx);
    expectApiError(
      await ctx.app.inject({
        method: 'PATCH',
        url: `/api/knowledge/sources/${source.id}`,
        payload: { contentPolicy: 'external_model_allowed' },
      }),
      400,
      'knowledge_profile_refused',
    );
    const view = KnowledgeSource.parse(
      (await ctx.app.inject({ method: 'GET', url: `/api/knowledge/sources/${source.id}` })).json(),
    );
    expect(view).toMatchObject({ contentPolicy: 'local_only', bank: BANK });
  });

  it('K-183 (deny): the profile turning to subscription mid-run stops generation before the model is called', async () => {
    const ctx = await setup({ codeExternal: false });
    const source = await createGit(ctx);
    // Code-derived documents come first in a run (K-215 order): the start (1) observes local;
    // the first generation's check is the 2nd and sees subscription.
    ctx.probe.switchAfter = { calls: ctx.probe.calls + 1, to: 'subscription' };
    const run = await sync(ctx, source.id);
    expect(run).toMatchObject({ status: 'failed', failure: 'profile_not_local', resumable: true });
    expect(ctx.model.calls).toBe(0);
    expect(ctx.hs.docIds(BANK).every((id) => !id.includes('company-knowledge'))).toBe(true);
    expectApiError(
      await post(ctx.app, `/api/knowledge/runs/${run.id}/resume`, {}),
      409,
      'knowledge_profile_refused',
    );
  });
});

/** A scripted subscription Claude answer in the K-202 format, citing the first excerpt. */
function claudeScript(seen: TurnInput[]) {
  return async function* (input: TurnInput) {
    seen.push(input);
    const ref = /^--- ([^:]+):(\d+)-(\d+) ---$/m.exec(input.prompt);
    const doc = /^Document: (.+)$/m.exec(input.prompt)?.[1] ?? '?';
    yield { type: 'model' as const, model: 'claude-sonnet-test' };
    yield { type: 'text' as const, text: `## ${doc}\n\nClaude: en fazla 500 favori ` };
    yield { type: 'text' as const, text: `(${ref?.[1]}:${ref?.[2]}).\n` };
    yield { type: 'done' as const, stopReason: 'end_turn', usage: null };
  };
}

describe('K-317: code may go through Claude (STUDIO_KNOWLEDGE_CODE_EXTERNAL=allow)', () => {
  it('a subscription profile syncs a git source; Claude writes the code documents through the claude-local provider; masking stays', async () => {
    const claude = new ScriptedProvider('claude-local');
    const seen: TurnInput[] = [];
    claude.script = claudeScript(seen);
    const ctx = await setup({ observed: 'subscription', declare: 'subscription', claude });
    const health = (await ctx.app.inject({ method: 'GET', url: '/api/knowledge/health' })).json();
    expect(health.codePolicy).toEqual({ external: true, generator: 'claude', model: 'sonnet' });
    const status = (
      await ctx.app.inject({ method: 'GET', url: '/api/knowledge/gateway/status' })
    ).json();
    expect(status).toMatchObject({ profileVerifiedLocal: false, codePolicy: health.codePolicy });
    // A secret on a line the business-rules excerpt picks (`MAX`): it must reach Claude masked.
    writeFiles(ctx.repo, {
      'src/domain/limits.ts': `export const MAX_FAVORITES = 500; // password: ${FIXTURE_SECRET}\n`,
    });
    commitAll(ctx.repo, 'limits');
    const source = await createGit(ctx);
    expect(source.bank).toBe(BANK);
    expect((await preview(ctx, source.id)).blockedBy).toBeNull();
    const run = await sync(ctx, source.id);
    expect(run).toMatchObject({ status: 'completed', failure: null, profile: 'subscription' });
    expect(run.progress).toMatchObject({ retained: 11, failed: 0 });
    // Six generations (api-contracts has no excerpt), all through the subscription provider.
    expect(seen).toHaveLength(6);
    for (const call of seen) {
      expect(call).toMatchObject({ model: 'sonnet', ephemeral: true, history: [] });
      expect(call.profile).toMatchObject({ tools: [], maxTurns: 1 });
      expect(call.profile?.systemPrompt).toContain('internal technical documentation');
      // The excerpts are masked before they leave: the fixture's secret never reaches Claude.
      expect(call.prompt).not.toContain(FIXTURE_SECRET);
    }
    // The line that held the secret did go (masked): the masking ran, not an exclusion.
    expect(seen.some((call) => /MAX_FAVORITES = 500; \/\/ password: •+/.test(call.prompt))).toBe(
      true,
    );
    expect(ctx.model.calls).toBe(0);
    const bank = ctx.hs.banks.get(BANK)!;
    // Still a local_only bank: no observations.
    expect(bank.settings.enable_observations).toBe(false);
    const generated = bank.docs.get(GEN('business-rules'))!;
    expect(generated.text).toContain('Koddan Claude ile üretildi (sahibi kararı K-317)');
    expect(generated.text).toContain('- Generator: Claude sonnet (abonelik, Claude Code)');
    expect(generated.text).toContain('Claude: en fazla 500 favori');
    expect(generated.metadata).toMatchObject({
      content_policy: 'local_only',
      generator: 'Claude sonnet (abonelik, Claude Code)',
      verification_status: 'unverified',
    });
    for (const doc of bank.docs.values()) expect(doc.text).not.toContain(FIXTURE_SECRET);
    // The cache holds: nothing generated again.
    const again = await sync(ctx, source.id);
    expect(again.counts).toMatchObject({ new: 0, changed: 0 });
    expect(seen).toHaveLength(6);
  });

  it('documents the local model already wrote stay unchanged when Claude takes over; new ones are Claude’s', async () => {
    const dataDir = tempDir('k317-data-');
    // 1. The local model writes (deny, verified local), into the data dir's cache.
    const first = await setup({ codeExternal: false, dataDir });
    const source = await createGit(first);
    expect((await sync(first, source.id)).progress).toMatchObject({ retained: 11 });
    const localText = first.hs.banks.get(BANK)!.docs.get(GEN('business-rules'))!.text;
    expect(localText).toContain('Koddan yerel modelle üretildi');
    expect(localText).toContain('- Generator: stub-model (test)');
    await first.app.close();
    // 2. Same data dir, allow + Claude (its Ollama model id is the stub's, as configured).
    const claude = new ScriptedProvider('claude-local');
    const seen: TurnInput[] = [];
    claude.script = claudeScript(seen);
    const second = await setup({
      observed: 'subscription',
      declare: 'subscription',
      claude,
      dataDir,
      reuse: { root: first.root, repo: first.repo },
    });
    // The fake Hindsight is new: the old documents are not in it, so the plan counts on
    // Studio's own record (same hash = unchanged).
    const plan = await preview(second, source.id);
    expect(plan.blockedBy).toBeNull();
    const generated = plan.items.filter((i) => i.documentId.includes('company-knowledge'));
    expect(generated).toHaveLength(7);
    expect(generated.every((i) => i.action === 'unchanged')).toBe(true);
    expect(plan.counts).toMatchObject({ new: 0, changed: 0 });
    expect(seen).toHaveLength(0);
    // The code changes: the documents are written again, now by Claude.
    writeFiles(first.repo, {
      'src/domain/errors.ts':
        'export class FavoriteLimitExceeded extends Error {\n  status = 409;\n}\n',
    });
    commitAll(first.repo, 'status');
    const run = await sync(second, source.id);
    expect(run).toMatchObject({ status: 'completed', profile: 'subscription' });
    expect(run.counts).toMatchObject({ changed: 7 });
    expect(seen).toHaveLength(6);
    expect(second.hs.banks.get(BANK)!.docs.get(GEN('business-rules'))!.text).toContain(
      'Koddan Claude ile üretildi',
    );
  });

  it('deny + claude is refused at start; the generator defaults follow the switch', async () => {
    const { loadConfig } = await import('../src/config.ts');
    const base = {
      STUDIO_KNOWLEDGE_ENABLED: '1',
      STUDIO_KNOWLEDGE_URL: 'http://127.0.0.1:8928',
    };
    expect(loadConfig(base).knowledge).toMatchObject({
      codeExternal: true,
      codeGenerator: { backend: 'claude', claudeModel: 'sonnet' },
    });
    expect(loadConfig({ ...base, STUDIO_KNOWLEDGE_CODE_EXTERNAL: 'deny' }).knowledge).toMatchObject(
      { codeExternal: false, codeGenerator: { backend: 'ollama' } },
    );
    expect(
      loadConfig({ ...base, STUDIO_KNOWLEDGE_CODE_GENERATOR: 'ollama' }).knowledge,
    ).toMatchObject({ codeExternal: true, codeGenerator: { backend: 'ollama' } });
    expect(() =>
      loadConfig({
        ...base,
        STUDIO_KNOWLEDGE_CODE_EXTERNAL: 'deny',
        STUDIO_KNOWLEDGE_CODE_GENERATOR: 'claude',
      }),
    ).toThrow(/K-317/);
  });
});
