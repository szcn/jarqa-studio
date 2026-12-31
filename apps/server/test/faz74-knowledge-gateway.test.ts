/**
 * FAZ 7.4 knowledge gateway (`docs/KNOWLEDGE.md` "Bilgi geçidi", K-220 – K-229), through the real
 * app against the in-process fake Hindsight (`knowledge-fakes.ts`, test-only). Synthetic
 * "Favoriler" documents only: no company content.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  KnowledgeBankListResponse,
  KnowledgeGatewayDocument,
  KnowledgeGatewayStatus,
  KnowledgeRecallResponse,
  KnowledgeReflectResponse,
  KnowledgeSource,
} from '@studio/contracts';
import type { KnowledgePrivacyMode } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import type { Config } from '../src/config.ts';
import { DEFAULT_KNOWLEDGE_GATEWAY } from '../src/config.ts';
import type { KnowledgeGateway, RecallInput } from '../src/knowledge/gateway.ts';
import {
  agentAccess,
  CONTEXT_QUERY_MAX,
  docKindOf,
  normalizeQuery,
  questionTimeLimit,
  recallQuery,
} from '../src/knowledge/gateway.ts';
import { CODE_BLOCK_PLACEHOLDER, stripCodeBlocks } from '../src/knowledge/local-guard.ts';
import { expectApiError, post } from './chat-helpers.ts';
import { captureLogger, startApp, tempDir } from './helpers.ts';
import { FAKE_KEY, FakeHindsight, FakeProbe } from './knowledge-fakes.ts';

/* ------------------------------------------------------------------ fixtures */

const JIRA = 'ext-jira-company';
const CODE = 'ext-portal-code-local';
const J1 = 'jira/s0a1b2c3d/10001';
const J2 = 'jira/s0a1b2c3d/10002';
const README = 'git/favorites-service/README.md';
const CHANGE = 'git/favorites-service/changes/FAV-1.md';
const GENERATED = 'git/favorites-service/company-knowledge/services/fav/ozet.md';
const ONLY_CODE = 'git/favorites-service/src/Only.md';
const SECRET_CODE = 'GIZLI_KOD_SATIRI';

function seedAttached(hs: FakeHindsight): void {
  const doc = (id: string, text: string, metadata: Record<string, string>, tags: string[] = []) =>
    [id, { id, text, context: null, metadata, tags, timestamp: null }] as const;
  hs.banks.set(JIRA, {
    settings: {},
    docs: new Map([
      doc(
        J1,
        'Favoriler kuralı: bir kullanıcı en fazla 500 ilanı favoriye ekleyebilir.',
        {
          source_type: 'jira',
          area: 'business_rules',
          title: 'FAV-1 Favori sınırı',
          updated_at: '2026-01-02T00:00:00.000Z',
          version: '7',
        },
        ['area:business_rules'],
      ),
      doc(
        J2,
        'Favoriler geçmiş hatası: liste sayfası yavaşladı (yerel kayıt).',
        { source_type: 'jira', area: 'historical_defects', content_policy: 'local_only' },
        ['area:historical_defects'],
      ),
    ]),
  });
  hs.observations.set(JIRA, [
    { id: 'obs-1', text: 'Favoriler özeti: sınır ve geçmiş hata birlikte.', sources: [J1, J2] },
  ]);
  hs.banks.set(CODE, {
    settings: {},
    docs: new Map([
      doc(
        README,
        `Favoriler servisi açıklaması.\n\n\`\`\`ts\nconst ${SECRET_CODE} = 1;\n\`\`\`\n\nSatır içi \`addFavorite()\` kalır.`,
        { source_type: 'git' },
      ),
      doc(CHANGE, 'Favoriler değişiklik kaydı: commit ab12cd34, dosyalar listelendi.', {
        source_type: 'git',
        jira_key: 'FAV-1',
        verification_status: 'source',
      }),
      doc(GENERATED, 'Favoriler servisi yerel modelin yazdığı açıklama.', {
        source_type: 'git',
        generator: 'local-model',
        verification_status: 'unverified',
      }),
      doc(ONLY_CODE, '```\nfavoriler_kod_satiri();\n```', { source_type: 'git' }),
    ]),
  });
  hs.extraBanks.push('other-team-bank');
}

const KB_DOCS: Record<string, string> = {
  'favoriler/kurallar.md':
    '# Favoriler kuralları\n\nFavoriler listesi en yeni ekleneni üstte gösterir.\n',
  'favoriler/akis.md':
    '# Favoriler akışı\n\nFavoriler düğmesi giriş yapmamış kullanıcıyı girişe yollar.\n',
};

interface Ctx {
  app: FastifyInstance;
  hs: FakeHindsight;
  probe: FakeProbe;
  gateway: KnowledgeGateway;
  kb: string;
}

async function setup(
  options: {
    gateway?: Partial<NonNullable<NonNullable<Config['knowledge']>['gateway']>>;
    logger?: Awaited<ReturnType<typeof captureLogger>>['logger'];
    /** K-317: `STUDIO_KNOWLEDGE_CODE_EXTERNAL` (default allow). */
    codeExternal?: boolean;
  } = {},
): Promise<Ctx> {
  const root = tempDir('kb74-root-');
  const kb = path.join(root, 'favoriler-kb');
  for (const [rel, text] of Object.entries(KB_DOCS)) {
    mkdirSync(path.dirname(path.join(kb, rel)), { recursive: true });
    writeFileSync(path.join(kb, rel), text);
  }
  const hs = new FakeHindsight();
  seedAttached(hs);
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
        maxDocsPerRun: 50,
        retainTimeoutMs: 60_000,
        profileProbe: 'off',
        gateway: { ...DEFAULT_KNOWLEDGE_GATEWAY, attachedBanks: ['ext-*'], ...options.gateway },
        ...(options.codeExternal !== undefined ? { codeExternal: options.codeExternal } : {}),
      },
    },
    ...(options.logger ? { logger: options.logger } : {}),
    knowledge: {
      apiKey: async () => FAKE_KEY,
      fetch: hs.fetch,
      profileProbe: probe,
      retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
      sleep: async () => {},
    },
  });
  return { app, hs, probe, gateway: app.studio.knowledge!.gateway, kb };
}

async function kbSource(ctx: Ctx, extra: Record<string, unknown> = {}): Promise<KnowledgeSource> {
  const res = await post(ctx.app, '/api/knowledge/sources', {
    kind: 'markdown',
    name: 'Favoriler KB',
    location: { type: 'directory', path: ctx.kb },
    collection: 'fav-kb',
    scope: 'kb-fav',
    area: 'business_rules',
    contentPolicy: 'external_model_allowed',
    ...extra,
  });
  expect(res.statusCode, res.body).toBe(201);
  const source = KnowledgeSource.parse(res.json());
  const sync = await post(ctx.app, `/api/knowledge/sources/${source.id}/sync`, {});
  expect(sync.statusCode, sync.body).toBe(202);
  await ctx.app.studio.knowledge!.engine.settled();
  return source;
}

const agentRecall = (
  ctx: Ctx,
  privacyMode: KnowledgePrivacyMode,
  extra: Partial<RecallInput> = {},
) =>
  ctx.gateway.recall({
    query: 'favoriler',
    privacyMode,
    audience: 'agent',
    agentId: 'requirement-analyst',
    ...extra,
  });

const docIds = (r: { documents: { documentId: string }[] }) =>
  r.documents.map((d) => d.documentId).sort();

/* -------------------------------------------------------------------- units */

describe('gateway units', () => {
  it('agent access per privacy mode and content policy (K-221, K-222)', () => {
    expect(agentAccess('full_local', 'external_model_allowed')).toBe('denied');
    expect(agentAccess('company_allowed', 'external_model_allowed')).toBe('allowed');
    expect(agentAccess('company_allowed', 'local_only')).toBe('denied');
    expect(agentAccess('company_and_code_derived', 'local_only')).toBe('code_derived_only');
  });

  it('document kinds and normalised queries', () => {
    expect(docKindOf('jira', J1, {})).toBe('document');
    expect(docKindOf('git', README, {})).toBe('code_direct');
    expect(docKindOf('git', CHANGE, { jira_key: 'FAV-1' })).toBe('code_change');
    expect(docKindOf('git', GENERATED, { generator: 'x' })).toBe('code_generated');
    expect(normalizeQuery('  FAVORİLER   Ekleme ')).toBe(normalizeQuery('favoriler ekleme'));
    expect(normalizeQuery('FAVORI LISTESI')).toBe(normalizeQuery('favori listesi'));
  });

  it('the K-222 guard removes fenced and indented code blocks and keeps inline code', () => {
    const text = [
      'Giriş metni `inline()` ile.',
      '',
      '```js',
      'const a = 1;',
      '```',
      '',
      '    girintili_kod();',
      '    ikinci_satir();',
      '',
      '- liste öğesi',
      '',
      '~~~',
      'kapanmamış blok',
    ].join('\n');
    const out = stripCodeBlocks(text);
    expect(out.removed).toBe(3);
    expect(out.text).toContain('`inline()`');
    expect(out.text).toContain('- liste öğesi');
    expect(out.text).not.toMatch(/const a|girintili_kod|ikinci_satir|kapanmamış/);
    expect(out.text.split(CODE_BLOCK_PLACEHOLDER)).toHaveLength(4);
  });
});

/* -------------------------------------------------------------------- banks */

describe('permitted banks', () => {
  it('source banks and attached patterns; access follows the mode; other banks are not listed', async () => {
    const ctx = await setup();
    await kbSource(ctx);
    const res = await ctx.app.inject({ method: 'GET', url: '/api/knowledge/gateway/banks' });
    const list = KnowledgeBankListResponse.parse(res.json());
    expect(list.privacyMode).toBe('company_and_code_derived');
    expect(list.attachedPatterns).toEqual(['ext-*']);
    expect(list.items.map((b) => [b.bank, b.origin, b.contentPolicy, b.agentAccess])).toEqual([
      [JIRA, 'attached', 'external_model_allowed', 'allowed'],
      [CODE, 'attached', 'local_only', 'code_derived_only'],
      ['tst-kb-fav', 'source', 'external_model_allowed', 'allowed'],
    ]);
    expect(list.items.find((b) => b.bank === 'tst-kb-fav')!.documentCount).toBe(2);
    const banks = await ctx.gateway.permittedBanks('company_allowed');
    expect(banks.find((b) => b.bank === CODE)!.agentAccess).toBe('denied');
  });

  it('status: health, profile, banks and sync counts (numbers only)', async () => {
    const ctx = await setup();
    await kbSource(ctx);
    const res = await ctx.app.inject({ method: 'GET', url: '/api/knowledge/gateway/status' });
    const status = KnowledgeGatewayStatus.parse(res.json());
    expect(status).toMatchObject({
      enabled: true,
      available: true,
      sync: { sources: 1, enabledSources: 1, documents: 2, activeRuns: 0, failedSources: 0 },
      limits: { recallTimeoutMs: 120_000, queryBudget: 8 },
    });
    expect(status.banks).toHaveLength(3);
  });
});

/* -------------------------------------------------------- permission filter */

describe('recall: permission filtering before model context', () => {
  it('full_local gives an agent nothing and asks Hindsight nothing', async () => {
    const ctx = await setup();
    const r = await agentRecall(ctx, 'full_local');
    expect(r.status).toBe('denied');
    expect(r.facts).toEqual([]);
    expect(ctx.hs.recalls()).toHaveLength(0);
  });

  it('company_allowed: local banks are not queried, local_only documents are dropped, an observation with one forbidden source is dropped whole', async () => {
    const ctx = await setup();
    const r = await agentRecall(ctx, 'company_allowed');
    expect(ctx.hs.recalls(CODE)).toHaveLength(0);
    expect(r.filtered.bank_not_permitted).toBe(1);
    expect(r.filtered.local_only).toBe(2); // J2 itself and J2 as the observation's source
    expect(docIds(r)).toEqual([J1]);
    expect(r.facts.map((f) => f.type)).toEqual(['world']);
    expect(JSON.stringify(r)).not.toContain('yerel kayıt');
    expect(r.applied).toMatchObject({
      user: 'local',
      audience: 'agent',
      privacyMode: 'company_allowed',
    });
  });

  it('company_and_code_derived: code knowledge comes with code blocks removed; a code-only text is dropped', async () => {
    const ctx = await setup();
    const r = await agentRecall(ctx, 'company_and_code_derived', { maxResults: 30 });
    expect(docIds(r)).toEqual([J1, J2, README, CHANGE, GENERATED].sort());
    expect(r.filtered.code_density).toBe(1);
    const all = JSON.stringify(r);
    expect(all).not.toContain(SECRET_CODE);
    expect(all).not.toContain('favoriler_kod_satiri');
    expect(all).toContain('addFavorite()');
    expect(all).toContain(CODE_BLOCK_PLACEHOLDER);
    const byId = new Map(r.documents.map((d) => [d.documentId, d]));
    expect(byId.get(README)).toMatchObject({
      docKind: 'code_direct',
      codeDerived: true,
      verification: 'source',
      contentPolicy: 'local_only',
    });
    expect(byId.get(CHANGE)).toMatchObject({ docKind: 'code_change', verification: 'source' });
    expect(byId.get(GENERATED)).toMatchObject({
      docKind: 'code_generated',
      verification: 'unverified',
    });
    expect(byId.get(J1)).toMatchObject({
      title: 'FAV-1 Favori sınırı',
      version: '7',
      known: false,
      sourceUrl: null,
    });
    const observation = r.facts.find((f) => f.type === 'observation')!;
    expect(observation.verification).toBe('derived');
    expect(observation.refs).toHaveLength(2);
  });

  it('the guard can be switched off with its one setting', async () => {
    const ctx = await setup({ gateway: { stripLocalCodeBlocks: false } });
    const r = await agentRecall(ctx, 'company_and_code_derived', { maxResults: 30 });
    expect(JSON.stringify(r)).toContain(SECRET_CODE);
    expect(r.filtered.code_density).toBeUndefined();
  });

  it('the local user (Knowledge screen) sees local banks as stored', async () => {
    const ctx = await setup();
    const res = await post(ctx.app, '/api/knowledge/recall', {
      query: 'favoriler',
      privacyMode: 'company_allowed',
      maxResults: 30,
    });
    const r = KnowledgeRecallResponse.parse(res.json());
    expect(r.applied.audience).toBe('user');
    expect(JSON.stringify(r)).toContain(SECRET_CODE);
  });

  it('a disabled source is not queried; a deleted document is filtered even from the cache; selection filters', async () => {
    const ctx = await setup();
    const source = await kbSource(ctx);
    const first = await agentRecall(ctx, 'company_allowed', { banks: ['tst-kb-fav'] });
    expect(docIds(first)).toEqual([
      'markdown/fav-kb/favoriler/akis.md',
      'markdown/fav-kb/favoriler/kurallar.md',
    ]);
    expect(first.documents[0]!.known).toBe(true);
    const del = await post(ctx.app, '/api/knowledge/documents/delete', {
      sourceId: source.id,
      documentId: 'markdown/fav-kb/favoriler/akis.md',
    });
    expect(del.statusCode, del.body).toBe(200);
    const second = await agentRecall(ctx, 'company_allowed', { banks: ['tst-kb-fav'] });
    expect(docIds(second)).toEqual(['markdown/fav-kb/favoriler/kurallar.md']);

    const other = await agentRecall(ctx, 'company_allowed', {
      sourceIds: ['00000000-0000-4000-8000-000000000000'],
    });
    expect(other.applied.banks).toEqual([JIRA]); // attached banks have no Studio source rows
    expect(other.filtered.source_not_selected).toBeGreaterThan(0);

    const off = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/knowledge/sources/${source.id}`,
      payload: { enabled: false },
    });
    expect(off.statusCode, off.body).toBe(200);
    const before = ctx.hs.recalls('tst-kb-fav').length;
    const third = await agentRecall(ctx, 'company_allowed', { query: 'favoriler düğmesi' });
    expect(ctx.hs.recalls('tst-kb-fav')).toHaveLength(before);
    expect(third.applied.banks).not.toContain('tst-kb-fav');
  });

  it('area selection asks Hindsight with area tags and drops other areas', async () => {
    const ctx = await setup();
    const r = await agentRecall(ctx, 'company_and_code_derived', { areas: ['business_rules'] });
    const body = ctx.hs.recalls(JIRA)[0]!.body as { tags: string[]; tags_match: string };
    expect(body).toMatchObject({ tags: ['area:business_rules'], tags_match: 'any_strict' });
    expect(docIds(r)).toEqual([J1]);
  });
});

/* ------------------------------------------------- cache, budget, labels */

describe('cache, budget and labels', () => {
  it('the same (normalised) question is answered from the cache; cached answers cost no budget', async () => {
    const ctx = await setup({ gateway: { queryBudget: 2 } });
    const key = { budgetKey: 'root-1' };
    const a = await agentRecall(ctx, 'company_allowed', { ...key, query: 'Favoriler  sınırı' });
    expect(a.cached).toBe(false);
    expect(a.budgetLeft).toBe(1);
    const calls = ctx.hs.recalls().length;
    const b = await agentRecall(ctx, 'company_allowed', { ...key, query: 'favoriler sınırı' });
    expect(b.cached).toBe(true);
    expect(b.banks.every((q) => q.status === 'cached')).toBe(true);
    expect(ctx.hs.recalls()).toHaveLength(calls);
    expect(b.budgetLeft).toBe(1);
    await agentRecall(ctx, 'company_allowed', { ...key, query: 'favoriler listesi' });
    const d = await agentRecall(ctx, 'company_allowed', { ...key, query: 'favoriler hata' });
    expect(d.status).toBe('budget_exhausted');
    // Another task has its own budget.
    expect(
      (await agentRecall(ctx, 'company_allowed', { budgetKey: 'root-2', query: 'favoriler hata' }))
        .status,
    ).toBe('ok');
  });

  it('labels are stable within a scope and numbered per scope', async () => {
    const ctx = await setup();
    const scope = { labelScope: 'conv-a' };
    const first = await agentRecall(ctx, 'company_and_code_derived', {
      ...scope,
      query: 'favoriler servisi',
    });
    const second = await agentRecall(ctx, 'company_and_code_derived', {
      ...scope,
      query: 'favoriler kuralı',
    });
    const labelOf = (r: typeof first, id: string) =>
      r.documents.find((d) => d.documentId === id)?.label;
    for (const doc of second.documents) {
      const before = labelOf(first, doc.documentId);
      if (before) expect(doc.label).toBe(before);
    }
    const labels = ctx.gateway.store.labels('conv-a').map((l) => l.label);
    expect(labels).toEqual([...labels.keys()].map((i) => i + 1));
    const other = await agentRecall(ctx, 'company_and_code_derived', {
      labelScope: 'conv-b',
      query: 'favoriler kuralı',
    });
    expect(other.documents[0]!.label).toBe('K1');
  });
});

/* ------------------------------------- recall scheduling (PERFORMANCE §8.1) */

describe('recall scheduling and tiers', () => {
  const bodyOf = (ctx: Ctx, bank: string, i = 0) =>
    ctx.hs.recalls(bank)[i]!.body as { budget: string; query: string };

  it('banks are asked one at a time, documents before Jira, under one time limit for the question', async () => {
    const ctx = await setup();
    ctx.hs.recallDelayMs = 40;
    const r = await agentRecall(ctx, 'company_and_code_derived', { maxResults: 30 });
    expect(r.status).toBe('ok');
    expect(ctx.hs.maxRecallsInFlight).toBe(1);
    expect(ctx.hs.recalls().map((c) => (c.path.includes(CODE) ? 'code' : 'jira'))).toEqual([
      'code',
      'jira',
    ]);
  });

  it('a bank not reached in time is skipped; the bank already answered is kept (partial)', async () => {
    const ctx = await setup({ gateway: { recallTimeoutMs: 600 } });
    ctx.hs.recallDelayMs = 450;
    const started = Date.now();
    const r = await agentRecall(ctx, 'company_and_code_derived', { maxResults: 30 });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(r.status).toBe('partial');
    expect(Object.fromEntries(r.banks.map((b) => [b.bank, b.status]))).toEqual({
      [CODE]: 'ok',
      [JIRA]: 'skipped',
    });
    // Hindsight was not asked for the skipped bank.
    expect(ctx.hs.recalls(JIRA)).toHaveLength(0);
    expect(docIds(r)).toContain(README);
  });

  /** K-367: more attached document banks, each with one matching document. */
  const moreBanks = (ctx: Ctx, count: number): string[] =>
    Array.from({ length: count }, (_, i) => {
      const bank = `ext-zz-docs-${String(i + 1)}`;
      const id = `git/extra-${String(i + 1)}/README.md`;
      ctx.hs.banks.set(bank, {
        settings: {},
        docs: new Map([
          [
            id,
            {
              id,
              text: `Favoriler ek belgesi ${String(i + 1)}.`,
              context: null,
              metadata: { source_type: 'git' },
              tags: [],
              timestamp: null,
            },
          ],
        ]),
      });
      return bank;
    });

  it('K-367: the time limit of a question grows with the banks it asks (half the limit per bank beyond two, at most four times)', () => {
    expect(questionTimeLimit(30_000, 0)).toBe(30_000);
    expect(questionTimeLimit(30_000, 1)).toBe(30_000);
    expect(questionTimeLimit(30_000, 2)).toBe(30_000);
    expect(questionTimeLimit(30_000, 3)).toBe(45_000);
    expect(questionTimeLimit(30_000, 7)).toBe(105_000);
    expect(questionTimeLimit(30_000, 8)).toBe(120_000);
    expect(questionTimeLimit(30_000, 40)).toBe(120_000);
    expect(questionTimeLimit(600, 6)).toBe(1800);
  });

  it('K-394: no question takes more than two minutes, unless its own limit is longer; at 30 s nothing changed', () => {
    // Today's default: one bank or forty, two minutes.
    expect(questionTimeLimit(120_000, 1)).toBe(120_000);
    expect(questionTimeLimit(120_000, 10)).toBe(120_000);
    expect(questionTimeLimit(120_000, 40)).toBe(120_000);
    // Between the two: grows by the banks, stops at two minutes.
    expect(questionTimeLimit(60_000, 2)).toBe(60_000);
    expect(questionTimeLimit(60_000, 3)).toBe(90_000);
    expect(questionTimeLimit(60_000, 10)).toBe(120_000);
    // The old default as it was (ten banks: 120 s).
    expect(questionTimeLimit(30_000, 10)).toBe(120_000);
  });

  it('K-394: a bank stage on its way says how many of its banks are done with ("2/5 banka"); the last one ends the stage', async () => {
    const ctx = await setup({ gateway: { recallTimeoutMs: 2000 } });
    moreBanks(ctx, 4);
    ctx.hs.recallDelayMs = 20;
    const seen: { stage: string; status: string; done?: number; total?: number }[] = [];
    const r = await agentRecall(ctx, 'company_and_code_derived', {
      maxResults: 30,
      onStage: (stage, status, _code, counts) =>
        seen.push({
          stage,
          status,
          ...(counts?.banksDone !== undefined ? { done: counts.banksDone } : {}),
          ...(counts?.banksTotal !== undefined ? { total: counts.banksTotal } : {}),
        }),
    });
    expect(r.status).toBe('ok');
    const progress = seen.filter((s) => s.done !== undefined);
    expect(progress.length).toBeGreaterThan(0);
    for (const stage of new Set(progress.map((s) => s.stage))) {
      const lines = progress.filter((s) => s.stage === stage);
      const total = lines[0]!.total!;
      // One line per bank but the last, counting up; all of them while the stage is on its way.
      expect(lines.map((s) => s.done)).toEqual(Array.from({ length: total - 1 }, (_, i) => i + 1));
      expect(lines.every((s) => s.status === 'started' && s.total === total)).toBe(true);
      // The stage's own end comes after its last progress line and carries no bank count.
      const end = seen.findLastIndex((s) => s.stage === stage && s.status !== 'started');
      expect(end).toBeGreaterThan(seen.lastIndexOf(lines.at(-1)!));
      expect(seen[end]!.done).toBeUndefined();
    }
    // The six banks are spread over the stages; a stage of one bank has no progress line.
    expect(progress.reduce((n, s) => Math.max(n, s.total ?? 0), 0)).toBeGreaterThan(1);
  });

  it('K-367: six banks that together need more than the limit of two are all asked; the last one is not left out', async () => {
    const ctx = await setup({ gateway: { recallTimeoutMs: 600 } });
    const extra = moreBanks(ctx, 4);
    ctx.hs.recallDelayMs = 150; // 6 x 150 ms = 900 ms: over 600, within 1800
    const r = await agentRecall(ctx, 'company_and_code_derived', { maxResults: 30 });
    expect(Object.fromEntries(r.banks.map((b) => [b.bank, b.status]))).toEqual({
      [CODE]: 'ok',
      [JIRA]: 'ok',
      ...Object.fromEntries(extra.map((bank) => [bank, 'ok'])),
    });
    expect(r.status).toBe('ok');
    expect(docIds(r)).toContain('git/extra-4/README.md');
    // Answers already cached do not lengthen the next question: it is back to the plain limit.
    ctx.hs.recallDelayMs = 450;
    const started = Date.now();
    const again = await agentRecall(ctx, 'company_and_code_derived', { maxResults: 30 });
    expect(again.cached).toBe(true);
    expect(Date.now() - started).toBeLessThan(300);
  });

  it('K-367: a caller that names its own time limit keeps it (the context step does not wait longer)', async () => {
    const ctx = await setup({ gateway: { recallTimeoutMs: 600 } });
    moreBanks(ctx, 4);
    ctx.hs.recallDelayMs = 150;
    const started = Date.now();
    const r = await agentRecall(ctx, 'company_and_code_derived', {
      maxResults: 30,
      timeLimitMs: 600,
    });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(r.status).toBe('partial');
    expect(r.banks.filter((b) => b.status === 'ok').length).toBeGreaterThanOrEqual(2);
    // The banks it did not reach lead the next question.
    const next = await agentRecall(ctx, 'company_and_code_derived', {
      maxResults: 30,
      timeLimitMs: 600,
      query: 'favoriler ek',
    });
    const left = r.banks.filter((b) => b.status !== 'ok').map((b) => b.bank);
    const answered = next.banks.filter((b) => b.status === 'ok').map((b) => b.bank);
    expect(left.length).toBeGreaterThan(0);
    expect(answered.length).toBeGreaterThan(0);
    // Whoever answers now was left out before: nobody is asked twice while another waits.
    for (const bank of answered) expect(left).toContain(bank);
  });

  it('K-367: a bank left out of one question goes first in the next, so the same bank is not left out every time', async () => {
    const ctx = await setup({ gateway: { recallTimeoutMs: 600 } });
    ctx.hs.recallDelayMs = 450;
    const statuses = (r: { banks: { bank: string; status: string }[] }) =>
      Object.fromEntries(r.banks.map((b) => [b.bank, b.status]));
    const first = await agentRecall(ctx, 'company_and_code_derived', { maxResults: 30 });
    expect(statuses(first)).toEqual({ [CODE]: 'ok', [JIRA]: 'skipped' });
    const second = await agentRecall(ctx, 'company_and_code_derived', {
      maxResults: 30,
      query: 'favoriler kuralı',
    });
    expect(statuses(second)).toEqual({ [JIRA]: 'ok', [CODE]: 'skipped' });
    const third = await agentRecall(ctx, 'company_and_code_derived', {
      maxResults: 30,
      query: 'favoriler servisi',
    });
    expect(statuses(third)).toEqual({ [CODE]: 'ok', [JIRA]: 'skipped' });
  });

  it('#334: the time limit counts from the question; a bank queued behind another caller is let go on time', async () => {
    const ctx = await setup({ gateway: { recallTimeoutMs: 600 } });
    ctx.hs.recallDelayMs = 5000;
    const started = Date.now();
    const [a, b] = await Promise.all([
      agentRecall(ctx, 'company_allowed', { query: 'favoriler sınırı' }),
      agentRecall(ctx, 'company_allowed', { query: 'favoriler listesi' }),
    ]);
    // Before: the second bank started its own limit at its turn (600 + 600 ms).
    expect(Date.now() - started).toBeLessThan(1100);
    expect(a.status).toBe('unavailable');
    expect(b.status).toBe('unavailable');
    expect([a.banks[0]!.status, b.banks[0]!.status].sort()).toEqual(['skipped', 'timeout']);
    expect(ctx.hs.recalls(JIRA)).toHaveLength(1);
  });

  it('recallParallel lets more banks run at once', async () => {
    const ctx = await setup({ gateway: { recallParallel: 2 } });
    ctx.hs.recallDelayMs = 60;
    await agentRecall(ctx, 'company_and_code_derived');
    expect(ctx.hs.maxRecallsInFlight).toBe(2);
  });

  it('the same question in flight is asked once; the second caller shares the answer', async () => {
    const ctx = await setup();
    ctx.hs.recallDelayMs = 60;
    const [a, b] = await Promise.all([
      agentRecall(ctx, 'company_allowed', { query: 'favoriler sınırı' }),
      agentRecall(ctx, 'company_allowed', { query: 'Favoriler  sınırı' }),
    ]);
    expect(ctx.hs.recalls(JIRA)).toHaveLength(1);
    expect(docIds(a)).toEqual(docIds(b));
    expect([a.banks[0]!.status, b.banks[0]!.status].sort()).toEqual(['cached', 'ok']);
  });

  it('a cached deeper answer serves a shallower question; a shallow one does not serve a deeper', async () => {
    const ctx = await setup();
    await agentRecall(ctx, 'company_allowed', { query: 'favoriler sınırı', budget: 'mid' });
    const low = await agentRecall(ctx, 'company_allowed', {
      query: 'favoriler sınırı',
      budget: 'low',
    });
    expect(low.cached).toBe(true);
    expect(ctx.hs.recalls(JIRA)).toHaveLength(1);
    await agentRecall(ctx, 'company_allowed', { query: 'favoriler listesi', budget: 'low' });
    const mid = await agentRecall(ctx, 'company_allowed', {
      query: 'favoriler listesi',
      budget: 'mid',
    });
    expect(mid.cached).toBe(false);
    expect(ctx.hs.recalls(JIRA).map((_, i) => bodyOf(ctx, JIRA, i).budget)).toEqual([
      'mid',
      'low',
      'mid',
    ]);
  });

  it('a long task becomes a short recall question (its opening, cut at a sentence or a word)', () => {
    const short = 'Favoriler ekranı için test senaryoları yaz.';
    expect(recallQuery(`  ${short}\n `)).toBe(short);
    const long = `${short} ${'Giriş yapmamış kullanıcı favori düğmesine basar ve girişe yönlenir. '.repeat(12)}`;
    const q = recallQuery(long);
    expect(q.length).toBeLessThanOrEqual(CONTEXT_QUERY_MAX);
    expect(q.length).toBeGreaterThan(CONTEXT_QUERY_MAX / 2);
    expect(q.endsWith('.')).toBe(true);
    expect(long.startsWith(q)).toBe(true);
    const words = 'favori '.repeat(80);
    expect(recallQuery(words).endsWith('favori')).toBe(true);
  });
});

/* ------------------------------------------------------- unavailability */

describe('unavailable Hindsight', () => {
  it('every bank failing → unavailable (nothing else stops); one bank failing → partial', async () => {
    const ctx = await setup();
    ctx.hs.fail('recall', 'network', 5);
    const r = await agentRecall(ctx, 'company_allowed');
    expect(r.status).toBe('unavailable');
    expect(r.banks.map((b) => b.status)).toEqual(['failed']);

    ctx.hs.failures.length = 0;
    ctx.hs.fail('recall', { status: 500 }, 1, CODE);
    const p = await agentRecall(ctx, 'company_and_code_derived', { query: 'favoriler kuralı' });
    expect(p.status).toBe('partial');
    expect(p.banks.find((b) => b.bank === CODE)!.status).toBe('failed');
    expect(docIds(p)).toContain(J1);
  });

  it('unreachable Hindsight before any bank list: unavailable, never "no banks" (K-276)', async () => {
    const ctx = await setup();
    ctx.hs.down = true;
    const stages: { stage: string; status: string; code: string | null }[] = [];
    const r = await agentRecall(ctx, 'company_and_code_derived', {
      onStage: (stage, status, code) => stages.push({ stage, status, code }),
    });
    expect(r.status).toBe('unavailable');
    const filtering = stages.filter((s) => s.stage === 'permission_filtering').at(-1);
    expect(filtering).toEqual({
      stage: 'permission_filtering',
      status: 'failed',
      code: 'knowledge_unavailable',
    });
    expect(stages.map((s) => s.code)).not.toContain('no_banks');
  });

  it('a slow bank times out under the gateway limit', async () => {
    const ctx = await setup({ gateway: { recallTimeoutMs: 150 } });
    ctx.hs.recallDelayMs = 2000;
    const started = Date.now();
    const r = await agentRecall(ctx, 'company_allowed');
    expect(Date.now() - started).toBeLessThan(1500);
    expect(r.status).toBe('unavailable');
    expect(r.banks[0]!.status).toBe('timeout');
  });

  it('logs carry ids, codes and counts, never knowledge text', async () => {
    const { logger, lines } = await captureLogger('debug');
    const ctx = await setup({ logger });
    ctx.hs.fail('recall', 'network', 1, JIRA);
    await agentRecall(ctx, 'company_and_code_derived', { query: 'favoriler servisi' });
    await agentRecall(ctx, 'company_and_code_derived', { query: 'favoriler kuralı' });
    const text = JSON.stringify(lines);
    expect(text).toContain('knowledge recall failed');
    expect(text).not.toMatch(/Favoriler kuralı|açıklaması|değişiklik kaydı|500 ilan/);
  });
});

/* ---------------------------------------------------------- reflect, document */

describe('authorized reflect and documents', () => {
  it('K-317: a local bank reflects on the subscription profile when code may go to Claude; full_local still needs verified local', async () => {
    const ctx = await setup();
    const status = (
      await ctx.app.inject({ method: 'GET', url: '/api/knowledge/gateway/status' })
    ).json();
    expect(status.codePolicy).toMatchObject({ external: true });
    const ok = await ctx.gateway.reflect({
      query: 'favoriler',
      bank: CODE,
      privacyMode: 'company_and_code_derived',
    });
    expect(ok).toMatchObject({ status: 'ok' });
    const local = await ctx.gateway.reflect({
      query: 'favoriler',
      bank: JIRA,
      privacyMode: 'full_local',
    });
    expect(local).toMatchObject({ status: 'refused', code: 'profile_not_local' });
  });

  it('reflect: an external bank answers with its sources; a local bank needs a verified local profile (deny)', async () => {
    const ctx = await setup({ codeExternal: false });
    const ok = KnowledgeReflectResponse.parse(
      (
        await post(ctx.app, '/api/knowledge/reflect', {
          query: 'favoriler sınırı',
          bank: JIRA,
          authorize: true,
        })
      ).json(),
    );
    expect(ok).toMatchObject({ status: 'ok', verification: 'derived' });
    expect(ok.documents.map((d) => d.documentId)).toContain(J1);

    const refused = await ctx.gateway.reflect({
      query: 'favoriler',
      bank: CODE,
      privacyMode: 'company_and_code_derived',
    });
    expect(refused).toMatchObject({ status: 'refused', code: 'profile_not_local' });
    expect(ctx.hs.calls.filter((c) => c.path.endsWith('/reflect'))).toHaveLength(1);

    // Authorization is explicit.
    expectApiError(
      await post(ctx.app, '/api/knowledge/reflect', { query: 'favoriler', bank: JIRA }),
      400,
      'validation_failed',
    );
  });

  it('reflect: a busy or slow LLM is reported as llm_busy, Studio never switches the profile', async () => {
    const ctx = await setup();
    ctx.hs.fail('reflect', { status: 503 }, 1);
    const busy = await ctx.gateway.reflect({
      query: 'favoriler',
      bank: JIRA,
      privacyMode: 'company_allowed',
    });
    expect(busy.status).toBe('llm_busy');
    expect(ctx.hs.calls.some((c) => c.method === 'PUT' && c.path.includes('profile'))).toBe(false);
  });

  it('K-376: a service without a language model refuses reflect (400): said as such, not as "unreachable"', async () => {
    const ctx = await setup();
    ctx.hs.fail('reflect', { status: 400 }, 1);
    const answer = await ctx.gateway.reflect({
      query: 'favoriler',
      bank: JIRA,
      privacyMode: 'company_allowed',
    });
    expect(answer.status).toBe('no_llm');
    expect(answer.text).toBeNull();
    // A rejected key is still named as that.
    ctx.hs.fail('reflect', { status: 401 }, 2);
    const refused = await ctx.gateway.reflect({
      query: 'favoriler',
      bank: JIRA,
      privacyMode: 'company_allowed',
    });
    expect([refused.status, refused.code]).toEqual(['unavailable', 'knowledge_auth']);
  });

  it('documents: the user reads as stored; an agent gets the privacy mode and the guard', async () => {
    const ctx = await setup();
    const user = await ctx.app.inject({
      method: 'GET',
      url: `/api/knowledge/gateway/document?bank=${CODE}&documentId=${encodeURIComponent(README)}`,
    });
    expect(user.statusCode, user.body).toBe(200);
    expect(KnowledgeGatewayDocument.parse(user.json()).text).toContain(SECRET_CODE);

    const denied = await ctx.gateway.document({
      bank: CODE,
      documentId: README,
      audience: 'agent',
      privacyMode: 'company_allowed',
    });
    expect(denied).toEqual({ ok: false, reason: 'local_only' });
    const guarded = await ctx.gateway.document({
      bank: CODE,
      documentId: README,
      audience: 'agent',
      privacyMode: 'company_and_code_derived',
    });
    expect(guarded.ok && guarded.value.text).not.toContain(SECRET_CODE);
    const dense = await ctx.gateway.document({
      bank: CODE,
      documentId: ONLY_CODE,
      audience: 'agent',
      privacyMode: 'company_and_code_derived',
    });
    expect(dense).toEqual({ ok: false, reason: 'code_density' });
    const foreign = await ctx.gateway.document({
      bank: 'other-team-bank',
      documentId: J1,
      audience: 'user',
      privacyMode: 'company_allowed',
    });
    expect(foreign).toEqual({ ok: false, reason: 'bank_not_permitted' });
  });
});

describe('knowledge off', () => {
  it('status says disabled; the other gateway routes are knowledge_disabled', async () => {
    const { app } = await startApp();
    const status = KnowledgeGatewayStatus.parse(
      (await app.inject({ method: 'GET', url: '/api/knowledge/gateway/status' })).json(),
    );
    expect(status).toMatchObject({ enabled: false, available: false, banks: [] });
    expectApiError(
      await post(app, '/api/knowledge/recall', { query: 'favoriler' }),
      409,
      'knowledge_disabled',
    );
    expectApiError(
      await app.inject({ method: 'GET', url: '/api/knowledge/settings' }),
      409,
      'knowledge_disabled',
    );
  });
});
